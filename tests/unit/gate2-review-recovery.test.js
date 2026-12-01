import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import { runFinalCompliance } from '../../src/compliance/pipeline.js';
import { recoverGate2Review, RECOVERY_OUTCOME } from '../../src/compliance/recovery.js';
import { verifyGate2Pass } from '../../src/compliance/verify.js';
import { Gate2ComplianceRepository } from '../../src/compliance/repository.js';
import { evaluateGate2 } from '../../src/compliance/evaluator.js';
import { loadGate2Policy } from '../../src/compliance/policy.js';
import { withGate2Fixture, uuid, nowISO, MEDIA_BYTES } from '../helpers/gate2-rule-fixture.js';

/**
 * ADR-0032 amendment A2: the only exit from a Gate 2 NEEDS_REVIEW. Real
 * evaluator, real SQLite, real media file. Baseline: a fixture whose
 * metadata is blank, so Gate 2 lands in NEEDS_REVIEW (GC-003 REVIEW); fixing
 * the metadata is the "issue resolved" step.
 */

async function inReview(fx) {
  fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['  ', fx.contentBriefId]);
  const out = runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId });
  assert.equal(out.outcome, 'REVIEW');
  assert.equal(stateOf(fx), 'NEEDS_REVIEW');
}
const stateOf = (fx) => fx.storage.get('SELECT state FROM content_versions WHERE id = ?', [fx.contentVersionId]).state;
const fixIssue = (fx) => fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['You will understand the topic', fx.contentBriefId]);
const records = (fx) => new Gate2ComplianceRepository(fx.storage).getAll(fx.contentVersionId);
const ledger = (fx) => fx.storage.all('SELECT * FROM gate2_review_recoveries WHERE content_version_id = ? ORDER BY seq', [fx.contentVersionId]);
const recover = (fx, extra = {}) => recoverGate2Review({ storage: fx.storage, contentVersionId: fx.contentVersionId, initiatedBy: 'xolani', reason: 'metadata fixed', ...extra });

describe('Gate 2 NEEDS_REVIEW recovery', () => {
  test('1. resolved issue: new PASS appended, FINAL_COMPLIANCE, ledger names who/why, PASS verifies', async () => {
    await withGate2Fixture(async (fx) => {
      await inReview(fx);
      fixIssue(fx);
      const before = records(fx).length;
      const out = recover(fx);
      assert.equal(out.outcome, RECOVERY_OUTCOME.RECOVERED);
      assert.equal(stateOf(fx), 'FINAL_COMPLIANCE');
      assert.equal(records(fx).length, before + 1);
      const newest = new Gate2ComplianceRepository(fx.storage).getNewest(fx.contentVersionId);
      assert.equal(newest.decision, 'PASS');
      assert.deepEqual(out.ruleResults.map((r) => r.result), ['PASS', 'PASS', 'PASS', 'PASS', 'PASS']);
      const [row] = ledger(fx);
      assert.equal(row.outcome, 'RECOVERED');
      assert.equal(row.initiated_by, 'xolani');
      assert.equal(row.reason, 'metadata fixed');
      assert.equal(row.new_record_id, newest.id);
      assert.equal(verifyGate2Pass(fx.storage, fx.contentVersionId).authorizing, true);
    });
  });

  test('2. issue NOT resolved: nothing appended, state unchanged, attempt logged as UNRESOLVED', async () => {
    await withGate2Fixture(async (fx) => {
      await inReview(fx);
      const before = records(fx).length;
      const out = recover(fx);
      assert.equal(out.outcome, RECOVERY_OUTCOME.UNRESOLVED);
      assert.equal(records(fx).length, before, 'no Gate 2 record appended');
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
      const [row] = ledger(fx);
      assert.equal(row.outcome, 'UNRESOLVED');
      assert.equal(row.new_record_id, null);
      assert.ok(JSON.parse(row.rule_results_json).some((r) => r.rule_id === 'GC-003' && r.result === 'REVIEW'));
    });
  });

  test('3. re-failure: a different rule now BLOCKs -> UNRESOLVED, still NEEDS_REVIEW, nothing appended', async () => {
    await withGate2Fixture(async (fx) => {
      await inReview(fx);
      fixIssue(fx);
      fs.writeFileSync(fx.mediaPath, Buffer.concat([MEDIA_BYTES, Buffer.from('-tampered')]));
      const before = records(fx).length;
      const out = recover(fx);
      assert.equal(out.outcome, RECOVERY_OUTCOME.UNRESOLVED);
      assert.equal(out.detail, 'OVERALL_BLOCK');
      assert.equal(records(fx).length, before);
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
    });
  });

  test('4. a manual status edit cannot leave NEEDS_REVIEW (database exit guard)', async () => {
    await withGate2Fixture(async (fx) => {
      await inReview(fx);
      for (const target of ['FINAL_COMPLIANCE', 'PRODUCED', 'PUBLISHED', 'BLOCKED']) {
        assert.throws(() => fx.storage.run('UPDATE content_versions SET state = ? WHERE id = ?', [target, fx.contentVersionId]), /recorded Gate 2 recovery/, target);
      }
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
    });
  });

  test('5. a forged ledger row (no matching PASS record) is rejected by the ledger itself', async () => {
    await withGate2Fixture(async (fx) => {
      await inReview(fx);
      const prior = new Gate2ComplianceRepository(fx.storage).getNewest(fx.contentVersionId);
      const insert = (outcome, newId) => fx.storage.run(
        `INSERT INTO gate2_review_recoveries (id, content_version_id, initiated_by, reason, outcome, prior_record_id, new_record_id, rule_results_json, created_at)
         VALUES (?, ?, 'mallory', 'trust me', ?, ?, ?, '[]', ?)`,
        [uuid(), fx.contentVersionId, outcome, prior.id, newId, nowISO()]
      );
      assert.throws(() => insert('RECOVERED', uuid()), /inconsistent/);
      assert.throws(() => insert('RECOVERED', prior.id), /inconsistent/, 'the REVIEW record itself is not a PASS');
      assert.throws(() => insert('RECOVERED', null), /inconsistent|constraint|CHECK/i);
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
      assert.throws(() => fx.storage.run('UPDATE content_versions SET state = ? WHERE id = ?', ['FINAL_COMPLIANCE', fx.contentVersionId]), /recorded Gate 2 recovery/);
    });
  });

  test('6. the ledger and the compliance records are append-only', async () => {
    await withGate2Fixture(async (fx) => {
      await inReview(fx);
      recover(fx); // UNRESOLVED row
      assert.throws(() => fx.storage.run(`UPDATE gate2_review_recoveries SET reason = 'x'`), /append-only/);
      assert.throws(() => fx.storage.run('DELETE FROM gate2_review_recoveries'), /append-only/);
      assert.throws(() => fx.storage.run(`UPDATE gate2_compliance_records SET decision = 'PASS'`), /append-only/);
    });
  });

  test('7. a recovery cannot be replayed once a newer REVIEW supersedes it', async () => {
    await withGate2Fixture(async (fx) => {
      await inReview(fx);
      fixIssue(fx);
      assert.equal(recover(fx).outcome, RECOVERY_OUTCOME.RECOVERED);
      // The item regresses: metadata blanks again, Gate 2 re-evaluates to REVIEW.
      fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['', fx.contentBriefId]);
      assert.equal(runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId }).outcome, 'REVIEW');
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
      // The earlier RECOVERED row no longer points at the newest record: manual exit is refused.
      assert.throws(() => fx.storage.run('UPDATE content_versions SET state = ? WHERE id = ?', ['FINAL_COMPLIANCE', fx.contentVersionId]), /recorded Gate 2 recovery/);
    });
  });

  test('8. requests that are incomplete or not recoverable change nothing', async () => {
    await withGate2Fixture(async (fx) => {
      assert.equal(recover(fx, { initiatedBy: '  ' }).outcome, RECOVERY_OUTCOME.INVALID_REQUEST);
      assert.equal(recover(fx, { reason: '' }).outcome, RECOVERY_OUTCOME.INVALID_REQUEST);
      assert.equal(recover(fx, { contentVersionId: uuid() }).outcome, RECOVERY_OUTCOME.CONTENT_VERSION_NOT_FOUND);
      assert.equal(recover(fx).outcome, RECOVERY_OUTCOME.NOT_IN_NEEDS_REVIEW); // PRODUCED
      assert.equal(ledger(fx).length, 0);
      assert.equal(records(fx).length, 0);
    });
  });

  test('9. NEEDS_REVIEW that did not come from a Gate 2 REVIEW (e.g. Quality Gate) is not recoverable here', async () => {
    await withGate2Fixture(async (fx) => {
      fx.storage.run('UPDATE content_versions SET state = ? WHERE id = ?', ['NEEDS_REVIEW', fx.contentVersionId]);
      const out = recover(fx);
      assert.equal(out.outcome, RECOVERY_OUTCOME.NOT_A_GATE2_REVIEW);
      assert.equal(out.reason, 'no_gate2_record');
      assert.equal(ledger(fx).length, 0);
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
    });
  });

  test('10. all-or-nothing: if the recovered PASS would not verify, record, ledger row and state all roll back', async () => {
    await withGate2Fixture(async (fx) => {
      await inReview(fx);
      fixIssue(fx);
      // Make verifyGate2Pass fail AFTER evaluation passed: add an extra short-form row is not enough, so
      // corrupt the one thing only verify checks: the media_artifacts row's checksum vs the PASS binding.
      // evaluateGate2 reads the same row, so instead break a check unique to verification: policy-version binding.
      const before = records(fx).length;
      const policyPath = (await import('../../src/config/index.js')).config.gate2PolicyPath;
      const original = fs.readFileSync(policyPath, 'utf8');
      try {
        // Valid pack for the evaluation read, changed version by the time verify reads it again:
        // simulate with a pack whose version flips between the two fresh reads.
        let reads = 0;
        const realReadFileSync = fs.readFileSync;
        fs.readFileSync = function patched(p, ...rest) {
          const text = realReadFileSync.call(fs, p, ...rest);
          if (String(p) === String(policyPath)) {
            reads += 1;
            if (reads >= 2) return String(text).replace('"1.1.0"', '"9.9.9"');
          }
          return text;
        };
        let out;
        try { out = recover(fx); } finally { fs.readFileSync = realReadFileSync; }
        assert.equal(out.outcome, RECOVERY_OUTCOME.UNRESOLVED);
        assert.match(out.detail, /^RECOVERED_PASS_NOT_AUTHORIZING/);
      } finally {
        fs.writeFileSync(policyPath, original);
      }
      assert.equal(records(fx).length, before, 'rolled back: no PASS record');
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
      const rows = ledger(fx);
      assert.equal(rows.length, 1);
      assert.equal(rows[0].outcome, 'UNRESOLVED', 'no RECOVERED row survived the rollback');
    });
  });
});

describe('NEEDS_REVIEW exit guard: origin-aware (Gate 2 locked, other origins not trapped)', () => {
  const setState = (fx, s) => fx.storage.run('UPDATE content_versions SET state = ? WHERE id = ?', [s, fx.contentVersionId]);

  test('11. Gate 1 / Quality Gate origin (no Gate 2 record): NEEDS_REVIEW is NOT trapped by migration 0035', async () => {
    await withGate2Fixture(async (fx) => {
      // Exactly the write src/quality-gate/pipeline.js performs for an aggregate REVIEW.
      setState(fx, 'QUALITY_GATE');
      setState(fx, 'NEEDS_REVIEW');
      assert.equal(records(fx).length, 0);
      setState(fx, 'BLOCKED');
      assert.equal(stateOf(fx), 'BLOCKED', 'exit allowed: unchanged pre-0035 behaviour');
      setState(fx, 'NEEDS_REVIEW');
      setState(fx, 'FINAL_COMPLIANCE');
      assert.equal(stateOf(fx), 'FINAL_COMPLIANCE');
      assert.equal(ledger(fx).length, 0);
    });
  });

  test('12. Gate 1 origin: recoverGate2Review refuses (not a Gate 2 review), changes nothing', async () => {
    await withGate2Fixture(async (fx) => {
      setState(fx, 'NEEDS_REVIEW');
      assert.equal(recover(fx).outcome, RECOVERY_OUTCOME.NOT_A_GATE2_REVIEW);
      assert.equal(records(fx).length, 0);
      assert.equal(ledger(fx).length, 0);
    });
  });

  test('13. Gate 2 origin from PRODUCED: every manual exit is refused', async () => {
    await withGate2Fixture(async (fx) => {
      assert.equal(stateOf(fx), 'PRODUCED');
      await inReview(fx);
      for (const target of ['FINAL_COMPLIANCE', 'PRODUCED', 'PUBLISHED', 'BLOCKED', 'FAILED', 'REJECTED', 'QUALITY_GATE']) {
        assert.throws(() => setState(fx, target), /recorded Gate 2 recovery/, target);
      }
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
    });
  });

  test('14. Gate 2 origin from FINAL_COMPLIANCE (PASS first, then re-evaluated to REVIEW): locked, then recoverable', async () => {
    await withGate2Fixture(async (fx) => {
      assert.equal(runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId }).outcome, 'PASS');
      assert.equal(stateOf(fx), 'FINAL_COMPLIANCE');
      fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['  ', fx.contentBriefId]);
      assert.equal(runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId }).outcome, 'REVIEW');
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
      assert.throws(() => setState(fx, 'FINAL_COMPLIANCE'), /recorded Gate 2 recovery/);
      fixIssue(fx);
      assert.equal(recover(fx).outcome, RECOVERY_OUTCOME.RECOVERED);
      assert.equal(stateOf(fx), 'FINAL_COMPLIANCE');
    });
  });

  test('15. a PASS record appended OUTSIDE recovery (no ledger row) does not unlock a Gate 2 review', async () => {
    await withGate2Fixture(async (fx) => {
      await inReview(fx);
      fixIssue(fx);
      const policy = loadGate2Policy();
      const ev = evaluateGate2(fx.storage, fx.contentVersionId);
      assert.equal(ev.overall, 'PASS');
      new Gate2ComplianceRepository(fx.storage).append({
        contentVersionId: fx.contentVersionId, decision: 'PASS', policyVersion: policy.version, ruleIds: policy.ruleIds,
        ruleResults: ev.ruleResults, binding: ev.binding, evidence: ev.evidence
      });
      assert.throws(() => setState(fx, 'FINAL_COMPLIANCE'), /recorded Gate 2 recovery/);
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
    });
  });

  test('16. after a recovery, a NEW Gate 2 REVIEW locks the item again; the old recovery cannot be reused', async () => {
    await withGate2Fixture(async (fx) => {
      await inReview(fx);
      fixIssue(fx);
      assert.equal(recover(fx).outcome, RECOVERY_OUTCOME.RECOVERED);
      fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['  ', fx.contentBriefId]);
      assert.equal(runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId }).outcome, 'REVIEW');
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
      assert.throws(() => setState(fx, 'FINAL_COMPLIANCE'), /recorded Gate 2 recovery/);
    });
  });

  test('17. a Gate 1 NEEDS_REVIEW on a content version that already has a RECOVERED Gate 2 history stays unlocked', async () => {
    await withGate2Fixture(async (fx) => {
      await inReview(fx);
      fixIssue(fx);
      assert.equal(recover(fx).outcome, RECOVERY_OUTCOME.RECOVERED);
      setState(fx, 'NEEDS_REVIEW'); // generic failure transition after a closed review
      setState(fx, 'FINAL_COMPLIANCE');
      assert.equal(stateOf(fx), 'FINAL_COMPLIANCE');
    });
  });
});
