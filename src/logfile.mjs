import { appendFileSync, existsSync, statSync, renameSync, readdirSync, unlinkSync } from 'node:fs';
import { join, dirname } from 'node:path';

const ARCHIVE_PATTERN = /^requests-\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}(-\d+)?\.jsonl$/;

/**
 * 往 jsonl 追加一行；文件超过 maxSize 时轮转：当前文件改名归档
 * （requests-<ISO时间戳>.jsonl，同毫秒冲突时追加序号），只保留最近 keep 份归档。
 * 任何文件操作的失败都吞掉——日志不能反过来把服务拖垮。
 */
export function appendRotatingLine(path, line, { maxSize = 16 * 1024 * 1024, keep = 5 } = {}) {
  try {
    if (existsSync(path) && statSync(path).size >= maxSize) {
      const dir = dirname(path);
      const stamp = new Date().toISOString().replace(/[:.]/g, '-').slice(0, 19);
      let target = join(dir, `requests-${stamp}.jsonl`);
      for (let n = 1; existsSync(target); n += 1) target = join(dir, `requests-${stamp}-${n}.jsonl`);
      renameSync(path, target);
      // 按 mtime 排序（而非文件名：同毫秒轮转的 -N 后缀字典序不对），只留最近 keep 份
      const archives = readdirSync(dir)
        .filter((name) => ARCHIVE_PATTERN.test(name))
        .map((name) => ({ name, mtime: statSync(join(dir, name)).mtimeMs }))
        .sort((x, y) => x.mtime - y.mtime);
      for (const { name } of archives.slice(0, Math.max(0, archives.length - keep))) {
        unlinkSync(join(dir, name));
      }
    }
    appendFileSync(path, `${line}\n`, 'utf8');
  } catch {
    /* 日志失败不影响服务 */
  }
}
