import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { CostTracker, BudgetExceededError } from '../../src/state/CostTracker.js';
import { SystemRunRecorder } from '../../src/state/SystemRun.js';

/**
 * F-03 — Cross-process monthly budget race (genuine independent processes).
 *
 * Each concurrent attempt runs in a separate OS process with its own
 * SqliteStorageDriver/connection on one disposable DB file. Children wait
 * on a barrier ("go") file so both attempt at the same time. This is NOT
 * a same-process/two-connection simulation of the production path: the
 * child imports the real CostTracker + SqliteStorageDriver by file URL.
 */

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const DRIVER_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'storage', 'SqliteStorageDriver.js')).href;
const TRACKER_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'state', 'CostTracker.js')).href;

const CHILD_SOURCE = `
import fs from 'node:fs';
const { SqliteStorageDriver } = await import(process.env.AME_CP_DRIVER_URL);
const { CostTracker } = await import(process.env.AME_CP_TRACKER_URL);
const storage = new SqliteStorageDriver({ dbPath: process.env.AME_CP_DB });
try {
  fs.writeFileSync(process.env.AME_CP_READY_FILE, 'ready');
  while (!fs.existsSync(process.env.AME_CP_GO_FILE)) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const costs = new CostTracker(storage, {
    maxDailySpend: 1000, maxMonthlySpend: 100, maxCostPerContent: 1000, maxCumulativeCostPerContent: 1000,
  });
  try {
    const id = costs.record({
      runId: process.env.AME_CP_RUN_ID, provider: 'cp-child',
      estimatedCost: Number(process.env.AME_CP_AMOUNT), isPaid: true,
    });
    fs.writeFileSync(process.env.AME_CP_RESULT_FILE, JSON.stringify({ ok: true, id }));
  } catch (e) {
    fs.writeFileSync(process.env.AME_CP_RESULT_FILE, JSON.stringify({ ok: false, name: e.name, message: e.message }));
  }
} finally {
  storage.close();
}
`;

const HANG_SOURCE = `
import fs from 'node:fs';
const { SqliteStorageDriver } = await import(process.env.AME_CP_DRIVER_URL);
const storage = new SqliteStorageDriver({ dbPath: process.env.AME_CP_DB });
storage.db.exec('BEGIN IMMEDIATE');
storage.run(
  'INSERT INTO provider_calls (id, run_id, provider, estimated_cost, is_paid, timestamp) VALUES (?, ?, ?, ?, ?, ?)',
  ['hang-row', process.env.AME_CP_RUN_ID, 'hang-child', 10, 1, new Date().toISOString()],
);
fs.writeFileSync(process.env.AME_CP_READY_FILE, 'ready');
while (true) { await new Promise((r) => setTimeout(r, 50)); }
`;

function tempDbPath(label) {
  return path.join(os.tmpdir(), `ame-f03-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

async function freshDb(label) {
  const dbPath = tempDbPath(label);
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  return { storage, dbPath };
}

function cleanupDb(dbPath) {
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(p, { force: true });
}

function usage(storage) {
  const row = storage.get('SELECT COUNT(*) AS n, COALESCE(SUM(estimated_cost),0) AS total FROM provider_calls', []);
  return { n: row.n, total: row.total };
}

function seed(storage, runId, amount) {
  storage.run('DELETE FROM provider_calls', []);
  const seeder = new CostTracker(storage, {
    maxDailySpend: 100000, maxMonthlySpend: 100000, maxCostPerContent: 100000, maxCumulativeCostPerContent: 100000,
  });
  seeder.record({ runId, provider: 'seed', estimatedCost: amount, isPaid: true });
}

function waitForFile(file, timeoutMs = 30000) {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const check = () => {
      if (fs.existsSync(file)) return resolve();
      if (Date.now() - started > timeoutMs) return reject(new Error(`timed out waiting for ${file}`));
      setTimeout(check, 10);
    };
    check();
  });
}

function waitExit(child, timeoutMs = 60000) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { child.kill(); reject(new Error('child timed out')); }, timeoutMs);
    child.once('error', (e) => { clearTimeout(timer); reject(e); });
    child.once('exit', (code, signal) => { clearTimeout(timer); resolve({ code, signal }); });
  });
}

async function runConcurrent({ dbPath, runId, amounts, tag, source = CHILD_SOURCE, extraEnv = {} }) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `ame-f03-${tag}-`));
  try {
    const scriptPath = path.join(dir, 'child.mjs');
    fs.writeFileSync(scriptPath, source);
    const goFile = path.join(dir, 'go');
    const children = amounts.map((amount, i) => {
      const ready = path.join(dir, `ready-${i}`);
      const result = path.join(dir, `result-${i}`);
      const child = spawn(process.execPath, [scriptPath], {
        env: {
          ...process.env,
          AME_CP_DB: dbPath, AME_CP_RUN_ID: runId, AME_CP_AMOUNT: String(amount),
          AME_CP_GO_FILE: goFile, AME_CP_READY_FILE: ready, AME_CP_RESULT_FILE: result,
          AME_CP_DRIVER_URL: DRIVER_URL, AME_CP_TRACKER_URL: TRACKER_URL,
          ...extraEnv,
        },
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      let stderr = '';
      child.stderr.on('data', (d) => { stderr += d; });
      // Attach the exit listener NOW, at spawn: both children run in
      // parallel, so the second may exit while we await the first --
      // a late 'exit' listener would miss the event and hang.
      const exited = waitExit(child);
      return { child, ready, result, exited, getStderr: () => stderr };
    });
    for (const c of children) await waitForFile(c.ready);
    fs.writeFileSync(goFile, 'go');
    const outcomes = [];
    for (const c of children) {
      const { code } = await c.exited;
      assert.equal(code, 0, `child should exit 0 (stderr: ${c.getStderr()})`);
      outcomes.push(JSON.parse(fs.readFileSync(c.result, 'utf8')));
    }
    return outcomes;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('F-03: two processes cannot both reserve the same remaining monthly budget (repeated)', async () => {
  const { storage, dbPath } = await freshDb('race');
  try {
    const { id: runId } = new SystemRunRecorder(storage).start({ mode: 'SIMULATION' });
    for (let iteration = 1; iteration <= 5; iteration++) {
      seed(storage, runId, 60); // remaining monthly budget = 40
      const outcomes = await runConcurrent({ dbPath, runId, amounts: [30, 30], tag: `race${iteration}` });
      const ok = outcomes.filter((o) => o.ok);
      const rejected = outcomes.filter((o) => !o.ok);
      assert.equal(ok.length, 1, `iteration ${iteration}: exactly one reservation must succeed: ${JSON.stringify(outcomes)}`);
      assert.equal(rejected.length, 1, `iteration ${iteration}: exactly one must be rejected`);
      assert.match(rejected[0].message, /Monthly spend limit/, `iteration ${iteration}: loser rejected for monthly budget`);
      assert.deepEqual(usage(storage), { n: 2, total: 90 }, `iteration ${iteration}: no orphan/partial row, total within 100`);
    }
  } finally {
    storage.close();
    cleanupDb(dbPath);
  }
});

test('F-03: two requests that together exactly equal the remaining budget both succeed', async () => {
  const { storage, dbPath } = await freshDb('equal');
  try {
    const { id: runId } = new SystemRunRecorder(storage).start({ mode: 'SIMULATION' });
    seed(storage, runId, 60);
    const outcomes = await runConcurrent({ dbPath, runId, amounts: [20, 20], tag: 'equal' });
    assert.ok(outcomes.every((o) => o.ok), JSON.stringify(outcomes));
    assert.deepEqual(usage(storage), { n: 3, total: 100 });
  } finally {
    storage.close();
    cleanupDb(dbPath);
  }
});

test('F-03: exhausted budget rejects in both processes; invalid amount rejected cross-process', async () => {
  const { storage, dbPath } = await freshDb('exhausted');
  try {
    const { id: runId } = new SystemRunRecorder(storage).start({ mode: 'SIMULATION' });
    seed(storage, runId, 100);
    const exhausted = await runConcurrent({ dbPath, runId, amounts: [1, 1], tag: 'exhausted' });
    assert.ok(exhausted.every((o) => !o.ok), JSON.stringify(exhausted));
    assert.deepEqual(usage(storage), { n: 1, total: 100 });

    seed(storage, runId, 60);
    const mixed = await runConcurrent({ dbPath, runId, amounts: ['NaN', 30], tag: 'invalid' });
    assert.equal(mixed.filter((o) => o.ok).length, 1, JSON.stringify(mixed));
    assert.match(mixed.find((o) => !o.ok).message, /Invalid estimatedCost/);
    assert.deepEqual(usage(storage), { n: 2, total: 90 });
  } finally {
    storage.close();
    cleanupDb(dbPath);
  }
});

test('F-03: restart after concurrent run recalculates persisted monthly total truthfully', async () => {
  const { storage, dbPath } = await freshDb('restart');
  let runId;
  try {
    runId = new SystemRunRecorder(storage).start({ mode: 'SIMULATION' }).id;
    seed(storage, runId, 60);
    const outcomes = await runConcurrent({ dbPath, runId, amounts: [30, 30], tag: 'restart' });
    assert.equal(outcomes.filter((o) => o.ok).length, 1);
  } finally {
    storage.close();
  }
  // Reopen as a new "process" (new driver/connection) on the same file.
  const reopened = new SqliteStorageDriver({ dbPath });
  try {
    assert.deepEqual(usage(reopened), { n: 2, total: 90 });
    const costs = new CostTracker(reopened, {
      maxDailySpend: 1000, maxMonthlySpend: 100, maxCostPerContent: 1000, maxCumulativeCostPerContent: 1000,
    });
    assert.throws(() => costs.record({ runId, provider: 'after-restart', estimatedCost: 11, isPaid: true }), BudgetExceededError);
    costs.record({ runId, provider: 'after-restart', estimatedCost: 10, isPaid: true });
    assert.deepEqual(usage(reopened), { n: 3, total: 100 });
  } finally {
    reopened.close();
    cleanupDb(dbPath);
  }
});

test('F-03: a failed insert inside the reservation transaction persists nothing', async () => {
  const { storage, dbPath } = await freshDb('txfail');
  try {
    const { id: runId } = new SystemRunRecorder(storage).start({ mode: 'SIMULATION' });
    const costs = new CostTracker(storage, {
      maxDailySpend: 1000, maxMonthlySpend: 100, maxCostPerContent: 1000, maxCumulativeCostPerContent: 1000,
    });
    costs.record({ runId, provider: 'seed', estimatedCost: 10, isPaid: true });
    // Nonexistent run_id violates the FK inside the immediate transaction.
    assert.throws(
      () => costs.record({ runId: 'no-such-run', provider: 'bad', estimatedCost: 5, isPaid: true }),
      /FOREIGN KEY/i,
    );
    assert.deepEqual(usage(storage), { n: 1, total: 10 });
    // Driver/DB still usable after the rolled-back attempt.
    costs.record({ runId, provider: 'good', estimatedCost: 5, isPaid: true });
    assert.deepEqual(usage(storage), { n: 2, total: 15 });
  } finally {
    storage.close();
    cleanupDb(dbPath);
  }
});

test('F-03: process killed mid-transaction leaves no partial reservation', async () => {
  const { storage, dbPath } = await freshDb('kill');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-f03-kill-'));
  let child;
  try {
    const { id: runId } = new SystemRunRecorder(storage).start({ mode: 'SIMULATION' });
    seed(storage, runId, 60);
    const scriptPath = path.join(dir, 'hang.mjs');
    fs.writeFileSync(scriptPath, HANG_SOURCE);
    const ready = path.join(dir, 'ready');
    child = spawn(process.execPath, [scriptPath], {
      env: {
        ...process.env, AME_CP_DB: dbPath, AME_CP_RUN_ID: runId, AME_CP_READY_FILE: ready,
        AME_CP_DRIVER_URL: DRIVER_URL, AME_CP_TRACKER_URL: TRACKER_URL,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = waitExit(child);
    await waitForFile(ready);
    child.kill('SIGKILL');
    await exited;
    child = undefined;
    // The uncommitted insert (10 units) must have rolled back; seed remains.
    assert.deepEqual(usage(storage), { n: 1, total: 60 });
    const costs = new CostTracker(storage, {
      maxDailySpend: 1000, maxMonthlySpend: 100, maxCostPerContent: 1000, maxCumulativeCostPerContent: 1000,
    });
    costs.record({ runId, provider: 'after-kill', estimatedCost: 40, isPaid: true });
    assert.deepEqual(usage(storage), { n: 2, total: 100 });
  } finally {
    if (child) child.kill('SIGKILL');
    storage.close();
    cleanupDb(dbPath);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const RECONCILE_SOURCE = `
import fs from 'node:fs';
const { SqliteStorageDriver } = await import(process.env.AME_CP_DRIVER_URL);
const { CostTracker } = await import(process.env.AME_CP_TRACKER_URL);
const storage = new SqliteStorageDriver({ dbPath: process.env.AME_CP_DB });
try {
  fs.writeFileSync(process.env.AME_CP_READY_FILE, 'ready');
  while (!fs.existsSync(process.env.AME_CP_GO_FILE)) {
    await new Promise((r) => setTimeout(r, 5));
  }
  const costs = new CostTracker(storage, {
    maxDailySpend: 1000, maxMonthlySpend: 100, maxCostPerContent: 1000, maxCumulativeCostPerContent: 1000,
  });
  try {
    const res = costs.reconcileCost(process.env.AME_CP_RESERVATION_ID, Number(process.env.AME_CP_AMOUNT));
    fs.writeFileSync(process.env.AME_CP_RESULT_FILE, JSON.stringify({ ok: true, state: res.state, effectiveCost: res.effectiveCost }));
  } catch (e) {
    fs.writeFileSync(process.env.AME_CP_RESULT_FILE, JSON.stringify({ ok: false, name: e.name, message: e.message }));
  }
} finally {
  storage.close();
}
`;

test('F-03/§5.4: concurrent reconciliation by two processes — exactly one wins, single ledger event', async () => {
  const { storage, dbPath } = await freshDb('recon-race');
  try {
    const { id: runId } = new SystemRunRecorder(storage).start({ mode: 'SIMULATION' });
    const seeder = new CostTracker(storage, {
      maxDailySpend: 100000, maxMonthlySpend: 100000, maxCostPerContent: 100000, maxCumulativeCostPerContent: 100000,
    });
    const reservationId = seeder.record({ runId, provider: 'reserve-me', estimatedCost: 90, isPaid: true });
    const outcomes = await runConcurrent({
      dbPath, runId, amounts: [40, 50], tag: 'recon-race', source: RECONCILE_SOURCE,
      extraEnv: { AME_CP_RESERVATION_ID: reservationId },
    });
    const ok = outcomes.filter((o) => o.ok);
    const rejected = outcomes.filter((o) => !o.ok);
    assert.equal(ok.length, 1, JSON.stringify(outcomes));
    assert.equal(rejected.length, 1, JSON.stringify(outcomes));
    const row = storage.get('SELECT accounting_state, actual_cost FROM provider_calls WHERE id = ?', [reservationId]);
    assert.equal(row.accounting_state, 'RECONCILED');
    assert.equal(row.actual_cost, ok[0].effectiveCost);
    assert.ok([40, 50].includes(row.actual_cost));
    const events = storage.all(`SELECT event_type FROM cost_accounting_events WHERE provider_call_id = ? ORDER BY rowid`, [reservationId]).map((e) => e.event_type);
    assert.deepEqual(events, ['RESERVED', 'RECONCILED']);
  } finally {
    storage.close();
    cleanupDb(dbPath);
  }
});

const HANG_RECONCILE_SOURCE = `
import fs from 'node:fs';
const { SqliteStorageDriver } = await import(process.env.AME_CP_DRIVER_URL);
const storage = new SqliteStorageDriver({ dbPath: process.env.AME_CP_DB });
storage.db.exec('BEGIN IMMEDIATE');
storage.run("UPDATE provider_calls SET actual_cost = 42, accounting_state = 'RECONCILED' WHERE id = ?", [process.env.AME_CP_RESERVATION_ID]);
fs.writeFileSync(process.env.AME_CP_READY_FILE, 'ready');
while (true) { await new Promise((r) => setTimeout(r, 50)); }
`;

test('§5.4: process killed during reconciliation transaction leaves reservation RESERVED, then parent reconciles', async () => {
  const { storage, dbPath } = await freshDb('recon-kill');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-f03-reconkill-'));
  let child;
  try {
    const { id: runId } = new SystemRunRecorder(storage).start({ mode: 'SIMULATION' });
    const seeder = new CostTracker(storage, {
      maxDailySpend: 100000, maxMonthlySpend: 100000, maxCostPerContent: 100000, maxCumulativeCostPerContent: 100000,
    });
    const reservationId = seeder.record({ runId, provider: 'reserve-me', estimatedCost: 90, isPaid: true });
    const scriptPath = path.join(dir, 'hang.mjs');
    fs.writeFileSync(scriptPath, HANG_RECONCILE_SOURCE);
    const ready = path.join(dir, 'ready');
    child = spawn(process.execPath, [scriptPath], {
      env: {
        ...process.env, AME_CP_DB: dbPath, AME_CP_RUN_ID: runId, AME_CP_READY_FILE: ready,
        AME_CP_DRIVER_URL: DRIVER_URL, AME_CP_TRACKER_URL: TRACKER_URL,
        AME_CP_RESERVATION_ID: reservationId,
      },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const exited = waitExit(child);
    await waitForFile(ready);
    child.kill('SIGKILL');
    await exited;
    child = undefined;
    const row = storage.get('SELECT accounting_state, actual_cost FROM provider_calls WHERE id = ?', [reservationId]);
    assert.equal(row.accounting_state, 'RESERVED', 'uncommitted reconciliation must roll back');
    assert.equal(row.actual_cost, null);
    const costs = new CostTracker(storage, {
      maxDailySpend: 1000, maxMonthlySpend: 100, maxCostPerContent: 1000, maxCumulativeCostPerContent: 1000,
    });
    costs.reconcileCost(reservationId, 42);
    assert.equal(storage.get('SELECT accounting_state FROM provider_calls WHERE id = ?', [reservationId]).accounting_state, 'RECONCILED');
  } finally {
    if (child) child.kill('SIGKILL');
    storage.close();
    cleanupDb(dbPath);
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
