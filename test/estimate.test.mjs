import test from 'node:test';
import assert from 'node:assert/strict';

import { estimateTokens } from '../src/estimate.mjs';

test('safetyFactor 把估算往大了乘，过滤门槛相应收紧', () => {
  // 4000 个 CJK 字符：基础 4000 × 0.7 = 2800，乘 1.25 = 3500
  const payload = { messages: [{ role: 'user', content: '长'.repeat(4000) }] };
  assert.equal(estimateTokens(payload).tokens, 2800);
  assert.equal(estimateTokens(payload, { safetyFactor: 1.25 }).tokens, 3500);
  assert.equal(estimateTokens(payload, { safetyFactor: 1.0 }).tokens, 2800);
  // 非法值回退为不乘
  assert.equal(estimateTokens(payload, { safetyFactor: 'abc' }).tokens, 2800);
});

test('safetyFactor 让 select 更早剔除装不下的上游（端到端）', async () => {
  const { Router } = await import('../src/router.mjs');
  const { buildConfig } = await import('../src/config.mjs');
  const { config } = buildConfig({
    listen: { host: '127.0.0.1', port: 8790 },
    models: [{ id: 'text' }],
    upstreams: [
      { id: 'small', baseURL: 'http://127.0.0.1:9/v1/', apiKey: 'k', priority: 120, maxInputTokens: 131072, modelMap: { text: 'model-text-small' } },
      { id: 'big', baseURL: 'http://127.0.0.1:9/v1/', apiKey: 'k', priority: 110, maxInputTokens: 512000, modelMap: { text: 'model-text-big' } },
    ],
  });
  const router = new Router({ upstreams: config.upstreams, policy: config.policy, state: { version: 1, upstreams: {}, rr: {} } });

  // 构造卡在边界的内容：基础估算 120000（小池的 131072 装得下），× 1.25 = 150000（装不下）
  const borderline = { messages: [{ role: 'user', content: '长'.repeat(171428) }] };
  const { tokens } = estimateTokens(borderline, config.policy.estimate);
  assert.equal(tokens, 150000);
  // 不乘系数时 small（131072）会被误判为装得下；乘了之后被剔除，只剩 big
  const withoutFactor = estimateTokens(borderline, { ...config.policy.estimate, safetyFactor: 1 });
  assert.equal(withoutFactor.tokens, 120000);
  assert.deepEqual(router.select({ estimatedTokens: withoutFactor.tokens }).map((u) => u.id), ['small', 'big']);
  assert.deepEqual(router.select({ estimatedTokens: tokens }).map((u) => u.id), ['big']);
});

test('图片 token 也参与 safetyFactor 放大', () => {
  const payload = { messages: [{ role: 'user', content: [{ type: 'image_url' }] }] };
  assert.equal(estimateTokens(payload, { safetyFactor: 1.25 }).tokens, 1500);
});
