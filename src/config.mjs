import { existsSync, readFileSync } from 'node:fs';

export const DEFAULT_POLICY = {
  maxAttemptsPerUpstream: 2,
  retryDelayMs: 700,
  minGapMs: 1000,
  firstByteTimeoutMs: 60000,
  requestTimeoutMs: 1800000,
  streamIdleTimeoutMs: 180000,
  waitForCooldownMs: 5000,
  estimate: { cjkTokensPerChar: 0.7, otherTokensPerChar: 0.3, imageTokens: 1200, safetyFactor: 1.25 },
  cooldown: {
    throttleInitialMs: 30000,
    authInitialMs: 600000,
    serverInitialMs: 10000,
    multiplier: 2,
    maxMs: 600000,
  },
};

const REF = /^\$\{([A-Za-z0-9_]+)\}$/;

export function readJsonFile(path, label) {
  if (!existsSync(path)) throw new Error(`${label} 不存在：${path}`);
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch (error) {
    throw new Error(`${label} 不是合法 JSON（${path}）：${error.message}`);
  }
}

export function loadConfig(configPath, secretsPath) {
  const raw = readJsonFile(configPath, 'config.json');
  const secrets = existsSync(secretsPath) ? readJsonFile(secretsPath, 'secrets.json') : {};
  return buildConfig(raw, secrets);
}

/**
 * 把 config.json + secrets.json 归一化成运行期配置。
 * 上游数量完全由 config.upstreams 决定，没有写死。
 */
export function buildConfig(raw, secrets = {}) {
  if (!raw || typeof raw !== 'object') throw new Error('config.json 顶层必须是对象');
  const missing = new Set();
  const warnings = [];

  const listen = {
    host: String(raw.listen?.host ?? '127.0.0.1'),
    port: Number(raw.listen?.port ?? 8790),
  };
  if (!Number.isInteger(listen.port) || listen.port < 0 || listen.port > 65535) {
    throw new Error(`listen.port 不是合法端口：${raw.listen?.port}`);
  }

  const server = { maxBodyBytes: Number(raw.server?.maxBodyBytes ?? 33554432) };
  const policy = mergeDeep(DEFAULT_POLICY, raw.policy);
  const models = normalizeModels(raw.models);

  const rawUpstreams = raw.upstreams ?? [];
  if (!Array.isArray(rawUpstreams)) throw new Error('config.upstreams 必须是数组');

  const seen = new Set();
  const upstreams = rawUpstreams.map((entry, index) => {
    const upstream = normalizeUpstream(entry, index, secrets, missing);
    if (seen.has(upstream.id)) throw new Error(`上游 id 重复：${upstream.id}`);
    seen.add(upstream.id);
    return upstream;
  });
  if (upstreams.length === 0) throw new Error('config.upstreams 至少要有 1 条');

  if (missing.size > 0) {
    throw new Error(`secrets.json 缺少这些键：${[...missing].join('、')}（在项目目录的 secrets.json 里补上）`);
  }

  const token = resolveAuthToken(raw.auth?.token, secrets, warnings);

  return {
    warnings,
    config: { listen, server, policy, models, upstreams, auth: { token } },
  };
}

function normalizeModels(rawModels) {
  const list = Array.isArray(rawModels) && rawModels.length > 0 ? rawModels : [{ id: 'default-model', contextWindow: 1048576 }];
  const seen = new Set();
  return list.map((model, index) => {
    const id = typeof model?.id === 'string' ? model.id.trim() : '';
    if (!id) throw new Error(`models[${index}].id 不能为空`);
    if (seen.has(id)) throw new Error(`models 里模型 id 重复：${id}`);
    seen.add(id);
    return {
      id,
      name: typeof model.name === 'string' ? model.name : id,
      contextWindow: Number.isFinite(Number(model.contextWindow)) ? Number(model.contextWindow) : 1048576,
      image: model.image !== false,
    };
  });
}

function normalizeUpstream(raw, index, secrets, missing) {
  if (!raw || typeof raw !== 'object') throw new Error(`upstreams[${index}] 必须是对象`);
  const id = String(raw.id ?? `upstream-${index + 1}`).trim();
  if (!id) throw new Error(`upstreams[${index}].id 不能为空`);

  const baseURL = String(raw.baseURL ?? '').trim();
  if (!/^https?:\/\//i.test(baseURL)) throw new Error(`上游 ${id} 的 baseURL 必须是 http(s) 地址`);

  const headers = {};
  for (const [name, value] of Object.entries(raw.headers ?? {})) {
    headers[name] = resolveString(value, secrets, missing);
  }

  return {
    id,
    displayName: String(raw.displayName ?? id),
    priority: Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : 0,
    enabled: raw.enabled !== false,
    baseURL,
    chatCompletionsURL: `${baseURL.replace(/\/+$/, '')}/chat/completions`,
    // Anthropic 兼容端点（Claude Code 等 /v1/messages 客户端用）。
    // 默认与 OpenAI 同源，仅路径不同；某些平台路径不一致时可用 messagesPath 覆盖。
    messagesURL: `${baseURL.replace(/\/+$/, '')}${raw.messagesPath ?? '/messages'}`,
    apiKey: resolveString(raw.apiKey ?? '', secrets, missing),
    modelMap: { ...(raw.modelMap ?? {}) },
    maxInputTokens: raw.maxInputTokens === undefined ? Number.POSITIVE_INFINITY : Number(raw.maxInputTokens),
    supportsImages: raw.supportsImages !== false,
    headers,
    minGapMs: raw.minGapMs === undefined ? undefined : Number(raw.minGapMs),
  };
}

function resolveString(value, secrets, missing) {
  if (typeof value !== 'string') return value;
  const match = REF.exec(value);
  if (!match) return value;
  const name = match[1];
  const fromSecrets = secrets[name];
  const resolved = fromSecrets !== undefined && fromSecrets !== null && fromSecrets !== '' ? fromSecrets : process.env[name];
  if (resolved === undefined || resolved === null || resolved === '') {
    missing.add(name);
    return '';
  }
  return resolved;
}

function resolveAuthToken(raw, secrets, warnings) {
  if (raw === undefined || raw === null || raw === '') return '';
  if (typeof raw !== 'string') return '';
  const match = REF.exec(raw);
  if (!match) return raw;
  const name = match[1];
  const fromSecrets = secrets[name];
  const resolved =
    fromSecrets !== undefined && fromSecrets !== null && fromSecrets !== '' ? fromSecrets : process.env[name] ?? '';
  if (!resolved) {
    warnings.push(`auth.token 引用的 ${name} 未设置，本地鉴权已关闭（只建议在 127.0.0.1 上这样用）`);
    return '';
  }
  return resolved;
}

function mergeDeep(base, patch) {
  if (!patch || typeof patch !== 'object' || Array.isArray(patch)) return structuredCloneSafe(base);
  const out = structuredCloneSafe(base);
  for (const [key, value] of Object.entries(patch)) {
    if (value && typeof value === 'object' && !Array.isArray(value) && out[key] && typeof out[key] === 'object' && !Array.isArray(out[key])) {
      out[key] = mergeDeep(out[key], value);
    } else {
      out[key] = value;
    }
  }
  return out;
}

function structuredCloneSafe(value) {
  return JSON.parse(JSON.stringify(value));
}
