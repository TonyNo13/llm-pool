// dsh-llm-pool — DSH host half：随 DSH 启动拉起本地 llm-pool 网关，DSH 退出时收掉。
// 约束：apply() 绝不向外抛异常；所有失败只写 ~/.dsh/llm-pool/host.log。

import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, existsSync, mkdirSync, openSync, closeSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import os from 'node:os';
import http from 'node:http';

export const name = 'llm-pool-supervisor';

// 网关代码就在本插件目录的上一级（.../llm-pool/dsh-plugin -> .../llm-pool），
// 这样无论对方把 llm-pool 放在哪个路径、用 link: 还是 file: 安装都能找到。
const DEFAULT_PROJECT_DIR = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const DEFAULT_PORT = 8790;
const MAX_RAPID_EXITS = 5;

function homeRoot() {
  const env = typeof process !== 'undefined' && process.env ? process.env.DSH_HOME : undefined;
  return typeof env === 'string' && env !== '' ? env : join(os.homedir(), '.dsh');
}

/** 找一个能跑 .mjs 的 node：优先 DSH 自带运行时，其次 PATH 里的 node。 */
function resolveNode() {
  const fromEnv = process.env.LLM_POOL_NODE;
  if (typeof fromEnv === 'string' && fromEnv !== '' && existsSync(fromEnv)) return { command: fromEnv, extraEnv: {} };

  const exe = process.platform === 'win32' ? 'node.exe' : 'node';
  const candidates = [
    join(homeRoot(), 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', 'bin', exe),
    join(homeRoot(), 'dsh-runtimes', 'dsh-primary-runtime', 'dependencies', 'node', exe),
  ];
  for (const candidate of candidates) {
    if (existsSync(candidate)) return { command: candidate, extraEnv: {} };
  }

  // Electron 以 ELECTRON_RUN_AS_NODE 方式也能当 node 用。
  return { command: process.execPath, extraEnv: { ELECTRON_RUN_AS_NODE: '1' } };
}

export function apply(ctx) {
  let logPath = '';
  const log = (line) => {
    if (!logPath) return;
    try {
      appendFileSync(logPath, `[${new Date().toISOString()}] ${line}\n`);
    } catch {
      /* 日志失败不影响主流程 */
    }
  };

  try {
    const logDir = join(homeRoot(), 'llm-pool');
    mkdirSync(logDir, { recursive: true });
    logPath = join(logDir, 'host.log');
    const gatewayLog = join(logDir, 'gateway.log');
    const projectDir = process.env.LLM_POOL_DIR || DEFAULT_PROJECT_DIR;
    const port = Number(process.env.LLM_POOL_PORT || DEFAULT_PORT);
    const entry = join(projectDir, 'src', 'server.mjs');

    log(`apply: project=${projectDir} port=${port}`);

    if (!existsSync(entry)) {
      log(`gateway entry missing: ${entry}`);
      return;
    }

    let child = null;
    let stopped = false;
    let restartTimer = null;
    let rapidExits = 0;
    let startedAt = 0;

    const healthy = () =>
      new Promise((resolve) => {
        const request = http.get({ host: '127.0.0.1', port, path: '/healthz', timeout: 800 }, (response) => {
          response.resume();
          resolve(response.statusCode === 200);
        });
        request.on('timeout', () => {
          request.destroy();
          resolve(false);
        });
        request.on('error', () => resolve(false));
      });

    const start = async () => {
      if (stopped || child) return;
      if (await healthy()) {
        log('gateway already running on port ' + port + '；本次不重复启动');
        return;
      }
      const { command, extraEnv } = resolveNode();
      let out;
      try {
        out = openSync(gatewayLog, 'a');
      } catch {
        out = 'ignore';
      }
      log(`spawn ${command} ${entry}`);
      startedAt = Date.now();
      child = spawn(command, [entry], {
        cwd: projectDir,
        windowsHide: true,
        env: { ...process.env, ...extraEnv },
        stdio: ['ignore', out, out],
      });
      if (typeof out === 'number') closeSync(out);

      child.on('error', (error) => {
        log('spawn error: ' + (error && error.message ? error.message : String(error)));
        child = null;
      });

      child.on('exit', (code, signal) => {
        child = null;
        if (stopped) return;
        const lived = Date.now() - startedAt;
        rapidExits = lived < 10000 ? rapidExits + 1 : 0;
        log(`gateway exited code=${code} signal=${signal} lived=${lived}ms rapid=${rapidExits}`);
        if (rapidExits >= MAX_RAPID_EXITS) {
          log('连续快速退出，放弃自动重启；修好配置后重启 DSH 即可');
          return;
        }
        const delay = Math.min(30000, 2000 * Math.max(1, rapidExits));
        restartTimer = setTimeout(() => {
          void start().catch((error) => log('restart failed: ' + error.message));
        }, delay);
      });
    };

    const stopChild = (reason) => {
      if (!child) return;
      const pid = child.pid;
      child = null;
      try {
        if (process.platform === 'win32') {
          spawnSync('taskkill', ['/PID', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
        } else {
          process.kill(pid, 'SIGTERM');
        }
        log(`gateway stopped (${reason}) pid=${pid}`);
      } catch (error) {
        log('gateway kill failed: ' + error.message);
      }
    };

    const dispose = () => {
      stopped = true;
      process.removeListener('exit', onExit);
      if (restartTimer) {
        clearTimeout(restartTimer);
        restartTimer = null;
      }
      stopChild('dispose');
    };

    // 进程被硬杀时 effect 可能来不及跑，兜一层。
    const onExit = () => {
      stopChild('exit');
    };

    if (typeof ctx?.effect === 'function') {
      ctx.effect(() => {
        void start().catch((error) => log('start failed: ' + error.message));
        return dispose;
      }, 'llm-pool: supervisor');
    } else {
      void start().catch((error) => log('start failed: ' + error.message));
    }

    process.once('exit', onExit);
  } catch (error) {
    log('apply failed: ' + (error && error.stack ? error.stack : String(error)));
  }
}
