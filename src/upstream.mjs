/**
 * 向上游发一次请求。
 *
 * 返回的 kind 决定上层怎么处理：
 * - ok        2xx，response 交给调用方消费（流式或读完）
 * - throttled 429，按 Retry-After / 退避冷却
 * - auth      401/403，key 失效或额度耗尽，长冷却
 * - server    5xx，短暂冷却后可换上游
 * - network   超时/连接失败/DNS，短暂冷却
 * - client    4xx（请求本身有问题），原样透传，不做无意义换挡
 */
export async function callUpstream(upstream, body, { policy, signal, url } = {}) {
  const timeoutSignal = AbortSignal.timeout(policy.requestTimeoutMs);
  const signals = [timeoutSignal];
  if (signal) signals.push(signal);

  const controller = new AbortController();
  signals.push(controller.signal);

  const headerTimer = setTimeout(() => {
    controller.abort(new Error(`上游 ${upstream.id} 在 ${policy.firstByteTimeoutMs}ms 内没有返回响应头`));
  }, policy.firstByteTimeoutMs);
  if (typeof headerTimer.unref === 'function') headerTimer.unref();

  let response;
  try {
    response = await fetch(url ?? upstream.chatCompletionsURL, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${upstream.apiKey}`,
        accept: body.stream ? 'text/event-stream' : 'application/json',
        ...upstream.headers,
      },
      body: JSON.stringify(body),
      signal: AbortSignal.any(signals),
    });
  } catch (error) {
    return { kind: 'network', status: 0, message: describeError(error) };
  } finally {
    clearTimeout(headerTimer);
  }

  if (response.ok) {
    return { kind: 'ok', status: response.status, headers: response.headers, response };
  }

  const message = await readErrorMessage(response);
  if (response.status === 429) {
    return {
      kind: 'throttled',
      status: 429,
      message,
      retryAfterMs: parseRetryAfter(response.headers.get('retry-after')),
    };
  }
  if (response.status === 401 || response.status === 403) {
    return { kind: 'auth', status: response.status, message };
  }
  if (response.status >= 500) {
    return { kind: 'server', status: response.status, message };
  }
  return { kind: 'client', status: response.status, message };
}

async function readErrorMessage(response) {
  try {
    const text = await readLimitedText(response, 65536);
    if (!text) return `HTTP ${response.status}`;
    try {
      const parsed = JSON.parse(text);
      const err = parsed?.error;
      const detail = typeof err === 'string' ? err : err?.message || parsed?.message;
      if (detail) return String(detail).slice(0, 500);
    } catch {
      /* 不是 JSON，直接截断展示 */
    }
    return text.slice(0, 500);
  } catch {
    return `HTTP ${response.status}`;
  }
}

async function readLimitedText(response, limit) {
  if (!response.body) return '';
  const reader = response.body.getReader();
  const chunks = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > limit) {
        chunks.push(value.slice(0, Math.max(0, limit - (size - value.byteLength))));
        break;
      }
      chunks.push(value);
    }
  } finally {
    reader.cancel().catch(() => {});
  }
  return Buffer.concat(chunks.map((chunk) => Buffer.from(chunk))).toString('utf8');
}

function parseRetryAfter(value) {
  if (!value) return 0;
  const seconds = Number(value);
  if (Number.isFinite(seconds)) return Math.max(0, seconds * 1000);
  const date = Date.parse(value);
  if (Number.isFinite(date)) return Math.max(0, date - Date.now());
  return 0;
}

function describeError(error) {
  if (!error) return '未知错误';
  if (error.name === 'AbortError' || error.name === 'TimeoutError') return '请求超时或被取消';
  const cause = error.cause?.message ? `（${error.cause.message}）` : '';
  return `${error.message || error.name}${cause}`;
}
