const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 路由与健康状态。
 *
 * - 上游按 priority 从高到低分组；同组内轮询（round-robin），避免总打同一把 key。
 * - 429 / 401 / 5xx 会给对应上游记一段冷却，冷却期内直接跳过，绝不"反复试到被封"。
 * - 冷却时长随连续失败次数翻倍（30s → 60s → 120s … 封顶），成功一次即清零。
 * - 超出上游上下文窗口、或请求带图片而该上游不支持时，直接不参与候选。
 */
export class Router {
  constructor({ upstreams, policy, state, clock = () => Date.now(), onChange = () => {} }) {
    this.policy = policy;
    this.state = state;
    this.clock = clock;
    this.onChange = onChange;
    this.setUpstreams(upstreams);
  }

  setUpstreams(upstreams) {
    this.upstreams = upstreams.map((upstream) => ({ ...upstream }));
    this.byId = new Map(this.upstreams.map((upstream) => [upstream.id, upstream]));
    for (const upstream of this.upstreams) this.#stateFor(upstream.id);
    this.onChange();
  }

  #stateFor(id) {
    const table = this.state.upstreams;
    if (!table[id]) {
      table[id] = {
        strikes: 0,
        cooldownUntil: 0,
        lastAttemptAt: 0,
        lastUsedAt: 0,
        lastError: null,
        lastErrorAt: 0,
        attempts: 0,
        ok: 0,
        throttled: 0,
        authFailed: 0,
        serverErrors: 0,
      };
    }
    return table[id];
  }

  cooldownRemaining(id) {
    return Math.max(0, this.#stateFor(id).cooldownUntil - this.clock());
  }

  isHealthy(id) {
    return this.cooldownRemaining(id) === 0;
  }

  /** 返回按尝试顺序排好的候选上游列表（已过滤掉不可用/超窗口/冷却中/不服务该池的）。 */
  select({ model = null, estimatedTokens = 0, hasImages = false, exclude = new Set() } = {}) {
    const groups = new Map();
    for (const upstream of this.upstreams) {
      if (upstream.enabled === false) continue;
      if (exclude.has(upstream.id)) continue;
      if (model && !upstream.modelMap?.[model]) continue;
      if (hasImages && upstream.supportsImages === false) continue;
      if (Number.isFinite(upstream.maxInputTokens) && estimatedTokens > upstream.maxInputTokens) continue;
      if (this.cooldownRemaining(upstream.id) > 0) continue;
      if (!groups.has(upstream.priority)) groups.set(upstream.priority, []);
      groups.get(upstream.priority).push(upstream);
    }

    const ordered = [];
    const priorities = [...groups.keys()].sort((a, b) => b - a);
    for (const priority of priorities) {
      let list = groups.get(priority);
      if (ordered.length === 0) {
        const key = String(priority);
        const cursor = Number(this.state.rr[key] ?? 0) % list.length;
        list = list.slice(cursor).concat(list.slice(0, cursor));
        this.state.rr[key] = (cursor + 1) % list.length;
      }
      ordered.push(...list);
    }
    return ordered;
  }

  /** 还有多久能有一个上游恢复可用（用于短暂等待而不是立刻 503）。 */
  earliestCooldownMs() {
    let earliest = Infinity;
    for (const upstream of this.upstreams) {
      if (upstream.enabled === false) continue;
      const remaining = this.cooldownRemaining(upstream.id);
      if (remaining > 0 && remaining < earliest) earliest = remaining;
    }
    return Number.isFinite(earliest) ? earliest : 0;
  }

  /** 同 key 的最小请求间隔；用排队而不是并发轰击来降低 429 概率。 */
  async reserve(id) {
    const upstream = this.byId.get(id);
    if (!upstream) return;
    const st = this.#stateFor(id);
    const gap = Number.isFinite(upstream.minGapMs) ? upstream.minGapMs : this.policy.minGapMs;
    const wait = st.lastAttemptAt + gap - this.clock();
    if (wait > 0) await sleep(Math.min(wait, 60000));
    st.lastAttemptAt = this.clock();
    st.attempts += 1;
  }

  noteSuccess(id) {
    const st = this.#stateFor(id);
    st.strikes = 0;
    st.cooldownUntil = 0;
    st.lastUsedAt = this.clock();
    st.lastError = null;
    st.ok += 1;
    this.onChange();
  }

  noteThrottled(id, retryAfterMs, message) {
    this.#cool(id, 'throttled', retryAfterMs, message);
    this.#stateFor(id).throttled += 1;
  }

  noteAuth(id, message) {
    this.#cool(id, 'auth', 0, message);
    this.#stateFor(id).authFailed += 1;
  }

  noteServer(id, message) {
    this.#cool(id, 'server', 0, message);
    this.#stateFor(id).serverErrors += 1;
  }

  #cool(id, kind, retryAfterMs, message) {
    const st = this.#stateFor(id);
    const c = this.policy.cooldown;
    const base =
      kind === 'throttled' ? c.throttleInitialMs : kind === 'auth' ? c.authInitialMs : c.serverInitialMs;
    st.strikes += 1;
    const computed = Math.min(base * Math.pow(c.multiplier, st.strikes - 1), c.maxMs);
    const cooldown = Math.max(computed, retryAfterMs || 0);
    st.cooldownUntil = Math.max(st.cooldownUntil || 0, this.clock() + cooldown);
    st.lastError = message || null;
    st.lastErrorAt = this.clock();
    this.onChange();
  }

  snapshot() {
    return this.upstreams.map((upstream) => {
      const st = this.#stateFor(upstream.id);
      const cooldownMs = this.cooldownRemaining(upstream.id);
      return {
        id: upstream.id,
        displayName: upstream.displayName,
        priority: upstream.priority,
        enabled: upstream.enabled !== false,
        healthy: cooldownMs === 0,
        cooldownMs,
        strikes: st.strikes,
        lastError: st.lastError,
        stats: {
          attempts: st.attempts,
          ok: st.ok,
          throttled: st.throttled,
          authFailed: st.authFailed,
          serverErrors: st.serverErrors,
        },
      };
    });
  }
}
