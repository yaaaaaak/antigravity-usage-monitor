/**
 * @fileoverview 本地离线模型价格与占位符目录加载与 Schema 安全清洗。
 *
 * 价格口径与安全原则：
 * - 所有单价单位均为 USD / 1M Tokens（`input`: 未命中缓存输入, `cache`: 缓存读取, `output`: 输出与思考）；
 * - 价格仅用于本地 API 等效成本折算，不代表订阅配额的扣减比例；
 * - 统一从随包发布的 `pricing-catalog.json` 离线读取；
 * - 未收录或身份未知的模型严格保持未定价状态（`null`），绝不借用其他模型价格，也绝不允许 `null`/`0` 伪价格混入。
 */

import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { parseIsoMs } from '../trajectory-metrics.mjs';
import {
  LOCAL_CATALOG_FILE,
  PLUGIN_MANIFEST_FILE,
  PLUGIN_ROOT,
  cloudSyncState,
  loadJson,
} from './config.mjs';

export const MODEL_PRICING = {};
export const PLACEHOLDER_MAP = {};
export let pricingCatalogRevision = 0;
let pricingPhaseBoundariesMs = [];

export function getPricingPhaseEpoch(atMs = Date.now()) {
  const t = Number(atMs);
  if (!Number.isFinite(t) || t <= 0 || pricingPhaseBoundariesMs.length === 0) return 0;
  let epoch = 0;
  for (let i = 0; i < pricingPhaseBoundariesMs.length; i++) {
    if (t >= pricingPhaseBoundariesMs[i]) epoch = i + 1;
    else break;
  }
  return epoch;
}

export function isValidSemver(v) {
  return (
    typeof v === 'string' &&
    /^v?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/.test(v.trim())
  );
}

export function compareSemver(a, b) {
  if (!isValidSemver(a) || !isValidSemver(b)) return 0;
  const parse = (v) => {
    const cleaned = String(v || '')
      .trim()
      .replace(/^v/i, '')
      .replace(/\+.*$/, '');
    const dashIdx = cleaned.indexOf('-');
    const coreStr = dashIdx >= 0 ? cleaned.slice(0, dashIdx) : cleaned;
    const preStr = dashIdx >= 0 ? cleaned.slice(dashIdx + 1) : '';
    const core = coreStr.split('.').map((n) => {
      const parsed = parseInt(n, 10);
      return Number.isFinite(parsed) && parsed >= 0 ? parsed : 0;
    });
    return { core, pre: preStr };
  };
  const pa = parse(a);
  const pb = parse(b);
  const len = Math.max(pa.core.length, pb.core.length, 3);
  for (let i = 0; i < len; i++) {
    const va = pa.core[i] || 0;
    const vb = pb.core[i] || 0;
    if (va > vb) return 1;
    if (va < vb) return -1;
  }
  if (!pa.pre && !pb.pre) return 0;
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;

  const idsA = pa.pre.split('.');
  const idsB = pb.pre.split('.');
  const minLen = Math.min(idsA.length, idsB.length);
  for (let i = 0; i < minLen; i++) {
    const idA = idsA[i];
    const idB = idsB[i];
    if (idA === idB) continue;
    const numA = /^\d+$/.test(idA);
    const numB = /^\d+$/.test(idB);
    if (numA && numB) {
      const bigA = BigInt(idA);
      const bigB = BigInt(idB);
      if (bigA !== bigB) return bigA > bigB ? 1 : -1;
      continue;
    }
    if (numA && !numB) return -1;
    if (!numA && numB) return 1;
    return idA < idB ? -1 : 1;
  }
  if (idsA.length === idsB.length) return 0;
  return idsA.length > idsB.length ? 1 : -1;
}

export function readInstalledPluginVersion() {
  const manifest = loadJson(PLUGIN_MANIFEST_FILE, null);
  const ver = typeof manifest?.version === 'string' ? manifest.version.trim() : '';
  return isValidSemver(ver) ? ver.replace(/^v/i, '') : '1.5.5';
}

function normalizeModelFamily(rawFamily) {
  const f = String(rawFamily || '').trim();
  const lower = f.toLowerCase();
  if (lower === 'gemini' || lower === 'google') return 'Gemini';
  if (lower === 'claude' || lower === 'anthropic') return 'Claude';
  if (lower === 'gpt' || lower === 'openai') return 'GPT';
  if (lower === 'other') return 'Other';
  return f;
}

function isValidPricingRateTriplet(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (
    typeof entry.input !== 'number' ||
    typeof entry.cache !== 'number' ||
    typeof entry.output !== 'number'
  ) {
    return false;
  }
  const { input, cache, output } = entry;
  if (!Number.isFinite(input) || input < 0 || input > 10000) return false;
  if (!Number.isFinite(cache) || cache < 0 || cache > 10000) return false;
  if (!Number.isFinite(output) || output < 0 || output > 10000) return false;
  if (input === 0 && output === 0) return false;
  return true;
}

function sanitizeOptionalImageOutputRate(val) {
  return typeof val === 'number' && Number.isFinite(val) && val > 0 && val <= 10000 ? val : null;
}

function sanitizePricingPhase(rawPhase) {
  if (!isValidPricingRateTriplet(rawPhase)) return null;
  let from = null;
  let fromMs = -Infinity;
  if (rawPhase.from !== undefined && rawPhase.from !== null) {
    if (typeof rawPhase.from !== 'string' || !rawPhase.from.trim()) return null;
    const parsedFrom = parseIsoMs(rawPhase.from.trim());
    if (!parsedFrom || parsedFrom <= 0) return null;
    from = rawPhase.from.trim();
    fromMs = parsedFrom;
  }
  let until = null;
  let untilMs = Infinity;
  if (rawPhase.until !== undefined && rawPhase.until !== null) {
    if (typeof rawPhase.until !== 'string' || !rawPhase.until.trim()) return null;
    const parsedUntil = parseIsoMs(rawPhase.until.trim());
    if (!parsedUntil || parsedUntil <= 0) return null;
    until = rawPhase.until.trim();
    untilMs = parsedUntil;
  }
  if (from === null && until === null) return null;
  if (fromMs >= untilMs) return null;
  const imageOutput = sanitizeOptionalImageOutputRate(rawPhase.imageOutput);
  return {
    ...(from !== null ? { from, fromMs } : {}),
    ...(until !== null ? { until, untilMs } : {}),
    input: rawPhase.input,
    cache: rawPhase.cache,
    output: rawPhase.output,
    ...(imageOutput !== null ? { imageOutput } : {}),
  };
}

function isValidPricingEntry(entry) {
  if (!isValidPricingRateTriplet(entry)) return false;
  if (typeof entry.short !== 'string' || !entry.short.trim()) return false;
  if (typeof entry.family !== 'string' || !entry.family.trim()) return false;
  return true;
}

function isValidPlaceholderEntry(entry) {
  if (!entry || typeof entry !== 'object') return false;
  if (typeof entry.modelId !== 'string' || !entry.modelId.trim()) return false;
  if (typeof entry.label !== 'string' || !entry.label.trim()) return false;
  return true;
}

export function sanitizeCatalogPayload(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pricing = {};
  let validPricingCount = 0;
  if (raw.pricing && typeof raw.pricing === 'object') {
    for (const [k, v] of Object.entries(raw.pricing)) {
      const key = String(k || '').trim();
      if (!key || !isValidPricingEntry(v)) continue;
      let phases = null;
      if (Array.isArray(v.phases)) {
        const cleanedPhases = v.phases.map(sanitizePricingPhase).filter(Boolean);
        if (cleanedPhases.length > 0) {
          phases = cleanedPhases;
        }
      }
      const imageOutput = sanitizeOptionalImageOutputRate(v.imageOutput);
      pricing[key] = {
        input: v.input,
        cache: v.cache,
        output: v.output,
        ...(imageOutput !== null ? { imageOutput } : {}),
        short: String(v.short).trim(),
        family: normalizeModelFamily(v.family),
        ...(phases ? { phases } : {}),
      };
      validPricingCount++;
    }
  }

  const placeholders = {};
  let validPlaceholderCount = 0;
  if (raw.placeholders && typeof raw.placeholders === 'object') {
    for (const [k, v] of Object.entries(raw.placeholders)) {
      const key = String(k || '').trim();
      if (!key || !isValidPlaceholderEntry(v)) continue;
      placeholders[key] = {
        modelId: String(v.modelId).trim(),
        label: String(v.label).trim(),
      };
      validPlaceholderCount++;
    }
  }

  if (validPricingCount === 0 && validPlaceholderCount === 0) {
    return null;
  }

  return {
    schemaVersion: Number(raw.schemaVersion || 1),
    catalogVersion:
      typeof raw.catalogVersion === 'string' && raw.catalogVersion.trim()
        ? raw.catalogVersion.trim()
        : null,
    updatedAt:
      typeof raw.updatedAt === 'string' && raw.updatedAt.trim() ? raw.updatedAt.trim() : null,
    pricing,
    placeholders,
  };
}

/**
 * 仅从本地随包 `pricing-catalog.json` 构建内存价格表（100% 离线只读）。
 */
export function rebuildActiveCatalog() {
  const localRaw = loadJson(LOCAL_CATALOG_FILE, null);
  const localCat = sanitizeCatalogPayload(localRaw);

  const nextPricing = {};
  const nextPlaceholders = {};
  let activeSource = 'builtin';
  let catalogVersion = 'builtin';
  let updatedAt = null;
  const installedVersion = readInstalledPluginVersion();

  if (localCat) {
    for (const [pk, pv] of Object.entries(localCat.pricing)) {
      nextPricing[pk] = pv;
    }
    Object.assign(nextPlaceholders, localCat.placeholders);
    activeSource = 'local';
    if (localCat.catalogVersion) catalogVersion = localCat.catalogVersion;
    if (localCat.updatedAt) updatedAt = localCat.updatedAt;
  }

  for (const k of Object.keys(MODEL_PRICING)) delete MODEL_PRICING[k];
  Object.assign(MODEL_PRICING, nextPricing);

  const boundarySet = new Set();
  for (const entry of Object.values(nextPricing)) {
    if (!Array.isArray(entry?.phases)) continue;
    for (const ph of entry.phases) {
      if (Number.isFinite(ph.fromMs) && ph.fromMs > 0) boundarySet.add(ph.fromMs);
      if (Number.isFinite(ph.untilMs) && ph.untilMs > 0) boundarySet.add(ph.untilMs);
    }
  }
  pricingPhaseBoundariesMs = Array.from(boundarySet).sort((a, b) => a - b);

  for (const k of Object.keys(PLACEHOLDER_MAP)) delete PLACEHOLDER_MAP[k];
  Object.assign(PLACEHOLDER_MAP, nextPlaceholders);
  pricingCatalogRevision += 1;

  cloudSyncState.source = activeSource;
  cloudSyncState.catalogVersion = catalogVersion;
  cloudSyncState.updatedAt = updatedAt;
  cloudSyncState.latestPluginVersion = installedVersion;
}

rebuildActiveCatalog();

export function getCloudStatus() {
  const currentPluginVersion = readInstalledPluginVersion();
  return {
    currentPluginVersion,
    latestPluginVersion: currentPluginVersion,
    updateAvailable: false,
    installMode: existsSync(join(PLUGIN_ROOT, '.git')) ? 'git' : 'zip',
    catalogVersion: cloudSyncState.catalogVersion || 'builtin',
    catalogUpdatedAt: cloudSyncState.updatedAt || null,
    lastSyncedAtMs: 0,
    source: cloudSyncState.source || 'builtin',
    modelCount: Object.keys(MODEL_PRICING).length,
    placeholderCount: Object.keys(PLACEHOLDER_MAP).length,
    isSyncing: false,
    lastSyncError: null,
    isUpdating: false,
    lastUpdateResult: null,
    lastUpdateError: null,
  };
}
