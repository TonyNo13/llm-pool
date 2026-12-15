const CJK_RANGES =
  /[\u2e80-\u2eff\u3000-\u303f\u3040-\u30ff\u3400-\u4dbf\u4e00-\u9fff\uac00-\ud7af\uf900-\ufaff]/;

/**
 * 粗估一次请求的输入 token 数。
 * 目的不是精确计费，而是判断“这次请求能不能塞进某个上游的上下文窗口”。
 * 默认按 CJK 0.7 token/字、其他 0.3 token/字符，图片按固定值计，最后乘一个
 * 悲观系数 safetyFactor（默认 1.25）：代码/JSON 等高密度内容按字符数估算会
 * 系统性偏低，宁可估大了让 select() 提前剔除装不下的上游，也不要漏过去。
 *
 * @param {object} payload OpenAI chat/completions 请求体
 * @param {{cjkTokensPerChar?: number, otherTokensPerChar?: number, imageTokens?: number, safetyFactor?: number}} opts
 * @returns {{tokens: number, hasImages: boolean}}
 */
export function estimateTokens(payload, opts = {}) {
  const cjkPerChar = opts.cjkTokensPerChar ?? 0.7;
  const otherPerChar = opts.otherTokensPerChar ?? 0.3;
  const imageTokens = opts.imageTokens ?? 1200;
  const safetyFactor = Number.isFinite(Number(opts.safetyFactor)) ? Number(opts.safetyFactor) : 1;

  let cjk = 0;
  let other = 0;
  let images = 0;

  const addText = (text) => {
    if (typeof text !== 'string' || !text) return;
    for (const ch of text) {
      if (CJK_RANGES.test(ch)) cjk += 1;
      else other += 1;
    }
  };

  for (const message of payload?.messages ?? []) {
    if (!message) continue;
    if (typeof message.content === 'string') addText(message.content);
    else if (Array.isArray(message.content)) {
      for (const part of message.content) {
        if (!part) continue;
        if (part.type === 'text' || part.type === 'input_text') addText(part.text);
        else if (part.type === 'image_url' || part.type === 'input_image' || part.image_url) images += 1;
      }
    }
    if (typeof message.reasoning_content === 'string') addText(message.reasoning_content);
  }

  if (payload?.tools) {
    try {
      addText(JSON.stringify(payload.tools));
    } catch {
      /* 忽略无法序列化的工具定义 */
    }
  }

  const tokens = (cjk * cjkPerChar + other * otherPerChar + images * imageTokens) * safetyFactor;
  return { tokens: Math.ceil(tokens), hasImages: images > 0 };
}
