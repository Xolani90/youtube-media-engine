import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { runFinalCompliance } from '../../src/compliance/pipeline.js';
import { verifyGate2Pass } from '../../src/compliance/verify.js';
import { evaluateGate2 } from '../../src/compliance/evaluator.js';
import { loadGate2Policy } from '../../src/compliance/policy.js';
import { Gate2ComplianceRepository } from '../../src/compliance/repository.js';
import { recoverGate2Review, RECOVERY_OUTCOME } from '../../src/compliance/recovery.js';
import { disposeGate2Review, DISPOSITION_OUTCOME } from '../../src/compliance/disposition.js';
import { buildEvaluationRecord, canonicalJson, EVALUATION_RECORD_FORMAT } from '../../src/compliance/evaluationRecord.js';
import { NON_AUTHORIZING } from '../../src/compliance/constants.js';
import { withGate2Fixture, uuid, nowISO } from '../helpers/gate2-rule-fixture.js';

/**
 * ADR-0032 amendment A3: the publication boundary (verifyGate2Pass) must not
 * trust a PASS row, a ledger row or copied bindings. Every test below plays
 * an attacker who can append rows with ordinary SQL (and, where marked, one
 * who can also drop triggers) and asserts the forged PASS does not authorize.
 * Real evaluator, real migrated SQLite database, real media file.
 */

const stateOf = (fx) => fx.storage.get('SELECT state FROM content_versions WHERE id = ?', [fx.contentVersionId]).state;
const setState = (fx, s) => fx.storage.run('UPDATE content_versions SET state = ? WHERE id = ?', [s, fx.contentVersionId]);
const repo = (fx) => new Gate2ComplianceRepository(fx.storage);
const verify = (fx) => verifyGate2Pass(fx.storage, fx.contentVersionId);
const gate2 = (fx) => runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId });
const breakMetadata = (fx) => fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['  ', fx.contentBriefId]);
const fixMetadata = (fx) => fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['You will understand the topic', fx.contentBriefId]);

function passed(fx) {
  assert.equal(gate2(fx).outcome, 'PASS');
  assert.equal(stateOf(fx), 'FINAL_COMPLIANCE');
  return repo(fx).getNewest(fx.contentVersionId);
}
function inReview(fx) {
  breakMetadata(fx);
  assert.equal(gate2(fx).outcome, 'REVIEW');
  assert.equal(stateOf(fx), 'NEEDS_REVIEW');
  return repo(fx).getNewest(fx.contentVersionId);
}
function expectRefused(v, reason, detail) {
  assert.equal(v.authorizing, false, `expected refusal ${reason}, got authorizing`);
  assert.equal(v.reason, reason, `reason ${v.reason} (${v.detail})`);
  if (detail !== undefined) assert.equal(v.detail, detail);
}

/**
 * Appends a forged PASS with ordinary SQL. By default it is the strongest
 * forgery available without changing evidence: current bindings and evidence
 * copied from a real evaluation, every rule claimed PASS, the correct policy
 * id/version/rule set, the correct ordinal, columns consistent with the
 * record, and a correctly recomputed digest.
 */
function forgePass(fx, { mutate = (b) => b, row = {} } = {}) {
  const ev = evaluateGate2(fx.storage, fx.contentVersionId);
  const policy = loadGate2Policy();
  const createdAt = nowISO();
  const { n } = fx.storage.get('SELECT COUNT(*) AS n FROM gate2_compliance_records WHERE content_version_id = ?', [fx.contentVersionId]);
  const body = mutate({
    contentVersionId: fx.contentVersionId, policyId: policy.policyId, policyVersion: policy.version, ruleIds: policy.ruleIds,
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
    bound_metadata_json: b.metadataJson, evidence_json: JSON.stringify(body.evidence), created_at: createdAt, // exact copy, as the app writes it
    evaluation_json: built.json, evaluation_digest: built.digest, ...row
  };
  const names = Object.keys(cols);
  fx.storage.run(`INSERT INTO gate2_compliance_records (${names.join(', ')}) VALUES (${names.map(() => '?').join(', ')})`, names.map((k) => cols[k]));
  return repo(fx).getNewest(fx.contentVersionId);
}

function forgeLedger(fx, { priorRecordId, newRecordId }) {
  fx.storage.run(
    `INSERT INTO gate2_review_recoveries (id, content_version_id, initiated_by, reason, outcome, prior_record_id, new_record_id, rule_results_json, created_at)
     VALUES (?, ?, 'attacker', 'forged', 'RECOVERED', ?, ?, '[]', ?)`,
    [uuid(), fx.contentVersionId, priorRecordId, newRecordId, nowISO()]
  );
}

describe('the honest path still authorizes, and records what it evaluated', () => {
  test('a real Gate 2 PASS carries a complete, digest-bound evaluation record and authorizes', async () => {
    await withGate2Fixture((fx) => {
      const pass = passed(fx);
      const ev = JSON.parse(pass.evaluation_json);
      const policy = loadGate2Policy();
      assert.equal(ev.format, EVALUATION_RECORD_FORMAT);
      assert.equal(ev.content_version_id, fx.contentVersionId);
      assert.equal(ev.policy_id, policy.policyId);
      assert.equal(ev.policy_version, policy.version);
      assert.deepEqual(ev.rule_ids, policy.ruleIds);
      assert.deepEqual(ev.rule_results.map((r) => r.rule_id), policy.ruleIds);
      assert.ok(ev.rule_results.every((r) => r.result === 'PASS' && typeof r.reason === 'string'));
      assert.equal(ev.evaluated_at, pass.created_at);
      assert.equal(ev.evaluation_sequence, 1);
      assert.equal(pass.evaluation_digest, crypto.createHash('sha256').update(pass.evaluation_json, 'utf8').digest('hex'));
      assert.equal(pass.evaluation_json, canonicalJson(ev));
      assert.equal(verify(fx).authorizing, true);
      assert.equal(gate2(fx).outcome, 'ALREADY_VALID', 'the stage re-check uses the same verification and accepts it');
    });
  });
});

describe('forged PASS records do not authorize', () => {
  test('the exact earlier attack: forged PASS + forged RECOVERED ledger row + state edit, issue NOT fixed', async () => {
    await withGate2Fixture((fx) => {
      const review = inReview(fx);
      const forged = forgePass(fx);
      forgeLedger(fx, { priorRecordId: review.id, newRecordId: forged.id });
      setState(fx, 'FINAL_COMPLIANCE'); // the database guard accepts the forged ledger row ...
      assert.equal(stateOf(fx), 'FINAL_COMPLIANCE');
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_NOT_REPRODUCED, 'fresh_REVIEW'); // ... the publication boundary does not
      // And the Gate 2 stage, re-checking the item, sends it straight back to review.
      assert.equal(gate2(fx).outcome, 'REVIEW');
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
    });
  });

  test('copying a previously valid PASS row verbatim after a REVIEW', async () => {
    await withGate2Fixture((fx) => {
      const pass = passed(fx);
      const original = fx.storage.get('SELECT viewer_promise FROM content_briefs WHERE id = ?', [fx.contentBriefId]).viewer_promise;
      inReview(fx);
      // Issue fixed back to exactly the PASS's metadata: the replayed row matches every binding, but is not a fresh evaluation at this point.
      fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', [original, fx.contentBriefId]);
      const cols = Object.keys(pass).filter((k) => k !== 'seq' && k !== 'id');
      fx.storage.run(
        `INSERT INTO gate2_compliance_records (id, ${cols.join(', ')}) SELECT ?, ${cols.join(', ')} FROM gate2_compliance_records WHERE id = ?`,
        [uuid(), pass.id]
      );
      forgeLedger(fx, { priorRecordId: repo(fx).getAll(fx.contentVersionId)[1].id, newRecordId: repo(fx).getNewest(fx.contentVersionId).id });
      setState(fx, 'FINAL_COMPLIANCE');
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_SEQUENCE_MISMATCH, 'recorded_1_actual_3');
    });
  });

  test('omitting a rule (record recomputed and digest re-signed by the attacker)', async () => {
    await withGate2Fixture((fx) => {
      passed(fx);
      forgePass(fx, { mutate: (b) => ({ ...b, ruleResults: b.ruleResults.filter((r) => r.rule_id !== 'GC-005') }) });
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_POLICY_INVALID, 'missing_rule_GC-005');
    });
  });

  test('duplicating a rule', async () => {
    await withGate2Fixture((fx) => {
      passed(fx);
      forgePass(fx, { mutate: (b) => ({ ...b, ruleResults: [...b.ruleResults.filter((r) => r.rule_id !== 'GC-003'), b.ruleResults[0]] }) });
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_POLICY_INVALID, 'duplicate_rule_GC-001');
    });
  });

  test('replacing a rule with an unknown one', async () => {
    await withGate2Fixture((fx) => {
      passed(fx);
      forgePass(fx, { mutate: (b) => ({ ...b, ruleResults: b.ruleResults.map((r) => (r.rule_id === 'GC-005' ? { ...r, rule_id: 'GC-999' } : r)) }) });
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_POLICY_INVALID, 'unknown_rule_GC-999');
    });
  });

  test('a rule set that is not the policy set, a stale policy version, and a different policy id', async () => {
    await withGate2Fixture((fx) => {
      passed(fx);
      forgePass(fx, { mutate: (b) => ({ ...b, ruleIds: [...b.ruleIds, 'GC-006'] }) });
      expectRefused(verify(fx), NON_AUTHORIZING.RULE_ID_SET_MISMATCH);
    });
    await withGate2Fixture((fx) => {
      passed(fx);
      forgePass(fx, { mutate: (b) => ({ ...b, policyVersion: '1.0.0' }) });
      expectRefused(verify(fx), NON_AUTHORIZING.POLICY_VERSION_MISMATCH);
    });
    await withGate2Fixture((fx) => {
      passed(fx);
      forgePass(fx, { mutate: (b) => ({ ...b, policyId: 'some-other-policy' }) });
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_POLICY_INVALID, 'policy_id_mismatch');
    });
  });

  test('a record that claims a rule result other than PASS, or a decision other than PASS', async () => {
    await withGate2Fixture((fx) => {
      passed(fx);
      forgePass(fx, { mutate: (b) => ({ ...b, ruleResults: b.ruleResults.map((r) => (r.rule_id === 'GC-002' ? { ...r, result: 'REVIEW' } : r)) }) });
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_POLICY_INVALID, 'rule_not_pass_GC-002');
    });
  });

  test('altering a stored result in the row column only (record and digest left alone)', async () => {
    await withGate2Fixture((fx) => {
      const pass = passed(fx);
      const results = JSON.parse(pass.rule_results_json).map((r) => (r.rule_id === 'GC-003' ? { ...r, reason: 'EDITED' } : r));
      forgePass(fx, { row: { rule_results_json: JSON.stringify(results) } });
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_RECORD_INCONSISTENT);
    });
  });

  test('altering the evaluation record without recomputing the digest', async () => {
    await withGate2Fixture((fx) => {
      passed(fx);
      const tampered = (json) => canonicalJson({ ...JSON.parse(json), evaluation_sequence: 99 }); // canonical, but digest not recomputed
      const base = forgePass(fx);
      forgePass(fx, { row: { evaluation_json: tampered(base.evaluation_json), evaluation_digest: base.evaluation_digest } });
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_DIGEST_MISMATCH);
    });
  });

  test('an incomplete or non-canonical evaluation record', async () => {
    await withGate2Fixture((fx) => {
      passed(fx);
      const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
      const json = canonicalJson({ format: EVALUATION_RECORD_FORMAT, decision: 'PASS' }); // canonical and digest-correct, but incomplete
      forgePass(fx, { row: { evaluation_json: json, evaluation_digest: sha(json) } });
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_RECORD_INCONSISTENT);
    });
    await withGate2Fixture((fx) => {
      passed(fx);
      const base = forgePass(fx);
      const pretty = JSON.stringify(JSON.parse(base.evaluation_json), null, 2);
      forgePass(fx, { row: { evaluation_json: pretty, evaluation_digest: crypto.createHash('sha256').update(pretty).digest('hex') } });
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_RECORD_INVALID, 'not_canonical');
    });
  });

  test('evidence that does not match current evidence', async () => {
    await withGate2Fixture((fx) => {
      passed(fx);
      forgePass(fx, { mutate: (b) => ({ ...b, evidence: { ...b.evidence, asset_verifications: [{ asset_id: uuid(), asset_verification_id: uuid() }] } }) });
      expectRefused(verify(fx), NON_AUTHORIZING.EVIDENCE_REFERENCES_INVALID, 'references_differ_from_current');
    });
  });

  test('the database refuses a new record without an evaluation record at all', async () => {
    await withGate2Fixture((fx) => {
      passed(fx);
      assert.throws(() => forgePass(fx, { row: { evaluation_json: null, evaluation_digest: null } }), /must carry evaluation_json/);
    });
  });
});

describe('an attacker who can also drop triggers (unrestricted database write)', () => {
  test('dropping every guard and forging a fully consistent PASS still does not authorize a failing item', async () => {
    await withGate2Fixture((fx) => {
      const review = inReview(fx);
      for (const { name } of fx.storage.all("SELECT name FROM sqlite_master WHERE type = 'trigger'")) fx.storage.run(`DROP TRIGGER "${name}"`);
      const forged = forgePass(fx);
      forgeLedger(fx, { priorRecordId: review.id, newRecordId: forged.id });
      setState(fx, 'FINAL_COMPLIANCE');
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_NOT_REPRODUCED, 'fresh_REVIEW');
      // A legacy-shaped row (no evaluation record) is never authorizing either.
      forgePass(fx, { row: { evaluation_json: null, evaluation_digest: null } });
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_RECORD_ABSENT);
    });
  });
});

describe('recovery uses the same verification', () => {
  test('a recovered PASS carries its own evaluation record, sequenced after the REVIEW, and verifies', async () => {
    await withGate2Fixture((fx) => {
      inReview(fx);
      fixMetadata(fx);
      const out = recoverGate2Review({ storage: fx.storage, contentVersionId: fx.contentVersionId, initiatedBy: 'reviewer', reason: 'metadata fixed' });
      assert.equal(out.outcome, RECOVERY_OUTCOME.RECOVERED);
      const ev = JSON.parse(out.record.evaluation_json);
      assert.equal(ev.evaluation_sequence, 2);
      assert.equal(ev.decision, 'PASS');
      assert.equal(verify(fx).authorizing, true);
    });
  });

  test('after a forged unlock, a genuine recovery is refused because the item is no longer in review', async () => {
    await withGate2Fixture((fx) => {
      const review = inReview(fx);
      const forged = forgePass(fx);
      forgeLedger(fx, { priorRecordId: review.id, newRecordId: forged.id });
      setState(fx, 'FINAL_COMPLIANCE');
      assert.equal(recoverGate2Review({ storage: fx.storage, contentVersionId: fx.contentVersionId, initiatedBy: 'r', reason: 'x' }).outcome, RECOVERY_OUTCOME.NOT_IN_NEEDS_REVIEW);
      expectRefused(verify(fx), NON_AUTHORIZING.EVALUATION_NOT_REPRODUCED, 'fresh_REVIEW');
    });
  });
});

describe('explicit rejection / blocking of a Gate 2 review', () => {
  const dispose = (fx, disposition, extra = {}) => disposeGate2Review({ storage: fx.storage, contentVersionId: fx.contentVersionId, disposition, initiatedBy: 'reviewer', reason: 'not fit to publish', ...extra });
  const dispositions = (fx) => fx.storage.all('SELECT * FROM gate2_review_dispositions WHERE content_version_id = ?', [fx.contentVersionId]);

  for (const target of ['REJECTED', 'BLOCKED']) {
    test(`${target}: auditable, terminal, and never reaches FINAL_COMPLIANCE`, async () => {
      await withGate2Fixture((fx) => {
        const review = inReview(fx);
        const out = dispose(fx, target);
        assert.equal(out.outcome, DISPOSITION_OUTCOME.DISPOSED);
        assert.equal(stateOf(fx), target);
        const [row] = dispositions(fx);
        assert.equal(row.target_state, target);
        assert.equal(row.prior_record_id, review.id);
        assert.equal(row.initiated_by, 'reviewer');
        assert.equal(row.reason, 'not fit to publish');
        assert.equal(fx.storage.get("SELECT COUNT(*) n FROM decision_log WHERE subject_id = ? AND decision = ?", [fx.contentVersionId, `GATE2_REVIEW_${target}`]).n, 1);
        assert.equal(repo(fx).getAll(fx.contentVersionId).length, 1, 'nothing appended to the compliance records');

        for (const s of ['FINAL_COMPLIANCE', 'NEEDS_REVIEW', 'PUBLISHED', 'PRODUCED']) assert.throws(() => setState(fx, s), /terminal/, s);
        assert.throws(() => fx.storage.run('DELETE FROM gate2_review_dispositions'), /append-only/);
        assert.throws(() => fx.storage.run('UPDATE gate2_review_dispositions SET target_state = ?', [target === 'REJECTED' ? 'BLOCKED' : 'REJECTED']), /append-only/);
        assert.equal(dispose(fx, target).outcome, DISPOSITION_OUTCOME.ALREADY_DISPOSED);
        assert.equal(recoverGate2Review({ storage: fx.storage, contentVersionId: fx.contentVersionId, initiatedBy: 'r', reason: 'x' }).outcome, RECOVERY_OUTCOME.NOT_IN_NEEDS_REVIEW);
        assert.equal(stateOf(fx), target);
      });
    });
  }

  test('a disposed item never authorizes, even if every guard is dropped and a perfect PASS exists', async () => {
    await withGate2Fixture((fx) => {
      inReview(fx);
      dispose(fx, 'REJECTED');
      fixMetadata(fx); // the content would now genuinely pass
      for (const { name } of fx.storage.all("SELECT name FROM sqlite_master WHERE type = 'trigger'")) fx.storage.run(`DROP TRIGGER "${name}"`);
      forgePass(fx);
      setState(fx, 'FINAL_COMPLIANCE');
      expectRefused(verify(fx), NON_AUTHORIZING.REVIEW_DISPOSED);
    });
  });

  test('a disposition row inserted by hand cannot be used to reach FINAL_COMPLIANCE', async () => {
    await withGate2Fixture((fx) => {
      const review = inReview(fx);
      fx.storage.run(
        `INSERT INTO gate2_review_dispositions (id, content_version_id, target_state, prior_record_id, initiated_by, reason, created_at) VALUES (?, ?, 'REJECTED', ?, 'x', 'y', ?)`,
        [uuid(), fx.contentVersionId, review.id, nowISO()]
      );
      fixMetadata(fx);
      // A genuine-looking recovery PASS + ledger row: the exit guard still refuses FINAL_COMPLIANCE once a disposition exists.
      const forged = forgePass(fx);
      forgeLedger(fx, { priorRecordId: review.id, newRecordId: forged.id });
      assert.throws(() => setState(fx, 'FINAL_COMPLIANCE'), /terminal|recorded Gate 2 recovery or disposition/);
      assert.throws(() => setState(fx, 'BLOCKED'), /terminal|recorded Gate 2 recovery or disposition/, 'only the recorded target');
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
      expectRefused(verify({ ...fx }), NON_AUTHORIZING.STATE_NOT_FINAL_COMPLIANCE);
    });
  });

  test('a disposition must answer the newest Gate 2 REVIEW of an item in NEEDS_REVIEW', async () => {
    await withGate2Fixture((fx) => {
      const pass = passed(fx);
      const ins = (prior) => fx.storage.run(
        `INSERT INTO gate2_review_dispositions (id, content_version_id, target_state, prior_record_id, initiated_by, reason, created_at) VALUES (?, ?, 'REJECTED', ?, 'x', 'y', ?)`,
        [uuid(), fx.contentVersionId, prior, nowISO()]
      );
      assert.throws(() => ins(pass.id), /must answer the newest Gate 2 REVIEW/, 'not a REVIEW, not in NEEDS_REVIEW');
      inReview(fx);
      assert.throws(() => ins(pass.id), /must answer the newest Gate 2 REVIEW/, 'not the newest record');
      assert.equal(dispose(fx, 'REJECTED', { initiatedBy: '  ' }).outcome, DISPOSITION_OUTCOME.INVALID_REQUEST);
      assert.equal(dispose(fx, 'FINAL_COMPLIANCE').outcome, DISPOSITION_OUTCOME.INVALID_REQUEST);
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
      assert.throws(() => setState(fx, 'REJECTED'), /recorded Gate 2 recovery or disposition/, 'no status edit without a disposition');
    });
  });

  test('a Quality Gate NEEDS_REVIEW is not Gate 2\'s to dispose of and is unchanged', async () => {
    await withGate2Fixture((fx) => {
      setState(fx, 'NEEDS_REVIEW');
      assert.equal(dispose(fx, 'REJECTED').outcome, DISPOSITION_OUTCOME.NOT_A_GATE2_REVIEW);
      assert.equal(dispositions(fx).length, 0);
      setState(fx, 'BLOCKED');
      assert.equal(stateOf(fx), 'BLOCKED', 'pre-0035 behaviour for non-Gate-2 origins');
    });
  });
});
