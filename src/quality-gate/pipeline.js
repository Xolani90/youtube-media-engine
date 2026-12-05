import crypto from 'node:crypto';
import {
  QUALITY_GATE_STAGE,
  CHECK_RESULT,
  RESULT_RANK,
  CHECK_NAME,
  TARGET_STATE,
  DECISION_LOG_DECISION
} from './constants.js';
import { resolveCurrentScript } from './eligibility.js';
import { checkFactCheck, checkOriginalityEvidence, checkAssetRights } from './checks.js';
import { canTransition, transition, InvalidTransitionError } from '../state/ContentStateMachine.js';
import { isQuarantined, recordFailedAttemptIfRetryable, retryFields, RETRY_STAGE } from '../state/StageRetryPolicy.js';

/**
 * Records a decision_log entry. Same shape/discipline as Fact-Check's,
 * Originality's, Script's, and Brief's local logDecision helpers (stage
 * is a first-class column, never encoded into decision/reason) — a
 * small, deliberately duplicated helper per the repository's existing
 * per-module convention, not a shared import.
 */
function logDecision(storage, { runId = null, stage, subjectType, subjectId, decision, reason, resultingState = null }, nowISO = () => new Date().toISOString()) {
  const id = crypto.randomUUID();
  storage.run(
    `INSERT INTO decision_log
      (id, run_id, subject_type, subject_id, decision, reason, provider, config_snapshot, confidence, risk_level, resulting_state, created_at, stage)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?)`,
    [id, runId, subjectType, subjectId, decision, reason, resultingState, nowISO(), stage]
  );
  return id;
}

/**
 * Records the required decision_log entry for a Quality Gate structural
 * failure (no current Script / content_brief resolvable — this IS the
 * structural-completeness check's BLOCK condition) and returns the
 * structured failure the caller receives. No lifecycle transition is
 * attempted — mirrors Fact-Check's and Originality's structuralFailure.
 */
function structuralFailure(storage, { runId, subjectType, subjectId, reason, contentBriefId, evidence }, nowISO) {
  // A4: STRUCTURAL_FAILURE is a named A4 outcome CLASS, not an automatically
  // retryable one. It is DETERMINISTIC by default (approved policy): every
  // current path reports persisted-data state that a re-run cannot change, so
  // it is logged and returned as before but consumes NO (QUALITY_GATE,
  // content_version_id) budget. A path may only become retryable by passing
  // `evidence: { nature: 'TRANSIENT', basis }` established by the stage
  // itself (none does today; formal classification is Slice 3). With no
  // content_version there is no identity for an attempt, none is fabricated.
  const contentVersion = storage.get('SELECT id FROM content_versions WHERE content_brief_id = ?', [contentBriefId]);
  return storage.transaction(() => {
    logDecision(storage, {
      runId,
      stage: QUALITY_GATE_STAGE,
      subjectType,
      subjectId,
      decision: DECISION_LOG_DECISION.STRUCTURAL_FAILURE,
      reason
    }, nowISO);
    const result = { outcome: 'STRUCTURAL_FAILURE', reason, checks: null, aggregate: null, transitioned: false };
    if (!contentVersion) return result;
    const retry = recordFailedAttemptIfRetryable(storage, {
      outcome: 'STRUCTURAL_FAILURE', evidence,
      subjectId: contentVersion.id, stage: RETRY_STAGE.QUALITY_GATE, reason: `STRUCTURAL_FAILURE_${reason}`, runId, nowISO
    });
    return { ...result, ...retryFields(retry) };
  });
}

/** Deterministic worst-case selector across independent check results. Never a score, weight, or average. */
function aggregate(results) {
  let worst = CHECK_RESULT.PASS;
  for (const r of results) {
    if (RESULT_RANK[r.result] > RESULT_RANK[worst]) worst = r.result;
  }
  return worst;
}

/**
 * Runs Gate 1 (Quality Gate / Production Readiness) for the current
 * Script of a content item (ADR-0006 D-G8, Owner Gate-1 decision).
 *
 * This function may be invoked directly by any caller (mirrors
 * runFactCheck's / runOriginalityCheck's "manual trigger surface, any
 * driver may invoke it" shape), and is also invoked automatically by
 * src/autonomous/runner.js's buildStages() as part of the Owner-authorized
 * runner stage order (ADR-0010) — the same shape as every other stage in
 * that order.
 *
 * @param {object} deps
 * @param {import('../storage/StorageDriver.js').StorageDriver} deps.storage
 * @param {string} deps.contentBriefId
 * @param {string} [deps.runId]
 */
export function runQualityGate({ storage, contentBriefId, runId = null }) {
  const nowISO = () => new Date().toISOString();

  // A4 bounded-retry governance: a quarantined content version is refused on
  // direct invocation too. Owner-only reactivation is the sole way out.
  const guardCv = storage.get('SELECT id FROM content_versions WHERE content_brief_id = ?', [contentBriefId]);
  if (guardCv && isQuarantined(storage, guardCv.id, RETRY_STAGE.QUALITY_GATE)) {
    logDecision(storage, {
      runId, stage: QUALITY_GATE_STAGE, subjectType: 'content_version', subjectId: guardCv.id,
      decision: 'QUARANTINE_REFUSED', reason: 'quality_gate_quarantined_owner_reactivation_required'
    }, nowISO);
    return { outcome: 'QUARANTINED', reason: 'QUALITY_GATE_QUARANTINED', checks: null, aggregate: null, transitioned: false };
  }

  // Structural-completeness check (content_version -> script ->
  // content_brief all resolve). Failing here IS the BLOCK condition for
  // that check — no partial gate evaluation is attempted.
  const eligibility = resolveCurrentScript(storage, contentBriefId);
  if (!eligibility.eligible) {
    return structuralFailure(storage, {
      runId, subjectType: 'content_brief', subjectId: contentBriefId, reason: eligibility.reason, contentBriefId
    }, nowISO);
  }
  const { script, contentVersion } = eligibility;

  // The remaining three checks are pure reads, computed outside the
  // transaction (mirrors Originality's jaccard computation) since none
  // of them performs a write.
  const factCheckResult = checkFactCheck(storage, script.id);
  const originalityResult = checkOriginalityEvidence(storage, script.id);
  const assetRightsResult = checkAssetRights(storage, contentVersion.id);
  const structuralResult = { name: CHECK_NAME.STRUCTURAL, result: CHECK_RESULT.PASS, reason: 'structural_references_resolved' };

  const checks = {
    factCheck: factCheckResult,
    originality: originalityResult,
    assetRights: assetRightsResult,
    structural: structuralResult
  };
  const aggregateResult = aggregate([factCheckResult, originalityResult, assetRightsResult, structuralResult]);
  const targetState = TARGET_STATE[aggregateResult];

  const outcome = storage.transaction(() => {
    // Re-read content_versions inside the transaction: it must still be
    // pointed at this exact script (mirrors Fact-Check's/Originality's
    // staleness guard).
    const cv = storage.get('SELECT * FROM content_versions WHERE content_brief_id = ?', [contentBriefId]);
    if (!cv || cv.script_id !== script.id) {
      throw new Error(`content_versions no longer points at script ${script.id} for content_brief ${contentBriefId}; refusing to persist Quality Gate result.`);
    }

    // Gate 1 evaluates a version only from its defined entry state. A stale or
    // already-resolved version is a normal non-transition, not an evaluation:
    // do not emit Quality-Gate decision records that would imply otherwise.
    if (cv.state !== 'ORIGINALITY_CHECK') {
      return { transitioned: false, reason: 'wrong_initial_state' };
    }

    if (!canTransition(cv.state, 'QUALITY_GATE')) {
      throw new InvalidTransitionError(`${cv.state} -> QUALITY_GATE is not a valid transition`);
    }
    let newState = transition(cv.state, 'QUALITY_GATE');
    const firstUpdate = storage.run(
      `UPDATE content_versions
       SET state = ?
       WHERE id = ? AND script_id = ? AND state = 'ORIGINALITY_CHECK'`,
      [newState, cv.id, script.id]
    );
    if (firstUpdate.changes !== 1) {
      throw new Error(`Quality Gate entry transition affected ${firstUpdate.changes} rows; expected exactly 1.`);
    }
    logDecision(storage, {
      runId, stage: QUALITY_GATE_STAGE, subjectType: 'content_version', subjectId: cv.id,
      decision: DECISION_LOG_DECISION.QUALITY_GATE_ENTERED, reason: 'quality_gate_entered', resultingState: newState
    }, nowISO);

    if (!canTransition(newState, targetState)) {
      throw new InvalidTransitionError(`${newState} -> ${targetState} is not a valid transition`);
    }
    newState = transition(newState, targetState);
    const secondUpdate = storage.run(
      `UPDATE content_versions
       SET state = ?
       WHERE id = ? AND script_id = ? AND state = 'QUALITY_GATE'`,
      [newState, cv.id, script.id]
    );
    if (secondUpdate.changes !== 1) {
      throw new Error(`Quality Gate exit transition affected ${secondUpdate.changes} rows; expected exactly 1.`);
    }

    // Per-check decision_log entries — sufficient to reconstruct exactly
    // why the content became PRODUCTION_READY / NEEDS_REVIEW / BLOCKED,
    // without a new audit table or logging architecture.
    for (const check of [factCheckResult, originalityResult, assetRightsResult, structuralResult]) {
      logDecision(storage, {
        runId, stage: QUALITY_GATE_STAGE, subjectType: 'script', subjectId: script.id,
        decision: `${check.name}_${check.result}`, reason: check.reason
      }, nowISO);
    }
    logDecision(storage, {
      runId, stage: QUALITY_GATE_STAGE, subjectType: 'content_version', subjectId: cv.id,
      decision: aggregateResult, reason: `quality_gate_evaluated_aggregate_${aggregateResult}`,
      resultingState: targetState
    }, nowISO);

    return { transitioned: true };
  });

  return {
    outcome: aggregateResult,
    checks,
    aggregate: aggregateResult,
    targetState,
    transitioned: outcome.transitioned,
    ...(outcome.reason ? { reason: outcome.reason } : {})
  };
}
