import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { pathToFileURL } from 'node:url';

import { createQuotaReservationTracker } from '../backend/quota-reservation.mjs';
import { getNodeSqliteDatabaseSync, hasBuiltinNodeSqlite } from '../backend/sqlite-client.mjs';
import { createTrajectoryCacheStore } from '../backend/trajectory-cache-store.mjs';
import { createTrajectorySqliteLedger } from '../backend/trajectory-sqlite-ledger.mjs';

const hasSqlite = hasBuiltinNodeSqlite();

function makePoolMap({
  poolKey = 'Gemini',
  used5hPct = 10,
  usedWkPct = 2,
  reset5h = '2026-11-30T15:00:00.000Z',
  resetWk = '2026-12-07T00:00:00.000Z',
} = {}) {
  const map = new Map();
  map.set(poolKey, {
    poolKey,
    poolLabel: poolKey,
    poolName: `${poolKey} 模型池`,
    family: poolKey,
    isAvailable: true,
    has5h: used5hPct !== null,
    hasWeekly: usedWkPct !== null,
    remainingFraction: used5hPct !== null ? +(1 - used5hPct / 100).toFixed(6) : null,
    remainingPct: used5hPct !== null ? +(100 - used5hPct).toFixed(2) : null,
    usedPct: used5hPct,
    resetTime: reset5h,
    weeklyRemainingFraction: usedWkPct !== null ? +(1 - usedWkPct / 100).toFixed(6) : null,
    weeklyRemainingPct: usedWkPct !== null ? +(100 - usedWkPct).toFixed(2) : null,
    weeklyUsedPct: usedWkPct,
    weeklyResetTime: resetWk,
    models: [],
  });
  return map;
}

function makeCycleStats({
  poolKey = 'Gemini',
  cost5h = 0,
  costWk = 0,
  calls5h = 0,
  callsWk = 0,
  tokens5h = 0,
  tokensWk = 0,
  modelCosts5h = {},
  modelCostsWk = {},
  modelTokens5h = {},
  modelTokensWk = {},
  lastActivityMs = 0,
} = {}) {
  const map = new Map();
  map.set(poolKey, {
    cycle5h: { calls: calls5h, tokens: tokens5h, costUsd: cost5h, unpricedCalls: 0 },
    cycleWeekly: { calls: callsWk, tokens: tokensWk, costUsd: costWk, unpricedCalls: 0 },
    exactCost5hUsd: cost5h,
    exactCostWeeklyUsd: costWk,
    pricedTokens5h: tokens5h,
    pricedTokensWeekly: tokensWk,
    modelCosts5h,
    modelCostsWeekly: modelCostsWk,
    modelTokens5h,
    modelTokensWeekly: modelTokensWk,
    recent10m: { lastActivityMs, activeSessionCount: lastActivityMs > 0 ? 1 : 0, costUsd: cost5h },
  });
  return map;
}

function runChildWorker(scriptCode, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', scriptCode], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk) => {
      stdout += chunk.toString('utf8');
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk.toString('utf8');
    });
    child.on('error', reject);
    child.on('close', (code) => {
      if (code !== 0) {
        reject(new Error(`Worker exited ${code}: ${stderr || stdout}`));
        return;
      }
      try {
        resolve(JSON.parse(stdout.trim()));
      } catch (err) {
        reject(new Error(`Invalid JSON from worker: ${stdout}\nstderr: ${stderr}`));
      }
    });
  });
}

test(
  'SQLite v2 dual-process concurrency: shared quota cache anti-herd, BEGIN IMMEDIATE serialization, lastQuotaTs idempotency & WAL-sig read-only sync',
  { skip: !hasSqlite },
  async () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ag-um-quota-mp-'));
    const dbPath = join(tmpDir, 'trajectory_store.sqlite');
    const ledgerUrl = pathToFileURL(
      join(process.cwd(), 'sidecars/panel/backend/trajectory-sqlite-ledger.mjs')
    ).href;
    const qrUrl = pathToFileURL(
      join(process.cwd(), 'sidecars/panel/backend/quota-reservation.mjs')
    ).href;

    try {
      // Seed initial baseline in parent process
      const parentLedger = createTrajectorySqliteLedger({ sqliteFilePath: dbPath });
      const parentTracker = createQuotaReservationTracker({ sqliteLedger: parentLedger });
      const t0 = 1_796_000_000_000;
      parentTracker.updatePools({
        endpointId: 'local',
        accountScope: 'mp@example.com',
        quotaPoolsMap: makePoolMap({ used5hPct: 10.0, usedWkPct: 2.0 }),
        poolCycleStats: makeCycleStats({ cost5h: 0, costWk: 0, lastActivityMs: t0 }),
        quotaFetchedAtMs: t0,
        nowMs: t0,
      });

      // Spawn two independent Node processes racing on the same fresh snapshot (t1 = t0 + 180s)
      const t1 = t0 + 180_000;
      const makeWorkerCode = (workerTag, fetchOffsetMs) => `
        import { createTrajectorySqliteLedger } from ${JSON.stringify(ledgerUrl)};
        import { createQuotaReservationTracker } from ${JSON.stringify(qrUrl)};

        const ledger = createTrajectorySqliteLedger({ sqliteFilePath: ${JSON.stringify(dbPath)} });
        const cacheRes = ledger.writeSharedQuotaCache({
          cacheKey: 'local::mp@example.com',
          fetchedAtMs: ${t1 + fetchOffsetMs},
          data: { groups: [{ tag: ${JSON.stringify(workerTag)} }] },
          minFreshGapMs: 5000,
        });
        const effTs = cacheRes.written ? cacheRes.fetchedAtMs : cacheRes.existing.fetchedAtMs;

        const tracker = createQuotaReservationTracker({ sqliteLedger: ledger });
        const pools = new Map([['Gemini', {
          poolKey: 'Gemini',
          poolLabel: 'Gemini',
          poolName: 'Gemini 模型池',
          family: 'Gemini',
          isAvailable: true,
          has5h: true,
          hasWeekly: true,
          remainingFraction: 0.897,
          remainingPct: 89.7,
          usedPct: 10.3,
          resetTime: '2026-11-30T15:00:00.000Z',
          weeklyRemainingFraction: 0.979,
          weeklyRemainingPct: 97.9,
          weeklyUsedPct: 2.1,
          weeklyResetTime: '2026-12-07T00:00:00.000Z',
          models: [],
        }]]);
        const stats = new Map([['Gemini', {
          cycle5h: { calls: 4, tokens: 100000, costUsd: 0.15, unpricedCalls: 0 },
          cycleWeekly: { calls: 4, tokens: 100000, costUsd: 0.15, unpricedCalls: 0 },
          exactCost5hUsd: 0.15,
          exactCostWeeklyUsd: 0.15,
          pricedTokens5h: 100000,
          pricedTokensWeekly: 100000,
          modelCosts5h: { 'gemini-3-pro': 0.15 },
          modelCostsWeekly: { 'gemini-3-pro': 0.15 },
          modelTokens5h: { 'gemini-3-pro': 100000 },
          modelTokensWeekly: { 'gemini-3-pro': 100000 },
          recent10m: { lastActivityMs: ${t1}, activeSessionCount: 1, costUsd: 0.15 },
        }]]);

        tracker.updatePools({
          endpointId: 'local',
          accountScope: 'mp@example.com',
          quotaPoolsMap: pools,
          poolCycleStats: stats,
          quotaFetchedAtMs: effTs,
          nowMs: ${t1 + fetchOffsetMs},
        });

        const gem = pools.get('Gemini');
        console.log(JSON.stringify({
          workerTag: ${JSON.stringify(workerTag)},
          writtenCache: cacheRes.written,
          effTs,
          rate5h: gem.rateEstimate?.rate5hPctPerUsd ?? null,
          samples5h: gem.rateEstimate?.samples5h ?? 0,
        }));
      `;

      const [resA, resB] = await Promise.all([
        runChildWorker(makeWorkerCode('A', 0)),
        runChildWorker(makeWorkerCode('B', 250)),
      ]);

      // Exactly one worker wrote the shared cache; both converged on the exact same fetchedAtMs
      assert.equal(Number(resA.writtenCache) + Number(resB.writtenCache), 1);
      assert.equal(resA.effTs, resB.effTs);

      // Verify SQLite observations: baseline (5h + weekly) + exactly 1 normal (5h + weekly), zero duplicate diffing!
      const obs = parentLedger.readQuotaObservations(50, 'local::mp@example.com::');
      const normal5h = obs.filter((o) => o.win === '5h' && o.event === 'normal');
      assert.equal(normal5h.length, 1, 'Same snapshot processed by two processes must record exactly 1 normal diff');

      // Parent tracker (a third process) on cached tick (t1 + 5s) syncs via WAL-sig read-only and sees calibrated rate
      const cachedPools = makePoolMap({ used5hPct: 10.3, usedWkPct: 2.1 });
      parentTracker.updatePools({
        endpointId: 'local',
        accountScope: 'mp@example.com',
        quotaPoolsMap: cachedPools,
        poolCycleStats: makeCycleStats({
          cost5h: 0.15,
          costWk: 0.15,
          calls5h: 4,
          callsWk: 4,
          tokens5h: 100000,
          tokensWk: 100000,
          lastActivityMs: t1,
        }),
        quotaFetchedAtMs: resA.effTs,
        nowMs: t1 + 5000,
      });
      const gem = cachedPools.get('Gemini');
      assert.ok(gem.rateEstimate, 'Peer process must hydrate rateEstimate on cached tick via WAL-sig sync');
      assert.equal(gem.rateEstimate.samples5h, 1);
      const synced5h = parentTracker._buckets.get('local::mp@example.com::Gemini::5h');
      assert.ok(synced5h && Math.abs(synced5h.ratePctPerUsd - 2.0) < 1e-3);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test(
  'SQLite v1 -> v2 auto-upgrade on existing DB & legacy quota_reservation_state.json migration with .bak archival',
  { skip: !hasSqlite },
  () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ag-um-quota-v1mig-'));
    const dbPath = join(tmpDir, 'trajectory_store.sqlite');
    const legacyQuotaPath = join(tmpDir, 'quota_reservation_state.json');

    try {
      // Create a genuine v1 SQLite database (no quota_* tables, schema_version = '1')
      const DatabaseSync = getNodeSqliteDatabaseSync();
      const db = new DatabaseSync(dbPath);
      db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL);
        CREATE TABLE conversations (
          cascade_id TEXT PRIMARY KEY,
          lower_id TEXT NOT NULL UNIQUE,
          is_archived INTEGER NOT NULL DEFAULT 0,
          step_count INTEGER NOT NULL DEFAULT 0,
          write_seq INTEGER NOT NULL DEFAULT 0,
          updated_at_ms INTEGER NOT NULL DEFAULT 0,
          meta_json TEXT NOT NULL
        );
        CREATE TABLE steps (
          cascade_id TEXT NOT NULL,
          pos INTEGER NOT NULL,
          accounting_json TEXT NOT NULL,
          detail_json TEXT,
          PRIMARY KEY (cascade_id, pos)
        );
        INSERT INTO ledger_meta (key, value) VALUES ('schema_version', '1');
        INSERT INTO ledger_meta (key, value) VALUES ('ledger_epoch', '1');
        INSERT INTO ledger_meta (key, value) VALUES ('last_write_seq', '0');
        INSERT INTO ledger_meta (key, value) VALUES ('migrated_legacy_json', '1');
      `);
      db.close();

      // Write a legacy v2 quota_reservation_state.json
      writeFileSync(
        legacyQuotaPath,
        JSON.stringify({
          version: 2,
          savedAt: '2026-11-30T03:00:00.000Z',
          buckets: {
            'local::mig@example.com::Gemini::5h': {
              resetTimeMs: Date.parse('2026-11-30T15:00:00.000Z'),
              lastQuotaTs: 1_796_000_000_000,
              lastOfficialUsedPct: 12.0,
              lastCycleCostUsd: 6.0,
              lastCycleCalls: 20,
              lastPricedTokens: 2_000_000,
              ratePctPerUsd: 2.0,
              rateSamples: 5,
              rateWindow: [2.0, 2.0, 2.0, 2.0, 2.0],
              usdPerMTok: 3.0,
              activeLeases: [],
            },
          },
          events: [
            {
              ts: '2026-11-30T03:00:00.000Z',
              pool: 'Gemini',
              win: '5h',
              event: 'normal',
              usedPct: 12,
              dUsed: 0.2,
              costUsd: 6,
              dCost: 0.1,
              expPct: 0.2,
              excessPct: 0,
              rate: 2.0,
              rsvPct: 0,
              leases: 0,
              sess10m: 1,
              cost10m: 0.1,
            },
          ],
        }),
        'utf8'
      );

      // Open store on existing v1 DB — must auto-upgrade to v2 without throwing `no such table`
      const store = createTrajectoryCacheStore({
        sqliteFilePath: dbPath,
        legacyQuotaStatePath: legacyQuotaPath,
        loadJsonFn: (p, fb) => (existsSync(p) ? JSON.parse(readFileSync(p, 'utf8')) : fb),
      });
      const ledger = store.getSqliteLedger();
      assert.ok(ledger);

      // Even before any write, reading shared cache & bucket states must succeed!
      assert.equal(ledger.readSharedQuotaCache('local::mig@example.com'), null);
      const snap = ledger.readQuotaBucketStates('local::mig@example.com::');
      assert.equal(snap.buckets.length, 1);
      assert.equal(snap.buckets[0].state.ratePctPerUsd, 2.0);
      assert.equal(snap.buckets[0].state.rateSamples, 5);

      const obs = ledger.readQuotaObservations(50);
      assert.equal(obs.length, 1);
      assert.equal(obs[0].event, 'normal');

      // Legacy JSON archived to .bak
      assert.equal(existsSync(legacyQuotaPath), false);
      assert.equal(existsSync(`${legacyQuotaPath}.bak`), true);

      // Schema version upgraded to '2'
      const verifyDb = new DatabaseSync(dbPath, { readOnly: true });
      const ver = verifyDb.prepare("SELECT value FROM ledger_meta WHERE key = 'schema_version'").get();
      verifyDb.close();
      assert.equal(ver?.value, '2');
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test(
  'SQLite v2 edge cases: cold start, signed-out isolation, null usedPct, corrupt state_json self-heal, rebuild re-baseline & mixed-model guard',
  { skip: !hasSqlite },
  () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ag-um-quota-edge-'));
    const dbPath = join(tmpDir, 'trajectory_store.sqlite');

    try {
      const store = createTrajectoryCacheStore({ sqliteFilePath: dbPath });
      const ledger = store.getSqliteLedger();
      const tracker = createQuotaReservationTracker({ sqliteLedger: ledger });
      const t0 = 1_796_010_000_000;

      // 1. Cold start empty DB: establishes baseline with 0 cost, reservedPct = 0, rateEstimate = null
      const coldPools = makePoolMap({ used5hPct: 0, usedWkPct: 0 });
      tracker.updatePools({
        endpointId: 'local',
        accountScope: 'edge@example.com',
        quotaPoolsMap: coldPools,
        poolCycleStats: makeCycleStats({ cost5h: 0, costWk: 0 }),
        quotaFetchedAtMs: t0,
        nowMs: t0,
      });
      assert.equal(coldPools.get('Gemini').reservedPct, 0);
      assert.equal(coldPools.get('Gemini').rateEstimate, null);

      // Calibrate two models in Gemini pool with 3x rate spread: modelA = 1.0%/$, modelB = 3.0%/$
      tracker.updatePools({
        endpointId: 'local',
        accountScope: 'edge@example.com',
        quotaPoolsMap: makePoolMap({ used5hPct: 0.2, usedWkPct: 0.05 }),
        poolCycleStats: makeCycleStats({
          cost5h: 0.2,
          costWk: 0.2,
          calls5h: 2,
          callsWk: 2,
          tokens5h: 100_000,
          tokensWk: 100_000,
          modelCosts5h: { modelA: 0.2 },
          modelCostsWk: { modelA: 0.2 },
          modelTokens5h: { modelA: 100_000 },
          modelTokensWk: { modelA: 100_000 },
          lastActivityMs: t0 + 180_000,
        }),
        quotaFetchedAtMs: t0 + 180_000,
        nowMs: t0 + 180_000,
      });
      tracker.updatePools({
        endpointId: 'local',
        accountScope: 'edge@example.com',
        quotaPoolsMap: makePoolMap({ used5hPct: 0.5, usedWkPct: 0.1 }),
        poolCycleStats: makeCycleStats({
          cost5h: 0.3,
          costWk: 0.3,
          calls5h: 3,
          callsWk: 3,
          tokens5h: 150_000,
          tokensWk: 150_000,
          modelCosts5h: { modelA: 0.2, modelB: 0.1 },
          modelCostsWk: { modelA: 0.2, modelB: 0.1 },
          modelTokens5h: { modelA: 100_000, modelB: 50_000 },
          modelTokensWk: { modelA: 100_000, modelB: 50_000 },
          lastActivityMs: t0 + 360_000,
        }),
        quotaFetchedAtMs: t0 + 360_000,
        nowMs: t0 + 360_000,
      });

      const beforeMixedSnap = ledger.readQuotaBucketStates('local::edge@example.com::Gemini::5h');
      const samplesBeforeMixed = beforeMixedSnap.buckets[0].state.rateSamples;
      assert.equal(samplesBeforeMixed, 2);

      // Mixed-model concurrent step (modelA +$0.10 & modelB +$0.10, 3x spread >= 1.5x):
      // Must NOT pollute pool-level rateWindow!
      tracker.updatePools({
        endpointId: 'local',
        accountScope: 'edge@example.com',
        quotaPoolsMap: makePoolMap({ used5hPct: 0.9, usedWkPct: 0.18 }),
        poolCycleStats: makeCycleStats({
          cost5h: 0.5,
          costWk: 0.5,
          calls5h: 5,
          callsWk: 5,
          tokens5h: 250_000,
          tokensWk: 250_000,
          modelCosts5h: { modelA: 0.3, modelB: 0.2 },
          modelCostsWk: { modelA: 0.3, modelB: 0.2 },
          modelTokens5h: { modelA: 150_000, modelB: 100_000 },
          modelTokensWk: { modelA: 150_000, modelB: 100_000 },
          lastActivityMs: t0 + 540_000,
        }),
        quotaFetchedAtMs: t0 + 540_000,
        nowMs: t0 + 540_000,
      });
      const afterMixedSnap = ledger.readQuotaBucketStates('local::edge@example.com::Gemini::5h');
      assert.equal(
        afterMixedSnap.buckets[0].state.rateSamples,
        samplesBeforeMixed,
        'Mixed-model step with >=1.5x spread must skip pool-level rateWindow update'
      );

      // 2. Signed-out state (accountScope = null): zeroed output, does not pollute signed-in rows
      const signedOutPools = makePoolMap({ used5hPct: 50, usedWkPct: 20 });
      tracker.updatePools({
        endpointId: 'local',
        accountScope: null,
        quotaPoolsMap: signedOutPools,
        poolCycleStats: makeCycleStats({ cost5h: 99, costWk: 99 }),
        quotaFetchedAtMs: t0 + 720_000,
        nowMs: t0 + 720_000,
      });
      assert.equal(signedOutPools.get('Gemini').reservedPct, 0);
      assert.equal(signedOutPools.get('Gemini').rateEstimate, null);
      const afterSignedOut = ledger.readQuotaBucketStates('local::edge@example.com::Gemini::5h');
      assert.ok(Math.abs(afterSignedOut.buckets[0].state.lastOfficialUsedPct - 0.9) < 1e-4);

      // 3. Official quota returning null usedPct: does not reset or corrupt baseline
      const nullPools = makePoolMap({ used5hPct: null, usedWkPct: null });
      tracker.updatePools({
        endpointId: 'local',
        accountScope: 'edge@example.com',
        quotaPoolsMap: nullPools,
        poolCycleStats: makeCycleStats({ cost5h: 0.5, costWk: 0.5 }),
        quotaFetchedAtMs: t0 + 900_000,
        nowMs: t0 + 900_000,
      });
      const afterNull = ledger.readQuotaBucketStates('local::edge@example.com::Gemini::5h');
      assert.ok(Math.abs(afterNull.buckets[0].state.lastOfficialUsedPct - 0.9) < 1e-4);

      // 4. Rebuild cache (`store.clearCache`): clears quota_shared_cache, preserves calibrated rate/modelRates/density,
      //    and re-baselines lastOfficialUsedPct = null & lastCycleCostUsd = 0
      ledger.writeSharedQuotaCache({
        cacheKey: 'local::edge@example.com',
        fetchedAtMs: t0 + 540_000,
        data: { groups: [] },
      });
      assert.ok(ledger.readSharedQuotaCache('local::edge@example.com'));
      assert.equal(store.clearCache({ liveCascadeIds: [] }), true);
      assert.equal(ledger.readSharedQuotaCache('local::edge@example.com'), null);
      const afterRebuild = ledger.readQuotaBucketStates('local::edge@example.com::Gemini::5h');
      const rbState = afterRebuild.buckets[0].state;
      assert.equal(rbState.lastOfficialUsedPct, null, 'Rebuild must clear lastOfficialUsedPct to re-baseline');
      assert.equal(rbState.lastCycleCostUsd, 0, 'Rebuild must reset lastCycleCostUsd');
      assert.ok(rbState.ratePctPerUsd > 0, 'Rebuild must preserve calibrated pool rate');
      assert.ok(rbState.modelRates?.modelA?.ratePctPerUsd > 0, 'Rebuild must preserve calibrated modelRates');
      assert.ok(rbState.usdPerMTok > 0, 'Rebuild must preserve token density');

      // 5. Corrupt single state_json row self-heals cleanly without throwing
      const DatabaseSync = getNodeSqliteDatabaseSync();
      const rawDb = new DatabaseSync(dbPath);
      rawDb
        .prepare('UPDATE quota_bucket_state SET state_json = ? WHERE bucket_key = ?')
        .run('{corrupt-json!!!', 'local::edge@example.com::Gemini::5h');
      rawDb.close();

      const healedPools = makePoolMap({ used5hPct: 5.0, usedWkPct: 1.0 });
      assert.doesNotThrow(() => {
        tracker.updatePools({
          endpointId: 'local',
          accountScope: 'edge@example.com',
          quotaPoolsMap: healedPools,
          poolCycleStats: makeCycleStats({ cost5h: 1.0, costWk: 1.0 }),
          quotaFetchedAtMs: t0 + 1_080_000,
          nowMs: t0 + 1_080_000,
        });
      });
      const healedSnap = ledger.readQuotaBucketStates('local::edge@example.com::Gemini::5h');
      assert.equal(healedSnap.buckets[0].corrupt, false);
      assert.ok(Math.abs(healedSnap.buckets[0].state.lastOfficialUsedPct - 5.0) < 1e-4);

      const logSnap = tracker.getLogSnapshot({ endpointId: 'local' });
      assert.ok(logSnap.count > 0);
      assert.ok(logSnap.buckets.length > 0);
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);

test(
  '180s quota cache cadence: survives 180s lag_pending pairing, 3m local activity grace & cold-start 5h calibration without false lease/external_usage',
  { skip: !hasSqlite },
  () => {
    const tmpDir = mkdtempSync(join(tmpdir(), 'ag-um-quota-180s-'));
    const dbPath = join(tmpDir, 'trajectory_store.sqlite');

    try {
      const store = createTrajectoryCacheStore({ sqliteFilePath: dbPath });
      const ledger = store.getSqliteLedger();
      const tracker = createQuotaReservationTracker({ sqliteLedger: ledger });
      const t0 = 1_796_020_000_000;

      // Baseline: fresh 5h cycle at 0.2% ($0.05)
      tracker.updatePools({
        endpointId: 'local',
        accountScope: 'cadence@example.com',
        quotaPoolsMap: makePoolMap({ used5hPct: 0.2, usedWkPct: 29.0 }),
        poolCycleStats: makeCycleStats({
          cost5h: 0.05,
          costWk: 12.0,
          calls5h: 2,
          callsWk: 200,
          tokens5h: 50_000,
          tokensWk: 40_000_000,
          lastActivityMs: t0,
        }),
        quotaFetchedAtMs: t0,
        nowMs: t0,
      });

      // T+180s: user spent $0.40 locally, but upstream quota lagged (deltaOfficial = 0) -> lag_pending
      const t1 = t0 + 180_000;
      tracker.updatePools({
        endpointId: 'local',
        accountScope: 'cadence@example.com',
        quotaPoolsMap: makePoolMap({ used5hPct: 0.2, usedWkPct: 29.0 }),
        poolCycleStats: makeCycleStats({
          cost5h: 0.45,
          costWk: 12.4,
          calls5h: 10,
          callsWk: 208,
          tokens5h: 250_000,
          tokensWk: 40_200_000,
          modelCosts5h: { 'Gemini 4 Neon': 0.45 },
          modelCostsWk: { 'Gemini 4 Neon': 12.4 },
          modelTokens5h: { 'Gemini 4 Neon': 250_000 },
          modelTokensWk: { 'Gemini 4 Neon': 40_200_000 },
          lastActivityMs: t1 - 30_000,
        }),
        quotaFetchedAtMs: t1,
        nowMs: t1,
      });

      // T+360s (180s later): upstream finally reports +2.2% (2.4%) with only +$0.10 new spend
      // Total paired spend = $0.40 (pending) + $0.10 = $0.50 -> 4.4 %/$, must NOT trigger false lease_tentative or external_usage!
      const t2 = t1 + 180_000;
      const poolsT2 = makePoolMap({ used5hPct: 2.4, usedWkPct: 29.4 });
      tracker.updatePools({
        endpointId: 'local',
        accountScope: 'cadence@example.com',
        quotaPoolsMap: poolsT2,
        poolCycleStats: makeCycleStats({
          cost5h: 0.55,
          costWk: 12.5,
          calls5h: 12,
          callsWk: 210,
          tokens5h: 300_000,
          tokensWk: 40_250_000,
          modelCosts5h: { 'Gemini 4 Neon': 0.55 },
          modelCostsWk: { 'Gemini 4 Neon': 12.5 },
          modelTokens5h: { 'Gemini 4 Neon': 300_000 },
          modelTokensWk: { 'Gemini 4 Neon': 40_250_000 },
          lastActivityMs: t1, // 180s ago — must still be within QR_LOCAL_ACTIVITY_GRACE_MS (240s)
        }),
        quotaFetchedAtMs: t2,
        nowMs: t2,
      });

      const gemT2 = poolsT2.get('Gemini');
      assert.equal(gemT2.reservedLeaseCount, 0, 'Paired 180s lag_pending spend must not create false lease');
      const snap5h = ledger.readQuotaBucketStates('local::cadence@example.com::Gemini::5h');
      const st5h = snap5h.buckets[0].state;
      assert.equal(st5h.hasExternalUsage, false, 'Activity 180s ago must not be misclassified as external_usage');
      assert.equal(st5h.rateSamples, 1, 'Cold-start 180s paired step must record a calibrated rate sample');
      assert.ok(
        Math.abs(st5h.ratePctPerUsd - 4.4) < 0.1,
        `Expected ~4.4 %/$, got ${st5h.ratePctPerUsd}`
      );
    } finally {
      rmSync(tmpDir, { recursive: true, force: true });
    }
  }
);
