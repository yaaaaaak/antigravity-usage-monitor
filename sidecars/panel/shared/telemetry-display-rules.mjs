/**
 * @fileoverview 跨 Backend / Frontend / CLI 共用的纯展示阈值、紧凑格式化、第三方配额分池与精确整数缩放规则。
 */

export const THIRD_PARTY_POOL_RE =
  /3p|claude|anthropic|fable|gpt|openai|oss|sonnet|opus|haiku|third[-_\s]?party/i;

/**
 * 匹配 Google 已正式去掉版本号 `"4"` 的 6 个 Gemini 元素代号展示名（`Gemini 4 Neon` 等）。
 * 严格限定 6 个无跨代重名风险的元素代号，不触碰 `Gemini 3.x / 2.5` 等数字版本模型，
 * 替换时完整保留档位后缀（如 `(XHigh)`）和外部渠道后缀（如 ` · <来源>`）。
 */
const LEGACY_GEMINI4_ELEMENT_LABEL_RE =
  /^(Gemini)\s+4\s+(Argon|Carbon|Neon|Hydrogen|Helium|Helix)\b/i;

/**
 * 判断模型展示名是否属于旧版带 `"4"` 的 Gemini 元素系列标签（如 `Gemini 4 Neon`）。
 *
 * @param {unknown} label
 * @returns {boolean}
 */
export function isLegacyGemini4ElementLabel(label = '') {
  return LEGACY_GEMINI4_ELEMENT_LABEL_RE.test(String(label || '').trim());
}

/**
 * 将旧版带 `"4"` 的 Gemini 元素展示名归一化为去 `"4"` 现行官方名（保留档位和外部渠道后缀）。
 * 非元素模型原样返回。
 *
 * @param {unknown} label
 * @returns {string}
 */
export function stripLegacyGemini4ElementVersion(label = '') {
  const s = String(label || '').trim();
  if (!s || !LEGACY_GEMINI4_ELEMENT_LABEL_RE.test(s)) return s;
  return s.replace(LEGACY_GEMINI4_ELEMENT_LABEL_RE, '$1 $2');
}

/**
 * 提取跨后端聚合、配额单模型校准、CLI 报表和前端图表筛选共用的规范模型分组键。
 *
 * @param {unknown} label
 * @returns {string}
 */
export function getCanonicalModelGroupKey(label = '') {
  return stripLegacyGemini4ElementVersion(label);
}

/**
 * 在同一模型分组桶内合并展示名：若新旧名称同桶共存，优先升级为去掉 `"4"` 的官方现行名。
 *
 * @param {unknown} currentLabel
 * @param {unknown} candidateLabel
 * @returns {string}
 */
export function preferCanonicalModelGroupLabel(currentLabel = '', candidateLabel = '') {
  const cur = String(currentLabel || '').trim();
  const cand = String(candidateLabel || '').trim();
  if (!cur) return cand;
  if (!cand) return cur;
  if (isLegacyGemini4ElementLabel(cur) && !isLegacyGemini4ElementLabel(cand)) {
    return cand;
  }
  return cur;
}

/**
 * 判断模型或配额桶文本是否归属第三方模型池（Claude & GPT / OSS / 3P）。
 *
 * @param {unknown} text
 * @returns {boolean}
 */
export function isThirdPartyPoolText(text) {
  return THIRD_PARTY_POOL_RE.test(String(text || ''));
}

/**
 * 输出速度四档语义色阶分类（`'muted'|'good'|'info'|'warn'|'danger'`）。
 */
export function classifySpeedTier(tokPerSec) {
  if (tokPerSec == null || !Number.isFinite(Number(tokPerSec)) || Number(tokPerSec) <= 0) {
    return 'muted';
  }
  const v = Number(tokPerSec);
  if (v >= 60) return 'good';
  if (v >= 35) return 'info';
  if (v >= 20) return 'warn';
  return 'danger';
}

/**
 * 缓存命中率四档语义色阶分类（`'muted'|'good'|'info'|'warn'|'danger'`）。
 */
export function classifyCacheTier(cacheHitPct, promptTokens = null) {
  if (cacheHitPct == null || !Number.isFinite(Number(cacheHitPct))) {
    return 'muted';
  }
  const v = Number(cacheHitPct);
  if (promptTokens != null && Number(promptTokens) <= 0 && v <= 0) {
    return 'muted';
  }
  if (v >= 85) return 'good';
  if (v >= 65) return 'info';
  if (v >= 30) return 'warn';
  return 'danger';
}

/**
 * 单步费用告警色阶分类（`''|'warn'|'danger'`）。
 */
export function classifyStepCostTier(costUsd) {
  if (costUsd == null || !Number.isFinite(Number(costUsd))) return '';
  const v = Number(costUsd);
  if (v >= 0.3) return 'danger';
  if (v >= 0.15) return 'warn';
  return '';
}

/**
 * 首字延迟告警色阶分类（`'muted'|''|'warn'|'danger'`）。
 */
export function classifyTtftTier(ttftSec) {
  if (ttftSec == null || !Number.isFinite(Number(ttftSec)) || Number(ttftSec) < 0) {
    return 'muted';
  }
  const v = Number(ttftSec);
  if (v >= 30) return 'danger';
  if (v >= 18) return 'warn';
  return '';
}

export function formatCompactTokens(num) {
  const n = Number(num || 0);
  if (n >= 1_000_000_000) return `${(n / 1_000_000_000).toFixed(2)}B`;
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}k`;
  return String(Math.round(n));
}

export function formatCompactCapsuleCost(costUsd) {
  if (costUsd == null || !Number.isFinite(Number(costUsd))) return '--';
  const val = Math.max(0, Number(costUsd));
  if (val === 0) return '$0.00';
  if (val < 0.001) return '<$0.001';
  if (val < 1) return `$${val.toFixed(3)}`;
  if (val < 100) return `$${val.toFixed(2)}`;
  return `$${Math.round(val)}`;
}

export function formatCompactCapsuleTtft(ttftSec) {
  if (ttftSec == null || !Number.isFinite(Number(ttftSec)) || Number(ttftSec) < 0) return '--s';
  const val = Number(ttftSec);
  if (val < 1) return `${val.toFixed(2)}s`;
  if (val < 100) return `${val.toFixed(1)}s`;
  return `${Math.round(val)}s`;
}

function readPoolWeeklyRemainingPct(pool) {
  if (!pool || typeof pool !== 'object') return null;
  const raw = pool.weeklyRemainingPct ?? pool.remainingWeeklyPct;
  return raw != null && Number.isFinite(Number(raw)) ? Number(raw) : null;
}

function isArgonPoolObject(pool) {
  if (!pool || typeof pool !== 'object') return false;
  if (pool.poolKey === 'Argon' || pool.family === 'Argon') return true;
  return /\bargon\b/i.test(String(pool.poolKey || pool.poolLabel || pool.family || ''));
}

/**
 * 判断当前配额摘要中是否存在独立的 Argon 周限配额池（如 Google AI Pro 账号）。
 *
 * @param {object|null|undefined} quotas
 * @returns {boolean}
 */
export function hasArgonWeeklyQuotaPool(quotas) {
  if (!quotas || typeof quotas !== 'object') return false;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const argonPool = pools.find(isArgonPoolObject);
  if (argonPool && readPoolWeeklyRemainingPct(argonPool) != null) {
    return true;
  }
  const activePool = quotas.activePool;
  if (activePool && isArgonPoolObject(activePool) && readPoolWeeklyRemainingPct(activePool) != null) {
    return true;
  }
  return false;
}

/**
 * 解析胶囊指定配额槽位（`quota_auto` / `gemini_5h` / `gemini_weekly` / `argon_weekly` / `claude_5h` / `claude_weekly`）的整数剩余百分比。
 *
 * @param {object|null|undefined} quotas
 * @param {string} slotKey
 * @returns {number|null}
 */
export function resolveCapsuleQuotaSlotPct(quotas, slotKey) {
  if (!quotas || typeof quotas !== 'object') return null;
  const pools = Array.isArray(quotas.pools) ? quotas.pools : [];
  const activePool = quotas.activePool || null;
  const weekly = quotas.weekly || null;

  if (slotKey === 'quota_auto') {
    const candidates = [];
    if (activePool && Number.isFinite(Number(activePool.remainingPct))) {
      candidates.push(Number(activePool.remainingPct));
    }
    const activeWk = readPoolWeeklyRemainingPct(activePool);
    if (activeWk != null) {
      candidates.push(activeWk);
    }
    if (!candidates.length && weekly && Number.isFinite(Number(weekly.remainingPct))) {
      candidates.push(Number(weekly.remainingPct));
    }
    if (!candidates.length && pools.length > 0) {
      for (const p of pools) {
        if (p && Number.isFinite(Number(p.remainingPct))) candidates.push(Number(p.remainingPct));
        const pWk = readPoolWeeklyRemainingPct(p);
        if (pWk != null) candidates.push(pWk);
      }
    }
    if (!candidates.length) return null;
    return Math.max(0, Math.min(100, Math.round(Math.min(...candidates))));
  }

  if (slotKey === 'argon_weekly') {
    const argonPool = pools.find(isArgonPoolObject);
    let argonPct = readPoolWeeklyRemainingPct(argonPool);
    if (argonPct == null && isArgonPoolObject(activePool)) {
      argonPct = readPoolWeeklyRemainingPct(activePool);
    }
    if (argonPct == null || !Number.isFinite(argonPct)) return null;
    return Math.max(0, Math.min(100, Math.round(argonPct)));
  }

  const isClaude = slotKey.startsWith('claude_');
  const isWeekly = slotKey.endsWith('_weekly');
  let rawPct = null;

  if (isClaude) {
    const claudePool =
      pools.find((p) => p?.poolKey === 'Claude & GPT') ||
      pools.find((p) => isThirdPartyPoolText(p?.poolKey || p?.poolLabel || ''));
    const cand = isWeekly ? readPoolWeeklyRemainingPct(claudePool) : claudePool?.remainingPct;
    if (cand != null && Number.isFinite(Number(cand))) {
      rawPct = Number(cand);
    } else if (activePool && isThirdPartyPoolText(activePool.family || activePool.poolLabel || '')) {
      const fb = isWeekly ? readPoolWeeklyRemainingPct(activePool) : activePool.remainingPct;
      if (fb != null && Number.isFinite(Number(fb))) rawPct = Number(fb);
    }
  } else {
    const stdGemini =
      pools.find((p) => p?.poolKey === 'Gemini') ||
      pools.find(
        (p) =>
          /gemini/i.test(String(p?.poolKey || p?.poolLabel || '')) &&
          !/carbon|argon/i.test(String(p?.poolKey || ''))
      );
    const geminiFamilyPools = pools.filter((p) =>
      /gemini|carbon|argon/i.test(String(p?.poolKey || p?.poolLabel || ''))
    );
    const primaryCand = isWeekly ? readPoolWeeklyRemainingPct(stdGemini) : stdGemini?.remainingPct;
    if (primaryCand != null && Number.isFinite(Number(primaryCand))) {
      rawPct = Number(primaryCand);
    } else {
      const familyVals = geminiFamilyPools
        .map((p) => (isWeekly ? readPoolWeeklyRemainingPct(p) : p?.remainingPct))
        .filter((v) => v != null && Number.isFinite(Number(v)))
        .map(Number);
      if (familyVals.length > 0) {
        rawPct = Math.min(...familyVals);
      } else if (
        activePool &&
        !isThirdPartyPoolText(activePool.family || activePool.poolLabel || '')
      ) {
        const fb = isWeekly ? readPoolWeeklyRemainingPct(activePool) : activePool.remainingPct;
        if (fb != null && Number.isFinite(Number(fb))) rawPct = Number(fb);
      }
      if (
        rawPct == null &&
        isWeekly &&
        weekly &&
        !isThirdPartyPoolText(weekly.poolFamily || '') &&
        weekly.remainingPct != null &&
        Number.isFinite(Number(weekly.remainingPct))
      ) {
        rawPct = Number(weekly.remainingPct);
      }
    }
  }

  if (rawPct == null || !Number.isFinite(rawPct)) return null;
  return Math.max(0, Math.min(100, Math.round(rawPct)));
}

export const MIN_DECODE_DURATION_SECONDS = 0.3;
export const MIN_BUFFERED_TOOL_DECODE_SECONDS = 0.5;

function readNonNegativeSec(val) {
  if (val === null || val === undefined || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

/**
 * 计算单步“纯输出阶段（Decode）”生成速率（扣除首字等待 TTFT / 采用原生流式耗时）。
 * 仅在已完成且非压缩/非生图步上生效，并拦截工具调用缓冲导致的极短流式突发假峰值。
 *
 * @param {object|null|undefined} st
 * @returns {{ value: number|null, seconds: number|null, source: 'stream'|'after_ttft'|null, reason: 'buffered_tool'|'short_stream'|'unavailable'|null }}
 */
export function resolveStepDecodeSpeed(st) {
  const missing = (reason = 'unavailable', seconds = null, source = null) => ({
    value: null,
    seconds,
    source,
    reason,
  });

  if (!st || typeof st !== 'object' || st.isCompactionStep || st.isImageGenStep) {
    return missing();
  }
  const e2eSpeed = st.tokPerSec ?? st.totalTokPerSec;
  if (e2eSpeed == null || !Number.isFinite(Number(e2eSpeed))) {
    return missing();
  }
  const outputTokens = Number(st.outputTokens);
  if (!Number.isFinite(outputTokens) || outputTokens <= 0) {
    return missing();
  }

  const total = readNonNegativeSec(st.totalDurationSec ?? st.durationSec);
  const ttft = readNonNegativeSec(st.nativeTtftSec ?? st.ttftSec);
  const nativeStream = readNonNegativeSec(st.nativeStreamSec ?? st.streamDurationSec);

  let decodeSec = null;
  let source = null;
  if (nativeStream !== null && nativeStream > 0) {
    if (total !== null && total > 0 && nativeStream > total + 0.01) {
      return missing('unavailable');
    }
    decodeSec = nativeStream;
    source = 'stream';
  } else if (total !== null && ttft !== null && total > ttft && ttft <= total + 0.01) {
    decodeSec = +(total - ttft).toFixed(6);
    source = 'after_ttft';
  } else {
    return missing('unavailable');
  }

  if (
    st.hasToolCalls &&
    decodeSec < MIN_BUFFERED_TOOL_DECODE_SECONDS &&
    ttft !== null &&
    ttft >= 2
  ) {
    return missing('buffered_tool', decodeSec, source);
  }
  if (decodeSec < MIN_DECODE_DURATION_SECONDS) {
    return missing('short_stream', decodeSec, source);
  }

  return {
    value: outputTokens / decodeSec,
    seconds: decodeSec,
    source,
    reason: null,
  };
}

/**
 * 汇总一组步骤的加权平均纯输出速率（总有效输出 Tokens / 总有效输出阶段耗时）。
 *
 * @param {Array<object>} steps
 * @param {{ minOutputTokens?: number }} [opts]
 * @returns {{ tokens: number, seconds: number, sampleCount: number, avgTokPerSec: number|null }}
 */
export function summarizeStepDecodeSpeed(steps, { minOutputTokens = 50 } = {}) {
  let tokens = 0;
  let seconds = 0;
  let sampleCount = 0;
  if (Array.isArray(steps)) {
    for (let i = 0; i < steps.length; i += 1) {
      const st = steps[i];
      if (!st || st.isCompactionStep || st.isImageGenStep) continue;
      const outTok = Number(st.outputTokens || 0);
      if (!Number.isFinite(outTok) || outTok < minOutputTokens) continue;
      const decode = resolveStepDecodeSpeed(st);
      if (decode.value === null || !(decode.seconds > 0)) continue;
      tokens += outTok;
      seconds += decode.seconds;
      sampleCount += 1;
    }
  }
  return {
    tokens,
    seconds,
    sampleCount,
    avgTokPerSec: seconds > 0 ? tokens / seconds : null,
  };
}

/**
 * 使用最大余数法（Hamilton 方法）将各非零分桶等比缩放至目标整数总和，
 * 保证 0 值通道绝不被凭空分配余数，且缩放后各分桶之和精确等于 `targetTotal`。
 *
 * @param {Record<string, number>} buckets
 * @param {readonly string[]} keys
 * @param {number} targetTotal
 * @returns {Record<string, number>}
 */
export function scaleBucketsExact(buckets, keys, targetTotal) {
  const safeTarget = Math.max(0, Math.round(Number(targetTotal || 0)));
  const out = {};
  let currentSum = 0;
  for (const k of keys) {
    const val = Math.max(0, Number(buckets[k] || 0));
    out[k] = val;
    currentSum += val;
  }
  if (safeTarget === 0 || currentSum <= 0) {
    for (const k of keys) out[k] = 0;
    return out;
  }
  if (currentSum === safeTarget) {
    for (const k of keys) out[k] = Math.round(out[k]);
    return out;
  }
  const remainders = [];
  let assigned = 0;
  for (const k of keys) {
    const rawVal = out[k];
    if (rawVal <= 0) {
      out[k] = 0;
      continue;
    }
    const exact = (rawVal * safeTarget) / currentSum;
    const floored = Math.floor(exact);
    out[k] = floored;
    assigned += floored;
    remainders.push({ key: k, rem: exact - floored, orig: rawVal });
  }
  const diff = safeTarget - assigned;
  if (diff > 0 && remainders.length > 0) {
    remainders.sort((a, b) => b.rem - a.rem || b.orig - a.orig);
    for (let i = 0; i < diff; i++) {
      out[remainders[i % remainders.length].key] += 1;
    }
  }
  return out;
}
