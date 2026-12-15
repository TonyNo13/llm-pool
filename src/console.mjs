/**
 * console.mjs — llm-pool 内建 Web 管理控制台（后端部分）
 *
 * 暴露这些 HTTP 端点（都挂在 8790 网关同一进程、同一端口上）：
 *   GET  /console                            管理控制台页面（src/console.html 静态文件，免鉴权）
 *   GET  /console/api/state                  当前配置（key 掩码化）+ 实时健康/统计（需鉴权）
 *   POST /console/api/config                 保存配置：写回 config.json + secrets.json，并热重载（需鉴权）
 *   GET  /console/api/logs?limit=N           读调用日志 jsonl 尾部（需鉴权）
 *   POST /console/api/upstream/fetch-models  对填写的上游 GET /models 拉模型列表（需鉴权）
 *   POST /console/api/upstream/test          对填写的上游测连通（有模型则微型生成）（需鉴权）
 *
 * 安全约束（重要）：
 *   - config.json 永远只存 ${REF} 引用，通过控制台粘贴的明文 key 一律落到
 *     secrets.json（被 git 忽略），避免明文密钥进入被追踪的配置文件。
 *   - 控制台只能改 models / upstreams 两部分；listen、policy、auth、server
 *     不在页面可编辑范围，仍需手动编辑 config.json。
 *   - 写入前用 buildConfig 做完整校验（id 重复、baseURL 格式、引用是否设置等），
 *     校验不过返回 400，不落盘。
 */
import { readFileSync, writeFileSync, existsSync, openSync, readSync, statSync, closeSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { timingSafeEqual } from 'node:crypto';

import { buildConfig, readJsonFile } from './config.mjs';

const REF = /^\$\{([A-Za-z0-9_]+)\}$/;
const MASK_PREFIX = '••••';
const here = dirname(fileURLToPath(import.meta.url));
const pagePath = join(here, 'console.html');

/**
 * upstream 在 config.json 里的合法字段（与 src/config.mjs 的 normalizeUpstream 对齐）。
 * 前端 state 里的 keySet/keyMask/keyIsPlain 是运行时展示字段，保存时按此白名单剥掉。
 */
const UPSTREAM_CONFIG_FIELDS = [
  'id',
  'displayName',
  'priority',
  'enabled',
  'baseURL',
  'apiKey',
  'modelMap',
  'maxInputTokens',
  'supportsImages',
  'minGapMs',
  'headers',
  'messagesPath',
];

function maskKey(secret) {
  if (!secret) return null;
  const value = String(secret);
  if (value.length <= 6) return MASK_PREFIX;
  return MASK_PREFIX + value.slice(-4);
}

/**
 * 为一段明文 key 生成一个不与现有 secrets 冲突的引用名。
 * id 形如 "a-chat" → "KEY_A_CHAT"。
 */
function refNameFor(id, taken) {
  const base = 'KEY_' + String(id || '')
    .toUpperCase()
    .replace(/[^A-Z0-9]+/g, '_')
    .replace(/^_+|_+$/g, '');
  let name = base || 'KEY';
  let suffix = 2;
  while (Object.prototype.hasOwnProperty.call(taken, name)) {
    name = `${base}_${suffix++}`;
  }
  return name;
}

/**
 * 把原始 config.json + secrets.json 序列化成给前端的安全视图。
 * - apiKey 保持 ${REF} 原样（前端要原样回显到编辑框）。
 * - 历史上直接写死在 config.json 里的明文 key → 只给掩码 + 标记，不回传原文。
 * - 附 keyMask / keySet，让前端知道这把 key 是否真的可用。
 */
export function serializeForConsole(rawConfig, secrets) {
  const models = (rawConfig?.models ?? []).map((model) => ({
    id: model?.id ?? '',
    name: typeof model?.name === 'string' ? model.name : model?.id ?? '',
    contextWindow: Number.isFinite(Number(model?.contextWindow)) ? Number(model.contextWindow) : 1048576,
    image: model?.image !== false,
  }));

  const upstreams = (rawConfig?.upstreams ?? []).map((entry) => {
    const raw = String(entry?.apiKey ?? '');
    const ref = REF.exec(raw)?.[1];
    if (ref) {
      return {
        ...entry,
        apiKey: raw,
        keySet: Boolean(secrets?.[ref]),
        keyMask: maskKey(secrets?.[ref]),
      };
    }
    // config.json 里 historic 的明文：回传掩码占位（非有效引用），保存时靠掩码识别"未改动"。
    return {
      ...entry,
      apiKey: MASK_PREFIX + (raw ? raw.slice(-4) : ''),
      keySet: Boolean(raw),
      keyMask: maskKey(raw),
      keyIsPlain: true,
    };
  });

  return { models, upstreams };
}

/**
 * 把前端的编辑结果合并回原始 config。
 *
 * apiKey 回传值的四种语义：
 *   "${REF}"    → 引用，原样保留；引用未在 secrets 设置时报错
 *   "••••xxxx"  → 掩码占位 = 用户没改，沿用旧 config 的原值
 *   其他非空     → 明文 key，生成新引用写入 secretDelta
 *   ""          → 报错（不允许空 key）
 *
 * 返回 { config, secretDelta, errors }。errors 非空时 config 不可用。
 */
export function applyConsoleEdits(rawConfig, secrets, draft) {
  const errors = [];
  const secretDelta = {};
  const oldUpstreams = new Map((rawConfig?.upstreams ?? []).map((upstream) => [upstream.id, upstream]));

  // 前端展示字段（keySet/keyMask/keyIsPlain）不能落盘：前端的 state 条目会原样回传，
  // 保存时显式按白名单提取，防止运行时信息污染 config.json。
  const keep = (entry) => {
    const out = {};
    for (const field of UPSTREAM_CONFIG_FIELDS) {
      if (entry?.[field] !== undefined) out[field] = entry[field];
    }
    return out;
  };

  const upstreams = (draft?.upstreams ?? []).map((entry) => {
    const next = keep(entry);
    const incoming = String(entry?.apiKey ?? '').trim();

    if (REF.test(incoming)) {
      const name = REF.exec(incoming)[1];
      if (!secrets?.[name] && !secretDelta[name]) {
        errors.push(`上游 ${next.id}：引用 $${name} 未在 secrets.json 中设置`);
      }
      next.apiKey = incoming;
    } else if (incoming.startsWith(MASK_PREFIX)) {
      // 掩码 = 未改动，保留旧值（可能是 ${REF}，也可能是 historic 明文）
      const old = oldUpstreams.get(next.id);
      const oldKey = old?.apiKey ?? '';
      if (!oldKey) errors.push(`上游 ${next.id}：缺少旧的 apiKey，请重新填写`);
      next.apiKey = oldKey;
    } else if (incoming) {
      const name = refNameFor(next.id, { ...(secrets ?? {}), ...secretDelta });
      secretDelta[name] = incoming;
      next.apiKey = `\${${name}}`;
    } else {
      errors.push(`上游 ${next.id}：apiKey 不能为空`);
    }

    return next;
  });

  const models = (draft?.models ?? []).map((model) => ({
    id: model?.id,
    name: model?.name,
    contextWindow: model?.contextWindow,
    image: model?.image,
  }));

  const config = { ...rawConfig, models, upstreams };
  return { config, secretDelta, errors };
}

function writeJsonPretty(path, payload) {
  writeFileSync(path, `${JSON.stringify(payload, null, 2)}\n`, 'utf8');
}

/**
 * 创建控制台请求处理器。返回 (req, res, pathname) => boolean；
 * server.mjs 在 /console* 前缀下调用，返回 true 表示已处理。
 *
 * 依赖注入而非全局：方便单测注入临时 config/secrets 路径与替身 reload。
 */
export function createConsoleHandler({
  configPath,
  secretsPath,
  logsPath,
  getToken,
  reload,
  snapshot,
  counters,
  log = () => {},
}) {
  let page = null;
  try {
    page = readFileSync(pagePath, 'utf8');
  } catch {
    log('[console] console.html 读取失败，控制台不可用');
  }

  function authorized(req) {
    const token = getToken();
    if (!token) return true; // 网关未设口令时（仅建议 127.0.0.1）放行
    const header = req.headers.authorization ?? '';
    const provided = header.startsWith('Bearer ') ? header.slice(7) : header;
    const left = Buffer.from(String(provided));
    const right = Buffer.from(String(token));
    return left.length === right.length && timingSafeEqual(left, right);
  }

  function readRaw() {
    const raw = readJsonFile(configPath, 'config.json');
    const secrets = existsSync(secretsPath) ? readJsonFile(secretsPath, 'secrets.json') : {};
    return { raw, secrets };
  }

  async function readBodyJson(req, limit = 1048576) {
    const chunks = [];
    let size = 0;
    for await (const chunk of req) {
      size += chunk.length;
      if (size > limit) throw Object.assign(new Error('请求体过大'), { status: 413 });
      chunks.push(chunk);
    }
    const text = Buffer.concat(chunks).toString('utf8');
    if (!text) return {};
    return JSON.parse(text);
  }

  function writeJson(res, status, payload, extraHeaders = {}) {
    if (res.headersSent) {
      res.end();
      return;
    }
    const text = JSON.stringify(payload);
    res.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
      ...extraHeaders,
    });
    res.end(text);
  }

  async function handleState(res) {
    const { raw, secrets } = readRaw();
    const runtime = {
      gateway: {
        uptimeMs: Date.now() - (counters?.startedAt ?? Date.now()),
        requests: counters?.requests ?? 0,
        switched: counters?.switched ?? 0,
        exhausted: counters?.exhausted ?? 0,
        streamErrors: counters?.streamErrors ?? 0,
      },
      upstreams: snapshot ? snapshot() : [],
    };
    writeJson(res, 200, { ...serializeForConsole(raw, secrets), runtime });
  }

  async function handleSave(req, res) {
    let draft;
    try {
      draft = await readBodyJson(req);
    } catch (error) {
      return writeJson(res, 400, { error: { message: `请求体无法解析：${error.message}`, type: 'invalid_request_error' } });
    }
    if (!draft || !Array.isArray(draft.upstreams) || !Array.isArray(draft.models)) {
      return writeJson(res, 400, { error: { message: '请求体需要 models 与 upstreams 两个数组', type: 'invalid_request_error' } });
    }

    const { raw, secrets } = readRaw();
    const { config: candidate, secretDelta, errors } = applyConsoleEdits(raw, secrets, draft);
    if (errors.length) {
      return writeJson(res, 400, { error: { message: errors.join('；'), type: 'config_error' } });
    }

    const mergedSecrets = { ...secrets, ...secretDelta };
    try {
      buildConfig(candidate, mergedSecrets); // 完整校验，不抛错才落盘
    } catch (error) {
      return writeJson(res, 400, { error: { message: `校验失败：${error.message}`, type: 'config_error' } });
    }

    try {
      if (Object.keys(secretDelta).length) {
        writeJsonPretty(secretsPath, mergedSecrets);
      }
      writeJsonPretty(configPath, candidate);
    } catch (error) {
      log(`[console] 写配置失败：${error.message}`);
      return writeJson(res, 500, { error: { message: `写文件失败：${error.message}`, type: 'internal_error' } });
    }

    let warnings = [];
    try {
      warnings = reload()?.warnings ?? [];
    } catch (error) {
      log(`[console] 热重载失败：${error.message}`);
      return writeJson(res, 500, { error: { message: `已写入文件，但热重载失败：${error.message}`, type: 'internal_error' } });
    }

    const fresh = readRaw();
    const state = { ...serializeForConsole(fresh.raw, fresh.secrets) };
    writeJson(res, 200, { ok: true, warnings, state });
  }

  /**
   * 读 jsonl 尾部：文件大于 maxBytes 时只取末段（头部破行丢弃），倒序返回 limit 条。
   */
  function readRecentLogs(limit = 200, maxBytes = 1048576) {
    if (!logsPath || !existsSync(logsPath)) return [];
    let fd;
    try {
      const size = statSync(logsPath).size;
      if (size === 0) return [];
      const start = Math.max(0, size - maxBytes);
      fd = openSync(logsPath, 'r');
      const length = size - start;
      const buffer = Buffer.alloc(length);
      readSync(fd, buffer, 0, length, start);
      const lines = buffer.toString('utf8').split('\n').filter((line) => line.trim());
      if (start > 0 && lines.length > 1) lines.shift(); // 头部可能截了半行
      const records = [];
      for (const line of lines.reverse().slice(0, limit)) {
        try {
          const record = JSON.parse(line);
          // 只留真正的请求记录：历史上有把 stdout 字符串误写进来的坏行
          if (record && typeof record === 'object' && record.ts && record.model) records.push(record);
        } catch { /* 跳过坏行 */ }
      }
      return records;
    } catch (error) {
      log(`[console] 读日志失败：${error.message}`);
      return [];
    } finally {
      if (fd !== undefined) { try { closeSync(fd); } catch { /* 忽略 */ } }
    }
  }

  async function handleLogs(req, res) {
    const match = /[?&]limit=(\d+)/.exec(req.url ?? '');
    const limit = Math.min(1000, Math.max(1, Number(match?.[1] ?? 200)));
    writeJson(res, 200, { limit, logs: readRecentLogs(limit) });
  }

  /** baseURL 归一化（与 config.mjs 的拼法一致）：trim + 去尾斜杠 */
  function resolveBaseURL(raw) {
    const baseURL = String(raw ?? '').trim();
    if (!/^https?:\/\//i.test(baseURL)) throw new Error('baseURL 必须是 http(s) 地址');
    return baseURL.replace(/\/+$/, '');
  }

  /**
   * 解析"拉取模型 / 测试连通"要用的 key：
   * - 明文 sk-… → 直接用
   * - ${REF} 引用 → 从 secrets 取值
   * - •••• 掩码（编辑已有上游但没动 key）→ 复用该上游已存的引用/明文
   */
  function resolveTestKey({ apiKey, savedUpstreamId, raw, secrets }) {
    const value = String(apiKey ?? '').trim();
    if (value && !value.startsWith(MASK_PREFIX)) {
      const ref = REF.exec(value)?.[1];
      if (ref) {
        const secret = secrets?.[ref];
        if (!secret) throw new Error(`引用 ${value} 在 secrets.json 里没有对应值`);
        return String(secret);
      }
      return value; // 明文
    }
    if (savedUpstreamId) {
      const upstream = (raw?.upstreams ?? []).find((entry) => entry?.id === savedUpstreamId);
      const saved = String(upstream?.apiKey ?? '');
      const ref = REF.exec(saved)?.[1];
      if (ref && secrets?.[ref]) return String(secrets[ref]);
      if (saved && !REF.test(saved) && !saved.startsWith(MASK_PREFIX)) return saved;
    }
    throw new Error('没有可用的 key：请填入完整明文 key 或 ${引用}，或确认正在编辑的上游已保存 key');
  }

  /** 直接对上游发一次请求（不走路由/统计/冷却），共用超时与错误包装 */
  async function probeUpstream(url, key, { method = 'GET', body, timeoutMs = 10000 } = {}) {
    const startedAt = Date.now();
    const headers = { authorization: `Bearer ${key}`, accept: 'application/json' };
    if (body !== undefined) headers['content-type'] = 'application/json';
    const response = await fetch(url, {
      method,
      headers,
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(timeoutMs),
    });
    return { response, ms: Date.now() - startedAt };
  }

  /**
   * 解析 OpenAI 兼容的 /models 响应，容忍 data / models / 字符串数组等形态。
   * 各厂字段名不一致，尽量提取元数据；缺甚么就不出甚么键，前端按“有就更新、没有不动”：
   *   contextWindow ← context_length / context_window / contextWindow / max_context_length
   *   maxOutput     ← max_output_length / max_output_tokens / maxOutputTokens / output_token_limit
   *   image         ← input_modalities 含 image（字符串或 {type:'image'} 对象两种形态）
   */
  function readMetaNumber(entry, names) {
    for (const name of names) {
      if (entry == null || typeof entry !== 'object') return undefined;
      const value = Number(entry[name]);
      if (Number.isFinite(value) && value > 0) return value;
    }
    return undefined;
  }

  function parseModelList(text) {
    const parsed = JSON.parse(text);
    const list = Array.isArray(parsed?.data) ? parsed.data : Array.isArray(parsed?.models) ? parsed.models : [];
    return list.map((entry) => {
      const id = typeof entry === 'string' ? entry : typeof entry?.id === 'string' ? entry.id : '';
      if (!id) return null;
      const model = { id };
      const contextWindow = readMetaNumber(entry, ['context_length', 'context_window', 'contextWindow', 'max_context_length']);
      const maxOutput = readMetaNumber(entry, ['max_output_length', 'max_output_tokens', 'maxOutputTokens', 'output_token_limit']);
      const modalities = Array.isArray(entry?.input_modalities) ? entry.input_modalities : [];
      if (contextWindow !== undefined) model.contextWindow = contextWindow;
      if (maxOutput !== undefined) model.maxOutput = maxOutput;
      if (modalities.length) model.image = modalities.some((m) => m === 'image' || m?.type === 'image');
      return model;
    }).filter(Boolean);
  }

  /** GET {baseURL}/models：验连通+鉴权，顺带拿模型列表 */
  async function handleFetchModels(req, res) {
    let draft;
    try {
      draft = await readBodyJson(req);
    } catch (error) {
      return writeJson(res, 400, { error: { message: `请求体无法解析：${error.message}` } });
    }
    let base;
    let key;
    try {
      base = resolveBaseURL(draft.baseURL);
      key = resolveTestKey({ apiKey: draft.apiKey, savedUpstreamId: draft.savedUpstreamId, ...readRaw() });
    } catch (error) {
      return writeJson(res, 200, { ok: false, error: error.message });
    }
    try {
      const { response, ms } = await probeUpstream(`${base}/models`, key);
      const text = await response.text();
      let models = [];
      try { models = parseModelList(text); } catch { /* 非 JSON：只报告状态 */ }
      if (response.ok && models.length) {
        return writeJson(res, 200, { ok: true, status: response.status, ms, models });
      }
      return writeJson(res, 200, {
        ok: false,
        status: response.status,
        ms,
        models,
        error: !response.ok ? `上游返回 HTTP ${response.status}` : '响应里没有解析出模型列表（该接口可能不支持 GET /models）',
      });
    } catch (error) {
      return writeJson(res, 200, { ok: false, error: `请求失败：${error.message}` });
    }
  }

  /**
   * 测试连通：填了模型就打一次 max_tokens:8 的微型生成（端到端验证含模型映射），
   * 没填模型则退化为 GET /models（只验连通与鉴权，零生成成本）。
   */
  async function handleTestUpstream(req, res) {
    let draft;
    try {
      draft = await readBodyJson(req);
    } catch (error) {
      return writeJson(res, 400, { error: { message: `请求体无法解析：${error.message}` } });
    }
    let base;
    let key;
    try {
      base = resolveBaseURL(draft.baseURL);
      key = resolveTestKey({ apiKey: draft.apiKey, savedUpstreamId: draft.savedUpstreamId, ...readRaw() });
    } catch (error) {
      return writeJson(res, 200, { ok: false, error: error.message });
    }
    const model = String(draft.model ?? '').trim();
    const startedAt = Date.now();
    try {
      if (model) {
        const { response, ms } = await probeUpstream(`${base}/chat/completions`, key, {
          method: 'POST',
          body: { model, messages: [{ role: 'user', content: 'ping' }], max_tokens: 8, stream: false },
          timeoutMs: 20000,
        });
        if (response.ok) {
          return writeJson(res, 200, { ok: true, status: response.status, ms, model });
        }
        let detail = '';
        try { detail = (await response.text()).slice(0, 300); } catch { /* 忽略 */ }
        return writeJson(res, 200, { ok: false, status: response.status, ms, model, error: `上游返回 HTTP ${response.status}${detail ? '：' + detail : ''}` });
      }
      const { response, ms } = await probeUpstream(`${base}/models`, key);
      return writeJson(res, 200, {
        ok: response.ok,
        status: response.status,
        ms,
        error: response.ok ? null : `上游返回 HTTP ${response.status}（未填模型，仅校验连通与鉴权）`,
      });
    } catch (error) {
      return writeJson(res, 200, { ok: false, error: `请求失败：${error.message}`, ms: Date.now() - startedAt });
    }
  }

  return function handle(req, res, pathname) {
    if (!page) return false;

    if ((pathname === '/console' || pathname === '/console/') && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(page);
      return true;
    }

    if (pathname.startsWith('/console/api/')) {
      if (!authorized(req)) {
        writeJson(res, 401, { error: { message: '未授权：控制台口令与网关 POOL_TOKEN 不一致', type: 'authentication_error' } });
        return true;
      }
      if (pathname === '/console/api/state' && req.method === 'GET') {
        void handleState(res);
        return true;
      }
      if (pathname.startsWith('/console/api/logs') && req.method === 'GET') {
        void handleLogs(req, res);
        return true;
      }
      if (pathname === '/console/api/config' && req.method === 'POST') {
        void handleSave(req, res);
        return true;
      }
      if (pathname === '/console/api/upstream/fetch-models' && req.method === 'POST') {
        void handleFetchModels(req, res);
        return true;
      }
      if (pathname === '/console/api/upstream/test' && req.method === 'POST') {
        void handleTestUpstream(req, res);
        return true;
      }
      writeJson(res, 404, { error: { message: `未知控制台接口：${pathname}`, type: 'not_found' } });
      return true;
    }

    return false;
  };
}
