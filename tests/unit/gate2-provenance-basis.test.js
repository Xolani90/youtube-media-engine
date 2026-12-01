import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { evaluateGate2 } from '../../src/compliance/evaluator.js';
import { runFinalCompliance } from '../../src/compliance/pipeline.js';
import { verifyGate2Pass } from '../../src/compliance/verify.js';
import { loadGate2Policy } from '../../src/compliance/policy.js';
import { validateLinkBasis, buildLinkBasis, sha256Text, LINK_BASIS, BASIS_FAILURE } from '../../src/compliance/provenanceBasis.js';
import {
  withGate2Fixture, addDecisionLog, insertClaim, insertSource, linkClaimSource, uuid, nowISO
} from '../helpers/gate2-rule-fixture.js';

/**
 * ADR-0032 amendment A1: basis-aware GC-005 (policy 1.1.0). Real evaluator,
 * real migrated SQLite database; each test changes ONE fact of a passing
 * baseline. The expected hash is computed independently of production code.
 */

const QUOTE = 'API pricing begins at two dollars per million tokens.';
const CONTENT = `Intro. ${QUOTE} Outro.`;
const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
const gc5 = (ev) => ev.ruleResults.find((r) => r.rule_id === 'GC-005');
const evaluate = (fx) => evaluateGate2(fx.storage, fx.contentVersionId);

function newKeyClaim(fx, content = CONTENT) {
  const claimId = insertClaim(fx.storage, fx.researchProjectId);
  const sourceId = insertSource(fx.storage, fx.researchProjectId);
  fx.storage.run('UPDATE sources SET content = ? WHERE id = ?', [content, sourceId]);
  fx.storage.run('UPDATE content_briefs SET key_claims = ? WHERE id = ?', [JSON.stringify([claimId]), fx.contentBriefId]);
  return { claimId, sourceId };
}
const extracted = (fx, sourceId) => addDecisionLog(fx.storage, { subjectType: 'source', subjectId: sourceId, stage: 'CLAIM_EXTRACTION', decision: 'EXTRACTED' });
function verification(fx, { claimId, sourceId, decision = 'SUPPORTS', reason = 'quote_validated', quote = QUOTE, snapSource = sourceId, subjectId = claimId }) {
  const id = uuid();
  fx.storage.run(
    `INSERT INTO decision_log (id, run_id, subject_type, subject_id, decision, reason, config_snapshot, created_at, stage)
     VALUES (?, NULL, 'claim', ?, ?, ?, ?, ?, 'EVIDENCE_VERIFICATION')`,
    [id, subjectId, decision, reason, JSON.stringify({ sourceId: snapSource, quote, quoteAccepted: true }), nowISO()]
  );
  return id;
}
function basisLink(fx, { claimId, sourceId, role = 'corroborating', basis, decisionId, hash }) {
  fx.storage.run(
    `INSERT INTO claim_sources (id, claim_id, source_id, role, created_at, basis, basis_decision_id, source_content_sha256)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [uuid(), claimId, sourceId, role, nowISO(), basis, decisionId, hash ?? sha(fx.storage.get('SELECT content FROM sources WHERE id = ?', [sourceId]).content)]
  );
}
const expectReview = (ev, fragment) => {
  const r = gc5(ev);
  assert.equal(r.result, 'REVIEW');
  assert.ok(r.reason.includes(fragment), `reason "${r.reason}" should include "${fragment}"`);
};

describe('GC-005 basis-aware provenance', () => {
  test('1. EXTRACTION link with the unique EXTRACTED decision -> PASS and evidence names the link', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      const d = extracted(fx, sourceId);
      basisLink(fx, { claimId, sourceId, role: 'primary', basis: 'EXTRACTION', decisionId: d });
      const ev = evaluate(fx);
      assert.equal(gc5(ev).result, 'PASS');
      assert.deepEqual(ev.evidence.decision_log.claim_links, [
        { claim_id: claimId, source_id: sourceId, basis: 'EXTRACTION', basis_decision_id: d, source_content_sha256: sha(CONTENT) }
      ]);
    });
  });

  test('2. EXTRACTION link but no EXTRACTED decision -> REVIEW EXTRACTED_DECISION_ABSENT', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, role: 'primary', basis: 'EXTRACTION', decisionId: uuid() });
      expectReview(evaluate(fx), `LINK_BASIS_INVALID_${claimId}_${sourceId}_EXTRACTED_DECISION_ABSENT`);
    });
  });

  test('3. EXTRACTION link with two EXTRACTED decisions -> REVIEW EXTRACTED_DECISION_AMBIGUOUS', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      const d = extracted(fx, sourceId); extracted(fx, sourceId);
      basisLink(fx, { claimId, sourceId, role: 'primary', basis: 'EXTRACTION', decisionId: d });
      expectReview(evaluate(fx), 'EXTRACTED_DECISION_AMBIGUOUS');
    });
  });

  test('4. EXTRACTION link pointing at a different decision id -> REVIEW EXTRACTED_DECISION_MISMATCH', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      extracted(fx, sourceId);
      basisLink(fx, { claimId, sourceId, role: 'primary', basis: 'EXTRACTION', decisionId: uuid() });
      expectReview(evaluate(fx), 'EXTRACTED_DECISION_MISMATCH');
    });
  });

  test('5. EVIDENCE_VERIFICATION link with a valid SUPPORTS/quote_validated record and NO extraction row -> PASS (the audit case)', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, { claimId, sourceId }) });
      assert.equal(gc5(evaluate(fx)).result, 'PASS');
    });
  });

  test('6. verification decision that is not SUPPORTS -> REVIEW', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, { claimId, sourceId, decision: 'UNCERTAIN' }) });
      expectReview(evaluate(fx), BASIS_FAILURE.VERIFICATION_NOT_SUPPORTS_QUOTE_VALIDATED);
    });
  });

  test('7. verification reason other than quote_validated -> REVIEW', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, { claimId, sourceId, reason: 'no_direct_support' }) });
      expectReview(evaluate(fx), BASIS_FAILURE.VERIFICATION_NOT_SUPPORTS_QUOTE_VALIDATED);
    });
  });

  test('8. verification record for a DIFFERENT claim -> REVIEW VERIFICATION_DECISION_MISMATCH', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, { claimId, sourceId, subjectId: uuid() }) });
      expectReview(evaluate(fx), BASIS_FAILURE.VERIFICATION_DECISION_MISMATCH);
    });
  });

  test('9. verification record naming a DIFFERENT source -> REVIEW VERIFICATION_DECISION_MISMATCH', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, { claimId, sourceId, snapSource: uuid() }) });
      expectReview(evaluate(fx), BASIS_FAILURE.VERIFICATION_DECISION_MISMATCH);
    });
  });

  test('10. recorded quote not present in the stored source -> REVIEW QUOTE_NOT_IN_SOURCE', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx, 'A page that never says it.');
      basisLink(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, { claimId, sourceId }) });
      expectReview(evaluate(fx), BASIS_FAILURE.QUOTE_NOT_IN_SOURCE);
    });
  });

  test('11. quote match is whitespace-normalised only (re-wrapped source still matches)', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx, 'Intro.\n  API pricing begins   at two dollars\nper million tokens.  Outro.');
      basisLink(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, { claimId, sourceId }) });
      assert.equal(gc5(evaluate(fx)).result, 'PASS');
    });
  });

  test('12. source content changed after the link was written -> REVIEW SOURCE_CONTENT_CHANGED (both bases)', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, { claimId, sourceId }) });
      assert.equal(gc5(evaluate(fx)).result, 'PASS');
      fx.storage.run('UPDATE sources SET content = ? WHERE id = ?', [`${CONTENT} (edited)`, sourceId]);
      expectReview(evaluate(fx), BASIS_FAILURE.SOURCE_CONTENT_CHANGED);
    });
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, role: 'primary', basis: 'EXTRACTION', decisionId: extracted(fx, sourceId) });
      fx.storage.run('UPDATE sources SET content = ? WHERE id = ?', ['something else entirely', sourceId]);
      expectReview(evaluate(fx), BASIS_FAILURE.SOURCE_CONTENT_CHANGED);
    });
  });

  test('13. source content removed -> REVIEW SOURCE_CONTENT_MISSING', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, role: 'primary', basis: 'EXTRACTION', decisionId: extracted(fx, sourceId) });
      fx.storage.run('UPDATE sources SET content = NULL WHERE id = ?', [sourceId]);
      expectReview(evaluate(fx), BASIS_FAILURE.SOURCE_CONTENT_MISSING);
    });
  });

  test('14. EVIDENCE_VERIFICATION link with a non-corroborating role -> REVIEW VERIFICATION_ROLE_MISMATCH', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, role: 'primary', basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, { claimId, sourceId }) });
      expectReview(evaluate(fx), BASIS_FAILURE.VERIFICATION_ROLE_MISMATCH);
    });
  });

  test('15. a key claim whose only link is invalid has no valid evidence -> REVIEW KEY_CLAIM_NO_VALID_EVIDENCE', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, role: 'primary', basis: 'EXTRACTION', decisionId: uuid() });
      expectReview(evaluate(fx), `KEY_CLAIM_NO_VALID_EVIDENCE_${claimId}`);
    });
  });

  test('16. one valid link does not excuse an invalid sibling link on the same claim', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, { claimId, sourceId }) });
      const other = insertSource(fx.storage, fx.researchProjectId);
      fx.storage.run('UPDATE sources SET content = ? WHERE id = ?', ['unrelated', other]);
      basisLink(fx, { claimId, sourceId: other, role: 'primary', basis: 'EXTRACTION', decisionId: uuid() });
      const r = gc5(evaluate(fx));
      assert.equal(r.result, 'REVIEW');
      assert.ok(r.reason.includes(`LINK_BASIS_INVALID_${claimId}_${other}_EXTRACTED_DECISION_ABSENT`));
      assert.ok(!r.reason.includes('KEY_CLAIM_NO_VALID_EVIDENCE'), 'the claim does have one valid link');
    });
  });

  test('17. LEGACY NULL-basis link without an extraction row keeps the OLD reason string and OLD evidence shape', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      linkClaimSource(fx.storage, claimId, sourceId, 'corroborating');
      const ev = evaluate(fx);
      assert.equal(gc5(ev).result, 'REVIEW');
      assert.equal(gc5(ev).reason, `CLAIM_EXTRACTION_ROW_ABSENT_${sourceId}`);
      assert.deepEqual(Object.keys(ev.evidence.decision_log).sort(), ['brief_generation_id', 'claim_extractions', 'script_generation_id']);
    });
  });

  test('18. LEGACY NULL-basis link with an extraction row still PASSes with the OLD evidence shape (no claim_links key)', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      const d = extracted(fx, sourceId);
      linkClaimSource(fx.storage, claimId, sourceId, 'primary');
      const ev = evaluate(fx);
      assert.equal(gc5(ev).result, 'PASS');
      assert.deepEqual(ev.evidence.decision_log.claim_extractions, [{ source_id: sourceId, decision_log_id: d }]);
      assert.ok(!('claim_links' in ev.evidence.decision_log));
    });
  });

  test('19. database: basis columns are all-or-nothing and write-once', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      const ins = (basis, decisionId, hash) => fx.storage.run(
        `INSERT INTO claim_sources (id, claim_id, source_id, role, created_at, basis, basis_decision_id, source_content_sha256) VALUES (?, ?, ?, 'primary', ?, ?, ?, ?)`,
        [uuid(), claimId, sourceId, nowISO(), basis, decisionId, hash]
      );
      assert.throws(() => ins('EXTRACTION', null, sha('x')), /basis columns must be/);
      assert.throws(() => ins('EXTRACTION', uuid(), 'short'), /basis columns must be/);
      assert.throws(() => ins('MADE_UP', uuid(), sha('x')), /basis columns must be/);
      assert.throws(() => ins(null, uuid(), null), /basis columns must be/);
      // SQLite treats a NULL trigger WHEN expression as not true. A NULL
      // basis must therefore be rejected explicitly when either companion
      // field is populated; otherwise the all-or-nothing invariant is bypassed.
      assert.throws(() => ins(null, uuid(), sha('x')), /basis columns must be/);
      assert.throws(() => ins(null, null, sha('x')), /basis columns must be/);

      const id = uuid();
      fx.storage.run(`INSERT INTO claim_sources (id, claim_id, source_id, role, created_at) VALUES (?, ?, ?, 'primary', ?)`, [id, claimId, sourceId, nowISO()]);
      assert.throws(() => fx.storage.run(`UPDATE claim_sources SET basis = 'EXTRACTION' WHERE id = ?`, [id]), /write-once/, 'legacy NULL rows cannot be reclassified');
      fx.storage.run('DELETE FROM claim_sources WHERE id = ?', [id]);
      const id2 = uuid();
      fx.storage.run(
        `INSERT INTO claim_sources (id, claim_id, source_id, role, created_at, basis, basis_decision_id, source_content_sha256) VALUES (?, ?, ?, 'primary', ?, 'EXTRACTION', ?, ?)`,
        [id2, claimId, sourceId, nowISO(), uuid(), sha('x')]
      );
      assert.throws(() => fx.storage.run(`UPDATE claim_sources SET source_content_sha256 = ? WHERE id = ?`, [sha('y'), id2]), /write-once/);
      assert.throws(() => fx.storage.run(`UPDATE claim_sources SET basis = NULL, basis_decision_id = NULL, source_content_sha256 = NULL WHERE id = ?`, [id2]), /write-once/);
    });
  });

  test('20. buildLinkBasis never stamps what it cannot prove; sha256Text is plain SHA-256', async () => {
    await withGate2Fixture((fx) => {
      const { sourceId } = newKeyClaim(fx);
      assert.equal(sha256Text(CONTENT), sha(CONTENT));
      assert.equal(sha256Text(''), null);
      assert.deepEqual(buildLinkBasis(fx.storage, { basis: LINK_BASIS.EXTRACTION, decisionId: 'd1', sourceId }), { basis: 'EXTRACTION', basisDecisionId: 'd1', sourceContentSha256: sha(CONTENT) });
      assert.equal(buildLinkBasis(fx.storage, { basis: 'NOPE', decisionId: 'd1', sourceId }), null);
      assert.equal(buildLinkBasis(fx.storage, { basis: 'EXTRACTION', decisionId: '', sourceId }), null);
      fx.storage.run('UPDATE sources SET content = NULL WHERE id = ?', [sourceId]);
      assert.equal(buildLinkBasis(fx.storage, { basis: 'EXTRACTION', decisionId: 'd1', sourceId }), null);
    });
  });
});

describe('policy 1.1.0 and the publication boundary share the validator', () => {
  test('21. the pack is 1.1.0, and a PASS bound to 1.0.0 is non-authorizing', async () => {
    assert.equal(loadGate2Policy().version, '1.1.0');
    await withGate2Fixture((fx) => {
      fx.storage.run('UPDATE content_versions SET state = ? WHERE id = ?', ['PRODUCED', fx.contentVersionId]);
      const out = runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId });
      assert.equal(out.outcome, 'PASS');
      assert.equal(verifyGate2Pass(fx.storage, fx.contentVersionId).authorizing, true);
      // A record bound to the OLD policy version (as every pre-1.1.0 PASS is) must not authorize.
      fx.storage.run('DROP TRIGGER gate2_compliance_records_no_update');
      fx.storage.run(`UPDATE gate2_compliance_records SET policy_version = '1.0.0' WHERE content_version_id = ?`, [fx.contentVersionId]);
      const v = verifyGate2Pass(fx.storage, fx.contentVersionId);
      assert.equal(v.authorizing, false);
      assert.equal(v.reason, 'POLICY_VERSION_MISMATCH');
    });
  });

  test('22. verifyGate2Pass re-validates basis links: editing the source after a PASS makes the PASS non-authorizing', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = newKeyClaim(fx);
      basisLink(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, { claimId, sourceId }) });
      const out = runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId });
      assert.equal(out.outcome, 'PASS');
      assert.equal(verifyGate2Pass(fx.storage, fx.contentVersionId).authorizing, true);
      fx.storage.run('UPDATE sources SET content = ? WHERE id = ?', ['Rewritten page without the quote.', sourceId]);
      const v = verifyGate2Pass(fx.storage, fx.contentVersionId);
      assert.equal(v.authorizing, false);
      assert.equal(v.reason, 'EVIDENCE_REFERENCES_INVALID');
      assert.equal(v.detail, 'provenance_not_resolved');
    });
  });

  test('23. validateLinkBasis rejects an unknown basis value and a missing source', async () => {
    await withGate2Fixture((fx) => {
      const { claimId } = newKeyClaim(fx);
      assert.equal(validateLinkBasis(fx.storage, { claim_id: claimId, source_id: uuid(), basis: 'EXTRACTION', basis_decision_id: 'x', source_content_sha256: sha('x') }).code, BASIS_FAILURE.SOURCE_MISSING);
      assert.equal(validateLinkBasis(fx.storage, { claim_id: claimId, source_id: uuid(), basis: 'WHATEVER', basis_decision_id: 'x', source_content_sha256: sha('x') }).code, BASIS_FAILURE.UNKNOWN_BASIS);
    });
  });
});
