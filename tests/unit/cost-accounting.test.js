import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { CostTracker, BudgetExceededError, billingMonthStartIso, billingDayStartIso } from '../../src/state/CostTracker.js';
import { SystemRunRecorder } from '../../src/state/SystemRun.js';
import { LLMRouter } from '../../src/providers/llm/router.js';
import { LLMProvider } from '../../src/providers/llm/LLMProvider.js';
import { buildProductionCostTracker, runAutonomousEntrypoint } from '../../src/index.js';
import { OpportunitySource } from '../../src/providers/opportunity/OpportunitySource.js';
import { ResearchSourceProvider } from '../../src/research/ResearchSourceProvider.js';
import { config } from '../../src/config/index.js';

/**
 * Master completion §5.4/§5.5 — reservation lifecycle:
 * RESERVED -> RECONCILED (actual replaces estimate) / RELEASED /
 * FAILED / RECOVERY_REQUIRED, immutable ledger, idempotency,
 * Johannesburg billing windows, immutable limits, fail-closed atomicity.
 */

function tempDbPath(label) {
  return path.join(os.tmpdir(), `ame-cost-acct-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

async function fresh(label) {
  const dbPath = tempDbPath(label);
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  const { id: runId } = new SystemRunRecorder(storage).start({ mode: 'SIMULATION' });
  return { storage, dbPath, runId };
}

function cleanup(storage, dbPath) {
  try { storage.close(); } catch { /* already closed */ }
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(p, { force: true });
}

const LIMITS = { maxDailySpend: 100000, maxMonthlySpend: 100, maxCostPerContent: 100000, maxCumulativeCostPerContent: 100000 };
const monthSpend = (costs) => costs.monthlySpend(billingMonthStartIso());
const rowOf = (storage, id) => storage.get('SELECT * FROM provider_calls WHERE id = ?', [id]);
const eventsOf = (storage, id) => storage.all('SELECT event_type FROM cost_accounting_events WHERE provider_call_id = ? ORDER BY created_at, rowid', [id]).map((e) => e.event_type);

test('reconcile below estimate: actual replaces estimate, never adds', async () => {
  const { storage, dbPath, runId } = await fresh('below');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 10, isPaid: true });
    assert.equal(monthSpend(costs), 10);
    const res = costs.reconcileCost(id, 4);
    assert.equal(res.state, 'RECONCILED');
    assert.equal(res.effectiveCost, 4);
    assert.equal(res.overrun, null);
    assert.equal(monthSpend(costs), 4);
    assert.equal(rowOf(storage, id).estimated_cost, 10, 'original estimate preserved');
    assert.equal(rowOf(storage, id).actual_cost, 4);
    assert.deepEqual(eventsOf(storage, id), ['RESERVED', 'RECONCILED']);
  } finally { cleanup(storage, dbPath); }
});

test('reconcile equal to estimate is accepted', async () => {
  const { storage, dbPath, runId } = await fresh('equal');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 7, isPaid: true });
    costs.reconcileCost(id, 7);
    assert.equal(monthSpend(costs), 7);
    assert.equal(rowOf(storage, id).accounting_state, 'RECONCILED');
  } finally { cleanup(storage, dbPath); }
});

test('reconcile above estimate within budget: effective becomes actual', async () => {
  const { storage, dbPath, runId } = await fresh('above-in');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 90, isPaid: true });
    const res = costs.reconcileCost(id, 95);
    assert.equal(res.overrun, null);
    assert.equal(monthSpend(costs), 95);
  } finally { cleanup(storage, dbPath); }
});

test('reconcile above budget: actual recorded with explicit OVERRUN event, later reservations blocked', async () => {
  const { storage, dbPath, runId } = await fresh('overrun');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 90, isPaid: true });
    const res = costs.reconcileCost(id, 150);
    assert.equal(res.effectiveCost, 150);
    assert.ok(res.overrun && res.overrun.limitField === 'maxMonthlySpend' && res.overrun.excess === 50, JSON.stringify(res.overrun));
    assert.equal(monthSpend(costs), 150);
    assert.deepEqual(eventsOf(storage, id), ['RESERVED', 'RECONCILED', 'OVERRUN']);
    assert.throws(() => costs.record({ runId, provider: 'p2', estimatedCost: 1, isPaid: true }), BudgetExceededError);
  } finally { cleanup(storage, dbPath); }
});

test('duplicate reconciliation: same actual idempotent, different actual rejected', async () => {
  const { storage, dbPath, runId } = await fresh('dup-recon');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 10, isPaid: true });
    costs.reconcileCost(id, 6);
    const replay = costs.reconcileCost(id, 6);
    assert.equal(replay.idempotentReplay, true);
    assert.throws(() => costs.reconcileCost(id, 7), /already reconciled/);
    assert.equal(monthSpend(costs), 6);
    assert.deepEqual(eventsOf(storage, id), ['RESERVED', 'RECONCILED'], 'no duplicate ledger events');
  } finally { cleanup(storage, dbPath); }
});

test('failed with known cost: FAILED effective = known actual', async () => {
  const { storage, dbPath, runId } = await fresh('fail-known');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 20, isPaid: true });
    const res = costs.failCost(id, 3);
    assert.equal(res.state, 'FAILED');
    assert.equal(monthSpend(costs), 3);
  } finally { cleanup(storage, dbPath); }
});

test('failed with unknown cost: estimate retained (conservative)', async () => {
  const { storage, dbPath, runId } = await fresh('fail-unknown');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 20, isPaid: true });
    const res = costs.failCost(id, null);
    assert.equal(res.effectiveCost, 20);
    assert.equal(monthSpend(costs), 20);
    assert.equal(rowOf(storage, id).accounting_state, 'FAILED');
    assert.equal(rowOf(storage, id).actual_cost, null);
  } finally { cleanup(storage, dbPath); }
});

test('release requires evidence reason; released row counts zero; reconciled cannot be released', async () => {
  const { storage, dbPath, runId } = await fresh('release');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 20, isPaid: true });
    assert.throws(() => costs.releaseReservation(id), TypeError);
    assert.throws(() => costs.releaseReservation(id, '  '), TypeError);
    const res = costs.releaseReservation(id, 'provider confirmed no charge for cancelled request');
    assert.equal(res.effectiveCost, 0);
    assert.equal(monthSpend(costs), 0);
    assert.equal(costs.releaseReservation(id, 'provider confirmed no charge for cancelled request').idempotentReplay, true);
    const id2 = costs.record({ runId, provider: 'p', estimatedCost: 5, isPaid: true });
    costs.reconcileCost(id2, 5);
    assert.throws(() => costs.releaseReservation(id2, 'too late'), /RECONCILED/);
  } finally { cleanup(storage, dbPath); }
});

test('idempotent reservation: same key+amount returns same id once; different amount rejected', async () => {
  const { storage, dbPath, runId } = await fresh('idem-reserve');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const a = costs.record({ runId, provider: 'p', estimatedCost: 10, isPaid: true, idempotencyKey: 'op-1' });
    const b = costs.record({ runId, provider: 'p', estimatedCost: 10, isPaid: true, idempotencyKey: 'op-1' });
    assert.equal(a, b);
    assert.equal(monthSpend(costs), 10);
    assert.throws(() => costs.record({ runId, provider: 'p', estimatedCost: 11, isPaid: true, idempotencyKey: 'op-1' }), /already reserved/);
    assert.throws(() => costs.record({ runId, provider: 'p', estimatedCost: 1, isPaid: true, idempotencyKey: '' }), TypeError);
    assert.deepEqual(eventsOf(storage, a), ['RESERVED']);
  } finally { cleanup(storage, dbPath); }
});

test('recovery: stale RESERVED becomes RECOVERY_REQUIRED with amount retained; fresh rows untouched; still reconcilable', async () => {
  const { storage, dbPath, runId } = await fresh('recovery');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const old = costs.record({ runId, provider: 'p', estimatedCost: 10, isPaid: true });
    // Backdate the reservation timestamp to simulate abandonment.
    storage.run('UPDATE provider_calls SET timestamp = ? WHERE id = ?', ['2020-01-01T00:00:00.000Z', old]);
    const n = costs.recoverAbandonedReservations({ olderThanIso: billingMonthStartIso() });
    assert.equal(n, 1);
    assert.equal(rowOf(storage, old).accounting_state, 'RECOVERY_REQUIRED');
    // Amount retained in its (old) billing month; still reconcilable afterwards.
    assert.equal(costs.monthlySpend('2019-12-31T22:00:00.000Z'), 10);
    costs.reconcileCost(old, 8);
    assert.equal(costs.monthlySpend('2019-12-31T22:00:00.000Z'), 8);
    const freshId = costs.record({ runId, provider: 'p', estimatedCost: 5, isPaid: true });
    assert.equal(costs.recoverAbandonedReservations({ olderThanIso: billingMonthStartIso() }), 0, 'fresh reservation untouched');
    assert.equal(rowOf(storage, freshId).accounting_state, 'RESERVED');
    assert.throws(() => costs.recoverAbandonedReservations({ olderThanIso: 'not-a-date' }), TypeError);
  } finally { cleanup(storage, dbPath); }
});

test('ledger is append-only at DB layer (UPDATE/DELETE rejected by trigger)', async () => {
  const { storage, dbPath, runId } = await fresh('ledger');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 1, isPaid: true });
    assert.ok(eventsOf(storage, id).length === 1);
    assert.throws(() => storage.run(`UPDATE cost_accounting_events SET amount = 999 WHERE provider_call_id = ?`, [id]), /append-only/);
    assert.throws(() => storage.run(`DELETE FROM cost_accounting_events WHERE provider_call_id = ?`, [id]), /append-only/);
  } finally { cleanup(storage, dbPath); }
});

test('ledger hash chain verifies; privileged tampering is detected', async () => {
  const { storage, dbPath, runId } = await fresh('ledger-chain');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 10, isPaid: true });
    costs.reconcileCost(id, 6);
    const id2 = costs.record({ runId, provider: 'p', estimatedCost: 1, isPaid: true });
    costs.releaseReservation(id2, 'no charge evidenced');
    assert.equal(costs.verifyAccountingLedgerIntegrity().ok, true);
    assert.equal(costs.verifyAccountingLedgerIntegrity().events, 4);
    // Privileged tamper: drop the trigger (schema-capable writer), rewrite history.
    storage.db.exec('DROP TRIGGER trg_cost_accounting_events_no_update');
    storage.run(`UPDATE cost_accounting_events SET amount = 999 WHERE provider_call_id = ? AND event_type = 'RECONCILED'`, [id]);
    const verdict = costs.verifyAccountingLedgerIntegrity();
    assert.equal(verdict.ok, false);
    assert.ok(verdict.brokenAtEventId);
  } finally { cleanup(storage, dbPath); }
});

test('invalid reconcile/fail amounts rejected without state change', async () => {
  const { storage, dbPath, runId } = await fresh('invalid-transitions');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 10, isPaid: true });
    for (const bad of [NaN, Infinity, -1, '5', null]) {
      assert.throws(() => costs.reconcileCost(id, bad), RangeError, String(bad));
    }
    assert.throws(() => costs.failCost(id, -1), RangeError);
    assert.throws(() => costs.reconcileCost('no-such-id', 5), /not found/);
    assert.equal(rowOf(storage, id).accounting_state, 'RESERVED');
    assert.equal(monthSpend(costs), 10);
    assert.deepEqual(eventsOf(storage, id), ['RESERVED']);
  } finally { cleanup(storage, dbPath); }
});

test('immutable limits: mutating caller object or tracker.limits cannot change enforcement', async () => {
  const { storage, dbPath, runId } = await fresh('immutable');
  try {
    const callerLimits = { maxDailySpend: 100000, maxMonthlySpend: 100, maxCostPerContent: 100000, maxCumulativeCostPerContent: 100000 };
    const costs = new CostTracker(storage, callerLimits);
    callerLimits.maxMonthlySpend = Infinity; // V-02 probe vector
    assert.throws(() => { costs.limits.maxMonthlySpend = 999999; }, TypeError);
    costs.record({ runId, provider: 'p', estimatedCost: 100, isPaid: true });
    assert.throws(() => costs.record({ runId, provider: 'p', estimatedCost: 1, isPaid: true }), BudgetExceededError);
    assert.equal(monthSpend(costs), 100);
  } finally { cleanup(storage, dbPath); }
});

test('requireAtomicStorage: non-atomic storage fails closed', async () => {
  const mockNoTxn = {
    rows: [],
    run(sql, params) { this.rows.push(params); },
    get() { return { total: 0 }; },
  };
  const costs = new CostTracker(mockNoTxn, LIMITS, { requireAtomicStorage: true });
  assert.throws(() => costs.record({ runId: 'r', provider: 'p', estimatedCost: 1, isPaid: true }), /fail-closed/);
  assert.throws(() => new CostTracker(mockNoTxn, LIMITS, { requireAtomicStorage: 'yes' }), TypeError);
});

test('billing windows are host-TZ independent (fixed instant, spawned TZs)', () => {
  const repoRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
  const trackerUrl = pathToFileURL(path.join(repoRoot, 'src', 'state', 'CostTracker.js')).href;
  const script = `import { billingMonthStartIso, billingDayStartIso } from ${JSON.stringify(trackerUrl)};
    const t = new Date('2026-12-15T12:34:56.000Z');
    console.log(JSON.stringify({ m: billingMonthStartIso(t), d: billingDayStartIso(t) }));`;
  const expected = { m: '2026-11-30T22:00:00.000Z', d: '2026-12-14T22:00:00.000Z' };
  for (const tz of ['UTC', 'Africa/Johannesburg', 'America/New_York', 'Pacific/Auckland', 'Asia/Kathmandu']) {
    const out = execFileSync(process.execPath, ['--input-type=module', '-e', script], { env: { ...process.env, TZ: tz }, encoding: 'utf8' });
    assert.deepEqual(JSON.parse(out.trim().split('\n').pop()), expected, `TZ=${tz}`);
  }
});

test('month-boundary reconciliation: reservation month owns the effective amount', async () => {
  const { storage, dbPath, runId } = await fresh('boundary-recon');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 10, isPaid: true });
    // Reservation timestamped last instant of previous billing month.
    storage.run('UPDATE provider_calls SET timestamp = ? WHERE id = ?', ['2026-11-30T21:59:59.999Z', id]);
    costs.reconcileCost(id, 12);
    assert.equal(costs.monthlySpend('2026-10-31T22:00:00.000Z'), 12, 'counts in reservation (Nov billing) month');
    assert.equal(costs.monthlySpend('2026-11-30T22:00:00.000Z'), 0, 'not in December billing month');
  } finally { cleanup(storage, dbPath); }
});

// --- Router integration through the real CostTracker + real DB ---
class StubProvider extends LLMProvider {
  constructor(id, behaviour) { super(); this._id = id; this.behaviour = behaviour; this.calls = 0; }
  get id() { return this._id; }
  get isPaid() { return true; }
  async healthCheck() { return true; }
  async complete() {
    this.calls++;
    if (this.behaviour.throwWith) { const e = new Error('provider failed'); Object.assign(e, this.behaviour.throwWith); throw e; }
    return { text: 'ok', model: 'm', requestId: null, inputTokens: 1, outputTokens: 1, estimatedCost: this.behaviour.estimatedCost ?? 0, isPaid: true, ...(this.behaviour.actualCost !== undefined ? { actualCost: this.behaviour.actualCost } : {}) };
  }
}

test('router+real tracker: exhausted budget prevents provider invocation (production wiring shape)', async () => {
  const { storage, dbPath, runId } = await fresh('router-exhausted');
  try {
    const costs = new CostTracker(storage, { maxDailySpend: 1000, maxMonthlySpend: 5, maxCostPerContent: 1000, maxCumulativeCostPerContent: 1000 });
    costs.record({ runId, provider: 'seed', estimatedCost: 5, isPaid: true });
    const paid = new StubProvider('paid-x', {});
    const router = new LLMRouter({ priority: ['paid-x'], allowPaidProviders: true, registry: { 'paid-x': () => paid }, costTracker: costs, requireCostTracker: true });
    await assert.rejects(() => router.complete({ prompt: 'hi', estimatedCost: 1 }, { runId }), BudgetExceededError);
    assert.equal(paid.calls, 0);
  } finally { cleanup(storage, dbPath); }
});

test('router requireCostTracker fails closed without a tracker', async () => {
  const paid = new StubProvider('paid-y', {});
  const router = new LLMRouter({ priority: ['paid-y'], allowPaidProviders: true, registry: { 'paid-y': () => paid }, requireCostTracker: true });
  await assert.rejects(() => router.complete({ prompt: 'hi', estimatedCost: 1 }, { runId: 'r' }), /COST_TRACKER_REQUIRED|requireCostTracker/);
  assert.equal(paid.calls, 0);
});

test('production wiring: buildProductionCostTracker snapshots limits, requires atomic on owned storage, recovers stale rows', async () => {
  const { storage, dbPath, runId } = await fresh('prod-wiring');
  try {
    const staleId = new CostTracker(storage, LIMITS).record({ runId, provider: 'stale', estimatedCost: 10, isPaid: true });
    storage.run('UPDATE provider_calls SET timestamp = ? WHERE id = ?', ['2020-01-01T00:00:00.000Z', staleId]);
    const tracker = buildProductionCostTracker(storage, { ownsStorage: true });
    assert.equal(rowOf(storage, staleId).accounting_state, 'RECOVERY_REQUIRED', 'startup recovery ran on real driver');
    assert.deepEqual({ ...tracker.limits }, { ...config.costLimits }, 'limits snapshot equals config values');
    assert.ok(Object.isFrozen(tracker.limits));
    // Owned-storage tracker against a non-atomic storage must fail closed.
    const mockNoTxn = { run() {}, get() { return { total: 0 }; } };
    const ownedTracker = buildProductionCostTracker(mockNoTxn, { ownsStorage: true });
    assert.throws(() => ownedTracker.record({ runId: 'r', provider: 'p', estimatedCost: 1, isPaid: true }), /fail-closed/);
  } finally { cleanup(storage, dbPath); }
});

class NoopFeed extends OpportunitySource {
  get id() { return 'noop'; }
  async healthCheck() { return true; }
  async fetchCandidates() { return { candidates: [], failures: [] }; }
  normalize(raw) { return raw; }
}
class NoCandidates extends ResearchSourceProvider {
  get id() { return 'none'; }
  async healthCheck() { return true; }
  async discoverCandidates() { return { candidates: [], failures: [] }; }
}

test('entrypoint integration: real runAutonomousEntrypoint recovers abandoned reservations on startup', async () => {
  const dbPath = tempDbPath('entrypoint-recovery');
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  try {
    // No pre-started system_run (it would hold the single-run guard).
    const staleId = new CostTracker(storage, LIMITS).record({ runId: null, provider: 'stale', estimatedCost: 10, isPaid: true });
    storage.run('UPDATE provider_calls SET timestamp = ? WHERE id = ?', ['2020-01-01T00:00:00.000Z', staleId]);
    const stubRouter = new LLMRouter({ priority: ['stub'], allowPaidProviders: false, registry: { stub: () => ({ id: 'stub', isPaid: false, async healthCheck() { return true; }, async complete() { return { text: '{}' }; } }) } });
    const result = await runAutonomousEntrypoint({
      storage, mode: 'SIMULATION', llmRouter: stubRouter,
      discovery: { opportunitySource: new NoopFeed(), rawFeatures: () => ({}) },
      research: { sourceProvider: new NoCandidates() },
      stageFns: { research: async () => {} },
    });
    assert.equal(result.refused, undefined);
    assert.equal(rowOf(storage, staleId).accounting_state, 'RECOVERY_REQUIRED', 'entrypoint startup recovery marked the abandoned reservation');
  } finally { cleanup(storage, dbPath); }
});

test('router reconciles reliable actualCost and fails reservations on provider throw', async () => {
  const { storage, dbPath, runId } = await fresh('router-recon');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const good = new StubProvider('good', { actualCost: 4 });
    const bad = new StubProvider('bad', { throwWith: { actualCost: 2 } });
    const router = new LLMRouter({ priority: ['good'], allowPaidProviders: true, registry: { good: () => good }, costTracker: costs });
    await router.complete({ prompt: 'hi', estimatedCost: 10 }, { runId });
    assert.equal(monthSpend(costs), 4, 'actual 4 replaced estimate 10');
    const row1 = storage.get(`SELECT accounting_state FROM provider_calls WHERE provider = 'good'`, []);
    assert.equal(row1.accounting_state, 'RECONCILED');
    const router2 = new LLMRouter({ priority: ['bad'], allowPaidProviders: true, registry: { bad: () => bad }, costTracker: costs });
    await assert.rejects(() => router2.complete({ prompt: 'hi', estimatedCost: 10 }, { runId }), /All eligible/);
    assert.equal(monthSpend(costs), 6, 'failed attempt recorded known cost 2');
    const row2 = storage.get(`SELECT accounting_state FROM provider_calls WHERE provider = 'bad'`, []);
    assert.equal(row2.accounting_state, 'FAILED');
  } finally { cleanup(storage, dbPath); }
});

// --- Independent-audit regression tests (continuation §3.2) ---
test('audit: FAILED history is immutable (rewrite with different actual rejected)', async () => {
  const { storage, dbPath, runId } = await fresh('audit-failed-rewrite');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 20, isPaid: true });
    costs.failCost(id, 3);
    assert.equal(costs.failCost(id, 3).idempotentReplay, true);
    assert.throws(() => costs.failCost(id, 99), /already FAILED/);
    const id2 = costs.record({ runId, provider: 'p', estimatedCost: 20, isPaid: true });
    costs.failCost(id2, null);
    assert.throws(() => costs.failCost(id2, 7), /already FAILED/);
    assert.equal(rowOf(storage, id).actual_cost, 3);
  } finally { cleanup(storage, dbPath); }
});

test('audit: release cannot erase a known failed cost, but may release unknown-fail with evidence', async () => {
  const { storage, dbPath, runId } = await fresh('audit-release-failed');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const known = costs.record({ runId, provider: 'p', estimatedCost: 20, isPaid: true });
    costs.failCost(known, 3);
    assert.throws(() => costs.releaseReservation(known, 'no charge evidenced'), /FAILED with known incurred cost/);
    assert.equal(monthSpend(costs), 3);
    const unknown = costs.record({ runId, provider: 'p', estimatedCost: 20, isPaid: true });
    costs.failCost(unknown, null);
    costs.releaseReservation(unknown, 'provider confirmed no charge');
    assert.equal(monthSpend(costs), 3);
  } finally { cleanup(storage, dbPath); }
});

test('audit: record-time actual is budget-checked; explicit undefined actual rejected', async () => {
  const { storage, dbPath, runId } = await fresh('audit-record-actual');
  try {
    const costs = new CostTracker(storage, LIMITS);
    assert.throws(() => costs.record({ runId, provider: 'p', estimatedCost: 1, actualCost: 5000, isPaid: true }), BudgetExceededError);
    assert.equal(monthSpend(costs), 0);
    assert.throws(() => costs.record({ runId, provider: 'p', estimatedCost: 1, actualCost: undefined, isPaid: true }), RangeError);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 10, actualCost: 4, isPaid: true });
    assert.equal(monthSpend(costs), 4);
    assert.deepEqual(eventsOf(storage, id), ['RESERVED', 'RECONCILED']);
    assert.equal(costs.verifyAccountingLedgerIntegrity().ok, true);
  } finally { cleanup(storage, dbPath); }
});

test('audit: idempotent replay rejects provider mismatch and RELEASED reuse', async () => {
  const { storage, dbPath, runId } = await fresh('audit-idem-mismatch');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const a = costs.record({ runId, provider: 'p1', estimatedCost: 10, isPaid: true, idempotencyKey: 'k1' });
    assert.throws(() => costs.record({ runId, provider: 'other', estimatedCost: 10, isPaid: true, idempotencyKey: 'k1' }), /different provider/);
    costs.releaseReservation(a, 'no charge');
    assert.throws(() => costs.record({ runId, provider: 'p1', estimatedCost: 10, isPaid: true, idempotencyKey: 'k1' }), /RELEASED/);
  } finally { cleanup(storage, dbPath); }
});

test('audit: overrun detection uses bounded billing windows (no false attribution from later months)', async () => {
  const { storage, dbPath, runId } = await fresh('audit-overrun-window');
  try {
    const seeder = new CostTracker(storage, { maxDailySpend: 100000, maxMonthlySpend: 100000, maxCostPerContent: 100000, maxCumulativeCostPerContent: 100000 });
    const jan = seeder.record({ runId, provider: 'p', estimatedCost: 10, isPaid: true });
    storage.run('UPDATE provider_calls SET timestamp = ? WHERE id = ?', ['2027-01-15T12:00:00.000Z', jan]);
    const feb = seeder.record({ runId, provider: 'p', estimatedCost: 95, isPaid: true });
    storage.run('UPDATE provider_calls SET timestamp = ? WHERE id = ?', ['2027-02-15T12:00:00.000Z', feb]);
    const costs = new CostTracker(storage, LIMITS);
    const res = costs.reconcileCost(jan, 10);
    assert.equal(res.overrun, null, 'February spend must not trigger a January overrun');
  } finally { cleanup(storage, dbPath); }
});

test('audit: fake transactionImmediate wrappers fail closed under requireAtomicStorage (brand check)', async () => {
  const { storage, dbPath, runId } = await fresh('audit-fake-atomic');
  try {
    const fakeDirect = {
      all: (...a) => storage.all(...a), get: (...a) => storage.get(...a), run: (...a) => storage.run(...a),
      transactionImmediate: (fn) => fn(),
    };
    const c1 = new CostTracker(fakeDirect, LIMITS, { requireAtomicStorage: true });
    assert.throws(() => c1.record({ runId, provider: 'p', estimatedCost: 1, isPaid: true }), /not a branded SqliteStorageDriver/);
    const fakeDeferred = {
      all: (...a) => storage.all(...a), get: (...a) => storage.get(...a), run: (...a) => storage.run(...a),
      transactionImmediate: (fn) => storage.transaction(fn),
    };
    const c2 = new CostTracker(fakeDeferred, LIMITS, { requireAtomicStorage: true });
    assert.throws(() => c2.record({ runId, provider: 'p', estimatedCost: 1, isPaid: true }), /not a branded/);
  } finally { cleanup(storage, dbPath); }
});

test('audit: direct-SQL tampering of provider_calls is detected (guards + cross-verify)', async () => {
  const { storage, dbPath, runId } = await fresh('audit-tamper');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 50, isPaid: true });
    assert.equal(costs.verifyAccountingLedgerIntegrity().ok, true);
    // Negative amounts are rejected by DB guard triggers.
    assert.throws(() => storage.run('UPDATE provider_calls SET estimated_cost = -1000 WHERE id = ?', [id]), /provider_calls guard/);
    // Finite rewrite passes guards but breaks ledger cross-check.
    storage.run('UPDATE provider_calls SET accounting_state = ? WHERE id = ?', ['RELEASED', id]);
    const verdict = costs.verifyAccountingLedgerIntegrity();
    assert.equal(verdict.ok, false);
    assert.equal(verdict.providerCallId, id);
  } finally { cleanup(storage, dbPath); }
});

test('audit: recovery cutoff with explicit offset is normalized to UTC', async () => {
  const { storage, dbPath, runId } = await fresh('audit-recovery-offset');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const a = costs.record({ runId, provider: 'p', estimatedCost: 1, isPaid: true });
    const b = costs.record({ runId, provider: 'p', estimatedCost: 1, isPaid: true });
    storage.run('UPDATE provider_calls SET timestamp = ? WHERE id = ?', ['2019-12-31T22:30:00.000Z', a]);
    storage.run('UPDATE provider_calls SET timestamp = ? WHERE id = ?', ['2019-12-31T23:30:00.000Z', b]);
    // Cutoff 2020-01-01T01:00+02:00 == 2019-12-31T23:00Z normalized.
    const n = costs.recoverAbandonedReservations({ olderThanIso: '2020-01-01T01:00:00+02:00' });
    assert.equal(n, 1);
    assert.equal(rowOf(storage, a).accounting_state, 'RECOVERY_REQUIRED');
    assert.equal(rowOf(storage, b).accounting_state, 'RESERVED');
  } finally { cleanup(storage, dbPath); }
});

test('audit2: FAILED-known cannot be rewritten via reconcile; replay actual mismatch rejected', async () => {
  const { storage, dbPath, runId } = await fresh('audit2-failed-recon');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 20, isPaid: true });
    costs.failCost(id, 3);
    assert.throws(() => costs.reconcileCost(id, 9), /FAILED with known incurred cost/);
    assert.equal(monthSpend(costs), 3);
    // Idempotent replay with a different actual must not silently return the id.
    const keyed = costs.record({ runId, provider: 'p', estimatedCost: 10, isPaid: true, idempotencyKey: 'rk' });
    assert.throws(() => costs.record({ runId, provider: 'p', estimatedCost: 10, actualCost: 50, isPaid: true, idempotencyKey: 'rk' }), /already exists with actualCost/);
    assert.equal(keyed, costs.record({ runId, provider: 'p', estimatedCost: 10, isPaid: true, idempotencyKey: 'rk' }));
  } finally { cleanup(storage, dbPath); }
});

test('audit2: inherited brand does not satisfy requireAtomicStorage (own-property required)', async () => {
  const { storage, dbPath } = await fresh('audit2-brand');
  try {
    const inheritingWrapper = Object.create(storage);
    inheritingWrapper.transactionImmediate = (fn) => storage.transactionImmediate(fn);
    const costs = new CostTracker(inheritingWrapper, LIMITS, { requireAtomicStorage: true });
    assert.throws(() => costs.record({ runId: 'r', provider: 'p', estimatedCost: 1, isPaid: true }), /not a branded/);
  } finally { cleanup(storage, dbPath); }
});

test('audit2: DB guard rejects TEXT amounts by direct SQL', async () => {
  const { storage, dbPath, runId } = await fresh('audit2-guard-type');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const id = costs.record({ runId, provider: 'p', estimatedCost: 10, isPaid: true });
    assert.throws(() => storage.run('UPDATE provider_calls SET estimated_cost = ? WHERE id = ?', ['abc', id]), /provider_calls guard/);
    assert.equal(rowOf(storage, id).estimated_cost, 10);
  } finally { cleanup(storage, dbPath); }
});

test('audit: paid provider with zero estimate is rejected before invocation when tracker wired', async () => {
  const { storage, dbPath, runId } = await fresh('audit-paid-zero');
  try {
    const costs = new CostTracker(storage, LIMITS);
    const paid = new StubProvider('paid-zero', {});
    const router = new LLMRouter({ priority: ['paid-zero'], allowPaidProviders: true, registry: { 'paid-zero': () => paid }, costTracker: costs, requireCostTracker: true });
    await assert.rejects(() => router.complete({ prompt: 'hi' }, { runId }), (e) => e.name === 'BudgetExceededError' && /positive estimatedCost/.test(e.message));
    assert.equal(paid.calls, 0);
  } finally { cleanup(storage, dbPath); }
});
