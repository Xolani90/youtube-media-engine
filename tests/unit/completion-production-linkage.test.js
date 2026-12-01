import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { runAutonomousOperation } from '../../src/autonomous/runner.js';
import { writeRunResultFile } from '../../src/autonomous/runResultFile.js';
import { RunOutcomeAccumulator, CALL_CLASS, classifyEvidence, validateCompletionEvidence } from '../../src/autonomous/runOutcome.js';
import { verifyRunCompletion, EXIT_OK, EXIT_FAILED, EXIT_NO_WORK, EXIT_NO_PRODUCTION } from '../../scripts/verify-run-completion.js';
import { makeRunDb, buildEvidence, evidenceForSeeded, seedItem } from '../helpers/system-run-fixture.js';

// Production-linkage suite. The verifier is exercised against DISPOSABLE
// databases that hold real media_artifacts / gate2_compliance_records /
// decision_log rows. For every false-production scenario both the honest
// evidence and a FORGED evidence object (claiming more than the database
// supports) are checked: the verifier must never exit 0 for either, and a
// forged claim must be rejected outright (exit 1), not merely downgraded.

const HOUR = 3_600_000;
const earlier = () => new Date(Date.now() - HOUR).toISOString();

async function verifyWith(opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-'));
  try {
    const { dbPath, runId } = await makeRunDb(dir, opts);
    const resultFile = path.join(dir, 'result.json');
    writeRunResultFile(resultFile, runId);
    return verifyRunCompletion({ dbPath, resultFile, notBefore: new Date(Date.now() - 60_000).toISOString() });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const stagesFor = ({ produced = 0, alreadyRendered = 0, passed = 0, alreadyValid = 0, verdicts = 0 }) => ({
  'media-production': { tier: 'mandatory', succeeded: produced + alreadyRendered },
  'final-compliance': { tier: 'mandatory', succeeded: passed + alreadyValid, verdicts },
  publication: { tier: 'optional', skippedByPolicy: 1 }
});
const joined = (v) => v.reasons.join(' | ');

// ------------------------------------------------ 1. ALREADY_VALID without new production
test('1a. ALREADY_VALID + ALREADY_RENDERED only (honest evidence) -> NO_PRODUCTION, never green-with-save', async () => {
  const v = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { renderedAt: earlier(), passedAt: earlier(), logRendered: false, logPass: false }),
    evidence: () => buildEvidence({
      stages: stagesFor({ alreadyRendered: 1, alreadyValid: 1 }),
      production: { rendered: 0, alreadyRendered: 1 },
      clearance: { passed: 0, alreadyValid: 1, review: 0, block: 0 },
      items: { produced: [], cleared: [] }
    })
  });
  assert.equal(v.code, EXIT_NO_PRODUCTION, joined(v));
  assert.match(v.notes.join(), /ALREADY_VALID/);
});

test('1b. ALREADY_VALID presented as newly cleared (forged: previous-run PASS record claimed as new) -> rejected', async () => {
  const v = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { renderedAt: earlier(), passedAt: earlier(), logRendered: false, logPass: false }),
    evidence: (seeded) => evidenceForSeeded(seeded)
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /not created inside this run's window/);
  assert.match(joined(v), /no GATE2_PASS decision_log row of this run/);
});

test('1c. the evidence model keeps ALREADY_VALID out of new clearance and out of items.cleared', () => {
  const acc = new RunOutcomeAccumulator();
  const stage = { name: 'final-compliance' };
  acc.record(stage, CALL_CLASS.SUCCESS, 'ALREADY_VALID', { outcome: 'ALREADY_VALID', record: { id: 'r', content_version_id: 'c', bound_media_artifact_id: 'm', bound_artifact_checksum: 'x', decision: 'PASS' } });
  const ev = acc.summarize({ mode: 'SIMULATION', stopReason: 'no_progress', sweeps: 1 });
  assert.equal(ev.clearance.alreadyValid, 1);
  assert.equal(ev.clearance.passed, 0);
  assert.deepEqual(ev.items.cleared, []);
  assert.equal(classifyEvidence(ev).kind, 'NO_PRODUCTION');
  assert.match(classifyEvidence(ev).reasons.join(), /ALREADY_VALID/);
});

// ------------------------------------------------ 2. new production without Gate 2 PASS
test('2a. new production, no Gate 2 outcome -> NO_PRODUCTION', async () => {
  const v = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { pass: false }),
    evidence: (seeded) => evidenceForSeeded(seeded, {
      stages: { 'media-production': { tier: 'mandatory', succeeded: 1 }, publication: { tier: 'optional', skippedByPolicy: 1 } },
      clearance: { passed: 0, alreadyValid: 0, review: 0, block: 0 }
    })
  });
  assert.equal(v.code, EXIT_NO_PRODUCTION, joined(v));
});

test('2b. new production followed by Gate 2 REVIEW -> NO_PRODUCTION (verdict, not clearance)', async () => {
  const v = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { pass: false }),
    evidence: (seeded) => evidenceForSeeded(seeded, {
      stages: stagesFor({ produced: 1, verdicts: 1 }),
      clearance: { passed: 0, alreadyValid: 0, review: 1, block: 0 }
    })
  });
  assert.equal(v.code, EXIT_NO_PRODUCTION, joined(v));
  assert.match(v.notes.join(), /Gate 2|PASS/);
});

test('2c. forged Gate 2 PASS over a real new production (record that does not exist) -> rejected', async () => {
  const v = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { pass: false }),
    evidence: (seeded) => evidenceForSeeded({ ...seeded, recordId: crypto.randomUUID() })
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /Gate 2 record .* does not exist/);
});

// ------------------------------------------------ 3. Gate 2 PASS without corresponding production
test('3a. cross-run: artifact rendered by an EARLIER run (provenance row) + new Gate 2 PASS this run -> verified PRODUCTION', async () => {
  const v = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { renderedAt: earlier(), renderedByPriorRun: true }),
    evidence: (seeded) => evidenceForSeeded({ ...seeded, producedClaim: false }, { stages: stagesFor({ alreadyRendered: 1, passed: 1 }), production: { rendered: 0, alreadyRendered: 1 } })
  });
  assert.equal(v.code, EXIT_OK, joined(v));
  assert.equal(v.kind, 'PRODUCTION');
});

test('3b. forged production claim for an artifact that already existed before the run -> rejected', async () => {
  const v = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { renderedAt: earlier(), logRendered: false }),
    evidence: (seeded) => evidenceForSeeded(seeded)
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /not created inside this run's window/);
  assert.match(joined(v), /no RENDERED decision_log row of this run/);
});

// ------------------------------------------------ 4. production and clearance of different items
test('4a. item A rendered but not cleared, item B (earlier-run render) newly cleared -> PRODUCTION for B only; A is never credited', async () => {
  const v = await verifyWith({
    setup: (st, runId) => ({
      a: seedItem(st, runId, { pass: false }),
      b: seedItem(st, runId, { renderedAt: earlier(), renderedByPriorRun: true })
    }),
    evidence: ({ a, b }) => evidenceForSeeded([
      { ...a, clearedClaim: false },
      { ...b, producedClaim: false }
    ], { stages: stagesFor({ produced: 1, alreadyRendered: 1, passed: 1 }), production: { rendered: 1, alreadyRendered: 1 } })
  });
  assert.equal(v.code, EXIT_OK, joined(v));
});

test('4a2. item B newly cleared but its artifact has NO render provenance (item A rendered this run) -> rejected', async () => {
  const v = await verifyWith({
    setup: (st, runId) => ({
      a: seedItem(st, runId, { pass: false }),
      b: seedItem(st, runId, { renderedAt: earlier(), logRendered: false })
    }),
    evidence: ({ a, b }) => evidenceForSeeded([
      { ...a, clearedClaim: false },
      { ...b, producedClaim: false }
    ], { stages: stagesFor({ produced: 1, alreadyRendered: 1, passed: 1 }), production: { rendered: 1, alreadyRendered: 1 } })
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /RENDERED provenance row/);
});

test("4b. clearance claim re-pointed at the OTHER item's artifact (forged) -> rejected", async () => {
  const v = await verifyWith({
    setup: (st, runId) => ({
      a: seedItem(st, runId, { pass: false }),
      b: seedItem(st, runId, { renderedAt: earlier(), renderedByPriorRun: true })
    }),
    evidence: ({ a, b }) => evidenceForSeeded([
      { ...a, clearedClaim: false },
      { ...b, producedClaim: false, boundArtifactId: a.mediaArtifactId, boundChecksum: a.artifactChecksum }
    ], { stages: stagesFor({ produced: 1, alreadyRendered: 1, passed: 1 }), production: { rendered: 1, alreadyRendered: 1 } })
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /bound to a different media artifact than the evidence names/);
});

test('4c. same content item but the PASS is bound to a different artifact than the one rendered -> rejected', async () => {
  const v = await verifyWith({
    setup: (st, runId) => {
      const other = seedItem(st, runId, { pass: false });
      const main = seedItem(st, runId, { bindToArtifact: other.mediaArtifactId, bindChecksum: other.artifactChecksum });
      return main;
    },
    evidence: (main) => evidenceForSeeded(main)
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /different media artifact/);
});

// ------------------------------------------------ 5. genuine production followed by a new PASS
test('5a. genuine production then a new Gate 2 PASS for the same item -> verified PRODUCTION', async () => {
  const v = await verifyWith({});
  assert.equal(v.code, EXIT_OK, joined(v));
  assert.equal(v.kind, 'PRODUCTION');
});

test('5b. two genuinely produced and newly cleared items -> verified PRODUCTION', async () => {
  const v = await verifyWith({
    setup: (st, runId) => [seedItem(st, runId), seedItem(st, runId)],
    evidence: (items) => evidenceForSeeded(items, { stages: stagesFor({ produced: 2, passed: 2 }) })
  });
  assert.equal(v.code, EXIT_OK, joined(v));
});

test('5c. evidence claims one clearance but the run actually logged two GATE2_PASS rows -> rejected (counts must match the database)', async () => {
  const v = await verifyWith({
    setup: (st, runId) => [seedItem(st, runId), seedItem(st, runId, { renderedAt: earlier(), logRendered: false })],
    evidence: ([a]) => evidenceForSeeded(a)
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /logged 2 GATE2_PASS row\(s\) but the evidence claims 1/);
});

// ------------------------------------------------ 6. missing / inconsistent item-level evidence
test('6. missing or inconsistent item-level evidence is rejected (fail closed)', async () => {
  const good = (seeded) => evidenceForSeeded(seeded);
  const cases = {
    'items block absent': (e) => { delete e.items; return e; },
    'items.cleared shorter than clearance.passed': (e) => { e.items.cleared = []; return e; },
    'items.produced shorter than production.rendered': (e) => { e.items.produced = []; return e; },
    'v1 evidence (aggregate counter only)': (e) => { delete e.items; delete e.production; delete e.clearance; e.cleared = 1; e.v = 1; return e; },
    'artifact id not in the database': (e) => { e.items.produced[0].mediaArtifactId = 'ma-missing'; e.items.cleared[0].mediaArtifactId = 'ma-missing'; return e; },
    'checksum differs from the database': (e) => { e.items.produced[0].artifactChecksum = 'f'.repeat(64); e.items.cleared[0].artifactChecksum = 'f'.repeat(64); return e; },
    'passed + alreadyValid disagrees with the stage counts': (e) => { e.clearance.alreadyValid = 1; return e; }
  };
  for (const [label, mutate] of Object.entries(cases)) {
    const v = await verifyWith({
      setup: (st, runId) => seedItem(st, runId),
      evidence: (seeded) => mutate(JSON.parse(JSON.stringify(good(seeded))))
    });
    assert.equal(v.code, EXIT_FAILED, `${label}: ${joined(v)}`);
  }
  assert.equal(validateCompletionEvidence(null).ok, false);
});

// ------------------------------------------------ 7. real runner end to end (stages substituted only through deps.stageFns)
function freshStorage() {
  const dbPath = path.join(os.tmpdir(), `rcl-runner-${Date.now()}-${Math.random()}.db`);
  return { storage: new SqliteStorageDriver({ dbPath }), dbPath };
}
function cleanup(storage, dbPath) {
  storage.close();
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(f, { force: true });
}
const evidenceOf = (storage, runId) =>
  JSON.parse(storage.get(`SELECT reason FROM decision_log WHERE run_id = ? AND subject_type = 'system_run' AND decision = 'RUN_COMPLETION_EVIDENCE'`, [runId]).reason);
function verifyStored(dbPath, runId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-vs-'));
  try {
    const resultFile = path.join(dir, 'result.json');
    writeRunResultFile(resultFile, runId);
    return verifyRunCompletion({ dbPath, resultFile, notBefore: new Date(Date.now() - 60_000).toISOString() });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
// A PRODUCED chain: opportunity -> brief -> script -> content_version(PRODUCED); optionally with a PRIOR-run artifact.
function producedItem(storage, { priorArtifact = false } = {}) {
  const base = seedItem(storage, null, { produce: false, pass: false });
  storage.run("UPDATE content_versions SET state = 'PRODUCED' WHERE id = ?", [base.contentVersionId]);
  const briefId = storage.get('SELECT content_brief_id AS b FROM content_versions WHERE id = ?', [base.contentVersionId]).b;
  const prior = priorArtifact ? seedItem(storage, null, { contentVersionId: base.contentVersionId, pass: false, renderedAt: earlier(), renderedByPriorRun: true }) : null;
  return { ...base, briefId, prior };
}
const baseStubs = {
  'asset-provisioning': async () => ({ outcome: 'ALREADY_PROVISIONED' }),
  'rights-verification': async () => ({ outcome: 'PROCESSED' }),
  'short-form-production': async () => ({ outcome: 'SHORT_FORM_NOT_SELECTED' })
};
const cvOfBrief = (storage, briefId) => storage.get('SELECT id, state FROM content_versions WHERE content_brief_id = ?', [briefId]);

function renderStub(storage) {
  return async ({ contentBriefId, runId }) => {
    const cv = cvOfBrief(storage, contentBriefId).id;
    const existing = storage.get('SELECT * FROM media_artifacts WHERE content_version_id = ?', [cv]);
    if (existing) return { outcome: 'ALREADY_RENDERED', mediaArtifact: existing };
    const made = seedItem(storage, runId, { contentVersionId: cv, pass: false });
    return { outcome: 'RENDERED', mediaArtifact: storage.get('SELECT * FROM media_artifacts WHERE id = ?', [made.mediaArtifactId]) };
  };
}
function gate2Stub(storage, { passFor = () => true, alreadyValid = false } = {}) {
  return async ({ contentBriefId, runId }) => {
    const cv = cvOfBrief(storage, contentBriefId);
    if (cv.state === 'FINAL_COMPLIANCE') return { outcome: alreadyValid ? 'ALREADY_VALID' : 'REVIEW' };
    if (!passFor(cv.id)) return { outcome: 'REVIEW' };
    const art = storage.get('SELECT * FROM media_artifacts WHERE content_version_id = ?', [cv.id]);
    const made = seedItem(storage, runId, { contentVersionId: cv.id, produce: false, pass: true, existingArtifact: { mediaArtifactId: art.id, artifactChecksum: art.artifact_checksum } });
    storage.run("UPDATE content_versions SET state = 'FINAL_COMPLIANCE' WHERE id = ?", [cv.id]);
    return { outcome: 'PASS', record: storage.get('SELECT * FROM gate2_compliance_records WHERE id = ?', [made.recordId]) };
  };
}

test('7a. runner: genuine new render + new PASS -> evidence carries linked items and the verifier confirms PRODUCTION; the later ALREADY_VALID sweep is not counted as clearance', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const item = producedItem(storage);
  const result = await runAutonomousOperation({
    storage, mode: 'SIMULATION',
    stageFns: { ...baseStubs, 'media-production': renderStub(storage), 'final-compliance': gate2Stub(storage, { alreadyValid: true }) }
  });
  const ev = evidenceOf(storage, result.runId);
  assert.equal(ev.production.rendered, 1);
  assert.equal(ev.clearance.passed, 1);
  assert.ok(ev.clearance.alreadyValid >= 1, 'the follow-up sweep saw the PASS as already valid');
  assert.equal(ev.items.cleared.length, 1, 'only the NEW pass is item-level clearance');
  assert.equal(ev.items.cleared[0].contentVersionId, item.contentVersionId);
  assert.equal(ev.items.produced[0].contentVersionId, item.contentVersionId);
  const v = verifyStored(dbPath, result.runId);
  assert.equal(v.code, EXIT_OK, joined(v));
  cleanup(storage, dbPath);
});

test('7b. runner: ALREADY_RENDERED + ALREADY_VALID only -> COMPLETED but NO_PRODUCTION', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  producedItem(storage, { priorArtifact: true });
  const result = await runAutonomousOperation({
    storage, mode: 'SIMULATION',
    stageFns: { ...baseStubs, 'media-production': renderStub(storage), 'final-compliance': async () => ({ outcome: 'ALREADY_VALID' }) }
  });
  const ev = evidenceOf(storage, result.runId);
  assert.equal(ev.production.rendered, 0);
  assert.equal(ev.production.alreadyRendered, 1);
  assert.equal(ev.clearance.passed, 0);
  assert.equal(ev.clearance.alreadyValid, 1);
  const v = verifyStored(dbPath, result.runId);
  assert.equal(v.code, EXIT_NO_PRODUCTION, joined(v));
  cleanup(storage, dbPath);
});

test('7c. runner: item A newly rendered but only REVIEWed, item B (earlier-run artifact) newly PASSed -> PRODUCTION for B, A not credited', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const a = producedItem(storage);
  const b = producedItem(storage, { priorArtifact: true });
  const result = await runAutonomousOperation({
    storage, mode: 'SIMULATION',
    stageFns: { ...baseStubs, 'media-production': renderStub(storage), 'final-compliance': gate2Stub(storage, { passFor: (cv) => cv === b.contentVersionId }) }
  });
  const ev = evidenceOf(storage, result.runId);
  assert.deepEqual(ev.items.produced.map((i) => i.contentVersionId), [a.contentVersionId]);
  assert.deepEqual(ev.items.cleared.map((i) => i.contentVersionId), [b.contentVersionId]);
  const v = verifyStored(dbPath, result.runId);
  assert.equal(v.code, EXIT_OK, joined(v));
  cleanup(storage, dbPath);
});

test('7d. runner: RENDERED without a persisted artifact, or PASS without a record, is a FAILURE, never production', async () => {
  for (const [label, stageFns, sample] of [
    ['media', { 'media-production': async () => ({ outcome: 'RENDERED' }), 'final-compliance': async () => ({ outcome: 'REVIEW' }) }, 'PRODUCTION_WITHOUT_ARTIFACT_EVIDENCE'],
    ['gate2', { 'media-production': async () => ({ outcome: 'ALREADY_RENDERED' }), 'final-compliance': async () => ({ outcome: 'PASS' }) }, 'CLEARANCE_WITHOUT_RECORD_EVIDENCE']
  ]) {
    const { storage, dbPath } = freshStorage();
    await storage.migrate();
    producedItem(storage, { priorArtifact: true });
    const result = await runAutonomousOperation({ storage, mode: 'SIMULATION', stageFns: { ...baseStubs, ...stageFns } });
    const ev = evidenceOf(storage, result.runId);
    assert.equal(ev.mandatory.failed >= 1, true, label);
    assert.ok(ev.failures.some((f) => f.outcome === sample), `${label}: ${JSON.stringify(ev.failures)}`);
    assert.equal(ev.production.rendered + ev.clearance.passed, 0, label);
    assert.equal(verifyStored(dbPath, result.runId).code, EXIT_FAILED, label);
    cleanup(storage, dbPath);
  }
});

// ------------------------------------------------ 8. no-work and repeated scheduled runs
test('8. no-work scheduled runs repeat as NO_WORK every time and never as production', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  for (let i = 0; i < 3; i += 1) {
    const result = await runAutonomousOperation({ storage, mode: 'SIMULATION' });
    assert.equal(storage.get('SELECT status FROM system_runs WHERE id = ?', [result.runId]).status, 'COMPLETED_NO_WORK');
    const ev = evidenceOf(storage, result.runId);
    assert.equal(ev.production.rendered + ev.clearance.passed, 0);
    assert.deepEqual(ev.items, { produced: [], cleared: [] });
    assert.equal(verifyStored(dbPath, result.runId).code, EXIT_NO_WORK);
  }
  cleanup(storage, dbPath);
});

test('8b. repeated scheduled runs after a genuine production: first PRODUCTION, then NO_PRODUCTION (never a second cache save for old work)', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  producedItem(storage);
  const stageFns = { ...baseStubs, 'media-production': renderStub(storage), 'final-compliance': gate2Stub(storage, { alreadyValid: true }) };
  const first = await runAutonomousOperation({ storage, mode: 'SIMULATION', stageFns });
  assert.equal(verifyStored(dbPath, first.runId).code, EXIT_OK);
  const second = await runAutonomousOperation({ storage, mode: 'SIMULATION', stageFns });
  const v2 = verifyStored(dbPath, second.runId);
  assert.equal(v2.code, EXIT_NO_PRODUCTION, joined(v2));
  assert.equal(evidenceOf(storage, second.runId).clearance.passed, 0);
  cleanup(storage, dbPath);
});

// ------------------------------------------------ 9. cross-run lifecycle (real runner, real verifier, persisted rows)
const priorRenderEvidence = (seeded) => evidenceForSeeded({ ...seeded, producedClaim: false }, {
  stages: stagesFor({ alreadyRendered: 1, passed: 1 }), production: { rendered: 0, alreadyRendered: 1 }
});

test('9a. Run 1 renders + Gate 2 REVIEW (render-only: NO_PRODUCTION); Run 2 reuses the artifact (ALREADY_RENDERED) + new PASS -> PRODUCTION; Run 3 is NO_PRODUCTION', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const item = producedItem(storage);
  const run1 = await runAutonomousOperation({
    storage, mode: 'SIMULATION',
    stageFns: { ...baseStubs, 'media-production': renderStub(storage), 'final-compliance': gate2Stub(storage, { passFor: () => false }) }
  });
  const ev1 = evidenceOf(storage, run1.runId);
  assert.equal(ev1.production.rendered, 1);
  assert.equal(ev1.clearance.passed, 0);
  const v1 = verifyStored(dbPath, run1.runId);
  assert.equal(v1.code, EXIT_NO_PRODUCTION, joined(v1));
  assert.match(v1.notes.join(), /render-only/);

  const run2 = await runAutonomousOperation({
    storage, mode: 'SIMULATION',
    stageFns: { ...baseStubs, 'media-production': renderStub(storage), 'final-compliance': gate2Stub(storage, { passFor: () => true }) }
  });
  const ev2 = evidenceOf(storage, run2.runId);
  assert.equal(ev2.production.rendered, 0);
  assert.ok(ev2.production.alreadyRendered >= 1);
  assert.equal(ev2.clearance.passed, 1);
  assert.equal(ev2.items.cleared[0].contentVersionId, item.contentVersionId);
  const prov = storage.get(`SELECT run_id FROM decision_log WHERE decision = 'RENDERED' AND subject_id = ?`, [item.contentVersionId]);
  assert.equal(prov.run_id, run1.runId, 'provenance row belongs to run 1, clearance to run 2');
  const v2 = verifyStored(dbPath, run2.runId);
  assert.equal(v2.code, EXIT_OK, joined(v2));

  const run3 = await runAutonomousOperation({
    storage, mode: 'SIMULATION',
    stageFns: { ...baseStubs, 'media-production': renderStub(storage), 'final-compliance': gate2Stub(storage, { alreadyValid: true }) }
  });
  assert.equal(verifyStored(dbPath, run3.runId).code, EXIT_NO_PRODUCTION);
  cleanup(storage, dbPath);
});

test('9b. existing artifact WITHOUT render provenance + new PASS -> rejected', async () => {
  const v = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { renderedAt: earlier(), logRendered: false }),
    evidence: priorRenderEvidence
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /0 RENDERED provenance row/);
});

test('9c. provenance row not tied to a recorded run (run_id NULL) -> rejected', async () => {
  const v = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { renderedAt: earlier(), provenanceRunId: null }),
    evidence: priorRenderEvidence
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /does not belong to a recorded run/);
});

test('9d. provenance relabelled to the CURRENT run for an artifact that predates it -> rejected', async () => {
  const v = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { renderedAt: earlier(), logRendered: true }),
    evidence: priorRenderEvidence
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /outside the execution window of the run/);
});

test('9e. two RENDERED provenance rows for one artifact (ambiguous) -> rejected', async () => {
  const v = await verifyWith({
    setup: (st, runId) => {
      const s = seedItem(st, runId, { renderedAt: earlier(), renderedByPriorRun: true });
      st.run(`INSERT INTO decision_log (id, run_id, subject_type, subject_id, decision, reason, created_at) VALUES (?, ?, 'content_version', ?, 'RENDERED', ?, ?)`,
        [crypto.randomUUID(), s.renderRunId, s.contentVersionId, `media_artifact_persisted_${s.mediaArtifactId}`, earlier()]);
      return s;
    },
    evidence: priorRenderEvidence
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /2 RENDERED provenance row/);
});

test("9f. another artifact's provenance row cannot vouch for this artifact -> rejected", async () => {
  const v = await verifyWith({
    setup: (st, runId) => ({
      s: seedItem(st, runId, { renderedAt: earlier(), logRendered: false }),
      other: seedItem(st, runId, { renderedAt: earlier(), renderedByPriorRun: true, pass: false })
    }),
    evidence: ({ s }) => priorRenderEvidence(s)
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /0 RENDERED provenance row/);
});

test('9g. mismatched content item / artifact id / checksum with valid earlier-run provenance -> each rejected', async () => {
  const cases = {
    'content item (evidence names another item)': (e, s, o) => { e.items.cleared[0].contentVersionId = o.contentVersionId; },
    'artifact id (evidence names another artifact)': (e, s, o) => { e.items.cleared[0].mediaArtifactId = o.mediaArtifactId; e.items.cleared[0].artifactChecksum = o.artifactChecksum; },
    'artifact id unknown': (e) => { e.items.cleared[0].mediaArtifactId = 'ma-missing'; },
    'checksum': (e) => { e.items.cleared[0].artifactChecksum = 'f'.repeat(64); }
  };
  for (const [label, mutate] of Object.entries(cases)) {
    const v = await verifyWith({
      setup: (st, runId) => ({
        s: seedItem(st, runId, { renderedAt: earlier(), renderedByPriorRun: true }),
        o: seedItem(st, runId, { renderedAt: earlier(), renderedByPriorRun: true, pass: false })
      }),
      evidence: ({ s, o }) => {
        const e = JSON.parse(JSON.stringify(priorRenderEvidence(s)));
        mutate(e, s, o);
        return e;
      }
    });
    assert.equal(v.code, EXIT_FAILED, `${label}: ${joined(v)}`);
  }
});

test('9h. mismatched content VERSION: PASS record on version B bound to version A artifact -> rejected', async () => {
  const v = await verifyWith({
    setup: (st, runId) => {
      const s = seedItem(st, runId, { renderedAt: earlier(), renderedByPriorRun: true, pass: false });
      const other = seedItem(st, runId, { produce: false, pass: false });
      return seedItem(st, runId, { contentVersionId: other.contentVersionId, produce: false, existingArtifact: { mediaArtifactId: s.mediaArtifactId, artifactChecksum: s.artifactChecksum } });
    },
    evidence: priorRenderEvidence
  });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(joined(v), /does not match the content version/);
});

test('9i. missing GATE2_PASS decision-log row -> rejected; previous-run PASS with no current PASS -> NO_PRODUCTION', async () => {
  const noRow = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { renderedAt: earlier(), renderedByPriorRun: true, logPass: false }),
    evidence: priorRenderEvidence
  });
  assert.equal(noRow.code, EXIT_FAILED);
  assert.match(joined(noRow), /no GATE2_PASS decision_log row of this run/);
  const stale = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { renderedAt: earlier(), passedAt: earlier(), renderedByPriorRun: true, logPass: false }),
    evidence: () => buildEvidence({
      stages: stagesFor({ alreadyRendered: 1, alreadyValid: 1 }),
      production: { rendered: 0, alreadyRendered: 1 },
      clearance: { passed: 0, alreadyValid: 1, review: 0, block: 0 },
      items: { produced: [], cleared: [] }
    })
  });
  assert.equal(stale.code, EXIT_NO_PRODUCTION, joined(stale));
});

// ------------------------------------------------ 10. prior-run provenance hardening (real lifecycle semantics)
// The media stage writes the artifact row and its RENDERED row inside ONE storage.transaction, with
// separate nowISO() calls, so both must fall inside the run's [started_at, finished_at]; they need not be equal.
const T = (ms) => new Date(Date.now() - ms).toISOString();
const rejectedBy = async (label, seedOpts, pattern, setupExtra) => {
  const v = await verifyWith({
    setup: (st, runId) => { const s = seedItem(st, runId, seedOpts); setupExtra?.(st, s); return s; },
    evidence: priorRenderEvidence
  });
  assert.equal(v.code, EXIT_FAILED, `${label}: ${joined(v)}`);
  assert.match(joined(v), pattern, label);
};

test('10a. prior provenance run: failed / stopped / running / no-work status -> rejected', async () => {
  for (const status of ['FAILED', 'STOPPED', 'RUNNING', 'COMPLETED_NO_WORK']) {
    await rejectedBy(status, { renderedAt: T(HOUR), renderedByPriorRun: true, priorRun: { status, finishedAt: status === 'RUNNING' ? null : undefined } }, /a finished, successful run is required/);
  }
});

test('10b. prior provenance run unfinished (finished_at NULL) or in LIVE mode -> rejected', async () => {
  await rejectedBy('unfinished', { renderedAt: T(HOUR), renderedByPriorRun: true, priorRun: { finishedAt: null } }, /not finished/);
  await rejectedBy('LIVE', { renderedAt: T(HOUR), renderedByPriorRun: true, priorRun: { mode: 'LIVE' } }, /LIVE run, not SIMULATION/);
});

test('10c. prior run COMPLETED and COMPLETED_WITH_FAILURES both vouch for a genuine render', async () => {
  for (const status of ['COMPLETED', 'COMPLETED_WITH_FAILURES']) {
    const v = await verifyWith({
      setup: (st, runId) => seedItem(st, runId, { renderedAt: T(HOUR), renderedByPriorRun: true, priorRun: { status } }),
      evidence: priorRenderEvidence
    });
    assert.equal(v.code, EXIT_OK, `${status}: ${joined(v)}`);
  }
});

test('10d. fabricated provenance naming a run that does not exist: the schema (decision_log.run_id FK) refuses the row; with FKs off the verifier still rejects it', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rcl-fk-'));
  try {
    await assert.rejects(makeRunDb(dir, { setup: (st, runId) => seedItem(st, runId, { renderedAt: T(HOUR), provenanceRunId: crypto.randomUUID() }) }), /FOREIGN KEY/);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
  const v = await verifyWith({
    setup: (st, runId) => {
      st.run('PRAGMA foreign_keys = OFF');
      return seedItem(st, runId, { renderedAt: T(HOUR), provenanceRunId: crypto.randomUUID() });
    },
    evidence: priorRenderEvidence
  });
  assert.equal(v.code, EXIT_FAILED, joined(v));
  assert.match(joined(v), /does not belong to a recorded run/);
});

test('10e. late-inserted provenance: row logged AFTER the prior run finished -> rejected', async () => {
  await rejectedBy('late log', { renderedAt: T(HOUR), renderedByPriorRun: true, loggedAt: T(HOUR / 2) }, /outside the execution window of its run \(late-inserted\)/);
});

test('10f. artifact created outside the prior run window (before start, after finish) -> rejected', async () => {
  await rejectedBy('before start', { renderedAt: T(HOUR), renderedByPriorRun: true, priorRun: { startedAt: T(HOUR / 2), finishedAt: T(HOUR / 4) } }, /created outside the execution window/);
  await rejectedBy('after finish', { renderedAt: T(HOUR), renderedByPriorRun: true, priorRun: { startedAt: T(3 * HOUR), finishedAt: T(2 * HOUR) } }, /created outside the execution window/);
});

test('10g. artifact and log timestamps need not be equal: a log a few ms after the artifact inside the window is accepted', async () => {
  const v = await verifyWith({
    setup: (st, runId) => seedItem(st, runId, { renderedAt: T(HOUR), renderedByPriorRun: true, loggedAt: new Date(Date.now() - HOUR + 5).toISOString() }),
    evidence: priorRenderEvidence
  });
  assert.equal(v.code, EXIT_OK, joined(v));
});

test('10h. the media stage writes the artifact and its RENDERED row in one transaction (proved from the implementation)', () => {
  const src = fs.readFileSync(new URL('../../src/media/pipeline.js', import.meta.url), 'utf8');
  const start = src.indexOf('const outcome = storage.transaction(() => {');
  const end = src.indexOf('return { mediaArtifactId };', start);
  const body = src.slice(start, end);
  assert.ok(start > 0 && end > start);
  assert.match(body, /INSERT INTO media_artifacts/);
  assert.match(body, /DECISION_LOG_DECISION\.RENDERED, reason: `media_artifact_persisted_\$\{mediaArtifactId\}`/);
});
