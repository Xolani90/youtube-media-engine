import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { config } from '../../src/config/index.js';
import { runAutonomousOperation as runAutonomousOperationReal } from '../../src/autonomous/runner.js';
import { runPublicationWithQc } from '../helpers/publication-qc.js';

// AUD-007: this suite uses synthetic media bytes; inject a gate-shaped QC
// PASS into the REAL publication verifier unless a test overrides stageFns.
const runAutonomousOperation = (deps = {}) => runAutonomousOperationReal({
  ...deps,
  stageFns: { publication: runPublicationWithQc, ...(deps.stageFns ?? {}) }
});
import { writeRunResultFile } from '../../src/autonomous/runResultFile.js';
import { verifyRunCompletion, EXIT_OK, EXIT_FAILED, EXIT_NO_WORK, EXIT_NO_PRODUCTION } from '../../scripts/verify-run-completion.js';
import { PublicationProvider } from '../../src/publication/PublicationProvider.js';
import { PUBLICATION_RESULT_STATUS } from '../../src/publication/constants.js';
import { makeRunDb, buildEvidence } from '../helpers/system-run-fixture.js';

// Completion-integrity suite: real runner, real SystemRunRecorder, real
// verifier, disposable databases only. Stage functions are substituted only
// through the runner's own deps.stageFns seam.

function freshStorage() {
  const dbPath = path.join(os.tmpdir(), `autonomous-runner-${Date.now()}-${Math.random()}.db`);
  return { storage: new SqliteStorageDriver({ dbPath }), dbPath };
}

function cleanup(storage, dbPath, ...files) {
  storage.close();
  fs.rmSync(dbPath, { force: true });
  fs.rmSync(`${dbPath}-wal`, { force: true });
  fs.rmSync(`${dbPath}-shm`, { force: true });
  for (const f of files) fs.rmSync(f, { force: true });
}

function nowISO() {
  return new Date().toISOString();
}

function insertOpportunity(storage, { status = 'DISCOVERED' } = {}) {
  const id = crypto.randomUUID();
  storage.run(
    `INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'T', 'rss', ?, ?)`,
    [id, nowISO(), status]
  );
  return id;
}

function insertResearchProject(storage, opportunityId, { status = 'RESEARCHING' } = {}) {
  const id = crypto.randomUUID();
  storage.run(
    `INSERT INTO research_projects (id, opportunity_id, status, created_at) VALUES (?, ?, ?, ?)`,
    [id, opportunityId, status, nowISO()]
  );
  return id;
}

function insertContentBrief(storage, opportunityId, { researchProjectId = null } = {}) {
  const id = crypto.randomUUID();
  storage.run(
    `INSERT INTO content_briefs (id, opportunity_id, research_project_id, working_title, created_at) VALUES (?, ?, ?, 'T', ?)`,
    [id, opportunityId, researchProjectId, nowISO()]
  );
  return id;
}

function insertScript(storage, contentBriefId) {
  const id = crypto.randomUUID();
  storage.run(
    `INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, 'Body.', '[]', ?)`,
    [id, contentBriefId, nowISO()]
  );
  return id;
}

function insertContentVersion(storage, contentBriefId, scriptId, state) {
  const id = crypto.randomUUID();
  storage.run(
    `INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, ?, ?)`,
    [id, contentBriefId, scriptId, state, nowISO()]
  );
  return id;
}

function insertMediaArtifact(storage, contentVersionId, mediaFilePath) {
  const productionId = crypto.randomUUID();
  storage.run(
    `INSERT INTO productions (id, content_version_id, script_id, artifact_type, artifact_path, artifact_checksum, manifest_json, created_at)
     VALUES (?, ?, (SELECT script_id FROM content_versions WHERE id = ?), 'production_manifest_v1', '/tmp/x', 'deadbeef', '{}', ?)`,
    [productionId, contentVersionId, contentVersionId, nowISO()]
  );
  const mediaArtifactId = crypto.randomUUID();
  storage.run(
    `INSERT INTO media_artifacts
      (id, production_id, content_version_id, render_spec_json, render_spec_checksum,
       narration_path, narration_duration_seconds, artifact_path, artifact_checksum,
       duration_seconds, width, height, video_codec, audio_codec, created_at)
     VALUES (?, ?, ?, '{}', 'chk', '/tmp/n.wav', 5.0, ?, 'chk2', 5.0, 1280, 720, 'h264', 'aac', ?)`,
    [mediaArtifactId, productionId, contentVersionId, mediaFilePath, nowISO()]
  );
  return mediaArtifactId;
}

/**
 * Makes a PRODUCED+media fixture genuinely Gate-2-passable (ADR-0032) with real
 * deterministic evidence -- no mocking of Gate 2: the real SHA-256 of the media
 * bytes, a viewer promise (title already set), and the accepted-generation
 * decision_log lineage for script and brief. Same-sweep Final Compliance then
 * PASSes and moves the item PRODUCED -> FINAL_COMPLIANCE.
 */
function makeGate2Passable(storage, seeded, mediaBytes) {
  storage.run('UPDATE media_artifacts SET artifact_checksum = ? WHERE content_version_id = ?', [
    crypto.createHash('sha256').update(mediaBytes).digest('hex'),
    seeded.contentVersionId
  ]);
  const rpId = insertResearchProject(storage, seeded.opportunityId);
  storage.run('UPDATE content_briefs SET research_project_id = ?, viewer_promise = ? WHERE id = ?', [rpId, 'A promise.', seeded.contentBriefId]);
  for (const [subjectType, subjectId, stage] of [
    ['content_brief', seeded.contentBriefId, 'SCRIPT_GENERATION'],
    ['research_project', rpId, 'BRIEF_GENERATION']
  ]) {
    storage.run(
      `INSERT INTO decision_log (id, run_id, subject_type, subject_id, decision, reason, provider, config_snapshot, confidence, risk_level, resulting_state, created_at, stage)
       VALUES (?, NULL, ?, ?, 'ACCEPTED', 'fixture', NULL, NULL, NULL, NULL, NULL, ?, ?)`,
      [crypto.randomUUID(), subjectType, subjectId, nowISO(), stage]
    );
  }
}

/**
 * Builds a full opportunity -> content_brief -> script -> content_version
 * chain at a given content_versions.state. The opportunity is seeded past
 * 'HANDED_TO_RESEARCH' (an arbitrary later status) precisely so it is
 * NOT also picked up by selectEligibleResearch -- these chains already
 * have a content_brief, so re-selecting them for Research would be
 * wrong regardless.
 */
function seedChainAtState(storage, state) {
  const opportunityId = insertOpportunity(storage, { status: 'RESEARCH_HANDED_OFF_TEST_FIXTURE' });
  const contentBriefId = insertContentBrief(storage, opportunityId);
  const scriptId = insertScript(storage, contentBriefId);
  const contentVersionId = insertContentVersion(storage, contentBriefId, scriptId, state);
  return { opportunityId, contentBriefId, scriptId, contentVersionId };
}

function runRow(storage, runId) {
  return storage.get('SELECT status, stop_reason FROM system_runs WHERE id = ?', [runId]);
}
function setState(storage, contentBriefId, state) {
  storage.run('UPDATE content_versions SET state = ? WHERE content_brief_id = ?', [state, contentBriefId]);
}
function evidenceOf(storage, runId) {
  const rows = storage.all(`SELECT reason FROM decision_log WHERE run_id = ? AND subject_type = 'system_run' AND decision = 'RUN_COMPLETION_EVIDENCE'`, [runId]);
  assert.equal(rows.length, 1, 'exactly one evidence row per run');
  return JSON.parse(rows[0].reason);
}
function verifyStored(storage, dbPath, runId) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rci-verify-'));
  try {
    const resultFile = path.join(dir, 'result.json');
    writeRunResultFile(resultFile, runId);
    return verifyRunCompletion({ dbPath, resultFile, notBefore: new Date(Date.now() - 60_000).toISOString() });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}
const advanceTo = (storage, contentBriefId, state) => setState(storage, contentBriefId, state);

// Stubs carrying an item BRIEF_CREATED -> ... -> NEEDS_REVIEW with each
// stage's real success shape. `over` replaces individual stages.
function chain(storage, over = {}) {
  return {
    script: async ({ contentBriefId }) => { advanceTo(storage, contentBriefId, 'SCRIPT_DRAFT'); return { rejected: false }; },
    'fact-check': async ({ contentBriefId }) => { advanceTo(storage, contentBriefId, 'FACT_CHECK'); return { outcome: 'PASS' }; },
    originality: async ({ contentBriefId }) => { advanceTo(storage, contentBriefId, 'ORIGINALITY_CHECK'); return { outcome: 'EVALUATED', transitioned: true }; },
    'quality-gate': async ({ contentBriefId }) => { advanceTo(storage, contentBriefId, 'NEEDS_REVIEW'); return { outcome: 'PASS', aggregate: 'PASS', transitioned: true }; },
    ...over
  };
}

// ---------------------------------------------------------------- 1. zero work
test('1. zero eligible work -> COMPLETED_NO_WORK, evidence says so, verifier classifies NO_WORK (never ordinary success)', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const result = await runAutonomousOperation({ storage });
  assert.equal(runRow(storage, result.runId).status, 'COMPLETED_NO_WORK');
  const ev = evidenceOf(storage, result.runId);
  assert.equal(ev.eligible.atStart, 0);
  assert.equal(ev.attempted, 0);
  assert.equal(ev.stopReason, 'no_work');
  const v = verifyStored(storage, dbPath, result.runId);
  assert.equal(v.code, EXIT_NO_WORK);
  assert.equal(v.kind, 'NO_WORK');
  cleanup(storage, dbPath);
});

// ---------------------------------------------------------------- 2. one success
test('2. one successful item -> COMPLETED with counts, but no Gate 2 clearance means NO_PRODUCTION, not production', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  seedChainAtState(storage, 'BRIEF_CREATED');
  const result = await runAutonomousOperation({ storage, stageFns: chain(storage) });
  assert.equal(runRow(storage, result.runId).status, 'COMPLETED');
  const ev = evidenceOf(storage, result.runId);
  assert.equal(ev.mandatory.succeeded, 4);
  assert.equal(ev.mandatory.failed, 0);
  assert.equal(ev.eligible.atStart, 1);
  assert.equal(ev.clearance.passed, 0);
  assert.equal(verifyStored(storage, dbPath, result.runId).code, EXIT_NO_PRODUCTION);
  cleanup(storage, dbPath);
});

// ---------------------------------------------------------------- 3. one failure
test('3. one failed item (returned failure) -> FAILED, failure sampled, verifier rejects', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  seedChainAtState(storage, 'BRIEF_CREATED');
  const result = await runAutonomousOperation({ storage, stageFns: { script: async () => ({ outcome: 'GENERATION_FAILED' }) } });
  assert.equal(runRow(storage, result.runId).status, 'FAILED');
  const ev = evidenceOf(storage, result.runId);
  assert.equal(ev.mandatory.failed, 1);
  assert.deepEqual(ev.failures, [{ stage: 'script', outcome: 'GENERATION_FAILED' }]);
  assert.equal(verifyStored(storage, dbPath, result.runId).code, EXIT_FAILED);
  cleanup(storage, dbPath);
});

// ---------------------------------------------------------------- 4-6 partial
async function partialRun(nItems, failFor) {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const items = Array.from({ length: nItems }, () => seedChainAtState(storage, 'BRIEF_CREATED'));
  const failing = new Set(failFor.map((i) => items[i].contentBriefId));
  const order = [];
  const stageFns = chain(storage, {
    script: async ({ contentBriefId }) => {
      const ok = !failing.has(contentBriefId);
      order.push(ok ? 'ok' : 'fail');
      if (!ok) return { outcome: 'GENERATION_FAILED', attempt: 1 };
      advanceTo(storage, contentBriefId, 'SCRIPT_DRAFT');
      return { rejected: false };
    }
  });
  const result = await runAutonomousOperation({ storage, stageFns });
  return { storage, dbPath, result, order };
}

test('4. two successes and one failure -> COMPLETED_WITH_FAILURES, counts persisted, verifier rejects', async () => {
  const { storage, dbPath, result } = await partialRun(3, [2]);
  assert.equal(runRow(storage, result.runId).status, 'COMPLETED_WITH_FAILURES');
  const ev = evidenceOf(storage, result.runId);
  assert.equal(ev.stages.script.succeeded, 2);
  assert.equal(ev.stages.script.failed, 1);
  const v = verifyStored(storage, dbPath, result.runId);
  assert.equal(v.code, EXIT_FAILED);
  assert.match(v.reasons.join(), /mandatory failure/);
  cleanup(storage, dbPath);
});

test('5. one success and two failures -> COMPLETED_WITH_FAILURES, never plain COMPLETED', async () => {
  const { storage, dbPath, result } = await partialRun(3, [0, 1]);
  assert.equal(runRow(storage, result.runId).status, 'COMPLETED_WITH_FAILURES');
  const ev = evidenceOf(storage, result.runId);
  assert.equal(ev.stages.script.succeeded, 1);
  assert.equal(ev.stages.script.failed, 2);
  assert.equal(verifyStored(storage, dbPath, result.runId).code, EXIT_FAILED);
  cleanup(storage, dbPath);
});

test('6. a mandatory returned failure followed by another item\'s success is not concealed', async () => {
  const { storage, dbPath, result, order } = await partialRun(2, [0]);
  // Whichever order the selector yields, both outcomes occurred in one run.
  assert.deepEqual([...order].sort(), ['fail', 'ok']);
  assert.equal(runRow(storage, result.runId).status, 'COMPLETED_WITH_FAILURES');
  assert.equal(evidenceOf(storage, result.runId).mandatory.failed, 1);
  cleanup(storage, dbPath);
});

// ---------------------------------------------------------------- 7. thrown
test('7. a thrown mandatory stage error fails the run, rethrows, and still persists evidence', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  seedChainAtState(storage, 'BRIEF_CREATED');
  await assert.rejects(() => runAutonomousOperation({ storage, stageFns: { script: async () => { throw new Error('boom'); } } }), /boom/);
  const { id: runId } = storage.get('SELECT id FROM system_runs ORDER BY started_at DESC LIMIT 1');
  assert.equal(runRow(storage, runId).status, 'FAILED');
  assert.equal(runRow(storage, runId).stop_reason, 'boom');
  assert.equal(evidenceOf(storage, runId).status, 'FAILED');
  assert.equal(verifyStored(storage, dbPath, runId).code, EXIT_FAILED);
  cleanup(storage, dbPath);
});

// ---------------------------------------------------------------- 8-9 gate 2
async function gate2VerdictRun(outcome) {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `rci-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const seeded = seedChainAtState(storage, 'PRODUCED');
  insertMediaArtifact(storage, seeded.contentVersionId, videoFile);
  const result = await runAutonomousOperation({
    storage,
    mode: 'SIMULATION',
    stageFns: {
      'asset-provisioning': async () => ({ outcome: 'ALREADY_PROVISIONED' }),
      'rights-verification': async () => ({ outcome: 'PROCESSED' }),
      'media-production': async () => ({ outcome: 'ALREADY_RENDERED' }),
      'short-form-production': async () => ({ outcome: 'SHORT_FORM_NOT_SELECTED' }),
      'final-compliance': async () => ({ outcome })
    }
  });
  fs.rmSync(videoFile, { force: true });
  return { storage, dbPath, result, seeded };
}

for (const verdict of ['BLOCK', 'REVIEW']) {
  test(`${verdict === 'BLOCK' ? '8' : '9'}. Gate 2 ${verdict} is a recorded verdict: not a failure, never clearance, never production`, async () => {
    const { storage, dbPath, result } = await gate2VerdictRun(verdict);
    assert.equal(runRow(storage, result.runId).status, 'COMPLETED');
    const ev = evidenceOf(storage, result.runId);
    assert.equal(ev.stages['final-compliance'].verdicts, 1);
    assert.equal(ev.stages['final-compliance'].succeeded, 0);
    assert.equal(ev.clearance.passed, 0);
    assert.equal(ev.mandatory.failed, 0);
    const v = verifyStored(storage, dbPath, result.runId);
    assert.equal(v.code, EXIT_NO_PRODUCTION, 'a Gate 2 verdict is never accepted as clearance');
    assert.match(v.notes.join(), /Gate 2/);
    cleanup(storage, dbPath);
  });
}

// ---------------------------------------------------------------- 10. quality rejection
test('10. a quality rejection is a terminal verdict: not approved production, not an execution failure', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  seedChainAtState(storage, 'BRIEF_CREATED');
  const result = await runAutonomousOperation({
    storage,
    stageFns: chain(storage, {
      'quality-gate': async ({ contentBriefId }) => {
        advanceTo(storage, contentBriefId, 'NEEDS_REVIEW');
        return { outcome: 'BLOCK', aggregate: 'BLOCK', transitioned: true };
      }
    })
  });
  const ev = evidenceOf(storage, result.runId);
  assert.equal(ev.stages['quality-gate'].verdicts, 1);
  assert.equal(ev.stages['quality-gate'].succeeded, 0);
  assert.equal(ev.mandatory.failed, 0);
  assert.equal(ev.clearance.passed, 0);
  assert.equal(verifyStored(storage, dbPath, result.runId).code, EXIT_NO_PRODUCTION);
  cleanup(storage, dbPath);
});

// ---------------------------------------------------------------- 11-12 simulation publication
class CountingAdapter extends PublicationProvider {
  constructor() { super(); this.calls = []; }
  async publish(...args) { this.calls.push(args); return { status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'x', providerUrl: 'https://x/x' }; }
}

// Plays the real media stage's persistence contract for ONE item: inserts the
// media_artifacts row and the RENDERED decision_log row (same run id, same
// reason shape, same transaction boundary as src/media/pipeline.js) and
// returns RENDERED with the persisted row. A second call finds the artifact
// and returns ALREADY_RENDERED, exactly like the real stage.
function genuineRenderStub(storage, seeded, videoFile, bytes) {
  return async ({ runId }) => {
    const existing = storage.get('SELECT * FROM media_artifacts WHERE content_version_id = ?', [seeded.contentVersionId]);
    if (existing) return { outcome: 'ALREADY_RENDERED', mediaArtifact: existing };
    const id = insertMediaArtifact(storage, seeded.contentVersionId, videoFile);
    storage.run('UPDATE media_artifacts SET artifact_checksum = ? WHERE id = ?', [crypto.createHash('sha256').update(bytes).digest('hex'), id]);
    storage.run(
      `INSERT INTO decision_log (id, run_id, subject_type, subject_id, decision, reason, created_at)
       VALUES (?, ?, 'content_version', ?, 'RENDERED', ?, ?)`,
      [crypto.randomUUID(), runId, seeded.contentVersionId, `media_artifact_persisted_${id}`, nowISO()]
    );
    return { outcome: 'RENDERED', mediaArtifact: storage.get('SELECT * FROM media_artifacts WHERE id = ?', [id]) };
  };
}

async function simulationPublicationRuns(nRuns, { genuine = false } = {}) {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `rci-pub-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const seeded = seedChainAtState(storage, 'PRODUCED');
  if (!genuine) insertMediaArtifact(storage, seeded.contentVersionId, videoFile);
  makeGate2Passable(storage, seeded, 'fake mp4 bytes');
  const adapter = new CountingAdapter();
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rci-auth-'));
  const authPath = path.join(dir, 'authorized.json');
  fs.writeFileSync(authPath, JSON.stringify([]));
  const saved = { p: config.authorizedExternalActionsPath, m: config.runMode, a: config.autonomousEnabled };
  config.authorizedExternalActionsPath = authPath;
  config.runMode = 'SIMULATION';
  const results = [];
  try {
    for (let i = 0; i < nRuns; i += 1) {
      results.push(await runAutonomousOperation({
        storage,
        mode: 'SIMULATION',
        publication: { provider: 'mock', adapter },
        stageFns: {
          // Non-Gate-2 mandatory stages and the short-form derivative are
          // substituted with their success shapes; Gate 2 (real, passable
          // fixture) and Publication (real, real authorization) are NOT.
          'asset-provisioning': async () => ({ outcome: 'ALREADY_PROVISIONED' }),
          'rights-verification': async () => ({ outcome: 'PROCESSED' }),
          'media-production': genuine
            ? genuineRenderStub(storage, seeded, videoFile, 'fake mp4 bytes')
            : async () => ({ outcome: 'ALREADY_RENDERED' }),
          'short-form-production': async () => ({ outcome: 'SHORT_FORM_NOT_SELECTED' })
        }
      }));
    }
  } finally {
    config.authorizedExternalActionsPath = saved.p;
    config.runMode = saved.m;
    config.autonomousEnabled = saved.a;
    fs.rmSync(dir, { recursive: true, force: true });
  }
  fs.rmSync(videoFile, { force: true });
  return { storage, dbPath, results, adapter, seeded };
}

test('11. SIMULATION publication denied by policy is SKIPPED_BY_POLICY: not a failure, not published, authorization not bypassed', async () => {
  const { storage, dbPath, results, adapter, seeded } = await simulationPublicationRuns(1);
  const ev = evidenceOf(storage, results[0].runId);
  assert.equal(ev.optional.skippedByPolicy, 1);
  assert.equal(ev.optional.failed, 0);
  assert.equal(ev.mandatory.failed, 0);
  assert.equal(adapter.calls.length, 0, 'the provider is never reached');
  assert.equal(storage.all('SELECT * FROM publications WHERE content_version_id = ?', [seeded.contentVersionId]).length, 0);
  assert.notEqual(storage.get('SELECT state FROM content_versions WHERE id = ?', [seeded.contentVersionId]).state, 'PUBLISHED');
  assert.equal(config.runMode === 'LIVE', false, 'live publishing stays disabled');
  cleanup(storage, dbPath);
});

test('12. genuine production (new render + new real Gate 2 PASS) is a verified PRODUCTION run; the repeated scheduled run is NO_PRODUCTION, not production', async () => {
  const { storage, dbPath, results, seeded } = await simulationPublicationRuns(2, { genuine: true });
  // Run 1: the item is rendered AND newly Gate-2-passed inside this run.
  const first = evidenceOf(storage, results[0].runId);
  assert.equal(runRow(storage, results[0].runId).status, 'COMPLETED');
  assert.equal(first.production.rendered, 1);
  assert.equal(first.clearance.passed, 1, 'real Gate 2 PASS is the only new clearance');
  assert.equal(first.items.produced[0].contentVersionId, seeded.contentVersionId);
  assert.equal(first.items.cleared[0].contentVersionId, seeded.contentVersionId);
  assert.equal(first.items.cleared[0].mediaArtifactId, first.items.produced[0].mediaArtifactId, 'clearance is bound to the artifact this run rendered');
  assert.equal(first.optional.skippedByPolicy, 1);
  assert.equal(first.mandatory.failed, 0);
  const v1 = verifyStored(storage, dbPath, results[0].runId);
  assert.equal(v1.code, EXIT_OK, v1.reasons.join('; '));
  assert.equal(v1.kind, 'PRODUCTION');
  // Run 2: the PASS is still valid (ALREADY_VALID), nothing is rendered or cleared anew.
  const second = evidenceOf(storage, results[1].runId);
  assert.equal(runRow(storage, results[1].runId).status, 'COMPLETED');
  assert.equal(second.production.rendered, 0);
  assert.equal(second.clearance.passed, 0);
  assert.ok(second.clearance.alreadyValid >= 1, 'previously valid, recorded separately');
  const v2 = verifyStored(storage, dbPath, results[1].runId);
  assert.equal(v2.code, EXIT_NO_PRODUCTION, v2.reasons.join('; '));
  assert.match(v2.notes.join(), /ALREADY_VALID/);
  cleanup(storage, dbPath);
});

// ---------------------------------------------------------------- 13-15 verifier
async function verifyFixture(opts) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rci-fx-'));
  try {
    const { dbPath, runId } = await makeRunDb(dir, opts);
    const resultFile = path.join(dir, 'result.json');
    writeRunResultFile(resultFile, runId);
    return verifyRunCompletion({ dbPath, resultFile, notBefore: new Date(Date.now() - 60_000).toISOString() });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('13. an interrupted (RUNNING) run is rejected', async () => {
  const v = await verifyFixture({ status: 'RUNNING' });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(v.reasons.join(), /RUNNING|not COMPLETED/);
});

test('14. missing completion evidence is rejected even when the status string says COMPLETED', async () => {
  const v = await verifyFixture({ status: 'COMPLETED', evidence: null });
  assert.equal(v.code, EXIT_FAILED);
  assert.match(v.reasons.join(), /evidence is missing/);
});

test('15. malformed completion evidence is rejected', async () => {
  const good = buildEvidence();
  const cases = {
    'not JSON': 'not json at all',
    'a JSON array': '[]',
    'wrong version': { ...good, v: 99 },
    'counts do not add up': { ...good, mandatory: { ...good.mandatory, attempted: good.mandatory.attempted + 1 } },
    'cleared disagrees with stage evidence': { ...good, cleared: 5 },
    'status disagrees with its own counts': buildEvidence({ stages: { production: { tier: 'mandatory', failed: 1, succeeded: 1 } }, status: 'COMPLETED' })
  };
  for (const [label, evidence] of Object.entries(cases)) {
    const v = await verifyFixture({ status: 'COMPLETED', evidence });
    assert.equal(v.code, EXIT_FAILED, label);
  }
});

test('verifier: the status string alone is never trusted (COMPLETED row whose evidence records failures / no clearance)', async () => {
  const failing = buildEvidence({ stages: { production: { tier: 'mandatory', succeeded: 1, failed: 1 }, 'final-compliance': { tier: 'mandatory', succeeded: 1 } }, status: 'COMPLETED_WITH_FAILURES' });
  assert.equal((await verifyFixture({ status: 'COMPLETED', evidence: failing })).code, EXIT_FAILED, 'status/evidence disagreement');
  assert.equal((await verifyFixture({ status: 'COMPLETED_WITH_FAILURES', evidence: failing })).code, EXIT_FAILED, 'partial is rejected');
  const noClearance = buildEvidence({ stages: { production: { tier: 'mandatory', succeeded: 1 }, 'final-compliance': { tier: 'mandatory', verdicts: 1 } } });
  assert.equal((await verifyFixture({ status: 'COMPLETED', evidence: noClearance })).code, EXIT_NO_PRODUCTION);
  const noWork = buildEvidence({ stages: {}, eligibleAtStart: 0, mandatoryEligibleAtStart: 0, stopReason: 'no_work' });
  assert.equal((await verifyFixture({ status: 'COMPLETED_NO_WORK', evidence: noWork })).code, EXIT_NO_WORK);
  assert.equal((await verifyFixture({ status: 'COMPLETED', evidence: noWork })).code, EXIT_FAILED, 'COMPLETED with zero work is not ordinary success');
});
