#!/usr/bin/env node
/**
 * 列出两个池子里所有上游的真实模型、上下文窗口、成功率，用于决定池对外的 contextWindow。
 * 数据来源：config.json（配置）+ state.json（网关运行计数），无需网关在跑。
 */
import { readFileSync, existsSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const here = dirname(fileURLToPath(import.meta.url));
const baseDir = resolve(here, '..');
const cfg = JSON.parse(readFileSync(join(baseDir, 'config.json'), 'utf8'));
const state = existsSync(join(baseDir, 'state.json')) ? JSON.parse(readFileSync(join(baseDir, 'state.json'), 'utf8')) : { upstreams: {} };
const now = Date.now();

for (const model of cfg.models ?? []) {
  const serving = (cfg.upstreams ?? []).filter((u) => (u.modelMap ?? {})[model.id]);
  const windows = serving.map((u) => u.maxInputTokens ?? Infinity);
  console.log(`\n=== 池 ${model.id}（对外现在报 ${model.contextWindow.toLocaleString()}）===`);
  console.log('  可服务上游的最小窗口：' + (Math.min(...windows) === Infinity ? '未配置' : Math.min(...windows).toLocaleString()));
  console.log('  最大窗口：' + (Math.max(...windows) === Infinity ? '未配置' : Math.max(...windows).toLocaleString()));
  console.log('');
  console.log('  模型'.padEnd(28) + '上游'.padEnd(16) + '优先级'.padEnd(7) + '窗口'.padEnd(12) + '成功率'.padEnd(8) + '成功/有效'.padEnd(10) + '429'.padEnd(6) + '状态');
  for (const u of serving.slice().sort((a, b) => b.priority - a.priority)) {
    const s = state.upstreams?.[u.id] ?? {};
    const ok = s.ok ?? 0, th = s.throttled ?? 0, au = s.authFailed ?? 0, se = s.serverErrors ?? 0;
    const denom = ok + th + au + se;
    const rate = denom > 0 ? (ok / denom).toFixed(3) : '—';
    const cd = Math.max(0, (s.cooldownUntil ?? 0) - now);
    const status = u.enabled === false ? '停用' : cd > 0 ? `冷却${Math.ceil(cd / 1000)}s` : (s.lastError ?? '健康');
    console.log(
      `  ${(u.modelMap[model.id] ?? '?').padEnd(28)}${u.id.padEnd(16)}${String(u.priority).padEnd(7)}` +
      `${(u.maxInputTokens ?? Infinity).toString().padEnd(12)}${rate.padEnd(8)}${(ok + '/' + denom).padEnd(10)}${String(th).padEnd(6)}${status}`,
    );
  }
}
