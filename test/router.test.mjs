import test from 'node:test';
import assert from 'node:assert/strict';

import { Router } from '../src/router.mjs';
import { buildConfig } from '../src/config.mjs';

function makeRouter(upstreams, { clock = () => 0 } = {}) {
  const { config } = buildConfig({
    listen: { host: '127.0.0.1', port: 8790 },
    models: [{ id: 'model-chat' }],
    upstreams,
  });
  const state = { version: 1, updatedAt: 0, upstreams: {}, rr: {} };
  const router = new Router({ upstreams: config.upstreams, policy: config.policy, state, clock });
  return router;
}

const up = (id, extra = {}) => ({
  id,
  baseURL: 'http://127.0.0.1:9/v1/',
  apiKey: 'test-key',
  modelMap: { 'model-chat': 'model-chat' },
  ...extra,
});

test('同一优先级内轮询，避免总打同一把 key', () => {
  const router = makeRouter([up('a', { priority: 100 }), up('b', { priority: 100 })]);

  const first = router.select().map((item) => item.id);
  const second = router.select().map((item) => item.id);

  assert.deepEqual(first, ['a', 'b']);
  assert.deepEqual(second, ['b', 'a']);
});

test('429 后进入冷却，冷却期内被跳过，到期后恢复', () => {
  let now = 0;
  const router = makeRouter([up('a', { priority: 100 }), up('b', { priority: 100 })], { clock: () => now });

  router.noteThrottled('a', 0, '429 too many requests');
  assert.equal(router.cooldownRemaining('a'), 30000);
  assert.ok(!router.select().some((item) => item.id === 'a'));

  now = 29999;
  assert.ok(!router.select().some((item) => item.id === 'a'));

  now = 30000;
  assert.ok(router.select().some((item) => item.id === 'a'));
});

test('连续 429 冷却翻倍，成功一次即清零', () => {
  let now = 0;
  const router = makeRouter([up('a', { priority: 100 })], { clock: () => now });

  router.noteThrottled('a', 0, '429');
  router.noteThrottled('a', 0, '429');
  assert.equal(router.cooldownRemaining('a'), 60000);

  router.noteSuccess('a');
  assert.equal(router.cooldownRemaining('a'), 0);
  assert.equal(router.snapshot()[0].strikes, 0);
});

test('Retry-After 覆盖默认冷却（取较大值）', () => {
  const router = makeRouter([up('a', { priority: 100 })], { clock: () => 0 });
  router.noteThrottled('a', 120000, '429');
  assert.equal(router.cooldownRemaining('a'), 120000);
});

test('超出上下文窗口的上游不参与候选', () => {
  const router = makeRouter([
    up('small', { priority: 100, maxInputTokens: 200000 }),
    up('big', { priority: 10, maxInputTokens: 1048576 }),
  ]);

  const ids = router.select({ estimatedTokens: 500000 }).map((item) => item.id);
  assert.deepEqual(ids, ['big']);
});

test('带图片的请求跳过不支持图片的上游', () => {
  const router = makeRouter([
    up('text-only', { priority: 100, supportsImages: false }),
    up('vision', { priority: 10, supportsImages: true }),
  ]);

  const ids = router.select({ hasImages: true }).map((item) => item.id);
  assert.deepEqual(ids, ['vision']);
});

test('优先级分组：高优先级优先，且低优先级作为后备', () => {
  const router = makeRouter([up('primary', { priority: 100 }), up('fallback', { priority: 10 })]);
  assert.deepEqual(router.select().map((item) => item.id), ['primary', 'fallback']);
});

test('select 按 model 过滤：不服务该池的上游不进候选', () => {
  const router = makeRouter([
    up('text-only', { priority: 200, modelMap: { text: 'text-model' } }),
    up('pool-a', { priority: 100 }),
    up('pool-b', { priority: 10 }),
  ]);

  // 优先级再高，不映射该池就被过滤
  assert.deepEqual(router.select({ model: 'model-chat' }).map((i) => i.id), ['pool-a', 'pool-b']);
  assert.deepEqual(router.select({ model: 'text' }).map((i) => i.id), ['text-only']);
  // 不传 model 时维持旧行为（返回全部）
  assert.equal(router.select().length, 3);
});

test('model 过滤后，同优先级轮询只在池内成员间转', () => {
  const router = makeRouter([
    up('text-only', { priority: 100, modelMap: { text: 't' } }),
    up('a', { priority: 100 }),
    up('b', { priority: 100 }),
  ]);

  const first = router.select({ model: 'model-chat' }).map((i) => i.id);
  const second = router.select({ model: 'model-chat' }).map((i) => i.id);
  assert.deepEqual(first, ['a', 'b']);
  assert.deepEqual(second, ['b', 'a']);
});
