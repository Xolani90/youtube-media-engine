import crypto from 'node:crypto';
import { FINAL_COMPLIANCE_STAGE, RESULT } from './constants.js';
import { Gate2ComplianceRepository } from './repository.js';
import { transition } from '../state/ContentStateMachine.js';

/**
 * Gate 2 NEEDS_REVIEW disposition (ADR-0032 amendment A3): the explicit,
 * auditable alternative to recovery. A reviewer REJECTS or BLOCKS an open
 * Gate 2 review; the item moves NEEDS_REVIEW -> REJECTED / BLOCKED and is
 * terminal from then on.
 *
 * Who and why are recorded in the append-only gate2_review_dispositions
 * ledger and in decision_log. The database (migration 0036) enforces the
 * rest: the row must answer the item's newest Gate 2 REVIEW, there is at most
 * one per item, a disposed item can never reach FINAL_COMPLIANCE, and
 * verifyGate2Pass() never authorizes it.
 *
 * Nothing is appended to gate2_compliance_records. No provider call, no
 * publication, no authorization consulted.
 */

export const DISPOSITION = Object.freeze({ REJECTED: 'REJECTED', BLOCKED: 'BLOCKED' });

export const DISPOSITION_OUTCOME = Object.freeze({
  DISPOSED: 'DISPOSED',
  INVALID_REQUEST: 'INVALID_REQUEST',
  CONTENT_VERSION_NOT_FOUND: 'CONTENT_VERSION_NOT_FOUND',
  NOT_IN_NEEDS_REVIEW: 'NOT_IN_NEEDS_REVIEW',
  NOT_A_GATE2_REVIEW: 'NOT_A_GATE2_REVIEW',
  ALREADY_DISPOSED: 'ALREADY_DISPOSED',
  CONCURRENT_STATE_CHANGE: 'CONCURRENT_STATE_CHANGE'
});

const nonBlank = (v) => typeof v === 'string' && v.trim().length > 0;

/**
 * @param {object} args
 * @param {object} args.storage
 * @param {string} args.contentVersionId
 * @param {'REJECTED'|'BLOCKED'} args.disposition
 * @param {string} args.initiatedBy - required, non-blank
 * @param {string} args.reason - required, non-blank
 * @param {string|null} [args.runId]
 */
export function disposeGate2Review({ storage, contentVersionId, disposition, initiatedBy, reason, runId = null }) {
  if (!nonBlank(contentVersionId) || !nonBlank(initiatedBy) || !nonBlank(reason) || !Object.values(DISPOSITION).includes(disposition)) {
    return { outcome: DISPOSITION_OUTCOME.INVALID_REQUEST, reason: 'contentVersionId, disposition (REJECTED|BLOCKED), initiatedBy and reason are all required' };
  }

  return storage.transaction(() => {
    const cv = storage.get('SELECT id, state FROM content_versions WHERE id = ?', [contentVersionId]);
    if (!cv) return { outcome: DISPOSITION_OUTCOME.CONTENT_VERSION_NOT_FOUND };
    if (storage.get('SELECT 1 AS x FROM gate2_review_dispositions WHERE content_version_id = ?', [contentVersionId])) {
      return { outcome: DISPOSITION_OUTCOME.ALREADY_DISPOSED };
    }
    if (cv.state !== 'NEEDS_REVIEW') return { outcome: DISPOSITION_OUTCOME.NOT_IN_NEEDS_REVIEW, reason: `state_${cv.state}` };
    const prior = new Gate2ComplianceRepository(storage).getNewest(contentVersionId);
    if (!prior || prior.decision !== RESULT.REVIEW) {
      // NEEDS_REVIEW from the Quality Gate (or anything else) is not Gate 2's to dispose of.
      return { outcome: DISPOSITION_OUTCOME.NOT_A_GATE2_REVIEW, reason: prior ? `newest_${prior.decision}` : 'no_gate2_record' };
    }

    const id = crypto.randomUUID();
    const now = new Date().toISOString();
    storage.run(
      `INSERT INTO gate2_review_dispositions (id, content_version_id, target_state, prior_record_id, initiated_by, reason, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      [id, contentVersionId, disposition, prior.id, initiatedBy.trim(), reason.trim(), now]
    );
    const resultingState = transition('NEEDS_REVIEW', disposition);
    storage.run('UPDATE content_versions SET state = ? WHERE id = ?', [resultingState, contentVersionId]); // exit guard checks the ledger row
    storage.run(
      `INSERT INTO decision_log
        (id, run_id, subject_type, subject_id, decision, reason, provider, config_snapshot, confidence, risk_level, resulting_state, created_at, stage)
       VALUES (?, ?, 'content_version', ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?)`,
      [crypto.randomUUID(), runId, contentVersionId, `GATE2_REVIEW_${disposition}`,
        `gate2_review_${disposition.toLowerCase()}_by_${initiatedBy.trim()}_record_${prior.id}`, resultingState, now, FINAL_COMPLIANCE_STAGE]
    );
    return { outcome: DISPOSITION_OUTCOME.DISPOSED, resultingState, dispositionId: id, priorRecordId: prior.id };
  });
}

export default disposeGate2Review;
