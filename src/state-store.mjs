import { readFileSync, writeFileSync, renameSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

/**
 * state.json 的读写：保存每个上游的冷却时间、连续失败次数和累计计数。
 * 写入是原子的（tmp + rename），并做了 200ms 去抖，避免每次请求都写盘。
 */
export class StateStore {
  constructor(path) {
    this.path = path;
    this.timer = null;
    this.state = this.#load();
  }

  #load() {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8'));
      if (parsed && typeof parsed === 'object' && parsed.upstreams) return parsed;
    } catch {
      /* 文件不存在或损坏时从空状态开始 */
    }
    return { version: 1, updatedAt: 0, upstreams: {}, rr: {} };
  }

  save(immediate = false) {
    this.state.updatedAt = Date.now();
    if (immediate) {
      this.#write();
      return;
    }
    if (this.timer) return;
    this.timer = setTimeout(() => {
      this.timer = null;
      this.#write();
    }, 200);
    if (typeof this.timer.unref === 'function') this.timer.unref();
  }

  #write() {
    try {
      mkdirSync(dirname(this.path), { recursive: true });
      const tmp = `${this.path}.${process.pid}.tmp`;
      writeFileSync(tmp, `${JSON.stringify(this.state, null, 2)}\n`, 'utf8');
      renameSync(tmp, this.path);
    } catch {
      /* 状态落盘失败不能影响转发；下次变更会重试 */
    }
  }

  flush() {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    this.#write();
  }
}
