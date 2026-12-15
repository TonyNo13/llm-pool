import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readFile, writeFile, mkdir } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { loadConfig } from '../src/config.mjs';
import { createGateway } from '../src/server.mjs';
import { serializeForConsole, applyConsoleEdits } from '../src/console.mjs';
import { startMock, postChat, jsonReply, chatBody } from './mock-upstream.mjs';

const TOKEN = 'test-token';

/** 起一个带真实 config.json / secrets.json 的网关（控制台依赖文件路径才能修改配置）。 */
async function startConsoleGateway({ secrets = {}, upstreams } = {}) {
  const baseDir = await mkdtemp(join(tmpdir(), 'llm-pool-console-'));
  const configPath = join(baseDir, 'config.json');
  const secretsPath = join(baseDir, 'secrets.json');
  await writeFile(
    configPath,
    JSON.stringify(
      {
        listen: { host: '127.0.0.1', port: 0 },
        auth: { token: '${POOL_TOKEN}' },
        models: [
          { id: 'chat', contextWindow: 262144, image: true },
          { id: 'text', contextWindow: 1048576, image: false },
        ],
        upstreams: upstreams || [
          {
            id: 'a-chat',
            displayName: '上游 A · model-chat',
            priority: 100,
            baseURL: 'http://127.0.0.1:9/v1/',
            apiKey: '${PROVIDER_A_KEY}',
            modelMap: { chat: 'model-chat' },
            supportsImages: false,
          },
          {
            id: 'b-chat',
            displayName: '上游 B · model-chat',
            priority: 100,
            baseURL: 'http://127.0.0.1:9/v1/',
            apiKey: '${PROVIDER_B_KEY}',
            modelMap: { chat: 'model-chat' },
          },
        ],
      },
      null,
      2,
    ),
    'utf8',
  );
  await writeFile(secretsPath, JSON.stringify({ POOL_TOKEN: TOKEN, PROVIDER_A_KEY: 'sk-aaaaaaaaaaaaaaaa', PROVIDER_B_KEY: 'sk-bbbbbbbbbbbbbbbb', ...secrets }, null, 2), 'utf8');

  const loaded = loadConfig(configPath, secretsPath);
  const gateway = createGateway({ config: loaded.config, configPath, secretsPath, baseDir });
  await new Promise((resolvePromise) => gateway.server.listen(0, '127.0.0.1', resolvePromise));
  const { port } = gateway.server.address();
  return { gateway, baseUrl: `http://127.0.0.1:${port}`, baseDir, configPath, secretsPath };
}

async function stop(gateway, baseDir) {
  await new Promise((resolvePromise) => gateway.server.close(resolvePromise));
  gateway.store.flush();
  await rm(baseDir, { recursive: true, force: true });
}

const authed = (url, opts = {}) => fetch(url, { ...opts, headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}`, ...(opts.headers || {}) } });
const json = (res) => res.json();

test('GET /console 免鉴权返回管理页面', async () => {
  const { gateway, baseUrl, baseDir } = await startConsoleGateway();
  try {
    const res = await fetch(`${baseUrl}/console`);
    assert.equal(res.status, 200);
    assert.match(res.headers.get('content-type'), /text\/html/);
    const text = await res.text();
    assert.match(text, /llm-pool 控制台/);
    assert.match(text, /\/console\/api\/state/); // 页面里确实在调接口
  } finally {
    await stop(gateway, baseDir);
  }
});

test('控制台接口未带正确口令返回 401，带口令返回掩码化配置', async () => {
  const { gateway, baseUrl, baseDir } = await startConsoleGateway();
  try {
    const unauthed = await fetch(`${baseUrl}/console/api/state`);
    assert.equal(unauthed.status, 401);

    const res = await authed(`${baseUrl}/console/api/state`);
    assert.equal(res.status, 200);
    const payload = await json(res);
    assert.deepEqual(payload.models.map((entry) => entry.id), ['chat', 'text']);
    const a = payload.upstreams.find((entry) => entry.id === 'a-chat');
    assert.equal(a.apiKey, '${PROVIDER_A_KEY}'); // 引用原样回显，便于前端编辑
    assert.equal(a.keySet, true);
    assert.equal(a.keyMask, '••••aaaa'); // 只剩末 4 位
    const raw = JSON.stringify(payload);
    assert.ok(!raw.includes('sk-aaaaaaaaaaaaaaaa'), '完整明文 key 不得出现在响应里');
  } finally {
    await stop(gateway, baseDir);
  }
});

test('POST /console/api/config：粘贴明文 key 只进 secrets.json，config.json 只留 ${REF}', async () => {
  const { gateway, baseUrl, baseDir, configPath, secretsPath } = await startConsoleGateway();
  try {
    const state = await json(await authed(`${baseUrl}/console/api/state`));
    const upstreams = state.upstreams.map((entry) => ({ ...entry }));
    const models = state.models.map((entry) => ({ ...entry }));

    // 新增一个上游，apiKey 直接粘明文
    upstreams.push({
      id: 'c-glm',
      displayName: '上游 C · model-text',
      priority: 60,
      baseURL: 'http://127.0.0.1:9/v1/',
      apiKey: 'sk-plaintext-test-key-1234567890',
      modelMap: { text: 'model-text' },
    });
    // 删掉一个、改一个
    const filtered = upstreams.filter((entry) => entry.id !== 'b-chat');
    const patched = filtered.map((entry) => (entry.id === 'a-chat' ? { ...entry, priority: 90 } : entry));

    const res = await authed(`${baseUrl}/console/api/config`, { method: 'POST', body: JSON.stringify({ models, upstreams: patched }) });
    assert.equal(res.status, 200);
    const out = await json(res);
    assert.equal(out.ok, true);

    // config.json 里：新上游的 apiKey 是引用，不含明文
    const savedConfig = JSON.parse(await readFile(configPath, 'utf8'));
    const savedUpstream = savedConfig.upstreams.find((entry) => entry.id === 'c-glm');
    assert.ok(savedUpstream, '新上游已写进 config.json');
    assert.match(savedUpstream.apiKey, /^\$\{[A-Z0-9_]+\}$/);
    assert.ok(!JSON.stringify(savedConfig).includes('sk-plaintext-test-key'), 'config.json 不得包含明文 key');

    // secrets.json 里有那把明文
    const savedSecrets = JSON.parse(await readFile(secretsPath, 'utf8'));
    const refName = savedUpstream.apiKey.slice(2, -1); // '${REF}' → 'REF'
    assert.equal(savedSecrets[refName], 'sk-plaintext-test-key-1234567890');
    assert.equal(savedSecrets.PROVIDER_A_KEY, 'sk-aaaaaaaaaaaaaaaa'); // 既有 key 不被动

    // 删除/修改已生效
    assert.ok(!savedConfig.upstreams.some((entry) => entry.id === 'b-chat'));
    assert.equal(savedConfig.upstreams.find((entry) => entry.id === 'a-chat').priority, 90);

    // 前端展示字段不得落盘（body 里带 keySet/keyMask 的条目回传时被白名单剥掉）
    const polluted = savedConfig.upstreams.filter((entry) =>
      Object.keys(entry).some((key) => ['keySet', 'keyMask', 'keyIsPlain'].includes(key)),
    );
    assert.deepEqual(polluted, [], 'config.json 不得包含 keySet/keyMask/keyIsPlain');

    // 热重载生效：stats 能看到新上游
    const stats = await json(await authed(`${baseUrl}/stats`));
    assert.ok(stats.upstreams.some((entry) => entry.id === 'c-glm'));

    // 回传的 state 里新上游 keySet=true
    const newUpstream = out.state.upstreams.find((entry) => entry.id === 'c-glm');
    assert.equal(newUpstream.keySet, true);
    assert.match(newUpstream.keyMask, /^••••7890$/);
  } finally {
    await stop(gateway, baseDir);
  }
});

test('POST /console/api/config：保留 ${REF} 不动时沿用旧 key，不污染 secrets', async () => {
  const { gateway, baseUrl, baseDir, configPath, secretsPath } = await startConsoleGateway();
  try {
    const state = await json(await authed(`${baseUrl}/console/api/state`));
    const body = { models: state.models, upstreams: state.upstreams }; // 原样回传
    const res = await authed(`${baseUrl}/console/api/config`, { method: 'POST', body: JSON.stringify(body) });
    assert.equal(res.status, 200);

    const savedConfig = JSON.parse(await readFile(configPath, 'utf8'));
    assert.equal(savedConfig.upstreams[0].apiKey, '${PROVIDER_A_KEY}');
    const savedSecrets = JSON.parse(await readFile(secretsPath, 'utf8'));
    assert.deepEqual(Object.keys(savedSecrets), ['POOL_TOKEN', 'PROVIDER_A_KEY', 'PROVIDER_B_KEY']); // 没新增
  } finally {
    await stop(gateway, baseDir);
  }
});

test('POST /console/api/config：非法数据返回 400 且不写盘', async () => {
  const { gateway, baseUrl, baseDir, configPath } = await startConsoleGateway();
  try {
    const before = await readFile(configPath, 'utf8');
    const state = await json(await authed(`${baseUrl}/console/api/state`));

    // 新上游缺 baseURL
    const bad = state.upstreams.map((entry) => ({ ...entry }));
    bad.push({ id: 'bad', apiKey: '${PROVIDER_A_KEY}', modelMap: { chat: 'x' }, priority: 1 });
    const res = await authed(`${baseUrl}/console/api/config`, { method: 'POST', body: JSON.stringify({ models: state.models, upstreams: bad }) });
    assert.equal(res.status, 400);
    const out = await json(res);
    assert.match(out.error.message, /校验失败|baseURL/);
    assert.equal(await readFile(configPath, 'utf8'), before, '校验不过不能落盘');
  } finally {
    await stop(gateway, baseDir);
  }
});

test('POST /console/api/config：错误口令返回 401', async () => {
  const { gateway, baseUrl, baseDir, configPath } = await startConsoleGateway();
  try {
    const before = await readFile(configPath, 'utf8');
    const res = await fetch(`${baseUrl}/console/api/config`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer wrong' },
      body: JSON.stringify({ models: [], upstreams: [] }),
    });
    assert.equal(res.status, 401);
    assert.equal(await readFile(configPath, 'utf8'), before);
  } finally {
    await stop(gateway, baseDir);
  }
});

// —— 纯函数级单测 ——
test('serializeForConsole：${REF} 保留、未设置的引用标 keySet=false、historic 明文给掩码', () => {
  const raw = {
    models: [{ id: 'chat', contextWindow: 262144 }],
    upstreams: [
      { id: 'u-ref', apiKey: '${KEY_A}' },
      { id: 'u-missing', apiKey: '${KEY_B}' },
      { id: 'u-plain', apiKey: 'sk-plaintext123456' },
    ],
  };
  const view = serializeForConsole(raw, { KEY_A: 'sk-abcdefgh' });
  assert.equal(view.upstreams[0].apiKey, '${KEY_A}');
  assert.equal(view.upstreams[0].keySet, true);
  assert.equal(view.upstreams[1].keySet, false);
  assert.equal(view.upstreams[1].keyMask, null);
  assert.equal(view.upstreams[2].keyIsPlain, true);
  assert.match(view.upstreams[2].apiKey, /^••••3456$/); // 明文回显成掩码占位
  assert.ok(!JSON.stringify(view).includes('sk-plaintext123456'));
  assert.equal(view.models[0].image, true); // 默认值
});

test('applyConsoleEdits：掩码占位 = 未改动，沿用旧值；空 key 报错；未设置的引用报错', () => {
  const raw = { upstreams: [{ id: 'u1', apiKey: '${KEY_A}' }, { id: 'u2', apiKey: 'sk-legacy987654' }], models: [] };
  const secrets = { KEY_A: 'sk-aaaaaaaa' };

  const ok = applyConsoleEdits(raw, secrets, {
    models: [],
    upstreams: [
      { id: 'u1', apiKey: '${KEY_A}' }, // 引用不变
      { id: 'u2', apiKey: '••••7654' }, // 掩码 = 没改，沿用 historic 明文
    ],
  });
  assert.deepEqual(ok.errors, []);
  assert.equal(ok.config.upstreams[0].apiKey, '${KEY_A}');
  assert.equal(ok.config.upstreams[1].apiKey, 'sk-legacy987654');
  assert.deepEqual(ok.secretDelta, {});

  const bad = applyConsoleEdits(raw, secrets, {
    models: [],
    upstreams: [
      { id: 'u1', apiKey: '' }, // 空
      { id: 'u3', apiKey: '${KEY_NEVER_SET}' }, // 引用不存在
    ],
  });
  assert.equal(bad.errors.length, 2);
});

test('日志记录 A/B 时刻、主题与换挡链路，/console/api/logs 倒序返回', async () => {
  const primary = await startMock({
    handler: (req, res) => jsonReply(res, 429, { error: { message: 'limited' } }, { 'retry-after': '1' }),
  });
  const backup = await startMock({
    handler: (req, res) => jsonReply(res, 200, { choices: [{ message: { role: 'assistant', content: '好' } }] }),
  });
  const { gateway, baseUrl, baseDir } = await startConsoleGateway({
    upstreams: [
      { id: 'primary', displayName: '主', priority: 100, baseURL: primary.url, apiKey: '${PROVIDER_A_KEY}', modelMap: { chat: 'm1' } },
      { id: 'backup', displayName: '备', priority: 10, baseURL: backup.url, apiKey: '${PROVIDER_B_KEY}', modelMap: { chat: 'm2' } },
    ],
  });
  try {
    const res = await postChat(baseUrl, chatBody({ model: 'chat', messages: [{ role: 'user', content: '帮我写个排序算法' }] }));
    assert.equal(res.status, 200);

    const payload = await (await authed(`${baseUrl}/console/api/logs`)).json();
    assert.ok(Array.isArray(payload.logs) && payload.logs.length >= 1);
    const latest = payload.logs[0]; // 倒序：最新在前
    assert.equal(latest.model, 'chat');
    assert.match(latest.startedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/); // A 时刻（请求发起）
    assert.match(latest.ts, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/); // B 时刻（完成落盘）
    assert.equal(latest.title, '帮我写个排序算法');
    const ids = latest.attempts.map((a) => a.upstream);
    assert.deepEqual(ids, ['primary', 'backup']); // 429 换挡链路被记录
    assert.equal(latest.attempts[0].outcome, 'throttled');
    assert.equal(latest.attempts[0].status, 429);
    assert.equal(latest.attempts[1].outcome, 'ok');
  } finally {
    await stop(gateway, baseDir);
    await primary.close();
    await backup.close();
  }
});

test('日志端点 limit 超界时回钳到允许范围', async () => {
  const { gateway, baseUrl, baseDir } = await startConsoleGateway();
  try {
    const huge = await (await authed(`${baseUrl}/console/api/logs?limit=99999`)).json();
    assert.ok(huge.limit <= 1000);
    const zero = await (await authed(`${baseUrl}/console/api/logs?limit=0`)).json();
    assert.ok(zero.limit >= 1);
  } finally {
    await stop(gateway, baseDir);
  }
});

test('日志端点跳过 jsonl 里的坏行（非请求记录）', async () => {
  const { gateway, baseUrl, baseDir } = await startConsoleGateway();
  try {
    const logsFile = join(baseDir, 'logs', 'requests.jsonl');
    await mkdir(join(baseDir, 'logs'), { recursive: true });
    await writeFile(
      logsFile,
      [
        '{"0":"[","1":"s"}', // 历史上 stdout 字符串被误写进 jsonl 的坏行
        '{"startedAt":"2026-12-09T03:00:00.000Z","title":"无 ts 的半成品"}',
        '{"ts":"2026-12-09T03:01:00.000Z","model":"chat","outcome":"ok","attempts":[]}',
        '根本不是 JSON',
      ].join('\n') + '\n',
      'utf8',
    );
    const payload = await (await authed(`${baseUrl}/console/api/logs`)).json();
    assert.deepEqual(payload.logs.map((e) => e.model), ['chat']);
  } finally {
    await stop(gateway, baseDir);
  }
});

test('候选按池过滤：text 池上游绝不参与 chat 请求（不跨池调用）', async () => {
  let spyHits = 0;
  const textSpy = await startMock({
    handler: () => { spyHits += 1; }, // 一旦被调用说明跨池了
  });
  const chatMock = await startMock({
    handler: (req, res) => jsonReply(res, 200, { choices: [{ message: { role: 'assistant', content: '好' } }] }),
  });
  const { gateway, baseUrl, baseDir } = await startConsoleGateway({
    upstreams: [
      { id: 'text-spy', displayName: 'text 池诱饵', priority: 999, baseURL: textSpy.url, apiKey: '${PROVIDER_A_KEY}', modelMap: { text: 'spy-model' } },
      { id: 'chat-a', displayName: 'chat 池', priority: 100, baseURL: chatMock.url, apiKey: '${PROVIDER_B_KEY}', modelMap: { chat: 'm1' } },
    ],
  });
  try {
    const res = await postChat(baseUrl, chatBody({ model: 'chat', messages: [{ role: 'user', content: 'hi' }] }));
    assert.equal(res.status, 200);

    const payload = await (await authed(`${baseUrl}/console/api/logs`)).json();
    const latest = payload.logs[0];
    const ids = latest.attempts.map((a) => a.upstream);
    assert.deepEqual(ids, ['chat-a']); // 链路里没有 text 池诱饵
    assert.equal(spyHits, 0); // 诱饵上游从未被请求
  } finally {
    await stop(gateway, baseDir);
    await textSpy.close();
    await chatMock.close();
  }
});

test('客户端掐断流式请求：恰好一条记录，终态为中断（不是 ok），且带请求 id', async () => {
  const slowStream = await startMock({
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"嗨"}}]}\n\n');
      // 故意不 end：模拟上游一直在吐
    },
  });
  const { gateway, baseUrl, baseDir } = await startConsoleGateway({
    upstreams: [
      { id: 'slow', displayName: '慢流', priority: 100, baseURL: slowStream.url, apiKey: '${PROVIDER_A_KEY}', modelMap: { chat: 'slow-model' } },
    ],
  });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: 'chat', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      signal: ac.signal,
    });
    assert.equal(res.status, 200);
    const requestId = res.headers.get('x-llm-pool-request-id');
    assert.ok(requestId, '响应头应回显 x-llm-pool-request-id');

    const reader = res.body.getReader();
    await reader.read(); // 收到第一个 chunk 后掐断
    ac.abort();
    await reader.cancel().catch(() => {});

    // 日志异步落盘，轮询等它出现（最多 6 秒）
    const deadline = Date.now() + 6000;
    let latest = null;
    while (Date.now() < deadline) {
      await sleep(150);
      const payload = await (await authed(`${baseUrl}/console/api/logs`)).json();
      if (payload.logs.length) { latest = payload.logs[0]; break; }
    }
    assert.ok(latest, '超时未等到日志记录');
    assert.equal(latest.id, requestId, '日志 id 与响应头一致');
    assert.equal(latest.outcome, 'aborted', `客户端掐断应记 aborted（而非 stream_error/ok），实得 ${latest.outcome}`);
    assert.equal(typeof latest.attempts[0].ttfb, 'number', '掐断前已收到首 chunk，ttfb 应为数值');
    const att = latest.attempts[0];
    assert.ok(att.chunks >= 1, '掐断前应有 chunk 传输统计');
    assert.ok(att.bytes > 0);
    assert.equal(typeof att.idleMs, 'number', '应记录断连时距上一 chunk 的时间');
    // 恰好一条记录：第二次查询不应再新增
    await sleep(400);
    const again = await (await authed(`${baseUrl}/console/api/logs`)).json();
    assert.equal(again.logs.filter((e) => e.id === requestId).length, 1);
  } finally {
    await stop(gateway, baseDir);
    await slowStream.close();
  }
});

test('客户端收到 [DONE] 后立即断开：交付已完整，记 ok 而非 aborted', async () => {
  // 模拟上游：吐完 [DONE] 后仍然挂着不 end（复现关闭赛跑）
  const doneMock = await startMock({
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"你好"}}]}\n\n');
      res.write('data: [DONE]\n\n');
    },
  });
  const { gateway, baseUrl, baseDir } = await startConsoleGateway({
    upstreams: [
      { id: 'done', displayName: 'DONE 后挂起', priority: 100, baseURL: doneMock.url, apiKey: '${PROVIDER_A_KEY}', modelMap: { chat: 'm1' } },
    ],
  });
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const ac = new AbortController();
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: 'chat', messages: [{ role: 'user', content: 'hi' }], stream: true }),
      signal: ac.signal,
    });
    assert.equal(res.status, 200);
    const reader = res.body.getReader();
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (Buffer.from(value).toString('utf8').includes('[DONE]')) break; // 收到 DONE 立即掐
    }
    ac.abort();
    await reader.cancel().catch(() => {});

    const deadline = Date.now() + 5000;
    let latest = null;
    while (Date.now() < deadline) {
      await sleep(150);
      const payload = await (await authed(`${baseUrl}/console/api/logs`)).json();
      if (payload.logs.length) { latest = payload.logs[0]; break; }
    }
    assert.ok(latest, '超时未等到日志记录');
    assert.equal(latest.outcome, 'ok', `收到 [DONE] 后的断开应记 ok，实得 ${latest.outcome}`);
    assert.ok(latest.attempts[0].chunks >= 1 && latest.attempts[0].bytes > 0, '已转发的 chunk 应计入统计');
  } finally {
    await stop(gateway, baseDir);
    await doneMock.close();
  }
});

test('fetch-models：拉取模型列表并解析元数据（上下文/最大输出/多模态，缺字段不出键）', async () => {
  const modelsMock = await startMock({
    handler: (req, res) => {
      if (req.url?.endsWith('/models')) {
        return jsonReply(res, 200, {
          object: 'list',
          data: [
            // 上游 A 风格：context_length + max_output_length + 字符串 modalities
            { id: 'model-text', context_length: 131072, max_output_length: 16384, input_modalities: ['text', 'image'] },
            // 上游 B 风格：只有 context_length、modalities 是对象数组、无最大输出
            { id: 'intern-1.5', context_length: 262144, input_modalities: [{ type: 'text' }] },
            // 字符串数组形态 + 纯文本 modalities
            'bare-id',
            // 分片上限标记（非模型条目、无 id 的事件流成员）应被过滤
            { object: 'list.chunk' },
          ],
        });
      }
      jsonReply(res, 404, { error: 'not found' });
    },
  });
  const { gateway, baseUrl, baseDir } = await startConsoleGateway();
  try {
    const res = await authed(`${baseUrl}/console/api/upstream/fetch-models`, {
      method: 'POST',
      body: JSON.stringify({ baseURL: modelsMock.url.replace(/\/$/, ''), apiKey: 'sk-plain-test-key' }),
    });
    const payload = await res.json();
    assert.equal(res.status, 200);
    assert.equal(payload.ok, true);
    assert.deepEqual(payload.models, [
      { id: 'model-text', contextWindow: 131072, maxOutput: 16384, image: true },
      { id: 'intern-1.5', contextWindow: 262144, image: false },
      { id: 'bare-id' },
    ]);
  } finally {
    await stop(gateway, baseDir);
    await modelsMock.close();
  }
});

test('fetch-models：${引用} 与掩码都能解析出已存 key', async () => {
  const modelsMock = await startMock({
    handler: (req, res) => jsonReply(res, 200, { data: [{ id: 'via-ref' }] }),
  });
  const { gateway, baseUrl, baseDir } = await startConsoleGateway({
    upstreams: [
      { id: 'ref-up', displayName: '引用', priority: 100, baseURL: modelsMock.url, apiKey: '${PROVIDER_A_KEY}', modelMap: { chat: 'x' } },
      { id: 'mask-up', displayName: '掩码', priority: 100, baseURL: modelsMock.url, apiKey: '${PROVIDER_B_KEY}', modelMap: { chat: 'x' } },
    ],
  });
  try {
    // apiKey 字段原样回显 ${PROVIDER_A_KEY}（编辑已有上游时的场景）
    const byRef = await (await authed(`${baseUrl}/console/api/upstream/fetch-models`, {
      method: 'POST',
      body: JSON.stringify({ baseURL: modelsMock.url, apiKey: '${PROVIDER_A_KEY}', savedUpstreamId: 'ref-up' }),
    })).json();
    assert.equal(byRef.ok, true, `${byRef.error}`);

    // 只填掩码 + savedUpstreamId：复用该上游已存 key
    const byMask = await (await authed(`${baseUrl}/console/api/upstream/fetch-models`, {
      method: 'POST',
      body: JSON.stringify({ baseURL: modelsMock.url, apiKey: '••••6227', savedUpstreamId: 'mask-up' }),
    })).json();
    assert.equal(byMask.ok, true, `${byMask.error}`);

    // 掩码但没给 savedUpstreamId：应明确报错而不是乱试
    const noId = await (await authed(`${baseUrl}/console/api/upstream/fetch-models`, {
      method: 'POST',
      body: JSON.stringify({ baseURL: modelsMock.url, apiKey: '••••6227' }),
    })).json();
    assert.equal(noId.ok, false);
    assert.match(noId.error, /没有可用的 key/);
  } finally {
    await stop(gateway, baseDir);
    await modelsMock.close();
  }
});

test('test：带模型走微型生成（端到端），401 上游报失败', async () => {
  const chatMock = await startMock({
    handler: (req, res, { json: body }) => {
      if (req.url?.endsWith('/chat/completions')) {
        assert.equal(body?.model, 'model-text');
        return jsonReply(res, 200, { choices: [{ message: { role: 'assistant', content: 'pong' } }] });
      }
      jsonReply(res, 404, { error: 'not found' });
    },
  });
  const authMock = await startMock({
    handler: (req, res) => jsonReply(res, 401, { error: { message: 'invalid api key' } }),
  });
  const { gateway, baseUrl, baseDir } = await startConsoleGateway();
  try {
    const ok = await (await authed(`${baseUrl}/console/api/upstream/test`, {
      method: 'POST',
      body: JSON.stringify({ baseURL: chatMock.url, apiKey: 'sk-plain-test-key', model: 'model-text' }),
    })).json();
    assert.equal(ok.ok, true);
    assert.equal(ok.status, 200);
    assert.equal(ok.model, 'model-text');
    assert.ok(ok.ms >= 0);

    const bad = await (await authed(`${baseUrl}/console/api/upstream/test`, {
      method: 'POST',
      body: JSON.stringify({ baseURL: authMock.url, apiKey: 'sk-wrong', model: 'model-text' }),
    })).json();
    assert.equal(bad.ok, false);
    assert.equal(bad.status, 401);
    assert.match(bad.error, /401/);
  } finally {
    await stop(gateway, baseDir);
    await chatMock.close();
    await authMock.close();
  }
});

test('正常完成的流式请求记录首字延迟（ttfb）', async () => {  const sseMock = await startMock({
    handler: (req, res) => {
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      res.write('data: {"choices":[{"delta":{"content":"你"}}]}\n\n');
      res.write('data: {"choices":[{"delta":{"content":"好"}}]}\n\n');
      res.write('data: [DONE]\n\n');
      res.end();
    },
  });
  const { gateway, baseUrl, baseDir } = await startConsoleGateway({
    upstreams: [
      { id: 'sse', displayName: 'SSE', priority: 100, baseURL: sseMock.url, apiKey: '${PROVIDER_A_KEY}', modelMap: { chat: 'sse-model' } },
    ],
  });
  try {
    const res = await fetch(`${baseUrl}/v1/chat/completions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${TOKEN}` },
      body: JSON.stringify({ model: 'chat', messages: [{ role: 'user', content: 'hi' }], stream: true }),
    });
    assert.equal(res.status, 200);
    await res.text();

    const payload = await (await authed(`${baseUrl}/console/api/logs?limit=1`)).json();
    const latest = payload.logs[0];
    assert.equal(latest.outcome, 'ok');
    assert.equal(latest.stream, true);
    const att = latest.attempts[0];
    assert.equal(att.upstream, 'sse');
    assert.equal(typeof att.ttfb, 'number', '完成首 chunk 后 ttfb 应为数值');
    assert.ok(att.ttfb >= 0);
    assert.ok(att.chunks >= 1, '正常完成应有 chunk 统计');
    assert.ok(att.bytes > 0);
  } finally {
    await stop(gateway, baseDir);
    await sseMock.close();
  }
});
