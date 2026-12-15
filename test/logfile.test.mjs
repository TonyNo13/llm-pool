import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm, readdir, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { appendRotatingLine } from '../src/logfile.mjs';

test('超过 maxSize 时轮转归档，只保留 keep 份', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'llm-pool-log-'));
  const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  try {
    const path = join(dir, 'requests.jsonl');
    // 每行 8 字节，maxSize=8：第 2~4 次写各触发一次轮转
    appendRotatingLine(path, '{"a":1}', { maxSize: 8, keep: 2 });
    await sleep(3);
    appendRotatingLine(path, '{"a":2}', { maxSize: 8, keep: 2 });
    await sleep(3);
    appendRotatingLine(path, '{"a":3}', { maxSize: 8, keep: 2 });
    await sleep(3);
    appendRotatingLine(path, '{"a":4}', { maxSize: 8, keep: 2 });

    const files = (await readdir(dir)).sort();
    assert.ok(files.includes('requests.jsonl'));
    const archives = files.filter((f) => f !== 'requests.jsonl');
    assert.equal(archives.length, 2, `归档数应为 keep=2，实得 ${JSON.stringify(archives)}`);
    assert.ok(archives.every((f) => /^requests-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(-\d+)?\.jsonl$/.test(f)));
    // 当前文件只剩最后一次写入
    assert.equal(await readFile(join(dir, 'requests.jsonl'), 'utf8'), '{"a":4}\n');
    // 最早那份归档（{"a":1}）因 keep=2 被清理，留下 {"a":2} 和 {"a":3}
    const archivedContents = await Promise.all(archives.map((f) => readFile(join(dir, f), 'utf8')));
    assert.ok(archivedContents.some((c) => c.includes('{"a":2}')));
    assert.ok(archivedContents.some((c) => c.includes('{"a":3}')));
    assert.ok(!archivedContents.some((c) => c.includes('{"a":1}')));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('未超限时不轮转，顺序追加', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'llm-pool-log-'));
  try {
    const path = join(dir, 'requests.jsonl');
    appendRotatingLine(path, '{"a":1}', { maxSize: 1024 });
    appendRotatingLine(path, '{"a":2}', { maxSize: 1024 });
    const files = await readdir(dir);
    assert.deepEqual(files, ['requests.jsonl']);
    assert.equal(await readFile(path, 'utf8'), '{"a":1}\n{"a":2}\n');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
