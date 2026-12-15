import http from 'node:http';

/** 起一个本地假上游，返回 { url, close }。 */
export async function startMock({ handler }) {
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (chunk) => chunks.push(chunk));
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      let json = null;
      try {
        json = JSON.parse(raw);
      } catch {
        /* 保留 raw */
      }
      handler(req, res, { raw, json });
    });
  });

  await new Promise((resolvePromise, rejectPromise) => {
    server.once('error', rejectPromise);
    server.listen(0, '127.0.0.1', resolvePromise);
  });

  const { port } = server.address();
  return {
    url: `http://127.0.0.1:${port}/v1/`,
    close: () => new Promise((resolvePromise) => server.close(resolvePromise)),
  };
}

/** 用 fetch 打网关。 */
export function postChat(baseUrl, body, { token = 'test-token', signal } = {}) {
  const headers = { 'content-type': 'application/json' };
  if (token) headers.authorization = `Bearer ${token}`;
  return fetch(`${baseUrl}/v1/chat/completions`, {
    method: 'POST',
    headers,
    body: JSON.stringify(body),
    signal,
  });
}

export function jsonReply(res, status, payload, extraHeaders = {}) {
  const text = JSON.stringify(payload);
  res.writeHead(status, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(text), ...extraHeaders });
  res.end(text);
}

export const chatBody = (overrides = {}) => ({
  model: 'model-chat',
  messages: [{ role: 'user', content: '你好' }],
  ...overrides,
});
