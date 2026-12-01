import crypto from 'node:crypto';
import { FINAL_COMPLIANCE_STAGE, RESULT } from './constants.js';
import { loadGate2Policy, Gate2PolicyLoadError } from './policy.js';
import { evaluateGate2 } from './evaluator.js';
import { verifyGate2Pass } from './verify.js';
import { Gate2ComplianceRepository } from './repository.js';

/**
 * Gate 2 NEEDS_REVIEW recovery (ADR-0032 amendment A2).
 *
 * NEEDS_REVIEW used to be terminal. This is the ONLY way out, and it is
 * deliberately not a status edit: a recovery re-runs ALL FIVE Gate 2 rules
 * against current repository evidence and moves the item back to
 * FINAL_COMPLIANCE only when every rule passes AND the freshly appended PASS
 * independently verifies (verifyGate2Pass). Otherwise nothing is appended to
 * gate2_compliance_records, the state is untouched, and the attempt is
 * recorded in the append-only gate2_review_recoveries ledger.
 *
 * The database enforces the same rule (trigger
 * content_versions_needs_review_exit_guard): no code path, including a
 * manual UPDATE, can leave NEEDS_REVIEW without a RECOVERED ledger row whose
 * PASS is still the newest compliance record.
 *
 * No provider call, no LLM, no publication, no authorization consulted.
 * This module does not use ContentStateMachine.transition(): that machine
 * has no NEEDS_REVIEW exit by design, and the exit guard above is the
 * authority for this one transition.
 */

export const RECOVERY_OUTCOME = Object.freeze({
  RECOVERED: 'RECOVERED',
  UNRESOLVED: 'UNRESOLVED',
  INVALID_REQUEST: 'INVALID_REQUEST',
  CONTENT_VERSION_NOT_FOUND: 'CONTENT_VERSION_NOT_FOUND',
  NOT_IN_NEEDS_REVIEW: 'NOT_IN_NEEDS_REVIEW',
  NOT_A_GATE2_REVIEW: 'NOT_A_GATE2_REVIEW',
  POLICY_LOAD_FAILURE: 'POLICY_LOAD_FAILURE',
  CONCURRENT_STATE_CHANGE: 'CONCURRENT_STATE_CHANGE'
});

class RecoveryAbort extends Error {
  constructor(code, detail = null) {
    super(code);
    this.code = code;
    this.detail = detail;
  }
}

const nonBlank = (v) => typeof v === 'string' && v.trim().length > 0;

function logDecision(storage, { runId, subjectId, decision, reason, resultingState }) {
  const id = crypto.randomUUID();
  storage.run(
    `INSERT INTO decision_log
      (id, run_id, subject_type, subject_id, decision, reason, provider, config_snapshot, confidence, risk_level, resulting_state, created_at, stage)
     VALUES (?, ?, 'content_version', ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?)`,
    [id, runId, subjectId, decision, reason, resultingState, new Date().toISOString(), FINAL_COMPLIANCE_STAGE]
  );
  return id;
}

function appendLedger(storage, { contentVersionId, initiatedBy, reason, outcome, priorRecordId, newRecordId = null, ruleResults, detail = null }) {
  const id = crypto.randomUUID();
  storage.run(
    `INSERT INTO gate2_review_recoveries
      (id, content_version_id, initiated_by, reason, outcome, prior_record_id, new_record_id, rule_results_json, detail, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, contentVersionId, initiatedBy.trim(), reason.trim(), outcome, priorRecordId, newRecordId, JSON.stringify(ruleResults), detail, new Date().toISOString()]
  );
  return id;
}

/**
 * @param {object} args
 * @param {object} args.storage
 * @param {string} args.contentVersionId
 * @param {string} args.initiatedBy - who is recovering it (required, non-blank)
 * @param {string} args.reason - why (required, non-blank)
 * @param {string|null} [args.runId]
 */
export function recoverGate2Review({ storage, contentVersionId, initiatedBy, reason, runId = null }) {
  if (!nonBlank(contentVersionId) || !nonBlank(initiatedBy) || !nonBlank(reason)) {
    return { outcome: RECOVERY_OUTCOME.INVALID_REQUEST, reason: 'contentVersionId, initiatedBy and reason are all required' };
  }

  let policy;
  try {
    policy = loadGate2Policy();
  } catch (err) {
    if (!(err instanceof Gate2PolicyLoadError)) throw err;
    return { outcome: RECOVERY_OUTCOME.POLICY_LOAD_FAILURE, reason: err.code, message: err.message };
  }

  const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
  if (!cv) return { outcome: RECOVERY_OUTCOME.CONTENT_VERSION_NOT_FOUND };
  if (cv.state !== 'NEEDS_REVIEW') return { outcome: RECOVERY_OUTCOME.NOT_IN_NEEDS_REVIEW, reason: `state_${cv.state}` };

  const repo = new Gate2ComplianceRepository(storage);
  const prior = repo.getNewest(contentVersionId);
  if (!prior || prior.decision !== RESULT.REVIEW) {
    // NEEDS_REVIEW reached some other way (e.g. Quality Gate): not Gate 2's to recover.
    return { outcome: RECOVERY_OUTCOME.NOT_A_GATE2_REVIEW, reason: prior ? `newest_${prior.decision}` : 'no_gate2_record' };
  }

  // Re-run all five rules against current evidence (read-only).
  const evaluation = evaluateGate2(storage, contentVersionId);

  if (evaluation.overall !== RESULT.PASS) {
    return unresolved({ storage, contentVersionId, initiatedBy, reason, runId, priorRecordId: prior.id, ruleResults: evaluation.ruleResults, detail: `OVERALL_${evaluation.overall}` });
  }

  let persisted;
  try {
    persisted = storage.transaction(() => {
      const current = storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]);
      if (!current || current.state !== 'NEEDS_REVIEW') throw new RecoveryAbort('STATE_CHANGED', current?.state ?? null);
      const newest = repo.getNewest(contentVersionId);
      if (!newest || newest.id !== prior.id) throw new RecoveryAbort('RECORDS_CHANGED');

      const record = repo.append({
        contentVersionId, decision: RESULT.PASS, policyId: policy.policyId, policyVersion: policy.version, ruleIds: policy.ruleIds,
        ruleResults: evaluation.ruleResults, binding: evaluation.binding, evidence: evaluation.evidence
      });
      appendLedger(storage, {
        contentVersionId, initiatedBy, reason, outcome: RECOVERY_OUTCOME.RECOVERED,
        priorRecordId: prior.id, newRecordId: record.id, ruleResults: evaluation.ruleResults
      });
      storage.run('UPDATE content_versions SET state = ? WHERE id = ?', ['FINAL_COMPLIANCE', contentVersionId]); // exit guard enforces the preconditions

      // The recovered PASS must itself be currently authorizing, or the whole recovery rolls back.
      const verification = verifyGate2Pass(storage, contentVersionId);
      if (!verification.authorizing) throw new RecoveryAbort('RECOVERED_PASS_NOT_AUTHORIZING', verification.reason);

      logDecision(storage, {
        runId, subjectId: contentVersionId, decision: 'GATE2_RECOVERED',
        reason: `gate2_recovered_by_${initiatedBy.trim()}_record_${record.id}_policy_${policy.version}`, resultingState: 'FINAL_COMPLIANCE'
      });
      return { record };
    });
  } catch (err) {
    if (err instanceof Gate2PolicyLoadError) {
      return { outcome: RECOVERY_OUTCOME.POLICY_LOAD_FAILURE, reason: err.code, message: err.message };
    }
    if (!(err instanceof RecoveryAbort)) throw err;
    if (err.code === 'STATE_CHANGED' || err.code === 'RECORDS_CHANGED') {
      return { outcome: RECOVERY_OUTCOME.CONCURRENT_STATE_CHANGE, reason: err.code };
    }
    // Everything above rolled back (record, ledger row, state, decision).
    return unresolved({ storage, contentVersionId, initiatedBy, reason, runId, priorRecordId: prior.id, ruleResults: evaluation.ruleResults, detail: `${err.code}${err.detail ? `:${err.detail}` : ''}` });
  }

  return {
    outcome: RECOVERY_OUTCOME.RECOVERED, resultingState: 'FINAL_COMPLIANCE',
    ruleResults: evaluation.ruleResults, record: persisted.record
  };
}

function unresolved({ storage, contentVersionId, initiatedBy, reason, runId, priorRecordId, ruleResults, detail }) {
  // Nothing is appended to gate2_compliance_records and the state is untouched;
  // only the attempt itself is recorded.
  storage.transaction(() => {
    appendLedger(storage, {
      contentVersionId, initiatedBy, reason, outcome: RECOVERY_OUTCOME.UNRESOLVED,
      priorRecordId, ruleResults, detail
    });
    logDecision(storage, {
      runId, subjectId: contentVersionId, decision: 'GATE2_RECOVERY_UNRESOLVED',
      reason: `gate2_recovery_unresolved_by_${initiatedBy.trim()}_${detail}`, resultingState: 'NEEDS_REVIEW'
    });
  });
  return { outcome: RECOVERY_OUTCOME.UNRESOLVED, resultingState: 'NEEDS_REVIEW', detail, ruleResults };
}

export default recoverGate2Review;
