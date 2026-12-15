import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { buildConfig } from '../src/config.mjs';
import { createGateway } from '../src/server.mjs';
import { startMock, postChat, jsonReply, chatBody } from './mock-upstream.mjs';

async function startGateway(upstreams, { token = 'test-token' } = {}) {
  const { config } = buildConfig({
    listen: { host: '127.0.0.1', port: 0 },
    auth: { token },
    models: [{ id: 'model-chat', contextWindow: 1048576 }],
    upstreams,
  });
  const baseDir = await mkdtemp(join(tmpdir(), 'llm-pool-test-'));
  const gateway = createGateway({ config, baseDir });
  await new Promise((resolvePromise) => gateway.server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = gateway.server.address();
  return { gateway, baseUrl: `http://127.0.0.1:${port}`, baseDir };
}

async function stop(gateway, baseDir, mocks = []) {
  await new Promise((resolvePromise) => gateway.server.close(resolvePromise));
  gateway.store.flush();
  for (const mock of mocks) await mock.close();
  await rm(baseDir, { recursive: true, force: true });
}

const authedFetch = (url) => fetch(url, { headers: { authorization: 'Bearer test-token' } });

test('429 时自动换到备用上游，并写入统计', async () => {
  const primary = await startMock({
    handler: (req, res) => jsonReply(res, 429, { error: { message: 'rate limited' } }, { 'retry-after': '1' }),
  });
  const backup = await startMock({
    handler: (req, res, { json }) =>
      jsonReply(res, 200, {
        id: 'chatcmpl-test',
        model: json.model,
        choices: [{ index: 0, message: { role: 'assistant', content: '来自备用' } }],
      }),
  });

  const { gateway, baseUrl, baseDir } = await startGateway([
    { id: 'primary', baseURL: primary.url, apiKey: 'k1', priority: 100, modelMap: { 'model-chat': 'model-chat' } },
    {
      id: 'backup',
      baseURL: backup.url,
      apiKey: 'k2',
      priority: 10,
      modelMap: { 'model-chat': 'model-chat-alt' },
    },
  ]);

  try {
    const response = await postChat(baseUrl, chatBody());
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('x-llm-pool-upstream'), 'backup');
    assert.equal(response.headers.get('x-llm-pool-attempts'), '2');

    const payload = await response.json();
    assert.equal(payload.choices[0].message.content, '来自备用');
    assert.equal(payload.model, 'model-chat-alt');

    const stats = await (await authedFetch(`${baseUrl}/stats`)).json();
    const primaryStats = stats.upstreams.find((entry) => entry.id === 'primary');
    assert.equal(primaryStats.healthy, false);
    assert.equal(primaryStats.stats.throttled, 1);
    assert.equal(stats.gateway.switched, 1);
  } finally {
    await stop(gateway, baseDir, [primary, backup]);
  }
});

test('流式响应原样透传，模型名按上游映射', async () => {
  let seenModel = null;
  let seenStream = null;
  const streamMock = await startMock({
    handler: (req, res, { json }) => {
      seenModel = json.model;
      seenStream = json.stream;
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"你"}}]}\n\n');
      setTimeout(() => {
        res.write('data: [DONE]\n\n');
        res.end();
      }, 20);
    },
  });

  const { gateway, baseUrl, baseDir } = await startGateway([
    { id: 'provider-a', baseURL: streamMock.url, apiKey: 'k1', priority: 100, modelMap: { 'model-chat': 'model-chat' } },
  ]);

  try {
    const response = await postChat(baseUrl, chatBody({ stream: true }));
    assert.equal(response.status, 200);
    const text = await response.text();
    assert.match(text, /\[DONE\]/);
    assert.match(text, /你/);
    assert.equal(seenModel, 'model-chat');
    assert.equal(seenStream, true);
  } finally {
    await stop(gateway, baseDir, [streamMock]);
  }
});

test('输入超出所有上游上下文时直接 503，且不请求上游', async () => {
  let calls = 0;
  const mock = await startMock({
    handler: (req, res) => {
      calls += 1;
      jsonReply(res, 200, { choices: [{ message: { role: 'assistant', content: '不该被调用' } }] });
    },
  });

  const { gateway, baseUrl, baseDir } = await startGateway([
    { id: 'small', baseURL: mock.url, apiKey: 'k1', priority: 100, maxInputTokens: 1000, modelMap: { 'model-chat': 'model-chat' } },
  ]);

  try {
    const response = await postChat(baseUrl, chatBody({ messages: [{ role: 'user', content: '长'.repeat(5000) }] }));
    assert.equal(response.status, 503);
    const payload = await response.json();
    assert.equal(payload.error.type, 'pool_exhausted');
    assert.equal(calls, 0);
  } finally {
    await stop(gateway, baseDir, [mock]);
  }
});

test('token 不对时返回 401', async () => {
  const mock = await startMock({ handler: (req, res) => jsonReply(res, 200, {}) });
  const { gateway, baseUrl, baseDir } = await startGateway([
    { id: 'a', baseURL: mock.url, apiKey: 'k1', priority: 100, modelMap: { 'model-chat': 'model-chat' } },
  ]);

  try {
    const response = await postChat(baseUrl, chatBody(), { token: 'wrong-token' });
    assert.equal(response.status, 401);
  } finally {
    await stop(gateway, baseDir, [mock]);
  }
});

test('所有上游都 429 时返回 503 并带 retry-after', async () => {
  const mock = await startMock({
    handler: (req, res) => jsonReply(res, 429, { error: { message: 'limited' } }, { 'retry-after': '30' }),
  });
  const { gateway, baseUrl, baseDir } = await startGateway([
    { id: 'a', baseURL: mock.url, apiKey: 'k1', priority: 100, modelMap: { 'model-chat': 'model-chat' } },
  ]);

  try {
    const response = await postChat(baseUrl, chatBody());
    assert.equal(response.status, 503);
    const payload = await response.json();
    assert.equal(payload.error.type, 'pool_exhausted');
    assert.ok(Number(response.headers.get('retry-after')) >= 30);
  } finally {
    await stop(gateway, baseDir, [mock]);
  }
});

test('/v1/models 返回配置里的模型', async () => {
  const mock = await startMock({ handler: (req, res) => jsonReply(res, 200, {}) });
  const { gateway, baseUrl, baseDir } = await startGateway([
    { id: 'a', baseURL: mock.url, apiKey: 'k1', priority: 100, modelMap: { 'model-chat': 'model-chat' } },
  ]);

  try {
    const payload = await (await authedFetch(`${baseUrl}/v1/models`)).json();
    assert.deepEqual(
      payload.data.map((entry) => entry.id),
      ['model-chat'],
    );
  } finally {
    await stop(gateway, baseDir, [mock]);
  }
});
