import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { CostTracker, BudgetExceededError } from '../../src/state/CostTracker.js';
import { SystemRunRecorder } from '../../src/state/SystemRun.js';

function tempDbPath() {
  return path.join(os.tmpdir(), `cost-tracker-test-${Date.now()}-${Math.random()}.db`);
}

async function freshStorage() {
  const dbPath = tempDbPath();
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  return { storage, dbPath };
}

test('free calls (estimatedCost 0) are recorded without budget checks', async () => {
  const { storage, dbPath } = await freshStorage();
  const runs = new SystemRunRecorder(storage);
  const { id: runId } = runs.start({ mode: 'SIMULATION' });
  const costs = new CostTracker(storage, { maxDailySpend: 0, maxMonthlySpend: 0, maxCostPerContent: 0 });

  const id = costs.record({ runId, provider: 'local-stub', estimatedCost: 0, isPaid: false });
  assert.ok(id);
  storage.close();
  fs.rmSync(dbPath, { force: true });
});

test('a nonzero-cost call against a 0 budget is rejected', async () => {
  const { storage, dbPath } = await freshStorage();
  const runs = new SystemRunRecorder(storage);
  const { id: runId } = runs.start({ mode: 'SIMULATION' });
  const costs = new CostTracker(storage, { maxDailySpend: 0, maxMonthlySpend: 0, maxCostPerContent: 0 });

  assert.throws(
    () => costs.record({ runId, provider: 'fake-paid', estimatedCost: 1.5, isPaid: true }),
    BudgetExceededError
  );
  storage.close();
  fs.rmSync(dbPath, { force: true });
});

function persistedUsage(storage) {
  const row = storage.get('SELECT COUNT(*) AS n, COALESCE(SUM(estimated_cost),0) AS total FROM provider_calls', []);
  return { n: row.n, total: row.total };
}

test('F-02: invalid estimatedCost amounts are rejected and never persisted', async () => {
  const { storage, dbPath } = await freshStorage();
  try {
    const runs = new SystemRunRecorder(storage);
    const { id: runId } = runs.start({ mode: 'SIMULATION' });
    const costs = new CostTracker(storage, { maxDailySpend: 1000, maxMonthlySpend: 1000, maxCostPerContent: 1000, maxCumulativeCostPerContent: 1000 });
    costs.record({ runId, provider: 'seed', estimatedCost: 4, isPaid: true });
    assert.deepEqual(persistedUsage(storage), { n: 1, total: 4 });

    const invalid = [
      ['negative', -3],
      ['negative fraction', -0.01],
      ['NaN', NaN],
      ['Infinity', Infinity],
      ['-Infinity', -Infinity],
      ['null', null],
      ['explicit undefined', undefined],
      ['empty string', ''],
      ['malformed string', 'abc'],
      ['numeric string (no coercion)', '5'],
      ['object', {}],
      ['array', [5]],
      ['boolean', true],
      ['overflow literal 1e999 (=Infinity)', 1e999],
    ];
    for (const [label, amount] of invalid) {
      assert.throws(
        () => costs.record({ runId, provider: 'bad', estimatedCost: amount, isPaid: true }),
        (e) => e instanceof RangeError && /Invalid estimatedCost/.test(e.message),
        label,
      );
      assert.deepEqual(persistedUsage(storage), { n: 1, total: 4 }, `${label}: persisted usage must be unchanged`);
    }
    // Free-path bypass check: invalid amounts are rejected even when isPaid=false.
    assert.throws(() => costs.record({ runId, provider: 'bad-free', estimatedCost: -3, isPaid: false }), RangeError);
    assert.throws(() => costs.record({ runId, provider: 'bad-free', estimatedCost: NaN, isPaid: false }), RangeError);
    assert.deepEqual(persistedUsage(storage), { n: 1, total: 4 });
  } finally {
    storage.close();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
  }
});

test('F-02: invalid amount must not make an exhausted budget appear available', async () => {
  const { storage, dbPath } = await freshStorage();
  try {
    const runs = new SystemRunRecorder(storage);
    const { id: runId } = runs.start({ mode: 'SIMULATION' });
    const costs = new CostTracker(storage, { maxDailySpend: 100, maxMonthlySpend: 5, maxCostPerContent: 100, maxCumulativeCostPerContent: 100 });
    costs.record({ runId, provider: 'seed', estimatedCost: 5, isPaid: true });
    // A negative amount, if recorded, would drag the SUM below the ceiling.
    assert.throws(() => costs.record({ runId, provider: 'bad', estimatedCost: -100, isPaid: false }), RangeError);
    assert.throws(() => costs.record({ runId, provider: 'bad', estimatedCost: NaN, isPaid: true }), RangeError);
    assert.equal(persistedUsage(storage).total, 5);
    // Budget is still exhausted for the next valid call.
    assert.throws(() => costs.record({ runId, provider: 'next', estimatedCost: 1, isPaid: true }), BudgetExceededError);
    assert.deepEqual(persistedUsage(storage), { n: 1, total: 5 });
  } finally {
    storage.close();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
  }
});

test('F-02: positive, zero and accumulated costs still work; actualCost validated', async () => {
  const { storage, dbPath } = await freshStorage();
  try {
    const runs = new SystemRunRecorder(storage);
    const { id: runId } = runs.start({ mode: 'SIMULATION' });
    const costs = new CostTracker(storage, { maxDailySpend: 100, maxMonthlySpend: 100, maxCostPerContent: 100, maxCumulativeCostPerContent: 100 });
    costs.record({ runId, provider: 'p', estimatedCost: 1, isPaid: true });
    costs.record({ runId, provider: 'p', estimatedCost: 2, isPaid: true, actualCost: 2.5 });
    costs.record({ runId, provider: 'free', estimatedCost: 0, isPaid: false });
    costs.record({ runId, provider: 'p', estimatedCost: 3, isPaid: true });
    assert.deepEqual(persistedUsage(storage), { n: 4, total: 6 });
    const withActual = storage.get(`SELECT actual_cost FROM provider_calls WHERE provider = 'p' AND estimated_cost = 2`, []);
    assert.equal(withActual.actual_cost, 2.5);
    // Omitted estimatedCost keeps legacy free-call default of 0.
    costs.record({ runId, provider: 'free-omitted', isPaid: false });
    assert.deepEqual(persistedUsage(storage), { n: 5, total: 6 });

    for (const bad of [NaN, Infinity, -1, '2', {}]) {
      assert.throws(() => costs.record({ runId, provider: 'bad', estimatedCost: 1, actualCost: bad, isPaid: true }), RangeError);
    }
    assert.deepEqual(persistedUsage(storage), { n: 5, total: 6 });

    // Extremely large (finite) amount is stopped by budget ceilings, unchanged persistence.
    assert.throws(() => costs.record({ runId, provider: 'huge', estimatedCost: Number.MAX_VALUE, isPaid: true }), BudgetExceededError);
    assert.deepEqual(persistedUsage(storage), { n: 5, total: 6 });
  } finally {
    storage.close();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
  }
});

test('F-02: constructor-injected invalid limits are rejected; partial limits keep legacy semantics', async () => {
  const { storage, dbPath } = await freshStorage();
  try {
    for (const limits of [
      { maxMonthlySpend: Infinity },
      { maxMonthlySpend: NaN },
      { maxDailySpend: -1 },
      { maxCostPerContent: '5' },
      { maxCumulativeCostPerContent: -Infinity },
    ]) {
      assert.throws(() => new CostTracker(storage, limits), RangeError, JSON.stringify(limits));
    }
    assert.throws(() => new CostTracker(storage, null), TypeError);
    // Partial object (missing fields) remains constructible as before.
    const partial = new CostTracker(storage, { maxDailySpend: 10 });
    assert.ok(partial);
  } finally {
    storage.close();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
  }
});

test('F-09: month-window boundaries on real SQLite (Africa/Johannesburg billing month, inclusive, Dec->Jan, restart)', async () => {
  // §5.5 semantics: billing month = Africa/Johannesburg (UTC+2 fixed),
  // independent of host TZ. December 2026 billing month in UTC is
  // [2026-11-30T22:00:00Z, 2026-12-31T22:00:00Z). Stored timestamps are UTC
  // ISO strings; filter is timestamp >= since (no upper bound -- the next
  // month's window excludes this month once its own start is the since).
  let { storage, dbPath } = await freshStorage();
  const insert = (s, runId, cost, ts, n) => s.run(
    'INSERT INTO provider_calls (id, run_id, provider, estimated_cost, is_paid, timestamp) VALUES (?, ?, ?, ?, ?, ?)',
    [`f09-${n}`, runId, 'boundary', cost, 1, ts],
  );
  try {
    const runs = new SystemRunRecorder(storage);
    const { id: runId } = runs.start({ mode: 'SIMULATION' });
    const costs = new CostTracker(storage, { maxDailySpend: 100000, maxMonthlySpend: 100000, maxCostPerContent: 100000, maxCumulativeCostPerContent: 100000 });
    const dec1 = new Date('2026-11-30T22:00:00.000Z');          // first instant of Dec billing month (SAST)
    const decLast = new Date('2026-12-31T21:59:59.999Z');      // last instant of Dec billing month
    const jan1 = new Date('2026-12-31T22:00:00.000Z');         // first instant of Jan billing month
    const novLast = new Date('2026-11-30T21:59:59.999Z');      // last instant of Nov billing month
    insert(storage, runId, 10, novLast.toISOString(), 1);      // before Dec window
    insert(storage, runId, 20, dec1.toISOString(), 2);         // first instant: inclusive
    insert(storage, runId, 30, decLast.toISOString(), 3);      // last instant of Dec
    insert(storage, runId, 40, jan1.toISOString(), 4);         // first instant of Jan
    // Explicit-offset timestamp for a mid-Dec instant (14:00+02:00 = 12:00Z).
    // record() never writes offsets (always toISOString Z); this documents
    // that a mid-month offset-formatted TEXT value still falls in-window.
    insert(storage, runId, 5, '2026-12-15T14:00:00+02:00', 5);

    assert.equal(costs.monthlySpend(dec1.toISOString()), 95, 'Dec window: first+last Dec instants and mid-Dec offset row, excluding Nov');
    assert.equal(costs.monthlySpend(jan1.toISOString()), 40, 'Jan window starts at Jan 1 billing (SAST); Dec rows excluded');
    assert.equal(
      costs.monthlySpend(dec1.toISOString()) - costs.monthlySpend(jan1.toISOString()),
      55,
      'December total partitions correctly at the Dec->Jan boundary',
    );
  } finally {
    storage.close();
  }
  // Restart: reopen same file, totals unchanged.
  try {
    storage = new SqliteStorageDriver({ dbPath });
    const costs = new CostTracker(storage, { maxDailySpend: 100000, maxMonthlySpend: 100000, maxCostPerContent: 100000, maxCumulativeCostPerContent: 100000 });
    assert.equal(costs.monthlySpend('2026-11-30T22:00:00.000Z'), 95);
    assert.equal(costs.monthlySpend('2026-12-31T22:00:00.000Z'), 40);
  } finally {
    storage.close();
    fs.rmSync(dbPath, { force: true });
    fs.rmSync(`${dbPath}-wal`, { force: true });
    fs.rmSync(`${dbPath}-shm`, { force: true });
  }
});

test('a call within an explicit nonzero budget is accepted', async () => {
  const { storage, dbPath } = await freshStorage();
  const runs = new SystemRunRecorder(storage);
  const { id: runId } = runs.start({ mode: 'SIMULATION' });
  const costs = new CostTracker(storage, { maxDailySpend: 10, maxMonthlySpend: 100, maxCostPerContent: 5 });

  const id = costs.record({ runId, provider: 'fake-paid', estimatedCost: 1.5, isPaid: true });
  assert.ok(id);
  storage.close();
  fs.rmSync(dbPath, { force: true });
});
