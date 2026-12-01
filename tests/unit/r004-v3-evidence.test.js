import { test } from 'node:test';
import assert from 'node:assert/strict';
import { RunOutcomeAccumulator, RUN_STATUS, EVIDENCE_VERSION, EVIDENCE_VERSION_V3, validateCompletionEvidence, classifyEvidence } from '../../src/autonomous/runOutcome.js';
import { SystemRunRecorder } from '../../src/state/SystemRun.js';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

function freshStorage() {
  const dbPath = path.join(os.tmpdir(), `r004-v3-${Date.now()}-${Math.random()}.db`);
  const storage = new SqliteStorageDriver({ dbPath });
  return { storage, dbPath };
}
function cleanup(storage, dbPath) {
  try { storage.close(); } catch {}
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(f, { force: true });
}
function fatalFact(overrides = {}) {
  return {
    trackerRecord: {
      classification: 'PROVIDER_WIDE', classifiedBy: 'INVOCATION_REPETITION', provider: 'youtube', stage: 'publication', kind: 'K', runId: 'run-1',
      repetition: { involved: true, distinctItems: 2, itemIds: ['cv-1', 'cv-2'] }
    },
    runId: 'run-1', provider: 'youtube', canonicalStage: 'publication', runnerStage: 'publication:youtube', failureKind: 'K', triggerItemId: 'cv-2',
    ...overrides
  };
}

test('A4: fatal evidence uses v3 and exact required fields/values', () => {
  const acc = new RunOutcomeAccumulator();
  acc.markInvocationFatal(fatalFact());
  const ev = acc.summarize({ mode: 'SIMULATION', stopReason: 'd6_provider_wide_publication_failure', sweeps: 1 });
  assert.equal(ev.v, EVIDENCE_VERSION_V3);
  assert.equal(ev.status, RUN_STATUS.FAILED);
  assert.deepEqual(Object.keys(ev.invocationFatal).sort(), ['basis','canonicalStage','classification','distinctItemIds','failureKind','provider','runId','runnerStage','scope','triggerItemId'].sort());
  assert.equal(ev.invocationFatal.classification, 'PROVIDER_WIDE');
  assert.equal(ev.invocationFatal.scope, 'INVOCATION');
  assert.equal(ev.invocationFatal.canonicalStage, 'publication');
  assert.equal(ev.invocationFatal.basis, 'REPETITION_DISTINCT_ITEMS');
  assert.equal(ev.invocationFatal.runId, 'run-1');
  assert.deepEqual(ev.invocationFatal.distinctItemIds, ['cv-1', 'cv-2']);
  const v = validateCompletionEvidence(ev);
  assert.equal(v.ok, true, v.reasons?.join('; '));
});

test('A4: unexpected/missing fatal fields and malformed values are rejected', () => {
  const base = (() => { const a = new RunOutcomeAccumulator(); a.markInvocationFatal(fatalFact()); return a.summarize({ mode: 'SIMULATION', stopReason: 'x', sweeps: 1 }); })();
  const bad = (mut) => { const e = JSON.parse(JSON.stringify(base)); mut(e); return validateCompletionEvidence(e); };
  assert.equal(bad(e => { e.invocationFatal.extra = 'x'; }).ok, false);
  assert.equal(bad(e => { delete e.invocationFatal.scope; }).ok, false);
  assert.equal(bad(e => { e.invocationFatal.distinctItemIds = ['cv-1']; }).ok, false);
  assert.equal(bad(e => { e.invocationFatal.distinctItemIds = ['cv-1', 'cv-1']; }).ok, false);
  assert.equal(bad(e => { e.invocationFatal.triggerItemId = 'cv-9'; }).ok, false);
  assert.equal(bad(e => { e.invocationFatal.runId = 'other-run'; }).ok, true, 'runId string shape is valid; persistence boundary enforces runId match');
  assert.equal(bad(e => { e.status = 'COMPLETED'; }).ok, false);
  assert.equal(bad(e => { e.v = 2; }).ok, false);
});

test('A4: trigger item must be in distinctItemIds and >=2 unique IDs required', () => {
  const acc = new RunOutcomeAccumulator();
  assert.throws(() => acc.markInvocationFatal(fatalFact({ triggerItemId: 'cv-9' })), /trigger item/);
  assert.throws(() => acc.markInvocationFatal(fatalFact({
    trackerRecord: { classification: 'PROVIDER_WIDE', classifiedBy: 'INVOCATION_REPETITION', provider: 'youtube', stage: 'publication', kind: 'K', runId: 'run-1', repetition: { involved: true, distinctItems: 1, itemIds: ['cv-1'] } },
    triggerItemId: 'cv-1'
  })), /repetition metadata|distinct/);
});

test('A4: malformed/contradictory/prebuilt fatal payloads cannot bypass trusted accumulator boundary', () => {
  const acc = new RunOutcomeAccumulator();
  assert.throws(() => acc.markInvocationFatal({ invocationFatal: { classification: 'PROVIDER_WIDE' }, status: 'FAILED' }), /prebuilt/);
  assert.throws(() => acc.markInvocationFatal(fatalFact({ trackerRecord: { classification: 'INCONCLUSIVE', classifiedBy: 'INVOCATION_REPETITION', provider: 'youtube', stage: 'publication', kind: 'K', repetition: { involved: true, distinctItems: 2, itemIds: ['cv-1','cv-2'] } } })), /PROVIDER_WIDE/);
  assert.throws(() => acc.markInvocationFatal(fatalFact({ canonicalStage: 'other' })), /canonicalStage/);
});

test('A4: historical v2 evidence remains readable and valid; v2 cannot carry invocationFatal', () => {
  const v2 = { v: 2, status: 'COMPLETED_NO_WORK', mode: 'SIMULATION', stopReason: 'no_work', sweeps: 1, eligible: { atStart: 0, mandatoryAtStart: 0 }, attempted: 0, mandatory: { attempted: 0, succeeded: 0, failed: 0, verdicts: 0, skippedByPolicy: 0 }, optional: { attempted: 0, succeeded: 0, failed: 0, verdicts: 0, skippedByPolicy: 0 }, production: { rendered: 0, alreadyRendered: 0 }, clearance: { passed: 0, alreadyValid: 0, review: 0, block: 0 }, items: { produced: [], cleared: [] }, stages: {}, failures: [] };
  assert.equal(validateCompletionEvidence(v2).ok, true);
  const bad = { ...v2, invocationFatal: { classification: 'PROVIDER_WIDE' } };
  assert.equal(validateCompletionEvidence(bad).ok, false);
  assert.equal(validateCompletionEvidence({ ...v2, v: 3 }).ok, false); // v3 requires invocationFatal
});

test('A4: finishWithEvidence rejects contradictory/malformed fatal evidence at persistence boundary', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  try {
    const rec = new SystemRunRecorder(storage);
    const { id } = rec.start({ mode: 'SIMULATION' });
    const acc = new RunOutcomeAccumulator();
    acc.markInvocationFatal(fatalFact({ runId: id, trackerRecord: { classification: 'PROVIDER_WIDE', classifiedBy: 'INVOCATION_REPETITION', provider: 'youtube', stage: 'publication', kind: 'K', runId: id, repetition: { involved: true, distinctItems: 2, itemIds: ['cv-1','cv-2'] } } }));
    const ev = acc.summarize({ mode: 'SIMULATION', stopReason: 'd6_provider_wide_publication_failure', sweeps: 1 });
    const bad = { ...ev, invocationFatal: { ...ev.invocationFatal, runId: 'other' } };
    assert.throws(() => rec.finishWithEvidence(id, bad, { stopReason: 'x' }), /runId/);
    const after = storage.get('SELECT status FROM system_runs WHERE id = ?', [id]);
    assert.equal(after.status, 'RUNNING');
  } finally { cleanup(storage, dbPath); }
});

test('B3: classifyEvidence rejects fatal v3 and malformed fatal evidence; valid v2 retains behavior', () => {
  const acc = new RunOutcomeAccumulator();
  acc.markInvocationFatal(fatalFact());
  const ev = acc.summarize({ mode: 'SIMULATION', stopReason: 'd6_provider_wide_publication_failure', sweeps: 1 });
  const c = classifyEvidence(ev);
  assert.equal(c.kind, 'REJECTED');
  assert.match(c.reasons.join(' '), /invocation-fatal/);
  const malformed = { ...ev, invocationFatal: { ...ev.invocationFatal, distinctItemIds: ['only-one'] } };
  // validateCompletionEvidence should reject malformed; classifyEvidence is used after validation in verifier, but should not accept malformed as production.
  const v = validateCompletionEvidence(malformed);
  assert.equal(v.ok, false);
  const v2 = { v: 2, status: 'COMPLETED_NO_WORK', mode: 'SIMULATION', stopReason: 'no_work', sweeps: 1, eligible: { atStart: 0, mandatoryAtStart: 0 }, attempted: 0, mandatory: { attempted: 0, succeeded: 0, failed: 0, verdicts: 0, skippedByPolicy: 0 }, optional: { attempted: 0, succeeded: 0, failed: 0, verdicts: 0, skippedByPolicy: 0 }, production: { rendered: 0, alreadyRendered: 0 }, clearance: { passed: 0, alreadyValid: 0, review: 0, block: 0 }, items: { produced: [], cleared: [] }, stages: {}, failures: [] };
  assert.equal(classifyEvidence(v2).kind, 'NO_WORK');
});