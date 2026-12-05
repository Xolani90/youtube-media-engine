import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFinalCompliance } from '../../src/compliance/pipeline.js';
import { evaluateGate2 } from '../../src/compliance/evaluator.js';
import { loadGate2Policy } from '../../src/compliance/policy.js';
import { Gate2ComplianceRepository } from '../../src/compliance/repository.js';
import { recoverGate2Review, RECOVERY_OUTCOME } from '../../src/compliance/recovery.js';
import { disposeGate2Review, DISPOSITION_OUTCOME } from '../../src/compliance/disposition.js';
import { buildEvaluationRecord } from '../../src/compliance/evaluationRecord.js';
// AUD-007: this Gate 2 boundary fixture uses tiny synthetic media files that
// vidlint cannot decode. Inject a gate-shaped PASS into the REAL central
// publication verifier; Gate 2 and the short-form binding checks remains real.
import { runPublicationWithQc as runPublication } from '../helpers/publication-qc.js';
import { PublicationProvider } from '../../src/publication/PublicationProvider.js';
import { PUBLICATION_RESULT_STATUS } from '../../src/publication/constants.js';
import { config } from '../../src/config/index.js';
import { withGate2Fixture, addDecisionLog, uuid, nowISO, sha256Hex } from '../helpers/gate2-rule-fixture.js';

/**
 * ADR-0032 A3, end to end: every forged-PASS attack is driven through the REAL
 * runPublication() path with D-C2 external-action authorization GRANTED (LIVE
 * mode, exact per-item grant), so a refusal can only come from the Gate 2
 * publication boundary. For each refusal the test proves: publication refused
 * with the expected reason, the refusal recorded in decision_log, no
 * authorization recorded, no publications row, the adapter never called, no
 * thumbnail generated, no state change, and nothing appended to the
 * compliance records. A genuine item still publishes.
 * Disposable SQLite database and temp files only; the adapter is a mock.
 */

class RecordingAdapter extends PublicationProvider {
  constructor() {
    super();
    this.calls = [];
  }
  get id() { return 'youtube'; }
  async publish(request) {
    this.calls.push(request);
    return { status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'youtube', providerItemId: 'VID', providerUrl: 'https://youtu.be/VID' };
  }
}

/** LIVE mode + an exact per-item grant for these content versions, restored afterwards. */
async function withPublishAuthorized(contentVersionIds, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g2pub-auth-'));
  const file = path.join(dir, 'authorized.json');
  fs.writeFileSync(file, JSON.stringify(contentVersionIds.map((id) => `publish:youtube:${id}`)));
  const saved = { p: config.authorizedExternalActionsPath, m: config.runMode, a: config.autonomousEnabled };
  Object.assign(config, { authorizedExternalActionsPath: file, runMode: 'LIVE', autonomousEnabled: true });
  try {
    return await fn();
  } finally {
    Object.assign(config, { authorizedExternalActionsPath: saved.p, runMode: saved.m, autonomousEnabled: saved.a });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const stateOf = (storage, cv) => storage.get('SELECT state FROM content_versions WHERE id = ?', [cv]).state;
const setState = (fx, s, cv = fx.contentVersionId) => fx.storage.run('UPDATE content_versions SET state = ? WHERE id = ?', [s, cv]);
const repo = (fx) => new Gate2ComplianceRepository(fx.storage);
const gate2 = (fx) => runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId });
const setPromise = (fx, v) => fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', [v, fx.contentBriefId]);
const ORIGINAL_PROMISE = 'You will understand the topic';

function passed(fx) {
  assert.equal(gate2(fx).outcome, 'PASS');
  assert.equal(stateOf(fx.storage, fx.contentVersionId), 'FINAL_COMPLIANCE');
  return repo(fx).getNewest(fx.contentVersionId);
}
function inReview(fx) {
  setPromise(fx, '  ');
  assert.equal(gate2(fx).outcome, 'REVIEW');
  assert.equal(stateOf(fx.storage, fx.contentVersionId), 'NEEDS_REVIEW');
  return repo(fx).getNewest(fx.contentVersionId);
}

/** The strongest forgery without touching evidence (see gate2-publication-trust-boundary.test.js). */
function forgePass(fx, { cv = fx.contentVersionId, mutate = (b) => b, row = {} } = {}) {
  const ev = evaluateGate2(fx.storage, cv);
  const policy = loadGate2Policy();
  const createdAt = nowISO();
  const { n } = fx.storage.get('SELECT COUNT(*) AS n FROM gate2_compliance_records WHERE content_version_id = ?', [cv]);
  const body = mutate({
    contentVersionId: cv, policyId: policy.policyId, policyVersion: policy.version, ruleIds: policy.ruleIds,
    ruleResults: ev.ruleResults.map((r) => (r.result === 'PASS' ? r : { ...r, result: 'PASS', reason: 'FORGED' })),
    decision: 'PASS', binding: ev.binding, evidence: ev.evidence, evaluatedAt: createdAt, evaluationSequence: n + 1
  });
  const built = buildEvaluationRecord(body);
  const r = built.record;
  const b = r.binding;
  const cols = {
    id: uuid(), content_version_id: r.content_version_id, decision: r.decision, policy_version: r.policy_version,
    rule_ids_json: JSON.stringify(r.rule_ids), rule_results_json: JSON.stringify(r.rule_results),
    bound_content_script_id: b.contentScriptId, bound_script_id: b.scriptId, bound_script_version: b.scriptVersion,
    bound_production_script_id: b.productionScriptId, bound_media_artifact_id: b.mediaArtifactId,
    bound_artifact_checksum: b.artifactChecksum, bound_working_title: b.workingTitle, bound_viewer_promise: b.viewerPromise,
    bound_metadata_json: b.metadataJson, evidence_json: JSON.stringify(body.evidence), created_at: createdAt,
    evaluation_json: built.json, evaluation_digest: built.digest, ...row
  };
  const names = Object.keys(cols);
  fx.storage.run(`INSERT INTO gate2_compliance_records (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, names.map((k) => cols[k]));
  return repo(fx).getNewest(cv);
}
function forgeLedger(fx, { priorRecordId, newRecordId }) {
  fx.storage.run(
    `INSERT INTO gate2_review_recoveries (id, content_version_id, initiated_by, reason, outcome, prior_record_id, new_record_id, rule_results_json, created_at)
     VALUES (?, ?, 'attacker', 'forged', 'RECOVERED', ?, ?, '[]', ?)`,
    [uuid(), fx.contentVersionId, priorRecordId, newRecordId, nowISO()]
  );
}

/**
 * Drives runPublication for `cv` with authorization granted and asserts the
 * complete refusal contract. `reason` is the Gate 2 NON_AUTHORIZING code;
 * `detail` (optional) must appear in the recorded decision_log reason.
 */
async function expectPublicationRefused(fx, { reason, detail, cv = fx.contentVersionId, briefId = fx.contentBriefId }) {
  const s = fx.storage;
  const before = {
    state: stateOf(s, cv),
    records: s.get('SELECT COUNT(*) n FROM gate2_compliance_records WHERE content_version_id = ?', [cv]).n,
    thumb: s.get('SELECT thumbnail_path FROM media_artifacts WHERE content_version_id = ?', [cv]).thumbnail_path
  };
  const adapter = new RecordingAdapter();
  const out = await withPublishAuthorized([cv], () => runPublication({ storage: s, contentBriefId: briefId, adapter }));

  assert.equal(out.outcome, 'GATE2_NOT_AUTHORIZING', `outcome ${out.outcome} (${out.reason})`);
  assert.equal(out.reason, reason);
  assert.equal(out.publication, null);
  assert.equal(adapter.calls.length, 0, 'the provider adapter was never called');
  assert.equal(s.get('SELECT COUNT(*) n FROM publications WHERE content_version_id = ?', [cv]).n, 0, 'no publication claimed');
  assert.equal(s.get("SELECT COUNT(*) n FROM decision_log WHERE subject_id = ? AND decision = 'AUTHORIZATION_GRANTED'", [cv]).n, 0, 'no authorization recorded');
  const logged = s.all("SELECT reason FROM decision_log WHERE subject_id = ? AND decision = 'GATE2_NOT_AUTHORIZING' ORDER BY rowid", [cv]);
  assert.equal(logged.length, 1, 'exactly one refusal recorded');
  assert.ok(logged[0].reason.startsWith(`gate2_pass_non_authorizing_${reason}`), logged[0].reason);
  if (detail) assert.ok(logged[0].reason.includes(detail), `${logged[0].reason} should include ${detail}`);
  assert.equal(stateOf(s, cv), before.state, 'publication changed no state');
  assert.equal(s.get('SELECT COUNT(*) n FROM gate2_compliance_records WHERE content_version_id = ?', [cv]).n, before.records, 'nothing appended to compliance records');
  assert.equal(s.get('SELECT thumbnail_path FROM media_artifacts WHERE content_version_id = ?', [cv]).thumbnail_path, before.thumb, 'no thumbnail generated');
  return out;
}

function sha256File(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/**
 * Publication now hands the adapter an immutable snapshot, never the mutable
 * approved artifact path. The handoff must still be byte-for-byte the approved
 * artifact, and the checksum handed over must be that artifact's checksum.
 */
function assertSnapshotHandoff(call, sourcePath) {
  const sourceChecksum = sha256File(sourcePath);
  assert.ok(call.mediaFilePath, 'adapter received a media path');
  assert.notEqual(call.mediaFilePath, sourcePath, 'adapter must receive the snapshot, not the mutable original');
  assert.equal(call.mediaChecksum, sourceChecksum, 'adapter received the approved artifact checksum');
  assert.equal(sha256File(call.mediaFilePath), sourceChecksum, 'snapshot bytes equal the approved artifact bytes');
}

async function expectPublished(fx) {
  const adapter = new RecordingAdapter();
  const out = await withPublishAuthorized([fx.contentVersionId], () => runPublication({ storage: fx.storage, contentBriefId: fx.contentBriefId, adapter }));
  assert.equal(out.outcome, 'PUBLISHED', `outcome ${out.outcome} (${out.reason})`);
  assert.equal(adapter.calls.length, 1);
  assertSnapshotHandoff(adapter.calls[0], fx.mediaPath);
  assert.equal(stateOf(fx.storage, fx.contentVersionId), 'PUBLISHED');
  assert.equal(fx.storage.get("SELECT status FROM publications WHERE content_version_id = ?", [fx.contentVersionId]).status, 'PUBLISHED');
  assert.equal(fx.storage.get("SELECT COUNT(*) n FROM decision_log WHERE subject_id = ? AND decision = 'AUTHORIZATION_GRANTED'", [fx.contentVersionId]).n, 1);
}

describe('runPublication: a genuine Gate 2 PASS still publishes', () => {
  test('Gate 2 PASS -> runPublication reaches the adapter once and the item is PUBLISHED', async () => {
    await withGate2Fixture(async (fx) => {
      passed(fx);
      await expectPublished(fx);
    });
  });

  test('a genuine recovery (issue fixed) -> PUBLISHED', async () => {
    await withGate2Fixture(async (fx) => {
      inReview(fx);
      setPromise(fx, ORIGINAL_PROMISE);
      assert.equal(recoverGate2Review({ storage: fx.storage, contentVersionId: fx.contentVersionId, initiatedBy: 'reviewer', reason: 'fixed' }).outcome, RECOVERY_OUTCOME.RECOVERED);
      await expectPublished(fx);
    });
  });
});

describe('runPublication refuses forged Gate 2 PASS records', () => {
  test('1. forged PASS + forged RECOVERED ledger row + state edit (issue not fixed)', async () => {
    await withGate2Fixture(async (fx) => {
      const review = inReview(fx);
      const forged = forgePass(fx);
      forgeLedger(fx, { priorRecordId: review.id, newRecordId: forged.id });
      setState(fx, 'FINAL_COMPLIANCE');
      await expectPublicationRefused(fx, { reason: 'EVALUATION_NOT_REPRODUCED', detail: 'fresh_REVIEW' });
      // The Gate 2 stage then returns the item to review.
      assert.equal(gate2(fx).outcome, 'REVIEW');
      assert.equal(stateOf(fx.storage, fx.contentVersionId), 'NEEDS_REVIEW');
    });
  });

  test('2. forged evaluation record with a recomputed SHA-256 digest (one rule reason altered on a passing item)', async () => {
    await withGate2Fixture(async (fx) => {
      passed(fx);
      forgePass(fx, { mutate: (b) => ({ ...b, ruleResults: b.ruleResults.map((r) => (r.rule_id === 'GC-004' ? { ...r, reason: 'ATTACKER_REASON' } : r)) }) });
      await expectPublicationRefused(fx, { reason: 'EVALUATION_NOT_REPRODUCED', detail: 'rule_results_differ' });
    });
  });

  test('3. a valid evaluation record copied from another content version', async () => {
    await withGate2Fixture(async (fx) => {
      const pass = passed(fx);
      // A second, publishable-looking content version with its own real media file.
      const other = fx.addOtherContentVersion();
      const otherPath = path.join(fx.dir, 'other.mp4');
      fs.writeFileSync(otherPath, Buffer.from('other-content-media-bytes'));
      fx.storage.run('UPDATE media_artifacts SET artifact_checksum = ? WHERE id = ?', [sha256Hex(fs.readFileSync(otherPath)), other.mediaArtifactId]);
      setState(fx, 'FINAL_COMPLIANCE', other.contentVersionId);
      const cols = Object.keys(pass).filter((k) => k !== 'seq' && k !== 'id' && k !== 'content_version_id');
      const copy = (extra = '') => fx.storage.run(
        `INSERT INTO gate2_compliance_records (id, content_version_id, ${cols.join(', ')}) SELECT ?, ?, ${cols.join(', ')} FROM gate2_compliance_records WHERE id = ?${extra}`,
        [uuid(), other.contentVersionId, pass.id]
      );
      // (a) verbatim copy: its bindings name the other item's script
      copy();
      await expectPublicationRefused(fx, { cv: other.contentVersionId, briefId: other.briefId, reason: 'CONTENT_BINDING_MISMATCH' });
      // (b) bindings rewritten to this item's real values, the copied evaluation record kept
      const om = fx.storage.get('SELECT * FROM media_artifacts WHERE id = ?', [other.mediaArtifactId]);
      const ob = fx.storage.get('SELECT * FROM content_briefs WHERE id = ?', [other.briefId]);
      const base = repo(fx).getNewest(other.contentVersionId);
      const names = Object.keys(base).filter((k) => k !== 'seq');
      const rowVals = {
        ...base, id: uuid(), bound_content_script_id: other.scriptId, bound_script_id: other.scriptId, bound_production_script_id: other.scriptId,
        bound_media_artifact_id: om.id, bound_artifact_checksum: om.artifact_checksum, bound_working_title: ob.working_title,
        bound_viewer_promise: ob.viewer_promise, bound_metadata_json: JSON.stringify({ working_title: ob.working_title, viewer_promise: ob.viewer_promise }),
        evidence_json: JSON.stringify({ ...JSON.parse(base.evidence_json), media: { media_artifact_id: om.id, artifact_checksum: om.artifact_checksum } })
      };
      fx.storage.run(`INSERT INTO gate2_compliance_records (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, names.map((k) => rowVals[k]));
      const out = await withPublishAuthorized([other.contentVersionId], () => runPublication({ storage: fx.storage, contentBriefId: other.briefId, adapter: new RecordingAdapter() }));
      assert.equal(out.outcome, 'GATE2_NOT_AUTHORIZING');
      assert.notEqual(out.reason, undefined);
      assert.equal(fx.storage.get('SELECT COUNT(*) n FROM publications').n, 0);
    });
  });

  test('4. stale policy version: a PASS under 1.1.0 after the active pack moves on, and a record claiming 1.0.0', async () => {
    await withGate2Fixture(async (fx) => {
      passed(fx);
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g2pub-policy-'));
      const file = path.join(dir, 'gate2_policy.json');
      fs.writeFileSync(file, JSON.stringify({ ...JSON.parse(fs.readFileSync(config.gate2PolicyPath, 'utf8')), version: '1.2.0' }));
      const savedPath = config.gate2PolicyPath;
      config.gate2PolicyPath = file;
      try {
        await expectPublicationRefused(fx, { reason: 'POLICY_VERSION_MISMATCH', detail: 'bound_1.1.0_current_1.2.0' });
      } finally {
        config.gate2PolicyPath = savedPath;
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
    await withGate2Fixture(async (fx) => {
      passed(fx);
      forgePass(fx, { mutate: (b) => ({ ...b, policyVersion: '1.0.0' }) });
      await expectPublicationRefused(fx, { reason: 'POLICY_VERSION_MISMATCH' });
    });
  });

  test('5. incomplete or altered rule set (digest recomputed)', async () => {
    const cases = [
      ['omitted rule', (b) => ({ ...b, ruleResults: b.ruleResults.filter((r) => r.rule_id !== 'GC-005') }), 'EVALUATION_POLICY_INVALID', 'missing_rule_GC-005'],
      ['duplicate rule', (b) => ({ ...b, ruleResults: [...b.ruleResults.filter((r) => r.rule_id !== 'GC-003'), b.ruleResults[0]] }), 'EVALUATION_POLICY_INVALID', 'duplicate_rule_GC-001'],
      ['unknown rule', (b) => ({ ...b, ruleResults: b.ruleResults.map((r) => (r.rule_id === 'GC-005' ? { ...r, rule_id: 'GC-999' } : r)) }), 'EVALUATION_POLICY_INVALID', 'unknown_rule_GC-999'],
      ['rule set not the policy set', (b) => ({ ...b, ruleIds: b.ruleIds.slice(0, 4) }), 'RULE_ID_SET_MISMATCH', undefined],
      ['non-PASS rule claimed in a PASS', (b) => ({ ...b, ruleResults: b.ruleResults.map((r) => (r.rule_id === 'GC-002' ? { ...r, result: 'REVIEW' } : r)) }), 'EVALUATION_POLICY_INVALID', 'rule_not_pass_GC-002']
    ];
    for (const [name, mutate, reason, detail] of cases) {
      await withGate2Fixture(async (fx) => {
        passed(fx);
        forgePass(fx, { mutate });
        await expectPublicationRefused(fx, { reason, detail });
      }).catch((err) => { err.message = `[${name}] ${err.message}`; throw err; });
    }
  });

  test('6a. forged recovery history: a RECOVERED ledger row pointing at a forged PASS', async () => {
    await withGate2Fixture(async (fx) => {
      const review = inReview(fx);
      setPromise(fx, ORIGINAL_PROMISE); // even with the issue now fixed, a hand-made PASS with a forged reason is not reproduced
      const forged = forgePass(fx, { mutate: (b) => ({ ...b, ruleResults: b.ruleResults.map((r) => ({ ...r, reason: 'FORGED' })) }) });
      forgeLedger(fx, { priorRecordId: review.id, newRecordId: forged.id });
      setState(fx, 'FINAL_COMPLIANCE');
      await expectPublicationRefused(fx, { reason: 'EVALUATION_NOT_REPRODUCED', detail: 'rule_results_differ' });
    });
  });

  test('6b. forged disposition history: a rejected item, triggers dropped, state forced and a perfect PASS appended', async () => {
    await withGate2Fixture(async (fx) => {
      inReview(fx);
      assert.equal(disposeGate2Review({ storage: fx.storage, contentVersionId: fx.contentVersionId, disposition: 'REJECTED', initiatedBy: 'reviewer', reason: 'unfit' }).outcome, DISPOSITION_OUTCOME.DISPOSED);
      setPromise(fx, ORIGINAL_PROMISE); // the content would now genuinely pass
      for (const { name } of fx.storage.all("SELECT name FROM sqlite_master WHERE type = 'trigger'")) fx.storage.run(`DROP TRIGGER "${name}"`);
      setState(fx, 'FINAL_COMPLIANCE');
      const ev = evaluateGate2(fx.storage, fx.contentVersionId);
      const policy = loadGate2Policy();
      repo(fx).append({ contentVersionId: fx.contentVersionId, decision: 'PASS', policyId: policy.policyId, policyVersion: policy.version, ruleIds: policy.ruleIds, ruleResults: ev.ruleResults, binding: ev.binding, evidence: ev.evidence });
      await expectPublicationRefused(fx, { reason: 'REVIEW_DISPOSED' });
    });
  });

  test('6c. forged disposition row cannot be turned into a publishable exit', async () => {
    await withGate2Fixture(async (fx) => {
      const review = inReview(fx);
      fx.storage.run(
        `INSERT INTO gate2_review_dispositions (id, content_version_id, target_state, prior_record_id, initiated_by, reason, created_at) VALUES (?, ?, 'BLOCKED', ?, 'x', 'y', ?)`,
        [uuid(), fx.contentVersionId, review.id, nowISO()]
      );
      assert.throws(() => setState(fx, 'FINAL_COMPLIANCE'), /terminal|recorded Gate 2 recovery or disposition/);
      const adapter = new RecordingAdapter();
      const out = await withPublishAuthorized([fx.contentVersionId], () => runPublication({ storage: fx.storage, contentBriefId: fx.contentBriefId, adapter }));
      assert.equal(out.outcome, 'INELIGIBLE_STATE', 'NEEDS_REVIEW never reaches the Gate 2 check');
      assert.equal(adapter.calls.length, 0);
      assert.equal(fx.storage.get('SELECT COUNT(*) n FROM publications').n, 0);
    });
  });

  test('7a. evidence changed after evaluation: media file replaced on disk', async () => {
    await withGate2Fixture(async (fx) => {
      passed(fx);
      fs.writeFileSync(fx.mediaPath, Buffer.from('substituted-media-bytes'));
      await expectPublicationRefused(fx, { reason: 'MEDIA_CHECKSUM_MISMATCH' });
    });
  });

  test('7b. evidence changed after evaluation: brief metadata edited', async () => {
    await withGate2Fixture(async (fx) => {
      passed(fx);
      fx.storage.run('UPDATE content_briefs SET working_title = ? WHERE id = ?', ['A Different Title', fx.contentBriefId]);
      await expectPublicationRefused(fx, { reason: 'METADATA_BINDING_MISMATCH' });
    });
  });

  test('7c. evidence changed after evaluation: provenance made ambiguous by an extra decision_log row', async () => {
    await withGate2Fixture(async (fx) => {
      passed(fx);
      addDecisionLog(fx.storage, { subjectType: 'content_brief', subjectId: fx.contentBriefId, stage: 'SCRIPT_GENERATION', decision: 'ACCEPTED' });
      await expectPublicationRefused(fx, { reason: 'EVIDENCE_REFERENCES_INVALID', detail: 'provenance_not_resolved' });
    });
  });

  test('7d. evidence changed after evaluation: an asset whose mutable cache says VERIFIED but has no verification record', async () => {
    await withGate2Fixture(async (fx) => {
      passed(fx);
      fx.addAsset('VERIFIED'); // passes the publication-time cache check (step 4.5) ...
      await expectPublicationRefused(fx, { reason: 'EVIDENCE_REFERENCES_INVALID', detail: 'asset_verification_not_verified' }); // ... but not Gate 2
    });
  });
});

describe('short-form independence through runPublication (no render: real files, real hashes)', () => {
  class ProviderAdapter extends RecordingAdapter {
    constructor(provider) { super(); this.provider = provider; }
    get id() { return this.provider; }
    async publish(request) {
      this.calls.push(request);
      return { status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: this.provider, providerItemId: `VID-${this.provider}`, providerUrl: 'https://youtu.be/VID' };
    }
  }
  async function publishAs(fx, provider) {
    const adapter = new ProviderAdapter(provider);
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g2pub-sf-auth-'));
    const file = path.join(dir, 'authorized.json');
    fs.writeFileSync(file, JSON.stringify([`publish:${provider}:${fx.contentVersionId}`]));
    const saved = { p: config.authorizedExternalActionsPath, m: config.runMode, a: config.autonomousEnabled };
    Object.assign(config, { authorizedExternalActionsPath: file, runMode: 'LIVE', autonomousEnabled: true });
    try {
      return { out: await runPublication({ storage: fx.storage, contentBriefId: fx.contentBriefId, provider, adapter }), adapter };
    } finally {
      Object.assign(config, { authorizedExternalActionsPath: saved.p, runMode: saved.m, autonomousEnabled: saved.a });
      fs.rmSync(dir, { recursive: true, force: true });
    }
  }
  function addShortForm(fx) {
    const sfPath = path.join(fx.dir, 'short.mp4');
    fs.writeFileSync(sfPath, Buffer.from('short-form-media-bytes-v1'));
    const id = uuid();
    fx.storage.run(
      `INSERT INTO short_form_media_artifacts (id, media_artifact_id, content_version_id, segment_start_seconds, segment_end_seconds,
         render_spec_json, render_spec_checksum, artifact_path, artifact_checksum, duration_seconds, width, height, video_codec, audio_codec, created_at)
       VALUES (?, ?, ?, 0, 5, '{}', 'spec', ?, ?, 5, 1080, 1920, 'h264', 'aac', ?)`,
      [id, fx.mediaArtifactId, fx.contentVersionId, sfPath, sha256Hex(fs.readFileSync(sfPath)), nowISO()]
    );
    return { id, sfPath };
  }

  test('S1. a PASS issued before the short-form existed: shorts refused (binding absent), long-form still publishes', async () => {
    await withGate2Fixture(async (fx) => {
      passed(fx);
      addShortForm(fx);
      const shorts = await publishAs(fx, 'youtube_shorts');
      assert.equal(shorts.out.outcome, 'GATE2_NOT_AUTHORIZING');
      assert.equal(shorts.out.reason, 'SHORT_FORM_BINDING_ABSENT');
      assert.equal(shorts.adapter.calls.length, 0);
      const long = await publishAs(fx, 'youtube');
      assert.equal(long.out.outcome, 'PUBLISHED', `${long.out.outcome} ${long.out.reason}`);
      assertSnapshotHandoff(long.adapter.calls[0], fx.mediaPath);
    });
  });

  test('S2. short-form file substituted after a PASS that bound it: shorts refused, long-form unaffected', async () => {
    await withGate2Fixture(async (fx) => {
      const { sfPath } = addShortForm(fx);
      const pass = passed(fx);
      assert.ok(JSON.parse(pass.evidence_json).short_form, 'the PASS bound the short-form artifact');
      fs.writeFileSync(sfPath, Buffer.from('substituted-short-form-bytes'));
      const shorts = await publishAs(fx, 'youtube_shorts');
      assert.equal(shorts.out.outcome, 'GATE2_NOT_AUTHORIZING');
      assert.equal(shorts.out.reason, 'SHORT_FORM_FILE_CHECKSUM_MISMATCH');
      assert.equal(shorts.adapter.calls.length, 0);
      const long = await publishAs(fx, 'youtube');
      assert.equal(long.out.outcome, 'PUBLISHED', `${long.out.outcome} ${long.out.reason}`);
    });
  });

  test('S3. bound and intact short-form artifact: shorts publication uploads exactly that file', async () => {
    await withGate2Fixture(async (fx) => {
      const { sfPath } = addShortForm(fx);
      passed(fx);
      const shorts = await publishAs(fx, 'youtube_shorts');
      assert.equal(shorts.out.outcome, 'PUBLISHED', `${shorts.out.outcome} ${shorts.out.reason}`);
      assert.equal(shorts.adapter.calls.length, 1);
      assertSnapshotHandoff(shorts.adapter.calls[0], sfPath);
    });
  });
});
