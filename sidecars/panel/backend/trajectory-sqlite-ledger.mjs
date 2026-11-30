/**
 * @fileoverview Incremental SQLite trajectory & permanent usage ledger engine (`trajectory-sqlite-ledger.mjs`).
 *
 * Architecture:
 * 1. Short-lived connections (`open -> WAL/NORMAL/busy_timeout -> tx -> close` in `finally`) prevent Windows
 *    file-handle lock retention (`EBUSY`) across Sidecar, `bridge-daemon.mjs`, and `standalone.mjs`.
 * 2. Two-tier step storage:
 *    - `accounting_json`: compact 21-slot tuple holding scalar billing/timing/model/anomaly fields; cold
 *      conversations keep only interned slim objects in V8 memory (`~80ms` startup for `57k+` steps).
 *    - `detail_json`: lossless remainder (`contextBreakdown`, `turnPrompt*`, ISO timestamps, context limits, etc.),
 *      lazily hydrated on demand (`~1ms`) only for active/inspected conversations via a 24-entry LRU.
 * 3. Step-level `O(delta)` incremental `UPSERT` with tail truncation (`DELETE ... WHERE pos >= ?`) on conversation
 *    undo/branching, plus `ledger_epoch` + `write_seq` cross-process WAL synchronization.
 */

import { existsSync, mkdirSync, renameSync, rmSync } from 'node:fs';
import { dirname } from 'node:path';
import { inferCompactionStepModels, normalizeCachedStep } from '../trajectory-metrics.mjs';
import { isPlainObject } from './http-helpers.mjs';
import {
  computeSqliteWalSig,
  getNodeSqliteDatabaseSync,
  isSqliteBusyError,
} from './sqlite-client.mjs';

export const LEDGER_SCHEMA_VERSION = '2';
const TSL_BUSY_TIMEOUT_WRITE_MS = 3000;
const TSL_BUSY_TIMEOUT_READ_MS = 1500;
const TSL_MAX_BUSY_ATTEMPTS = 3;
const TSL_QUOTA_OBS_MAX_ENTRIES = 500;

const TSL_FLAG_COMPACTION = 1 << 0;
const TSL_FLAG_IMAGE_GEN = 1 << 1;
const TSL_FLAG_COMPLETE = 1 << 2;
const TSL_FLAG_SPEED_ELIGIBLE = 1 << 3;
const TSL_FLAG_VISIBLE_TEXT = 1 << 4;
const TSL_FLAG_TOOL_CALLS = 1 << 5;

const TSL_CORE_STEP_KEYS = new Set([
  'stepIndex',
  'createdAtMs',
  'isCompactionStep',
  'isImageGenStep',
  'isComplete',
  'speedSampleEligible',
  'hasVisibleText',
  'hasToolCalls',
  'modelKey',
  'responseModel',
  'apiProvider',
  'modelDisplayName',
  'modelSource',
  'modelIdentityVersion',
  'inputTokens',
  'cacheReadTokens',
  'outputTokens',
  'thinkingTokens',
  'responseTokens',
  'totalDurationSec',
  'totalTokPerSec',
  'nativeTtftSec',
  'speedReason',
  'measurementVersion',
  'accountName',
  'anomaly',
]);

function tslCreateInternPool() {
  const pool = new Map();
  return function internString(val) {
    if (typeof val !== 'string' || val.length === 0) return '';
    if (val.length > 96) return val;
    const hit = pool.get(val);
    if (hit !== undefined) return hit;
    if (pool.size >= 4096) pool.clear();
    pool.set(val, val);
    return val;
  };
}

/**
 * Computes conversation-level `O(1)` step completeness and model-limit metadata
 * so scanner `toFetch` checks and `buildKnownUpstreamModelMap` never need to hydrate cold `detail_json`.
 *
 * @param {object[]} steps
 * @returns {{
 *   hasMissingStepFields: boolean,
 *   hasMissingTurnRailFields: boolean,
 *   hasAnyTurnIndex: boolean,
 *   hasIncompleteTiming: boolean,
 *   modelLimits: Array<[string, number, number]>,
 * }}
 */
export function computePrecomputedStepFlags(steps) {
  const list = Array.isArray(steps) ? steps : [];
  if (list.length === 0) {
    return {
      hasMissingStepFields: false,
      hasMissingTurnRailFields: false,
      hasAnyTurnIndex: false,
      hasAnyContextBreakdown: false,
      hasIncompleteTiming: false,
      modelLimits: [],
    };
  }
  const lastStep = list[list.length - 1];
  const lastHasContextBdProp = Boolean(
    lastStep && Object.prototype.hasOwnProperty.call(lastStep, 'contextBreakdown')
  );
  const lastHasTurnIdxProp = Boolean(
    lastStep && Object.prototype.hasOwnProperty.call(lastStep, 'turnIndex')
  );
  let missingResponseModel = false;
  let missingToolResultsTokens = false;
  let checkedLastBd = false;
  let hasAnyTurnIndex = false;
  let hasAnyContextBreakdown = false;
  let hasIncompleteTiming = false;
  const limitsMap = new Map();

  for (let i = list.length - 1; i >= 0; i -= 1) {
    const st = list[i];
    if (!st || typeof st !== 'object') continue;
    if (st.contextBreakdown && typeof st.contextBreakdown === 'object') {
      hasAnyContextBreakdown = true;
      if (!checkedLastBd) {
        checkedLastBd = true;
        missingToolResultsTokens = !Object.prototype.hasOwnProperty.call(
          st.contextBreakdown,
          'toolResultsTokens'
        );
      }
    }
    if (!Object.prototype.hasOwnProperty.call(st, 'responseModel')) {
      missingResponseModel = true;
    }
    if (st.turnIndex) {
      hasAnyTurnIndex = true;
    }
    if (st.speedReason === 'incomplete_or_invalid_timing') {
      hasIncompleteTiming = true;
    }
    if (
      !st.isCompactionStep &&
      !st.isImageGenStep &&
      Number(st.reportedContextLimitTokens) > 0 &&
      st.modelKey &&
      st.modelKey !== 'unknown'
    ) {
      const atMs = Number.isFinite(Number(st.createdAtMs)) ? Number(st.createdAtMs) : 0;
      const prev = limitsMap.get(st.modelKey);
      if (!prev || atMs > prev.at) {
        limitsMap.set(st.modelKey, {
          tokens: Number(st.reportedContextLimitTokens),
          at: atMs,
        });
      }
    }
  }

  const modelLimits = [];
  for (const [modelKey, info] of limitsMap.entries()) {
    modelLimits.push([modelKey, info.tokens, info.at]);
  }

  return {
    hasMissingStepFields: !lastHasContextBdProp || missingResponseModel || missingToolResultsTokens,
    hasMissingTurnRailFields: !lastHasTurnIdxProp,
    hasAnyTurnIndex,
    hasAnyContextBreakdown,
    hasIncompleteTiming,
    modelLimits,
  };
}

/**
 * Splits a full normalized step object into a compact 21-slot accounting tuple and an optional detail object.
 *
 * @param {object} step
 * @returns {{ accountingTuple: any[], detailObj: Record<string, any> | null }}
 */
export function splitStepForStorage(step) {
  const s = step && typeof step === 'object' ? step : {};
  let flags = 0;
  if (s.isCompactionStep) flags |= TSL_FLAG_COMPACTION;
  if (s.isImageGenStep) flags |= TSL_FLAG_IMAGE_GEN;
  if (s.isComplete) flags |= TSL_FLAG_COMPLETE;
  if (s.speedSampleEligible) flags |= TSL_FLAG_SPEED_ELIGIBLE;
  if (s.hasVisibleText) flags |= TSL_FLAG_VISIBLE_TEXT;
  if (s.hasToolCalls) flags |= TSL_FLAG_TOOL_CALLS;

  const accountingTuple = [
    s.stepIndex ?? null,
    Number(s.createdAtMs || 0),
    flags,
    s.modelKey || '',
    s.responseModel ?? '',
    s.apiProvider || '',
    s.modelDisplayName || '',
    s.modelSource || '',
    s.modelIdentityVersion ?? null,
    Number(s.inputTokens || 0),
    Number(s.cacheReadTokens || 0),
    Number(s.outputTokens || 0),
    Number(s.thinkingTokens || 0),
    s.responseTokens !== undefined && s.responseTokens !== null
      ? Number(s.responseTokens)
      : Math.max(0, Number(s.outputTokens || 0) - Number(s.thinkingTokens || 0)),
    s.totalDurationSec ?? null,
    s.totalTokPerSec ?? null,
    s.nativeTtftSec ?? null,
    s.speedReason ?? null,
    s.measurementVersion ?? null,
    s.accountName ?? null,
    s.anomaly ?? null,
  ];

  let detailObj = null;
  for (const key of Object.keys(s)) {
    if (TSL_CORE_STEP_KEYS.has(key)) continue;
    if (s[key] === undefined) continue;
    if (!detailObj) detailObj = {};
    detailObj[key] = s[key];
  }
  return { accountingTuple, detailObj };
}

/**
 * Rebuilds a fixed-shape slim step object from a compact accounting tuple (or legacy plain object).
 *
 * @param {any[] | Record<string, any>} rawAccounting
 * @param {(val: string) => string} [internFn]
 * @returns {object}
 */
function isSqliteCorruptError(err) {
  const msg = String(err?.message || err?.errstr || err?.code || '');
  return /SQLITE_CORRUPT|SQLITE_NOTADB|database disk image is malformed|file is not a database/i.test(
    msg
  );
}

function tslQuarantineCorruptDbFiles(sqliteFilePath) {
  if (!sqliteFilePath || !existsSync(sqliteFilePath)) return '';
  const stamp = Date.now();
  const quarantineBase = `${sqliteFilePath}.corrupt.${stamp}`;
  for (const suffix of ['', '-wal', '-shm']) {
    const src = `${sqliteFilePath}${suffix}`;
    if (!existsSync(src)) continue;
    try {
      renameSync(src, `${quarantineBase}${suffix}`);
    } catch {
      try {
        rmSync(src, { force: true });
      } catch {
        // Ignore cleanup failure
      }
    }
  }
  return quarantineBase;
}

export function buildSlimStepFromAccounting(rawAccounting, internFn = (v) => v || '') {
  if (!Array.isArray(rawAccounting)) {
    if (isPlainObject(rawAccounting)) {
      const { accountingTuple } = splitStepForStorage(rawAccounting);
      return buildSlimStepFromAccounting(accountingTuple, internFn);
    }
    return {};
  }
  const t = rawAccounting;
  const flags = Number(t[2] || 0);
  const slim = {
    stepIndex: t[0] ?? null,
    createdAtMs: Number(t[1] || 0),
    isCompactionStep: Boolean(flags & TSL_FLAG_COMPACTION),
    ...(flags & TSL_FLAG_IMAGE_GEN ? { isImageGenStep: true } : {}),
    isComplete: Boolean(flags & TSL_FLAG_COMPLETE),
    speedSampleEligible: Boolean(flags & TSL_FLAG_SPEED_ELIGIBLE),
    hasVisibleText: Boolean(flags & TSL_FLAG_VISIBLE_TEXT),
    hasToolCalls: Boolean(flags & TSL_FLAG_TOOL_CALLS),
    modelKey: internFn(t[3] || ''),
    responseModel: internFn(t[4] || ''),
    apiProvider: internFn(t[5] || ''),
    modelDisplayName: internFn(t[6] || ''),
    modelSource: internFn(t[7] || ''),
    modelIdentityVersion: t[8] ?? null,
    inputTokens: Number(t[9] || 0),
    cacheReadTokens: Number(t[10] || 0),
    outputTokens: Number(t[11] || 0),
    thinkingTokens: Number(t[12] || 0),
    responseTokens: Number(t[13] || 0),
    totalDurationSec: t[14] ?? null,
    totalTokPerSec: t[15] ?? null,
    nativeTtftSec: t[16] ?? null,
    speedReason: t[17] ? internFn(t[17]) : null,
    measurementVersion: t[18] ?? null,
  };
  if (t[19]) {
    slim.accountName = internFn(t[19]);
  }
  if (t[20]) {
    slim.anomaly = t[20];
  }
  Object.defineProperty(slim, '_isSlimStep', {
    value: true,
    enumerable: false,
    configurable: true,
    writable: true,
  });
  return slim;
}

/**
 * Merges a slim accounting step and parsed `detail_json` object into a complete step object.
 *
 * @param {object | any[]} accountingOrSlim
 * @param {Record<string, any> | null | undefined} detailObj
 * @param {(val: string) => string} [internFn]
 * @returns {object}
 */
export function mergeStepFromStorage(accountingOrSlim, detailObj, internFn) {
  const base = Array.isArray(accountingOrSlim)
    ? buildSlimStepFromAccounting(accountingOrSlim, internFn)
    : { ...(accountingOrSlim || {}) };
  if (detailObj && typeof detailObj === 'object' && !Array.isArray(detailObj)) {
    return { ...base, ...detailObj };
  }
  return base;
}

/**
 * Converts a hydrated in-memory step into its cold slim representation, releasing heavy `detail` properties.
 *
 * @param {object} step
 * @param {(val: string) => string} [internFn]
 * @returns {object}
 */
export function dehydrateStepForColdMemory(step, internFn) {
  const { accountingTuple } = splitStepForStorage(step);
  return buildSlimStepFromAccounting(accountingTuple, internFn);
}

function tslSerializeEntryHeader(entry) {
  const meta = {};
  for (const [k, v] of Object.entries(entry || {})) {
    if (k === 'steps' || k === '_coldSteps') continue;
    if (v !== undefined) meta[k] = v;
  }
  if (!meta._stepFlags && Array.isArray(entry?.steps) && !entry._coldSteps) {
    meta._stepFlags = computePrecomputedStepFlags(entry.steps);
  }
  return meta;
}

function tslWithSqliteConnection(dbPath, { readOnly = false }, fn) {
  const DatabaseSync = getNodeSqliteDatabaseSync();
  if (!DatabaseSync) {
    throw new Error('node:sqlite DatabaseSync unavailable');
  }
  if (!readOnly) {
    mkdirSync(dirname(dbPath), { recursive: true });
  }
  for (let attempt = 0; attempt < TSL_MAX_BUSY_ATTEMPTS; attempt += 1) {
    let db = null;
    try {
      db = readOnly ? new DatabaseSync(dbPath, { readOnly: true }) : new DatabaseSync(dbPath);
      if (readOnly) {
        db.exec(`PRAGMA busy_timeout = ${TSL_BUSY_TIMEOUT_READ_MS};`);
      } else {
        db.exec(
          `PRAGMA journal_mode = WAL; PRAGMA synchronous = NORMAL; PRAGMA busy_timeout = ${TSL_BUSY_TIMEOUT_WRITE_MS};`
        );
      }
      return fn(db);
    } catch (err) {
      if (attempt + 1 < TSL_MAX_BUSY_ATTEMPTS && isSqliteBusyError(err)) {
        continue;
      }
      throw err;
    } finally {
      if (db) {
        try {
          db.close();
        } catch {
          // Ignore close error
        }
      }
    }
  }
  return null;
}

function tslEnsureSchema(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ledger_meta (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS conversations (
      cascade_id TEXT PRIMARY KEY,
      lower_id TEXT NOT NULL UNIQUE,
      is_archived INTEGER NOT NULL DEFAULT 0,
      step_count INTEGER NOT NULL DEFAULT 0,
      write_seq INTEGER NOT NULL DEFAULT 0,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      meta_json TEXT NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_conv_write_seq ON conversations(write_seq);
    CREATE INDEX IF NOT EXISTS idx_conv_updated ON conversations(updated_at_ms);
    CREATE TABLE IF NOT EXISTS steps (
      cascade_id TEXT NOT NULL,
      pos INTEGER NOT NULL,
      accounting_json TEXT NOT NULL,
      detail_json TEXT,
      PRIMARY KEY (cascade_id, pos)
    );
    CREATE TABLE IF NOT EXISTS quota_bucket_state (
      bucket_key TEXT PRIMARY KEY,
      state_json TEXT NOT NULL,
      updated_at_ms INTEGER NOT NULL DEFAULT 0,
      state_seq INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS quota_shared_cache (
      cache_key TEXT PRIMARY KEY,
      fetched_at_ms INTEGER NOT NULL DEFAULT 0,
      payload_json TEXT NOT NULL,
      error_text TEXT,
      updated_at_ms INTEGER NOT NULL DEFAULT 0
    );
    CREATE TABLE IF NOT EXISTS quota_observations (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      ts_ms INTEGER NOT NULL,
      ts_iso TEXT NOT NULL,
      bucket_key TEXT NOT NULL,
      pool_key TEXT NOT NULL,
      win TEXT NOT NULL,
      event_kind TEXT NOT NULL,
      used_pct REAL NOT NULL,
      delta_used_pct REAL NOT NULL,
      cycle_cost_usd REAL NOT NULL,
      delta_cost_usd REAL NOT NULL,
      expected_pct REAL NOT NULL,
      excess_pct REAL NOT NULL,
      rate_pct_per_usd REAL,
      reserved_pct REAL NOT NULL,
      leases INTEGER NOT NULL,
      sess_10m INTEGER NOT NULL,
      cost_10m REAL NOT NULL
    );
    CREATE INDEX IF NOT EXISTS idx_quota_obs_ts ON quota_observations(ts_ms);
  `);
  const verRow = db
    .prepare("SELECT value FROM ledger_meta WHERE key = 'schema_version'")
    .get();
  if (!verRow || Number(verRow.value || 0) < Number(LEDGER_SCHEMA_VERSION)) {
    db.prepare("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('schema_version', ?)").run(
      LEDGER_SCHEMA_VERSION
    );
  }
  const epochRow = db
    .prepare("SELECT value FROM ledger_meta WHERE key = 'ledger_epoch'")
    .get();
  if (!epochRow) {
    db.prepare("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('ledger_epoch', '1')").run();
  }
  const seqRow = db
    .prepare("SELECT value FROM ledger_meta WHERE key = 'last_write_seq'")
    .get();
  if (!seqRow) {
    db.prepare("INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('last_write_seq', '0')").run();
  }
}

function tslReadMetaInt(db, key, fallback = 0) {
  const row = db.prepare('SELECT value FROM ledger_meta WHERE key = ?').get(key);
  const num = Number(row?.value);
  return Number.isFinite(num) && num >= 0 ? Math.floor(num) : fallback;
}

function tslArchiveLegacyJsonToBak(legacyJsonPath) {
  if (!legacyJsonPath || !existsSync(legacyJsonPath)) return;
  const bakPath = `${legacyJsonPath}.bak`;
  try {
    if (existsSync(bakPath)) {
      rmSync(bakPath, { force: true });
    }
    renameSync(legacyJsonPath, bakPath);
  } catch (err) {
    if (err && err.code === 'ENOENT') return;
  }
}

/**
 * Creates a short-connection SQLite trajectory ledger controller for one database file.
 *
 * @param {{
 *   sqliteFilePath: string,
 *   legacyJsonPath?: string,
 *   legacyQuotaStatePath?: string,
 *   loadJsonFn?: (filePath: string, fallback: any) => any,
 * }} options
 */
export function createTrajectorySqliteLedger({
  sqliteFilePath,
  legacyJsonPath = '',
  legacyQuotaStatePath = '',
  loadJsonFn = null,
}) {
  const internString = tslCreateInternPool();
  // Tracks per-conversation persisted signatures (`{ metaJson, stepSigs: string[] }`) for O(delta) step writes
  const persistedByLower = new Map();
  let localEpoch = 1;
  let localWriteSeq = 0;
  let lastSeenWalSig = '';
  let quotaSchemaReady = false;

  function refreshWalSigAfterOwnWrite() {
    lastSeenWalSig = computeSqliteWalSig(sqliteFilePath).sig;
  }

  function insertQuotaObservationRow(stmt, obs) {
    const tsMs = Number.isFinite(Number(obs?.tsMs))
      ? Math.floor(Number(obs.tsMs))
      : obs?.ts
        ? Date.parse(obs.ts) || Date.now()
        : Date.now();
    const tsIso = typeof obs?.ts === 'string' && obs.ts ? obs.ts : new Date(tsMs).toISOString();
    const rateVal =
      obs?.rate !== undefined && obs?.rate !== null && Number.isFinite(Number(obs.rate))
        ? Number(obs.rate)
        : null;
    stmt.run(
      tsMs,
      tsIso,
      String(obs?.bucketKey || ''),
      String(obs?.pool || ''),
      String(obs?.win || ''),
      String(obs?.event || 'idle'),
      Number(obs?.usedPct || 0),
      Number(obs?.dUsed || 0),
      Number(obs?.costUsd || 0),
      Number(obs?.dCost || 0),
      Number(obs?.expPct || 0),
      Number(obs?.excessPct || 0),
      rateVal,
      Number(obs?.rsvPct || 0),
      Math.max(0, Math.floor(Number(obs?.leases) || 0)),
      Math.max(0, Math.floor(Number(obs?.sess10m) || 0)),
      Number(obs?.cost10m || 0)
    );
  }

  function mapQuotaObservationRow(row) {
    return {
      ts: row.ts_iso || new Date(Number(row.ts_ms || 0)).toISOString(),
      pool: row.pool_key || '',
      win: row.win || '',
      event: row.event_kind || 'idle',
      usedPct: Number(row.used_pct || 0),
      dUsed: Number(row.delta_used_pct || 0),
      costUsd: Number(row.cycle_cost_usd || 0),
      dCost: Number(row.delta_cost_usd || 0),
      expPct: Number(row.expected_pct || 0),
      excessPct: Number(row.excess_pct || 0),
      rate: row.rate_pct_per_usd !== null && row.rate_pct_per_usd !== undefined
        ? Number(row.rate_pct_per_usd)
        : null,
      rsvPct: Number(row.reserved_pct || 0),
      leases: Number(row.leases || 0),
      sess10m: Number(row.sess_10m || 0),
      cost10m: Number(row.cost_10m || 0),
    };
  }

  function ensureQuotaSchemaAndMigrateCore() {
    const hasLegacyQuotaOnDisk = Boolean(
      legacyQuotaStatePath &&
        typeof loadJsonFn === 'function' &&
        existsSync(legacyQuotaStatePath)
    );
    const dbExists = existsSync(sqliteFilePath);
    if (quotaSchemaReady && !hasLegacyQuotaOnDisk && dbExists) {
      return;
    }

    if (dbExists && !hasLegacyQuotaOnDisk) {
      let alreadyV2 = false;
      tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
        const ver = tslReadMetaInt(db, 'schema_version', 1);
        if (ver >= Number(LEDGER_SCHEMA_VERSION)) {
          alreadyV2 = true;
        }
      });
      if (alreadyV2) {
        quotaSchemaReady = true;
        return;
      }
    }

    let shouldArchiveLegacyQuota = false;
    const bakQuotaPath = legacyQuotaStatePath ? `${legacyQuotaStatePath}.bak` : '';
    tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
      tslEnsureSchema(db);
      const migRow = db
        .prepare("SELECT value FROM ledger_meta WHERE key = 'migrated_legacy_quota_json'")
        .get();
      if (migRow?.value === '1') {
        if (hasLegacyQuotaOnDisk) {
          shouldArchiveLegacyQuota = true;
        }
        return;
      }

      let rawQuota = null;
      if (typeof loadJsonFn === 'function') {
        if (hasLegacyQuotaOnDisk) {
          rawQuota = loadJsonFn(legacyQuotaStatePath, null);
        } else if (!dbExists && bakQuotaPath && existsSync(bakQuotaPath)) {
          rawQuota = loadJsonFn(bakQuotaPath, null);
        }
      }

      db.exec('BEGIN IMMEDIATE');
      try {
        const migInTx = db
          .prepare("SELECT value FROM ledger_meta WHERE key = 'migrated_legacy_quota_json'")
          .get();
        if (migInTx?.value !== '1') {
          const nowMs = Date.now();
          if (rawQuota && isPlainObject(rawQuota)) {
            const rawVersion = Number(rawQuota.version) || 1;
            if (rawQuota.buckets && isPlainObject(rawQuota.buckets)) {
              const insBucket = db.prepare(`
                INSERT OR IGNORE INTO quota_bucket_state (bucket_key, state_json, updated_at_ms, state_seq)
                VALUES (?, ?, ?, 1)
              `);
              for (const [bKey, bVal] of Object.entries(rawQuota.buckets)) {
                if (!bKey || !isPlainObject(bVal)) continue;
                const payload = rawVersion !== 2 ? { ...bVal, _schemaVersion: rawVersion } : bVal;
                insBucket.run(String(bKey), JSON.stringify(payload), nowMs);
              }
            }
            if (Array.isArray(rawQuota.events) && rawQuota.events.length > 0) {
              const cntRow = db.prepare('SELECT COUNT(*) AS cnt FROM quota_observations').get();
              if (Number(cntRow?.cnt || 0) === 0) {
                const insObs = db.prepare(`
                  INSERT INTO quota_observations (
                    ts_ms, ts_iso, bucket_key, pool_key, win, event_kind,
                    used_pct, delta_used_pct, cycle_cost_usd, delta_cost_usd,
                    expected_pct, excess_pct, rate_pct_per_usd, reserved_pct,
                    leases, sess_10m, cost_10m
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
                `);
                const recent = rawQuota.events
                  .filter((e) => e && typeof e === 'object' && typeof e.ts === 'string')
                  .slice(-TSL_QUOTA_OBS_MAX_ENTRIES);
                for (const ev of recent) {
                  insertQuotaObservationRow(insObs, ev);
                }
              }
            }
          }
          db.prepare(
            "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('migrated_legacy_quota_json', '1')"
          ).run();
        }
        db.exec('COMMIT');
        if (hasLegacyQuotaOnDisk) {
          shouldArchiveLegacyQuota = true;
        }
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw err;
      }
    });

    if (shouldArchiveLegacyQuota && legacyQuotaStatePath) {
      tslArchiveLegacyJsonToBak(legacyQuotaStatePath);
    }
    quotaSchemaReady = true;
  }

  function ensureQuotaSchemaAndMigrateIfNeeded() {
    try {
      ensureQuotaSchemaAndMigrateCore();
    } catch (err) {
      if (!isSqliteCorruptError(err)) {
        throw err;
      }
      quotaSchemaReady = false;
      persistedByLower.clear();
      const quarantined = tslQuarantineCorruptDbFiles(sqliteFilePath);
      console.error(
        `Quarantined corrupt SQLite trajectory ledger (${quarantined || sqliteFilePath}): ${err.message}`
      );
      ensureQuotaSchemaAndMigrateCore();
    }
  }

  function normalizeLegacyEntriesForMigration(rawLoaded) {
    const dedupedByLower = new Map();
    if (!isPlainObject(rawLoaded)) return dedupedByLower;
    for (const [rawId, rawEntry] of Object.entries(rawLoaded)) {
      const id = String(rawId || '').trim();
      const lower = id.toLowerCase();
      if (!lower || !isPlainObject(rawEntry)) continue;
      const rawSteps = Array.isArray(rawEntry.steps) ? rawEntry.steps.filter(isPlainObject) : [];
      const normalized = inferCompactionStepModels(
        rawSteps.map((s) => normalizeCachedStep(s)).filter(Boolean)
      );
      const canonId = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(id)
        ? lower
        : id;
      const prev = dedupedByLower.get(lower);
      if (!prev || normalized.length >= prev.entry.steps.length) {
        dedupedByLower.set(lower, {
          cascadeId: canonId,
          lowerId: lower,
          entry: { ...rawEntry, steps: normalized },
        });
      }
    }
    return dedupedByLower;
  }

  function openAndHydrateInitialCore() {
    let migratedLegacy = false;
    const bakJsonPath = legacyJsonPath ? `${legacyJsonPath}.bak` : '';
    const hasLegacyJsonOnDisk = Boolean(
      legacyJsonPath && typeof loadJsonFn === 'function' && existsSync(legacyJsonPath)
    );
    const dbExistsBefore = existsSync(sqliteFilePath);

    if (!dbExistsBefore || hasLegacyJsonOnDisk) {
      tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
        tslEnsureSchema(db);
        const migRow = db
          .prepare("SELECT value FROM ledger_meta WHERE key = 'migrated_legacy_json'")
          .get();
        if (migRow?.value === '1') return;

        let rawLoaded = null;
        if (typeof loadJsonFn === 'function') {
          if (legacyJsonPath && existsSync(legacyJsonPath)) {
            rawLoaded = loadJsonFn(legacyJsonPath, null);
          } else if (!dbExistsBefore && bakJsonPath && existsSync(bakJsonPath)) {
            rawLoaded = loadJsonFn(bakJsonPath, null);
          }
        }

        db.exec('BEGIN IMMEDIATE');
        try {
          const migRowInTx = db
            .prepare("SELECT value FROM ledger_meta WHERE key = 'migrated_legacy_json'")
            .get();
          if (migRowInTx?.value !== '1') {
            let seq = tslReadMetaInt(db, 'last_write_seq', 0);
            const nowMs = Date.now();
            if (rawLoaded && isPlainObject(rawLoaded)) {
              const deduped = normalizeLegacyEntriesForMigration(rawLoaded);
              const insConv = db.prepare(`
                INSERT OR REPLACE INTO conversations (
                  cascade_id, lower_id, is_archived, step_count, write_seq, updated_at_ms, meta_json
                ) VALUES (?, ?, ?, ?, ?, ?, ?)
              `);
              const insStep = db.prepare(`
                INSERT OR REPLACE INTO steps (cascade_id, pos, accounting_json, detail_json)
                VALUES (?, ?, ?, ?)
              `);
              for (const { cascadeId, lowerId, entry } of deduped.values()) {
                seq += 1;
                const steps = entry.steps || [];
                const header = tslSerializeEntryHeader(entry);
                const metaJson = JSON.stringify(header);
                const archivedInt = entry.archived ? 1 : 0;
                insConv.run(cascadeId, lowerId, archivedInt, steps.length, seq, nowMs, metaJson);
                const stepSigs = new Array(steps.length);
                for (let pos = 0; pos < steps.length; pos += 1) {
                  const { accountingTuple, detailObj } = splitStepForStorage(steps[pos]);
                  const accJson = JSON.stringify(accountingTuple);
                  const detJson = detailObj ? JSON.stringify(detailObj) : null;
                  insStep.run(cascadeId, pos, accJson, detJson);
                  stepSigs[pos] = detJson ? `${accJson}\n${detJson}` : accJson;
                }
                persistedByLower.set(lowerId, {
                  cascadeId,
                  metaJson,
                  archivedInt,
                  stepSigs,
                });
              }
              migratedLegacy = true;
            }
            db.prepare(
              "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('last_write_seq', ?)"
            ).run(String(seq));
            db.prepare(
              "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('migrated_legacy_json', '1')"
            ).run();
          }
          db.exec('COMMIT');
        } catch (err) {
          try {
            db.exec('ROLLBACK');
          } catch {
            // Ignore rollback error
          }
          throw err;
        }
      });

      if (migratedLegacy || hasLegacyJsonOnDisk) {
        tslArchiveLegacyJsonToBak(legacyJsonPath);
      }
    }

    ensureQuotaSchemaAndMigrateCore();
    return hydrateAllSlimFromDb();
  }

  /**
   * Initializes schema, migrates legacy `.json` inside a single `BEGIN IMMEDIATE` transaction if needed,
   * self-heals corrupted SQLite images by quarantining `.corrupt.<ts>` and recovering from `.json.bak`,
   * and hydrates all conversations in cold slim accounting mode.
   */
  function openAndHydrateInitial() {
    try {
      return openAndHydrateInitialCore();
    } catch (err) {
      if (!isSqliteCorruptError(err)) {
        throw err;
      }
      quotaSchemaReady = false;
      persistedByLower.clear();
      const quarantined = tslQuarantineCorruptDbFiles(sqliteFilePath);
      console.error(
        `Quarantined corrupt SQLite trajectory ledger (${quarantined || sqliteFilePath}): ${err.message}`
      );
      return openAndHydrateInitialCore();
    }
  }

  function hydrateAllSlimFromDb() {
    if (!existsSync(sqliteFilePath)) {
      localEpoch = 1;
      localWriteSeq = 0;
      lastSeenWalSig = '';
      return { cacheObj: Object.create(null) };
    }
    const cacheObj = Object.create(null);
    tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      localEpoch = tslReadMetaInt(db, 'ledger_epoch', 1);
      localWriteSeq = tslReadMetaInt(db, 'last_write_seq', 0);
      const convRows = db
        .prepare(
          'SELECT cascade_id, lower_id, is_archived, step_count, meta_json FROM conversations'
        )
        .all();
      const stepRows = db
        .prepare('SELECT cascade_id, pos, accounting_json FROM steps ORDER BY cascade_id, pos ASC')
        .all();

      for (const row of convRows) {
        let meta = {};
        try {
          meta = JSON.parse(row.meta_json) || {};
        } catch {
          meta = {};
        }
        const entry = {
          ...meta,
          ...(row.is_archived ? { archived: true } : {}),
          _coldSteps: true,
          steps: [],
        };
        if (!row.is_archived && entry.archived) {
          delete entry.archived;
        }
        cacheObj[row.cascade_id] = entry;
        if (!persistedByLower.has(row.lower_id)) {
          persistedByLower.set(row.lower_id, {
            cascadeId: row.cascade_id,
            metaJson: row.meta_json,
            archivedInt: row.is_archived ? 1 : 0,
            stepSigs: null,
          });
        }
      }

      for (const sRow of stepRows) {
        const target = cacheObj[sRow.cascade_id];
        if (!target) continue;
        let parsedAcc = null;
        try {
          parsedAcc = JSON.parse(sRow.accounting_json);
        } catch {
          continue;
        }
        target.steps.push(buildSlimStepFromAccounting(parsedAcc, internString));
      }
    });
    lastSeenWalSig = computeSqliteWalSig(sqliteFilePath).sig;
    return { cacheObj };
  }

  /**
   * Synchronously hydrates full `detail_json` rows for a single cold conversation (`<1.5ms`).
   *
   * @param {string} cascadeId
   * @param {object} currentEntry
   * @returns {object[] | null}
   */
  function loadHydratedStepsForConversation(cascadeId, currentEntry) {
    if (!cascadeId || !currentEntry || !existsSync(sqliteFilePath)) return null;
    const slimSteps = Array.isArray(currentEntry.steps) ? currentEntry.steps : [];
    if (slimSteps.length === 0) return [];

    return tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      const lower = String(cascadeId).toLowerCase();
      const convRow = db
        .prepare('SELECT cascade_id FROM conversations WHERE lower_id = ?')
        .get(lower);
      const dbCid = convRow?.cascade_id || cascadeId;
      const detailRows = db
        .prepare(
          'SELECT pos, accounting_json, detail_json FROM steps WHERE cascade_id = ? ORDER BY pos ASC'
        )
        .all(dbCid);
      if (!detailRows || detailRows.length === 0) {
        return slimSteps.map((s) => ({ ...s }));
      }
      const hydrated = new Array(detailRows.length);
      const hydratedStepSigs = new Array(detailRows.length);
      let posAligned = true;
      for (let i = 0; i < detailRows.length; i += 1) {
        const r = detailRows[i];
        if (Number(r.pos) !== i) {
          posAligned = false;
        }
        let acc = null;
        let det = null;
        try {
          acc = JSON.parse(r.accounting_json);
        } catch {
          acc = slimSteps[i] || {};
        }
        if (r.detail_json) {
          try {
            det = JSON.parse(r.detail_json);
          } catch {
            det = null;
          }
        }
        hydratedStepSigs[i] = r.detail_json
          ? `${r.accounting_json}\n${r.detail_json}`
          : String(r.accounting_json || '');
        hydrated[i] = mergeStepFromStorage(acc, det, internString);
      }
      if (posAligned) {
        const prevDigest = persistedByLower.get(lower);
        if (prevDigest && prevDigest.cascadeId === dbCid && !prevDigest.stepSigs) {
          prevDigest.stepSigs = hydratedStepSigs;
        }
      }
      return hydrated;
    });
  }

  /**
   * Persists dirty conversations and removals incrementally inside a single `BEGIN IMMEDIATE` transaction.
   *
   * @param {{
   *   upserts: Array<{ cascadeId: string, entry: object }>,
   *   removals: string[],
   *   bumpEpoch?: boolean,
   * }} batch
   */
  function flushDeltaBatch({ upserts = [], removals = [], bumpEpoch = false } = {}) {
    if (upserts.length === 0 && removals.length === 0 && !bumpEpoch) {
      return true;
    }
    tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
      tslEnsureSchema(db);
      db.exec('BEGIN IMMEDIATE');
      try {
        let seq = tslReadMetaInt(db, 'last_write_seq', localWriteSeq);
        let epoch = tslReadMetaInt(db, 'ledger_epoch', localEpoch);
        const nowMs = Date.now();

        if (bumpEpoch || removals.length > 0) {
          epoch += 1;
          db.prepare(
            "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('ledger_epoch', ?)"
          ).run(String(epoch));
        }

        if (removals.length > 0) {
          const selByLower = db.prepare(
            'SELECT cascade_id FROM conversations WHERE lower_id = ?'
          );
          const delSteps = db.prepare('DELETE FROM steps WHERE cascade_id = ?');
          const delConv = db.prepare('DELETE FROM conversations WHERE lower_id = ?');
          for (const rawRem of removals) {
            const lower = String(rawRem || '').toLowerCase();
            if (!lower) continue;
            const existing = selByLower.get(lower);
            if (existing?.cascade_id) {
              delSteps.run(existing.cascade_id);
            }
            delSteps.run(rawRem);
            delConv.run(lower);
            persistedByLower.delete(lower);
          }
        }

        if (upserts.length > 0) {
          const selExisting = db.prepare(
            'SELECT cascade_id, step_count FROM conversations WHERE lower_id = ?'
          );
          const upConv = db.prepare(`
            INSERT OR REPLACE INTO conversations (
              cascade_id, lower_id, is_archived, step_count, write_seq, updated_at_ms, meta_json
            ) VALUES (?, ?, ?, ?, ?, ?, ?)
          `);
          const upStep = db.prepare(`
            INSERT OR REPLACE INTO steps (cascade_id, pos, accounting_json, detail_json)
            VALUES (?, ?, ?, ?)
          `);
          const upSlimStepKeepDetail = db.prepare(`
            INSERT INTO steps (cascade_id, pos, accounting_json, detail_json)
            VALUES (?, ?, ?, NULL)
            ON CONFLICT(cascade_id, pos) DO UPDATE SET
              accounting_json = excluded.accounting_json
          `);
          const truncSteps = db.prepare('DELETE FROM steps WHERE cascade_id = ? AND pos >= ?');
          const rekeyStepsCid = db.prepare('UPDATE steps SET cascade_id = ? WHERE cascade_id = ?');

          for (const { cascadeId, entry } of upserts) {
            if (!cascadeId || !entry || typeof entry !== 'object') continue;
            const lower = String(cascadeId).toLowerCase();
            const prevDbRow = selExisting.get(lower);
            if (prevDbRow?.cascade_id && prevDbRow.cascade_id !== cascadeId) {
              rekeyStepsCid.run(cascadeId, prevDbRow.cascade_id);
            }

            const prevDigest = persistedByLower.get(lower) || null;
            const header = tslSerializeEntryHeader(entry);
            const metaJson = JSON.stringify(header);
            const archivedInt = entry.archived ? 1 : 0;
            const steps = Array.isArray(entry.steps) ? entry.steps : [];

            // When an entry is still in `_coldSteps` mode (only metadata such as `signature`, `title`,
            // `workspaceUri`, or `archived` changed without hydrating `detail_json`), NEVER overwrite
            // `detail_json` with NULL or truncate newer steps written concurrently by a peer process.
            if (entry._coldSteps) {
              if (prevDbRow) {
                const preservedStepCount = Math.max(steps.length, Number(prevDbRow.step_count || 0));
                if (
                  prevDigest &&
                  prevDigest.cascadeId === cascadeId &&
                  prevDigest.metaJson === metaJson &&
                  prevDigest.archivedInt === archivedInt &&
                  prevDbRow.cascade_id === cascadeId &&
                  Number(prevDbRow.step_count || 0) === preservedStepCount
                ) {
                  continue;
                }
                seq += 1;
                upConv.run(cascadeId, lower, archivedInt, preservedStepCount, seq, nowMs, metaJson);
                persistedByLower.set(lower, {
                  cascadeId,
                  metaJson,
                  archivedInt,
                  stepSigs:
                    preservedStepCount === steps.length ? prevDigest?.stepSigs || null : null,
                });
                continue;
              }

              // Cold entry flushed when row was absent in `conversations` (e.g. after external reset):
              // insert accounting tuples without ever clobbering any existing `detail_json`.
              for (let pos = 0; pos < steps.length; pos += 1) {
                const { accountingTuple } = splitStepForStorage(steps[pos]);
                upSlimStepKeepDetail.run(cascadeId, pos, JSON.stringify(accountingTuple));
              }
              seq += 1;
              upConv.run(cascadeId, lower, archivedInt, steps.length, seq, nowMs, metaJson);
              persistedByLower.set(lower, {
                cascadeId,
                metaJson,
                archivedInt,
                stepSigs: null,
              });
              continue;
            }

            const prevStepSigs =
              prevDigest?.cascadeId === cascadeId && Array.isArray(prevDigest.stepSigs)
                ? prevDigest.stepSigs
                : null;
            const nextStepSigs = new Array(steps.length);
            let anyStepWritten = false;

            for (let pos = 0; pos < steps.length; pos += 1) {
              const rawStep = steps[pos];
              const { accountingTuple, detailObj } = splitStepForStorage(rawStep);
              const accJson = JSON.stringify(accountingTuple);
              const detJson = detailObj ? JSON.stringify(detailObj) : null;
              const isUnexpandedSlim = Boolean(rawStep?._isSlimStep === true && detJson === null);
              const sig = detJson ? `${accJson}\n${detJson}` : accJson;
              nextStepSigs[pos] = sig;
              if (!prevStepSigs || prevStepSigs[pos] !== sig) {
                if (isUnexpandedSlim) {
                  upSlimStepKeepDetail.run(cascadeId, pos, accJson);
                } else {
                  upStep.run(cascadeId, pos, accJson, detJson);
                }
                anyStepWritten = true;
              }
            }

            const prevCount = prevDbRow
              ? Number(prevDbRow.step_count || 0)
              : prevStepSigs
                ? prevStepSigs.length
                : 0;
            if (steps.length < prevCount) {
              truncSteps.run(cascadeId, steps.length);
              anyStepWritten = true;
            }

            if (
              anyStepWritten ||
              !prevDigest ||
              prevDigest.cascadeId !== cascadeId ||
              prevDigest.metaJson !== metaJson ||
              prevDigest.archivedInt !== archivedInt ||
              prevCount !== steps.length
            ) {
              seq += 1;
              upConv.run(cascadeId, lower, archivedInt, steps.length, seq, nowMs, metaJson);
            }

            persistedByLower.set(lower, {
              cascadeId,
              metaJson,
              archivedInt,
              stepSigs: nextStepSigs,
            });
          }
        }

        db.prepare(
          "INSERT OR REPLACE INTO ledger_meta (key, value) VALUES ('last_write_seq', ?)"
        ).run(String(seq));
        db.exec('COMMIT');
        localEpoch = epoch;
        localWriteSeq = seq;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw err;
      }
    });

    refreshWalSigAfterOwnWrite();
    return true;
  }

  /**
   * Checks WAL composite signature and pulls incremental updates or epoch resets written by peer processes.
   *
   * @returns {{
   *   changed: boolean,
   *   fullReset?: boolean,
   *   cacheObj?: Record<string, any>,
   *   updatedEntries?: Array<{ cascadeId: string, lowerId: string, entry: object }>,
   * }}
   */
  function syncExternalChangesIfNeeded() {
    const walInfo = computeSqliteWalSig(sqliteFilePath);
    if (!walInfo.exists || !walInfo.sig || walInfo.sig === lastSeenWalSig) {
      return { changed: false };
    }

    let fullResetNeeded = false;
    const updatedEntries = [];

    tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      const dbEpoch = tslReadMetaInt(db, 'ledger_epoch', 1);
      const dbSeq = tslReadMetaInt(db, 'last_write_seq', 0);
      if (dbEpoch !== localEpoch) {
        fullResetNeeded = true;
        return;
      }
      if (dbSeq <= localWriteSeq) {
        localWriteSeq = dbSeq;
        return;
      }
      const changedConvs = db
        .prepare(
          `SELECT cascade_id, lower_id, is_archived, step_count, write_seq, meta_json
           FROM conversations
           WHERE write_seq > ?
           ORDER BY write_seq ASC`
        )
        .all(localWriteSeq);
      const selSteps = db.prepare(
        'SELECT pos, accounting_json FROM steps WHERE cascade_id = ? ORDER BY pos ASC'
      );
      for (const row of changedConvs) {
        let meta = {};
        try {
          meta = JSON.parse(row.meta_json) || {};
        } catch {
          meta = {};
        }
        const sRows = selSteps.all(row.cascade_id);
        const slimSteps = [];
        for (const sr of sRows) {
          try {
            slimSteps.push(buildSlimStepFromAccounting(JSON.parse(sr.accounting_json), internString));
          } catch {
            // Skip malformed step JSON
          }
        }
        const entry = {
          ...meta,
          ...(row.is_archived ? { archived: true } : {}),
          _coldSteps: true,
          steps: slimSteps,
        };
        if (!row.is_archived && entry.archived) {
          delete entry.archived;
        }
        persistedByLower.set(row.lower_id, {
          cascadeId: row.cascade_id,
          metaJson: row.meta_json,
          archivedInt: row.is_archived ? 1 : 0,
          stepSigs: null,
        });
        updatedEntries.push({
          cascadeId: row.cascade_id,
          lowerId: row.lower_id,
          entry,
        });
      }
      localWriteSeq = dbSeq;
    });

    if (fullResetNeeded) {
      persistedByLower.clear();
      const full = hydrateAllSlimFromDb();
      return { changed: true, fullReset: true, cacheObj: full.cacheObj };
    }

    lastSeenWalSig = walInfo.sig;
    if (updatedEntries.length === 0) {
      return { changed: false };
    }
    return { changed: true, fullReset: false, updatedEntries };
  }

  function getSqliteWalSig() {
    return computeSqliteWalSig(sqliteFilePath).sig || '';
  }

  function readSharedQuotaCache(cacheKey) {
    if (!cacheKey) return null;
    ensureQuotaSchemaAndMigrateIfNeeded();
    if (!existsSync(sqliteFilePath)) return null;
    return tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      const row = db
        .prepare(
          'SELECT cache_key, fetched_at_ms, payload_json, error_text, updated_at_ms FROM quota_shared_cache WHERE cache_key = ?'
        )
        .get(String(cacheKey));
      if (!row) return null;
      let parsedData = null;
      try {
        parsedData = row.payload_json ? JSON.parse(row.payload_json) : null;
      } catch {
        parsedData = null;
      }
      return {
        cacheKey: row.cache_key,
        fetchedAtMs: Number(row.fetched_at_ms || 0),
        data: parsedData && typeof parsedData === 'object' ? parsedData : null,
        errorText: row.error_text || null,
        updatedAtMs: Number(row.updated_at_ms || 0),
      };
    });
  }

  function writeSharedQuotaCache({
    cacheKey,
    fetchedAtMs = 0,
    data = null,
    errorText = null,
    minFreshGapMs = 0,
    forceOverwrite = false,
  } = {}) {
    if (!cacheKey || !data || typeof data !== 'object') {
      return { written: false, existing: null };
    }
    ensureQuotaSchemaAndMigrateIfNeeded();
    const safeFetchedAt = Math.max(0, Math.floor(Number(fetchedAtMs) || Date.now()));
    const safeMinGap = Math.max(0, Math.floor(Number(minFreshGapMs) || 0));
    const nowMs = Date.now();
    return tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
      tslEnsureSchema(db);
      db.exec('BEGIN IMMEDIATE');
      try {
        const existingRow = db
          .prepare(
            'SELECT cache_key, fetched_at_ms, payload_json, error_text, updated_at_ms FROM quota_shared_cache WHERE cache_key = ?'
          )
          .get(String(cacheKey));
        if (!forceOverwrite && existingRow && Number(existingRow.fetched_at_ms || 0) > 0) {
          const prevTs = Number(existingRow.fetched_at_ms || 0);
          let prevData = null;
          try {
            prevData = existingRow.payload_json ? JSON.parse(existingRow.payload_json) : null;
          } catch {
            prevData = null;
          }
          const isOlder = safeFetchedAt < prevTs;
          const isWithinAntiHerdGap = safeMinGap > 0 && safeFetchedAt - prevTs < safeMinGap;
          if (prevData && typeof prevData === 'object' && (isOlder || isWithinAntiHerdGap)) {
            db.exec('COMMIT');
            return {
              written: false,
              existing: {
                cacheKey: existingRow.cache_key,
                fetchedAtMs: prevTs,
                data: prevData,
                errorText: existingRow.error_text || null,
                updatedAtMs: Number(existingRow.updated_at_ms || 0),
              },
            };
          }
        }
        db.prepare(`
          INSERT OR REPLACE INTO quota_shared_cache (
            cache_key, fetched_at_ms, payload_json, error_text, updated_at_ms
          ) VALUES (?, ?, ?, ?, ?)
        `).run(
          String(cacheKey),
          safeFetchedAt,
          JSON.stringify(data),
          errorText ? String(errorText) : null,
          nowMs
        );
        db.exec('COMMIT');
        return {
          written: true,
          fetchedAtMs: safeFetchedAt,
          data,
        };
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw err;
      }
    });
  }

  function clearSharedQuotaCache(cacheKeyPrefix = '') {
    if (!existsSync(sqliteFilePath)) return true;
    ensureQuotaSchemaAndMigrateIfNeeded();
    tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
      tslEnsureSchema(db);
      db.exec('BEGIN IMMEDIATE');
      try {
        if (cacheKeyPrefix) {
          db.prepare('DELETE FROM quota_shared_cache WHERE cache_key LIKE ?').run(
            `${String(cacheKeyPrefix)}%`
          );
        } else {
          db.prepare('DELETE FROM quota_shared_cache').run();
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw err;
      }
    });
    return true;
  }

  function readQuotaBucketStates(keyPrefix = '') {
    ensureQuotaSchemaAndMigrateIfNeeded();
    if (!existsSync(sqliteFilePath)) {
      return { buckets: [], maxStateSeq: 0, walSig: '' };
    }
    const walSig = computeSqliteWalSig(sqliteFilePath).sig || '';
    return tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      const rows = keyPrefix
        ? db
            .prepare(
              'SELECT bucket_key, state_json, updated_at_ms, state_seq FROM quota_bucket_state WHERE bucket_key LIKE ?'
            )
            .all(`${String(keyPrefix)}%`)
        : db
            .prepare('SELECT bucket_key, state_json, updated_at_ms, state_seq FROM quota_bucket_state')
            .all();
      let maxStateSeq = 0;
      const buckets = [];
      for (const row of rows) {
        const seq = Number(row.state_seq || 0);
        if (seq > maxStateSeq) maxStateSeq = seq;
        let state = null;
        let corrupt = false;
        try {
          const parsed = JSON.parse(row.state_json);
          if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
            state = parsed;
          } else {
            corrupt = true;
          }
        } catch {
          corrupt = true;
        }
        buckets.push({
          bucketKey: row.bucket_key,
          state,
          corrupt,
          updatedAtMs: Number(row.updated_at_ms || 0),
          stateSeq: seq,
        });
      }
      return { buckets, maxStateSeq, walSig };
    });
  }

  function readQuotaObservations(limit = TSL_QUOTA_OBS_MAX_ENTRIES, keyPrefix = '') {
    ensureQuotaSchemaAndMigrateIfNeeded();
    if (!existsSync(sqliteFilePath)) return [];
    const safeLimit = Math.max(1, Math.min(TSL_QUOTA_OBS_MAX_ENTRIES, Math.floor(Number(limit) || TSL_QUOTA_OBS_MAX_ENTRIES)));
    return tslWithSqliteConnection(sqliteFilePath, { readOnly: true }, (db) => {
      const rows = keyPrefix
        ? db
            .prepare(
              `SELECT ts_ms, ts_iso, bucket_key, pool_key, win, event_kind,
                      used_pct, delta_used_pct, cycle_cost_usd, delta_cost_usd,
                      expected_pct, excess_pct, rate_pct_per_usd, reserved_pct,
                      leases, sess_10m, cost_10m
               FROM quota_observations
               WHERE bucket_key LIKE ?
               ORDER BY id DESC
               LIMIT ?`
            )
            .all(`${String(keyPrefix)}%`, safeLimit)
        : db
            .prepare(
              `SELECT ts_ms, ts_iso, bucket_key, pool_key, win, event_kind,
                      used_pct, delta_used_pct, cycle_cost_usd, delta_cost_usd,
                      expected_pct, excess_pct, rate_pct_per_usd, reserved_pct,
                      leases, sess_10m, cost_10m
               FROM quota_observations
               ORDER BY id DESC
               LIMIT ?`
            )
            .all(safeLimit);
      rows.reverse();
      return rows.map(mapQuotaObservationRow);
    });
  }

  function transactQuotaState(fn) {
    if (typeof fn !== 'function') return null;
    ensureQuotaSchemaAndMigrateIfNeeded();
    return tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
      tslEnsureSchema(db);
      db.exec('BEGIN IMMEDIATE');
      try {
        const selBucket = db.prepare(
          'SELECT bucket_key, state_json, updated_at_ms, state_seq FROM quota_bucket_state WHERE bucket_key = ?'
        );
        const upBucket = db.prepare(`
          INSERT OR REPLACE INTO quota_bucket_state (bucket_key, state_json, updated_at_ms, state_seq)
          VALUES (?, ?, ?, ?)
        `);
        const insObs = db.prepare(`
          INSERT INTO quota_observations (
            ts_ms, ts_iso, bucket_key, pool_key, win, event_kind,
            used_pct, delta_used_pct, cycle_cost_usd, delta_cost_usd,
            expected_pct, excess_pct, rate_pct_per_usd, reserved_pct,
            leases, sess_10m, cost_10m
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        `);
        const seqCache = new Map();
        let insertedObsCount = 0;

        const tx = {
          getBucket(bucketKey) {
            const row = selBucket.get(String(bucketKey));
            if (!row) return null;
            const seq = Number(row.state_seq || 0);
            seqCache.set(String(bucketKey), seq);
            try {
              const parsed = JSON.parse(row.state_json);
              if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                return {
                  bucketKey: row.bucket_key,
                  state: parsed,
                  corrupt: false,
                  updatedAtMs: Number(row.updated_at_ms || 0),
                  stateSeq: seq,
                };
              }
            } catch {
              // Corrupt JSON row
            }
            return {
              bucketKey: row.bucket_key,
              state: null,
              corrupt: true,
              updatedAtMs: Number(row.updated_at_ms || 0),
              stateSeq: seq,
            };
          },
          putBucket(bucketKey, stateObj, nowMs = Date.now()) {
            const k = String(bucketKey);
            let prevSeq = seqCache.get(k);
            if (prevSeq === undefined) {
              const row = selBucket.get(k);
              prevSeq = Number(row?.state_seq || 0);
            }
            const nextSeq = prevSeq + 1;
            seqCache.set(k, nextSeq);
            upBucket.run(k, JSON.stringify(stateObj), Math.floor(Number(nowMs) || Date.now()), nextSeq);
            return nextSeq;
          },
          appendObservation(obs) {
            insertQuotaObservationRow(insObs, obs);
            insertedObsCount += 1;
          },
        };

        const result = fn(tx);
        if (insertedObsCount > 0) {
          db.prepare(
            `DELETE FROM quota_observations
             WHERE id <= (SELECT id FROM quota_observations ORDER BY id DESC LIMIT 1 OFFSET ?)`
          ).run(TSL_QUOTA_OBS_MAX_ENTRIES);
        }
        db.exec('COMMIT');
        return result;
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw err;
      }
    });
  }

  function rebaselineQuotaBucketsOnRebuild(keyPrefix = '') {
    if (!existsSync(sqliteFilePath)) return true;
    ensureQuotaSchemaAndMigrateIfNeeded();
    const nowMs = Date.now();
    tslWithSqliteConnection(sqliteFilePath, { readOnly: false }, (db) => {
      tslEnsureSchema(db);
      db.exec('BEGIN IMMEDIATE');
      try {
        const rows = keyPrefix
          ? db
              .prepare(
                'SELECT bucket_key, state_json, state_seq FROM quota_bucket_state WHERE bucket_key LIKE ?'
              )
              .all(`${String(keyPrefix)}%`)
          : db.prepare('SELECT bucket_key, state_json, state_seq FROM quota_bucket_state').all();
        const upBucket = db.prepare(`
          INSERT OR REPLACE INTO quota_bucket_state (bucket_key, state_json, updated_at_ms, state_seq)
          VALUES (?, ?, ?, ?)
        `);
        const delBucket = db.prepare('DELETE FROM quota_bucket_state WHERE bucket_key = ?');

        for (const row of rows) {
          let parsed = null;
          try {
            const obj = JSON.parse(row.state_json);
            if (obj && typeof obj === 'object' && !Array.isArray(obj)) {
              parsed = obj;
            }
          } catch {
            parsed = null;
          }
          if (!parsed) {
            delBucket.run(row.bucket_key);
            continue;
          }
          const rebaselined = {
            ...parsed,
            lastQuotaTs: 0,
            lastOfficialUsedPct: null,
            lastCycleCostUsd: 0,
            lastCycleCalls: 0,
            lastPricedTokens: 0,
            lastModelCostsUsd: {},
            lastUnpricedCalls: 0,
            slopeSamples: [],
            pendingCostUsd: 0,
            pendingCostAtMs: 0,
            pendingCostSinceMs: 0,
            pendingModelCostsUsd: {},
            activeLeases: [],
            pendingDrop: null,
            lastBounceAtMs: 0,
            lastRefundAtMs: 0,
            lastRefundPct: 0,
            lastRefundHighWaterPct: 0,
          };
          upBucket.run(row.bucket_key, JSON.stringify(rebaselined), nowMs, Number(row.state_seq || 0) + 1);
        }

        if (keyPrefix) {
          db.prepare('DELETE FROM quota_shared_cache WHERE cache_key LIKE ?').run(
            `${String(keyPrefix)}%`
          );
        } else {
          db.prepare('DELETE FROM quota_shared_cache').run();
        }
        db.exec('COMMIT');
      } catch (err) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback error
        }
        throw err;
      }
    });
    return true;
  }

  return {
    sqliteFilePath,
    internString,
    openAndHydrateInitial,
    loadHydratedStepsForConversation,
    flushDeltaBatch,
    syncExternalChangesIfNeeded,
    dehydrateStep: (step) => dehydrateStepForColdMemory(step, internString),
    getSqliteWalSig,
    readSharedQuotaCache,
    writeSharedQuotaCache,
    clearSharedQuotaCache,
    readQuotaBucketStates,
    readQuotaObservations,
    transactQuotaState,
    rebaselineQuotaBucketsOnRebuild,
  };
}
