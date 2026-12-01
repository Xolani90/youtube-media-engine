import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { SystemRunRecorder } from '../../src/state/SystemRun.js';
import { RunOutcomeAccumulator, RUN_STATUS, EVIDENCE_VERSION, validateCompletionEvidence, classifyEvidence } from '../../src/autonomous/runOutcome.js';
import { runAutonomousEntrypoint } from '../../src/index.js';
import { OpportunitySource } from '../../src/providers/opportunity/OpportunitySource.js';
import { ResearchSourceProvider } from '../../src/research/ResearchSourceProvider.js';
import { LLMRouter } from '../../src/providers/llm/router.js';

function freshDbPath(name='r004-atomic') {
  return path.join(os.tmpdir(), `${name}-${Date.now()}-${Math.random()}.db`);
}
function cleanupDb(storage, dbPath) {
  try { storage?.close?.(); } catch {}
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(f, { force: true });
}
function baseV2Evidence(status = RUN_STATUS.COMPLETED_NO_WORK) {
  return {
    v: EVIDENCE_VERSION, status, mode: 'SIMULATION', stopReason: 'no_work', sweeps: 1,
    eligible: { atStart: 0, mandatoryAtStart: 0 }, attempted: 0,
    mandatory: { attempted: 0, succeeded: 0, failed: 0, verdicts: 0, skippedByPolicy: 0 },
    optional: { attempted: 0, succeeded: 0, failed: 0, verdicts: 0, skippedByPolicy: 0 },
    production: { rendered: 0, alreadyRendered: 0 },
    clearance: { passed: 0, alreadyValid: 0, review: 0, block: 0 },
    items: { produced: [], cleared: [] }, stages: {}, failures: []
  };
}

test('B1: finishWithEvidence persists terminal release and evidence in same transaction; consistent and success after commit', async () => {
  const dbPath = freshDbPath();
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  try {
    const rec = new SystemRunRecorder(storage);
    const { id } = rec.start({ mode: 'SIMULATION' });
    const ev = baseV2Evidence(RUN_STATUS.COMPLETED_NO_WORK);
    const changes = rec.finishWithEvidence(id, ev, { stopReason: 'no_work' });
    assert.equal(changes, 1);
    const run = storage.get('SELECT status, stop_reason, finished_at FROM system_runs WHERE id = ?', [id]);
    assert.equal(run.status, 'COMPLETED_NO_WORK');
    assert.equal(run.stop_reason, 'no_work');
    assert.ok(run.finished_at);
    const row = storage.get("SELECT reason FROM decision_log WHERE run_id = ? AND decision = 'RUN_COMPLETION_EVIDENCE'", [id]);
    const stored = JSON.parse(row.reason);
    assert.deepEqual(stored, ev);
    const v = validateCompletionEvidence(stored);
    assert.equal(v.ok, true);
  } finally { cleanupDb(storage, dbPath); }
});

test('B2: induced persistence failure rolls back terminal release; no evidence row; original error observable', async () => {
  const dbPath = freshDbPath();
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  try {
    // Wrap storage.run to fail the RUN_COMPLETION_EVIDENCE insert inside transaction.
    const realRun = storage.run.bind(storage);
    let injected = false;
    storage.run = (sql, params = []) => {
      if (typeof sql === 'string' && sql.includes('INSERT INTO decision_log') && params?.includes?.('RUN_COMPLETION_EVIDENCE')) {
        injected = true;
        throw new Error('INJECTED_EVIDENCE_PERSIST_FAILURE');
      }
      return realRun(sql, params);
    };
    const rec = new SystemRunRecorder(storage);
    const { id } = rec.start({ mode: 'SIMULATION' });
    const ev = baseV2Evidence(RUN_STATUS.COMPLETED_NO_WORK);
    assert.throws(() => rec.finishWithEvidence(id, ev, { stopReason: 'no_work' }), /INJECTED_EVIDENCE_PERSIST_FAILURE/);
    assert.equal(injected, true);
    // Restore for reads
    storage.run = realRun;
    const run = storage.get('SELECT status, finished_at, stop_reason FROM system_runs WHERE id = ?', [id]);
    assert.equal(run.status, 'RUNNING', 'release should be rolled back');
    assert.equal(run.finished_at, null);
    const rows = storage.all("SELECT * FROM decision_log WHERE run_id = ? AND decision = 'RUN_COMPLETION_EVIDENCE'", [id]);
    assert.equal(rows.length, 0);
  } finally { cleanupDb(storage, dbPath); }
});

test('B3: fatal v3 evidence is rejected for cache-save eligibility via classifyEvidence; valid v2 unchanged', () => {
  const acc = new RunOutcomeAccumulator();
  acc.markInvocationFatal({
    trackerRecord: { classification: 'PROVIDER_WIDE', classifiedBy: 'INVOCATION_REPETITION', provider: 'youtube', stage: 'publication', kind: 'K', runId: 'r1', repetition: { involved: true, distinctItems: 2, itemIds: ['a','b'] } },
    runId: 'r1', provider: 'youtube', canonicalStage: 'publication', runnerStage: 'publication:youtube', failureKind: 'K', triggerItemId: 'b'
  });
  const fatal = acc.summarize({ mode: 'SIMULATION', stopReason: 'd6_provider_wide_publication_failure', sweeps: 1 });
  const verdict = classifyEvidence(fatal);
  assert.equal(verdict.kind, 'REJECTED');
  assert.match(verdict.reasons.join(' '), /invocation-fatal/);
  // Malformed fatal should not be treated as production; validation rejects.
  const malformed = { ...fatal, invocationFatal: { ...fatal.invocationFatal, triggerItemId: 'missing' } };
  assert.equal(validateCompletionEvidence(malformed).ok, false);
  const v2 = baseV2Evidence(RUN_STATUS.COMPLETED_NO_WORK);
  assert.equal(classifyEvidence(v2).kind, 'NO_WORK');
});

// --- Group C helpers ---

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
function makeRouter() {
  return new LLMRouter({ priority: ['stub'], allowPaidProviders: false, registry: { stub: () => ({ id:'stub', isPaid:false, async healthCheck(){return true;}, async complete(){ return { text: '{}' }; } }) } });
}

test('C1/C5: production entrypoint constructs guarded recorder, delegates finishWithEvidence, sets released only on success; outer catch does not second-release', async () => {
  const dbPath = freshDbPath('r004-c1');
  const storage = new SqliteStorageDriver({ dbPath });
  try {
    const result = await runAutonomousEntrypoint({
      storage, mode: 'SIMULATION', llmRouter: makeRouter(),
      discovery: { opportunitySource: new NoopFeed(), rawFeatures: () => ({}) },
      research: { sourceProvider: new NoCandidates() },
      stageFns: { research: async () => {} }
    });
    assert.equal(result.refused, undefined);
    assert.ok(result.runner?.runId);
    const run = storage.get('SELECT status FROM system_runs WHERE id = ?', [result.runner.runId]);
    assert.ok(['COMPLETED_NO_WORK','COMPLETED','COMPLETED_WITH_FAILURES','FAILED'].includes(run.status));
    const evRow = storage.get("SELECT reason FROM decision_log WHERE run_id = ? AND decision = 'RUN_COMPLETION_EVIDENCE'", [result.runner.runId]);
    assert.ok(evRow, 'evidence-backed release persisted evidence');
  } finally { cleanupDb(storage, dbPath); }
});

test('C2/C4: failed evidence-backed release does not invoke plain finish in runner/entrypoint; original error observable; Case B flag prevents outer plain finish', async () => {
  const dbPath = freshDbPath('r004-c4');
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  try {
    const realRun = storage.run.bind(storage);
    storage.run = (sql, params = []) => {
      if (typeof sql === 'string' && sql.includes('INSERT INTO decision_log') && params?.includes?.('RUN_COMPLETION_EVIDENCE')) {
        throw new Error('INJECTED_EVIDENCE_PERSIST_FAILURE');
      }
      return realRun(sql, params);
    };
    let thrown;
    await assert.rejects(() => runAutonomousEntrypoint({
      storage, mode: 'SIMULATION', llmRouter: makeRouter(),
      discovery: { opportunitySource: new NoopFeed(), rawFeatures: () => ({}) },
      research: { sourceProvider: new NoCandidates() },
      stageFns: { research: async () => {} }
    }), (err) => { thrown = err; return /INJECTED_EVIDENCE_PERSIST_FAILURE/.test(err.message); });
    assert.match(thrown.message, /INJECTED_EVIDENCE_PERSIST_FAILURE/);
    // restore
    storage.run = realRun;
    const runs = storage.all('SELECT id, status, stop_reason FROM system_runs ORDER BY started_at');
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'RUNNING', 'Case B: no plain-finish release after failed evidence-backed attempt');
    const evRows = storage.all("SELECT * FROM decision_log WHERE decision = 'RUN_COMPLETION_EVIDENCE'");
    assert.equal(evRows.length, 0);
  } finally { cleanupDb(storage, dbPath); }
});

test('C3: Case A - no evidence-backed attempt allows outer-catch plain-finish cleanup', async () => {
  const dbPath = freshDbPath('r004-c3');
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  try {
    class ThrowingFeed extends OpportunitySource {
      get id() { return 'throwing'; }
      async healthCheck() { return true; }
      async fetchCandidates() { throw new Error('DISCOVERY_BOOM_CASE_A'); }
      normalize(raw) { return raw; }
    }
    await assert.rejects(() => runAutonomousEntrypoint({
      storage, mode: 'SIMULATION', llmRouter: makeRouter(),
      discovery: { opportunitySource: new ThrowingFeed(), rawFeatures: () => ({}) },
      research: { sourceProvider: new NoCandidates() },
      stageFns: { research: async () => {} }
    }), /DISCOVERY_BOOM_CASE_A/);
    const runs = storage.all('SELECT status, stop_reason FROM system_runs ORDER BY started_at');
    assert.equal(runs.length, 1);
    assert.equal(runs[0].status, 'FAILED', 'Case A plain-finish cleanup should release run');
    assert.match(runs[0].stop_reason || '', /DISCOVERY_BOOM_CASE_A/);
  } finally { cleanupDb(storage, dbPath); }
});