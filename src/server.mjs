import http from 'node:http';
import { mkdirSync } from 'node:fs';
import { join, dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { once } from 'node:events';
import { timingSafeEqual, randomUUID } from 'node:crypto';

import { Router } from './router.mjs';
import { StateStore } from './state-store.mjs';
import { callUpstream } from './upstream.mjs';
import { estimateTokens } from './estimate.mjs';
import { loadConfig } from './config.mjs';
import { createConsoleHandler } from './console.mjs';
import { appendRotatingLine } from './logfile.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const errorBody = (message, type = 'invalid_request_error', code = null) => ({
  error: { message, type, code },
});

function writeJson(res, status, body, extraHeaders = {}) {
  if (res.headersSent) {
    res.end();
    return;
  }
  const text = JSON.stringify(body);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
    ...extraHeaders,
  });
  res.end(text);
}

function safeEqual(a, b) {
  const left = Buffer.from(String(a));
  const right = Buffer.from(String(b));
  return left.length === right.length && timingSafeEqual(left, right);
}

function readBody(req, limit) {
  return new Promise((resolvePromise, rejectPromise) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        const error = new Error(`请求体超过上限 ${limit} 字节`);
        error.status = 413;
        rejectPromise(error);
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolvePromise(Buffer.concat(chunks).toString('utf8')));
    req.on('error', rejectPromise);
  });
}

/**
 * 创建网关实例。config 是 buildConfig() 归一化后的对象。
 */
export function createGateway({ config, configPath, secretsPath, baseDir, clock = () => Date.now(), log = () => {} }) {
  let current = config;
  let token = current.auth.token;

  const store = new StateStore(join(baseDir, 'state.json'));
  const router = new Router({
    upstreams: current.upstreams,
    policy: current.policy,
    state: store.state,
    clock,
    onChange: () => store.save(),
  });

  const logDir = join(baseDir, 'logs');
  mkdirSync(logDir, { recursive: true });
  const requestLogPath = join(logDir, 'requests.jsonl');
  const counters = { startedAt: clock(), requests: 0, switched: 0, exhausted: 0, streamErrors: 0 };

  // 管理控制台：只有绑定了 config/secrets 文件路径的实例（即正式运行的网关）才能修改配置；
  // 单测里直接传 config 对象的实例不挂控制台，保持向后兼容。
  const consoleHandler =
    configPath && secretsPath
      ? createConsoleHandler({
          configPath,
          secretsPath,
          logsPath: requestLogPath,
          getToken: () => token,
          reload,
          snapshot: () => router.snapshot(),
          counters,
          log,
        })
      : null;

  const server = http.createServer((req, res) => {
    handle(req, res).catch((error) => {
      log(`[error] 未处理异常：${error?.stack || error?.message || error}`);
      if (!res.headersSent) writeJson(res, 500, errorBody('网关内部错误', 'internal_error', 500));
      else res.destroy();
    });
  });

  async function handle(req, res) {
    const pathname = new URL(req.url ?? '/', 'http://localhost').pathname;

    if (pathname === '/healthz' && req.method === 'GET') {
      return writeJson(res, 200, {
        ok: true,
        uptimeMs: clock() - counters.startedAt,
        upstreams: router.snapshot(),
      });
    }

    // 内建管理控制台：页面免鉴权，/console/api/* 自行鉴权。
    if (pathname === '/console' || pathname.startsWith('/console/')) {
      if (consoleHandler && consoleHandler(req, res, pathname)) return;
    }

    // 模型列表免鉴权：Claude Code 等客户端的网关模型发现请求可能不带 token，
    // 这里只暴露模型 id 和 context_window（无密钥），且网关只监听 127.0.0.1。
    if (pathname === '/v1/models' && req.method === 'GET') {
      const created = Math.floor(counters.startedAt / 1000);
      return writeJson(res, 200, {
        object: 'list',
        data: current.models.map((model) => ({
          id: model.id,
          object: 'model',
          created,
          owned_by: 'llm-pool',
          context_window: model.contextWindow,
        })),
      });
    }

    if (!authorized(req)) {
      return writeJson(res, 401, errorBody('未授权：Authorization 与本网关 token 不一致', 'authentication_error', 401));
    }

    if (pathname === '/stats' && req.method === 'GET') {
      return writeJson(res, 200, statsPayload());
    }

    if (pathname === '/admin/reload' && req.method === 'POST') {
      try {
        const result = reload();
        return writeJson(res, 200, result);
      } catch (error) {
        return writeJson(res, 400, errorBody(error.message, 'config_error', 400));
      }
    }

    if (pathname === '/v1/chat/completions' && req.method === 'POST') {
      return handleCompletion(req, res, 'chat');
    }

    // Anthropic 兼容入口：Claude Code 等客户端用 /v1/messages。
    // 直通转发到上游的 Anthropic 端点（只改写 model），tool_use/thinking/SSE 全保真，不做协议翻译。
    if (pathname === '/v1/messages' && req.method === 'POST') {
      return handleCompletion(req, res, 'anthropic');
    }

    return writeJson(res, 404, errorBody(`未知路由：${pathname}`, 'not_found', 404));
  }

  function authorized(req) {
    if (!token) return true;
    const header = req.headers.authorization ?? '';
    const provided = header.startsWith('Bearer ') ? header.slice(7) : header;
    return safeEqual(provided, token);
  }

  function statsPayload() {
    return {
      gateway: {
        uptimeMs: clock() - counters.startedAt,
        requests: counters.requests,
        switched: counters.switched,
        exhausted: counters.exhausted,
        streamErrors: counters.streamErrors,
        modelIds: current.models.map((model) => model.id),
      },
      upstreams: router.snapshot(),
    };
  }

  async function handleCompletion(req, res, mode = 'chat') {
    let raw;
    try {
      raw = await readBody(req, current.server.maxBodyBytes);
    } catch (error) {
      return writeJson(res, error.status || 400, errorBody(error.message));
    }

    let payload;
    try {
      payload = JSON.parse(raw);
    } catch {
      return writeJson(res, 400, errorBody('请求体不是合法 JSON'));
    }
    if (!Array.isArray(payload?.messages)) {
      return writeJson(res, 400, errorBody('缺少 messages 数组'));
    }

    const model = typeof payload.model === 'string' && payload.model ? payload.model : current.models[0]?.id;
    if (!current.models.some((entry) => entry.id === model)) {
      return writeJson(res, 404, errorBody(`未知模型：${model}`, 'invalid_request_error', 404));
    }

    const startedAt = clock();
    const { tokens: estimatedTokens, hasImages } = estimateTokens(payload, current.policy.estimate);
    const stream = payload.stream === true;
    const requestTitle = summarizeRequest(payload);
    const attempts = [];
    const id = randomUUID();
    res.setHeader('x-llm-pool-request-id', id);
    // 每个请求恰好写一条日志：先到先得，后面所有路径都经此守卫
    let logged = false;
    const logReq = (entry) => {
      if (logged) return;
      logged = true;
      logRequest(entry, { id, startedAt: new Date(startedAt).toISOString(), title: requestTitle });
    };
    const abortedEntry = () => ({
      ts: new Date(clock()).toISOString(),
      model,
      stream,
      estimatedTokens,
      attempts,
      outcome: 'aborted',
      ms: clock() - startedAt,
    });
    const abortController = new AbortController();
    const onClose = () => {
      if (!res.writableEnded) abortController.abort();
    };
    res.on('close', onClose);

    try {
      let candidates = router.select({ model, estimatedTokens, hasImages });
      if (candidates.length === 0) {
        const wait = router.earliestCooldownMs();
        if (wait > 0 && wait <= current.policy.waitForCooldownMs) {
          await sleep(wait + 50);
          candidates = router.select({ model, estimatedTokens, hasImages });
        }
      }

      if (abortController.signal.aborted) {
        logReq(abortedEntry());
        return;
      }

      if (candidates.length === 0) {
        counters.exhausted += 1;
        const retryAfterMs = router.earliestCooldownMs();
        logReq({
          ts: new Date(clock()).toISOString(),
          model,
          stream,
          estimatedTokens,
          attempts,
          outcome: 'pool_exhausted',
          ms: clock() - startedAt,
          unavailable: router.snapshot().filter((entry) => !entry.healthy).map((entry) => `${entry.id}(${Math.ceil(entry.cooldownMs / 1000)}s)`),
        });
        return writeJson(
          res,
          503,
          errorBody(`所有上游都不可用或超上下文：${describeUnavailable()}`, 'pool_exhausted', 503),
          retryAfterMs > 0 ? { 'retry-after': String(Math.ceil(retryAfterMs / 1000)) } : {},
        );
      }

      const maxAttempts = Math.max(1, Number(current.policy.maxAttemptsPerUpstream) || 1);

      for (const upstream of candidates) {
        const upstreamModel = upstream.modelMap?.[model];
        if (!upstreamModel) continue; // select() 已按池过滤，纯属兜底

        for (let attempt = 1; attempt <= maxAttempts; attempt += 1) {
          await router.reserve(upstream.id);
          if (abortController.signal.aborted) {
            logReq(abortedEntry());
            return;
          }

          const attemptStarted = clock();
          const result = await callUpstream(
            upstream,
            { ...payload, model: upstreamModel },
            { policy: current.policy, signal: abortController.signal, url: mode === 'anthropic' ? upstream.messagesURL : upstream.chatCompletionsURL },
          );
          const ms = clock() - attemptStarted;

          if (result.kind === 'ok') {
            if (stream) {
              const streamingAttempt = { upstream: upstream.id, model: upstreamModel, attempt, status: result.status, ms, outcome: 'ok', ttfb: null };
              attempts.push(streamingAttempt);
              router.noteSuccess(upstream.id);
              counters.requests += 1;
              if (attempts.length > 1) counters.switched += 1;
              res.setHeader('x-llm-pool-upstream', upstream.id);
              res.setHeader('x-llm-pool-attempts', String(attempts.length));
              res.writeHead(200, {
                'content-type': 'text/event-stream; charset=utf-8',
                'cache-control': 'no-cache',
                connection: 'keep-alive',
                'x-accel-buffering': 'no',
              });
              const headersAt = clock();
              const streamStats = { bytes: 0, chunks: 0, lastChunkAt: Date.now() };
              const annotateAttempt = () => {
                streamingAttempt.bytes = streamStats.bytes;
                streamingAttempt.chunks = streamStats.chunks;
              };
              try {
                await pipeToClient(
                  result.response.body,
                  res,
                  current.policy.streamIdleTimeoutMs,
                  // 首字延迟：响应头后到第一个 chunk 的时间，用于定位"上游还在思考客户端就等不及了"
                  () => { if (streamingAttempt.ttfb == null) streamingAttempt.ttfb = clock() - headersAt; },
                  streamStats,
                );
                res.end();
                annotateAttempt();
              } catch (error) {
                res.destroy();
                // 断连瞬间距上一个 chunk 多久：小 = 还在猛流被 deadline 掐，大 = 上游卡壳被间隔超时掐
                annotateAttempt();
                streamingAttempt.idleMs = Date.now() - streamStats.lastChunkAt;
                if (abortController.signal.aborted) {
                  if (streamStats.doneSeen) {
                    // 客户端收到 [DONE] 后正常关闭，只是抢在 res.end() 前面：交付已完整，记 ok
                    logReq({
                      ts: new Date(clock()).toISOString(),
                      model,
                      stream: true,
                      estimatedTokens,
                      attempts,
                      outcome: 'ok',
                      upstream: upstream.id,
                      ms: clock() - startedAt,
                    });
                  } else {
                    // 客户端先断开（DSH 取消/重试）：上游没问题，不算流中断
                    logReq({
                      ts: new Date(clock()).toISOString(),
                      model,
                      stream: true,
                      estimatedTokens,
                      attempts,
                      outcome: 'aborted',
                      upstream: upstream.id,
                      error: error.message,
                      ms: clock() - startedAt,
                    });
                  }
                } else {
                  counters.streamErrors += 1;
                  log(`[stream] ${upstream.id} 中断：${error.message}`);
                  logReq({
                    ts: new Date(clock()).toISOString(),
                    model,
                    stream: true,
                    estimatedTokens,
                    attempts,
                    outcome: 'stream_error',
                    upstream: upstream.id,
                    error: error.message,
                    ms: clock() - startedAt,
                  });
                }
                return;
              }
              logReq({
                ts: new Date(clock()).toISOString(),
                model,
                stream: true,
                estimatedTokens,
                attempts,
                outcome: 'ok',
                upstream: upstream.id,
                ms: clock() - startedAt,
              });
              return;
            }

            let text;
            try {
              text = await result.response.text();
            } catch (error) {
              router.noteServer(upstream.id, `读取响应失败：${error.message}`);
              attempts.push({ upstream: upstream.id, model: upstreamModel, attempt, status: 200, ms, outcome: 'body_error', error: error.message });
              continue;
            }

            attempts.push({ upstream: upstream.id, model: upstreamModel, attempt, status: result.status, ms, outcome: 'ok' });
            router.noteSuccess(upstream.id);
            counters.requests += 1;
            if (attempts.length > 1) counters.switched += 1;
            res.setHeader('x-llm-pool-upstream', upstream.id);
            res.setHeader('x-llm-pool-attempts', String(attempts.length));
            res.writeHead(result.status, {
              'content-type': result.headers.get('content-type') ?? 'application/json; charset=utf-8',
            });
            res.end(text);
            logReq({
              ts: new Date(clock()).toISOString(),
              model,
              stream: false,
              estimatedTokens,
              attempts,
              outcome: 'ok',
              upstream: upstream.id,
              ms: clock() - startedAt,
            });
            return;
          }

          attempts.push({
            upstream: upstream.id,
            model: upstreamModel,
            attempt,
            status: result.status,
            ms,
            outcome: result.kind,
            error: result.message,
          });

          if (result.kind === 'client') {
            counters.requests += 1;
            logReq({
              ts: new Date(clock()).toISOString(),
              model,
              stream,
              estimatedTokens,
              attempts,
              outcome: 'client_error',
              ms: clock() - startedAt,
            });
            return writeJson(res, result.status, errorBody(result.message, 'upstream_rejected_request', result.status));
          }
          if (result.kind === 'throttled') {
            router.noteThrottled(upstream.id, result.retryAfterMs, result.message);
            break;
          }
          if (result.kind === 'auth') {
            router.noteAuth(upstream.id, result.message);
            break;
          }

          router.noteServer(upstream.id, result.message);
          if (attempt < maxAttempts) await sleep(retryDelay(current.policy));
        }
      }

      counters.exhausted += 1;
      const retryAfterMs = router.earliestCooldownMs();
      logReq({
        ts: new Date(clock()).toISOString(),
        model,
        stream,
        estimatedTokens,
        attempts,
        outcome: 'pool_exhausted',
        ms: clock() - startedAt,
      });
      return writeJson(
        res,
        503,
        errorBody(`所有上游都失败了：${describeAttempts(attempts)}`, 'pool_exhausted', 503),
        retryAfterMs > 0 ? { 'retry-after': String(Math.max(1, Math.ceil(retryAfterMs / 1000))) } : {},
      );
    } finally {
      res.off('close', onClose);
    }
  }

  function describeUnavailable() {
    const parts = router.snapshot().map((entry) => {
      const reasons = [];
      if (!entry.healthy) reasons.push(`冷却 ${Math.ceil(entry.cooldownMs / 1000)}s`);
      if (reasons.length === 0) reasons.push('上下文不足/不支持图片');
      return `${entry.id}（${reasons.join('，')}）`;
    });
    return parts.join('；');
  }

  function describeAttempts(attempts) {
    return attempts
      .filter((entry) => entry.outcome && entry.outcome !== 'skipped')
      .map((entry) => `${entry.upstream}: ${entry.outcome}${entry.status ? ` ${entry.status}` : ''}`)
      .join('；');
  }

  function logRequest(entry, meta) {
    const line = { ...meta, ...entry };
    appendRotatingLine(requestLogPath, JSON.stringify(line));
    const switched = entry.attempts?.length > 1 ? ' [切换]' : '';
    log(
      `[${line.ts?.slice(11, 19) ?? '?'}] ${entry.model}${entry.stream ? ' (stream)' : ''} → ${entry.upstream ?? '无'} ${entry.outcome} ${entry.ms}ms${switched}`,
    );
  }

  function reload() {
    if (!configPath || !secretsPath) throw new Error('本实例没有绑定配置文件，无法热重载');
    const { config: next, warnings } = loadConfig(configPath, secretsPath);
    if (next.listen.port !== current.listen.port || next.listen.host !== current.listen.host) {
      warnings.push('listen 变更需要重启进程才生效（已忽略）');
      next.listen = current.listen;
    }
    current = next;
    token = next.auth.token;
    router.policy = next.policy;
    router.setUpstreams(next.upstreams);
    return { ok: true, warnings, upstreams: router.snapshot() };
  }

  return {
    server,
    router,
    store,
    counters,
    reload,
    get config() {
      return current;
    },
  };
}

/**
 * 从请求里取一个"主题"做日志展示：最后一条 user 消息的文本前 40 字。
 * OpenAI 兼容接口没有会话标题字段，这是最接近"这次问了什么"的代理值。
 */
function summarizeRequest(payload) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (!message || message.role !== 'user') continue;
    const content = message.content;
    let text = '';
    if (typeof content === 'string') text = content;
    else if (Array.isArray(content)) {
      text = content
        .filter((part) => part && (part.type === 'text' || part.type === 'input_text') && typeof part.text === 'string')
        .map((part) => part.text)
        .join(' ');
    }
    text = text.trim().replace(/\s+/g, ' ');
    return text ? text.slice(0, 40) : '';
  }
  return '';
}

function retryDelay(policy) {
  const base = Number(policy.retryDelayMs) || 500;
  return base + Math.floor(Math.random() * base * 0.4);
}

async function pipeToClient(body, res, idleTimeoutMs, onFirst = () => {}, stats = null) {
  if (!body) throw new Error('上游响应没有 body');
  const reader = body.getReader();
  let idleTimer = null;
  const armIdle = () => {
    if (idleTimer) clearTimeout(idleTimer);
    idleTimer = setTimeout(() => {
      reader.cancel(new Error('流式响应空闲超时')).catch(() => {});
    }, idleTimeoutMs);
  };
  armIdle();
  let seenFirst = false;
  let tail = '';
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!seenFirst) { seenFirst = true; onFirst(); }
      if (stats) {
        stats.chunks += 1;
        stats.bytes += value.byteLength;
        stats.lastChunkAt = Date.now();
        // SSE 终止符可能跨 chunk，用滑动尾缓冲判定；客户端在 [DONE] 之后断开算正常完成
        // 注意 read() 返回的是 Uint8Array，toString('utf8') 不解码，必须走 Buffer.from
        tail = (tail + Buffer.from(value).toString('utf8')).slice(-64);
        if (!stats.doneSeen && tail.includes('[DONE]')) stats.doneSeen = true;
      }
      armIdle();
      if (!res.write(value)) {
        await once(res, 'drain');
      }
    }
  } finally {
    if (idleTimer) clearTimeout(idleTimer);
    reader.cancel().catch(() => {});
  }
}

const isMain = process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href;

if (isMain) {
  const here = dirname(fileURLToPath(import.meta.url));
  const baseDir = resolve(here, '..');
  const configPath = join(baseDir, 'config.json');
  const secretsPath = join(baseDir, 'secrets.json');

  let loaded;
  try {
    loaded = loadConfig(configPath, secretsPath);
  } catch (error) {
    console.error(`配置错误：${error.message}`);
    process.exit(1);
  }

  for (const warning of loaded.warnings) console.warn(`注意：${warning}`);

  const gateway = createGateway({
    config: loaded.config,
    configPath,
    secretsPath,
    baseDir,
    log: (line) => console.log(line),
  });

  const { host, port } = loaded.config.listen;
  gateway.server.on('error', (error) => {
    console.error(`监听 ${host}:${port} 失败：${error.message}`);
    process.exit(1);
  });
  gateway.server.listen(port, host, () => {
    console.log(`llm-pool 已启动  http://${host}:${port}/v1`);
    console.log(`模型      ${loaded.config.models.map((model) => model.id).join(', ')}`);
    console.log(
      `上游      ${loaded.config.upstreams.map((upstream) => `${upstream.id}(优先级 ${upstream.priority})`).join(' → ')}`,
    );
    if (!loaded.config.auth.token) {
      console.log('提示      未设置 auth.token，本地端口无鉴权（仅建议 127.0.0.1 使用）');
    }
    console.log(`日志      ${join(baseDir, 'logs', 'requests.jsonl')}`);
  });

  const shutdown = () => {
    gateway.store.flush();
    gateway.server.close(() => process.exit(0));
    setTimeout(() => process.exit(0), 1500).unref();
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
