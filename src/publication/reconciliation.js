// Operator-driven publication reconciliation support.
//
// Uses the upload ledger adapted from gsanders300/Youtube-Bulk-Uploader
// (MIT; see src/publication/uploadLedger.js and THIRD_PARTY_NOTICES.md).
// Nothing in this module calls a provider, authorizes an action, publishes
// anything, retries an AMBIGUOUS attempt or changes content_versions.state.
// It reads durable evidence and, when an operator supplies EXPLICIT
// provider-confirmed evidence, first requires a fresh enforce-mode QC pass for
// the exact provider-specific artifact before it may set PUBLISHED. It records
// that evidence consistently in the ledger and the existing publications row.
import crypto from 'node:crypto';
import fs from 'node:fs';
import {
  PUBLICATION_STAGE, PUBLICATION_STATUS, OWNERSHIP_STATE, VISIBILITY_MISMATCH_FAILURE_REASON,
  DECISION_LOG_DECISION, publicationTargetForProvider
} from './constants.js';
import { resolveMediaForPublication } from './eligibility.js';
import { verifyPublicationVideoQc } from './videoQc.js';
import { sha256File } from '../media/artifactStore.js';
import { UploadReconciliationLedger, UPLOAD_LEDGER_STATUS, requestSignature } from './uploadLedger.js';

const SHA256_RE = /^[a-f0-9]{64}$/;
const RECONCILE_REASON = 'OPERATOR_RECONCILED_EXPLICIT_FAILURE';

// Ownership states that still assert a live/durable claim on the attempt.
// Reconciliation is operator evidence, never an ownership authority: it must
// not change a row while one of these states is set. RELEASED (and the legacy
// NULL state) mean the attempt is over and may be reconciled.
const UNRESOLVED_OWNERSHIP_STATES = new Set([
  OWNERSHIP_STATE.ACTIVE,
  OWNERSHIP_STATE.NORMAL_COMPLETION_PENDING,
  OWNERSHIP_STATE.STALE_UNRESOLVED
]);

function hasUnresolvedOwnership(row) {
  return UNRESOLVED_OWNERSHIP_STATES.has(row?.ownership_state);
}

/**
 * The exact bytes an attempt uploaded are recorded on the request itself
 * (mediaChecksum is the published snapshot digest), not on the mutable
 * media_artifacts row. Prefer it so ledger identity matches the uploaded bytes;
 * fall back to the artifact checksum for pre-snapshot legacy rows.
 */
function uploadedChecksumFromRequest(row) {
  if (typeof row?.request_json !== 'string' || row.request_json.length === 0) return null;
  try {
    const checksum = JSON.parse(row.request_json)?.mediaChecksum;
    return typeof checksum === 'string' && SHA256_RE.test(checksum) ? checksum : null;
  } catch {
    return null;
  }
}

function nonBlank(v) {
  return typeof v === 'string' && v.trim().length > 0;
}

function logDecision(storage, { publicationId, runId, decision, reason, now }) {
  storage.run(
    `INSERT INTO decision_log
      (id, run_id, subject_type, subject_id, decision, reason, provider, config_snapshot,
       confidence, risk_level, resulting_state, created_at, stage)
     VALUES (?, ?, 'publication', ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
    [crypto.randomUUID(), runId ?? null, publicationId, decision, reason, now, PUBLICATION_STAGE]
  );
}

/** Resolve the exact artifact bytes an attempt refers to, preferring the persisted checksum. */
function artifactIdentity(storage, mediaArtifactId) {
  const artifact = storage.get('SELECT * FROM media_artifacts WHERE id = ?', [mediaArtifactId]);
  if (!artifact) return { sha: null, reason: 'MEDIA_ARTIFACT_ROW_MISSING' };
  if (typeof artifact.artifact_checksum === 'string' && SHA256_RE.test(artifact.artifact_checksum)) {
    return { sha: artifact.artifact_checksum, reason: null };
  }
  if (artifact.artifact_path && fs.existsSync(artifact.artifact_path)) {
    return { sha: sha256File(artifact.artifact_path), reason: null };
  }
  return { sha: null, reason: 'ARTIFACT_UNAVAILABLE' };
}

/**
 * Read-only triage of ambiguous/interrupted/visibility-mismatch attempts.
 * `autoRetryAllowed` is always false: local state is never evidence that a
 * provider call succeeded or that a second call is safe.
 */
export function buildReconciliationReport({ storage, contentVersionId = null, provider = null } = {}) {
  const ledger = new UploadReconciliationLedger(storage);
  const where = [];
  const params = [];
  if (contentVersionId) { where.push('p.content_version_id = ?'); params.push(contentVersionId); }
  if (provider) { where.push('p.provider = ?'); params.push(provider); }
  where.push(`(p.status IN ('PENDING','AMBIGUOUS') OR p.failure_reason = '${VISIBILITY_MISMATCH_FAILURE_REASON}')`);
  const rows = storage.all(
    `SELECT p.* FROM publications p ${where.length ? `WHERE ${where.join(' AND ')}` : ''} ORDER BY p.created_at`,
    params
  );
  return rows.map((row) => {
    const identity = artifactIdentity(storage, row.media_artifact_id);
    const uploadedSha = uploadedChecksumFromRequest(row) ?? identity.sha;
    const signature = row.request_json ? requestSignature(JSON.parse(row.request_json)) : null;
    const ledgerRow = uploadedSha ? ledger.get({ contentSha256: uploadedSha, provider: row.provider }) : null;
    const session = uploadedSha && signature
      ? ledger.getResumableSession({ contentSha256: uploadedSha, provider: row.provider, signature })
      : null;
    return {
      publicationId: row.id,
      contentVersionId: row.content_version_id,
      provider: row.provider,
      status: row.status,
      failureReason: row.failure_reason ?? null,
      attemptCount: row.attempt_count,
      resultJson: row.result_json ?? null,
      providerStateJson: row.provider_state_json ?? null,
      artifactSha256: identity.sha,
      uploadedSha256: uploadedSha,
      artifactIdentityProblem: identity.reason,
      ownershipState: row.ownership_state ?? null,
      ownedAttemptProtected: hasUnresolvedOwnership(row),
      ledgerStatus: ledgerRow?.status ?? null,
      confirmedLedgerItemId: ledgerRow?.status === UPLOAD_LEDGER_STATUS.SUCCESS ? ledgerRow.provider_item_id : null,
      resumableSession: session,
      autoRetryAllowed: false,
      requiresOperatorEvidence: true
    };
  });
}

/**
 * Records explicit, operator-supplied provider evidence. This is the ONLY
 * way an AMBIGUOUS/PENDING row changes status outside the normal pipeline,
 * and it requires a non-blank operator, reason, evidence source and timestamp.
 * No provider call is made and no lifecycle state is transitioned here.
 */
export function recordOperatorReconciliation({
  storage,
  publicationId,
  operator,
  reason,
  confirmedStatus,
  evidence = {},
  runId = null,
  nowISO = () => new Date().toISOString(),
  videoQcOptions = {}
}) {
  if (!nonBlank(publicationId) || !nonBlank(operator) || !nonBlank(reason)) {
    return { outcome: 'INVALID_REQUEST', reason: 'publicationId, operator and reason are required' };
  }
  if (![UPLOAD_LEDGER_STATUS.SUCCESS, UPLOAD_LEDGER_STATUS.EXPLICIT_FAILURE, UPLOAD_LEDGER_STATUS.AMBIGUOUS].includes(confirmedStatus)) {
    return { outcome: 'INVALID_REQUEST', reason: 'unsupported confirmedStatus' };
  }
  if (!nonBlank(evidence.source) || !nonBlank(evidence.confirmedAt) || Number.isNaN(Date.parse(evidence.confirmedAt))) {
    return { outcome: 'INVALID_REQUEST', reason: 'evidence.source and a valid evidence.confirmedAt are required' };
  }
  if (confirmedStatus === UPLOAD_LEDGER_STATUS.SUCCESS && !nonBlank(evidence.providerItemId)) {
    return { outcome: 'INVALID_REQUEST', reason: 'SUCCESS evidence requires a provider-confirmed providerItemId' };
  }

  const row = storage.get('SELECT * FROM publications WHERE id = ?', [publicationId]);
  if (!row) return { outcome: 'PUBLICATION_NOT_FOUND' };
  if (row.status === PUBLICATION_STATUS.PUBLISHED) {
    return { outcome: 'ALREADY_RECONCILED', publication: row };
  }
  if (![PUBLICATION_STATUS.PENDING, PUBLICATION_STATUS.AMBIGUOUS, PUBLICATION_STATUS.FAILED].includes(row.status)) {
    return { outcome: 'INELIGIBLE_STATUS', reason: row.status };
  }
  if (row.status === PUBLICATION_STATUS.FAILED && row.failure_reason !== VISIBILITY_MISMATCH_FAILURE_REASON) {
    return { outcome: 'INELIGIBLE_STATUS', reason: 'ordinary FAILED rows are reconciled by the normal pipeline' };
  }

  // Operator evidence is not an ownership authority. A live/durable claim
  // (ACTIVE, NORMAL_COMPLETION_PENDING, STALE_UNRESOLVED) may only be resolved
  // by the owning execution path; an attestation must never release it. A
  // RELEASED row (normal terminal outcome) or a legacy NULL row is over and
  // remains reconcilable.
  if (hasUnresolvedOwnership(row)) {
    logDecision(storage, {
      publicationId, runId,
      decision: 'PUBLICATION_RECONCILE_REFUSED_OWNED_ATTEMPT',
      reason: `ownership_state_${String(row.ownership_state).toLowerCase()}_requires_owning_path`,
      now: nowISO()
    });
    return {
      outcome: 'OWNED_ATTEMPT_PROTECTED',
      reason: 'durable attempt ownership must be resolved by the owning execution path',
      publication: row
    };
  }

  const identity = artifactIdentity(storage, row.media_artifact_id);
  if (!identity.sha) return { outcome: 'ARTIFACT_UNAVAILABLE', reason: identity.reason };
  // Ledger identity is the bytes that were actually uploaded (the published
  // snapshot digest recorded on the request), falling back to the artifact
  // checksum only for pre-snapshot legacy rows.
  const ledgerSha = uploadedChecksumFromRequest(row) ?? identity.sha;

  // AUD-007: operator evidence is necessary but not sufficient for a
  // PUBLISHED transition. A fresh enforce-mode QC run against the exact
  // provider-specific artifact must also authorize. Non-SUCCESS evidence does
  // not set PUBLISHED, so it does not incur this requirement.
  if (confirmedStatus === UPLOAD_LEDGER_STATUS.SUCCESS) {
    const target = publicationTargetForProvider(row.provider);
    const contentVersion = storage.get('SELECT * FROM content_versions WHERE id = ?', [row.content_version_id]);
    const contentBrief = contentVersion
      ? storage.get('SELECT * FROM content_briefs WHERE id = ?', [contentVersion.content_brief_id])
      : null;
    const eligibility = contentBrief
      ? resolveMediaForPublication(storage, contentBrief.id, { target })
      : { eligible: false, reason: 'CONTENT_VERSION_NOT_FOUND' };
    const qc = verifyPublicationVideoQc({
      storage,
      contentVersionId: row.content_version_id,
      provider: row.provider,
      target,
      mediaArtifact: eligibility.eligible ? eligibility.mediaArtifact : null,
      mediaArtifactId: row.media_artifact_id,
      runId,
      subjectType: 'publication',
      subjectId: publicationId,
      nowISO,
      ...videoQcOptions
    });

    let boundaryHash = null;
    if (qc.authorizing && eligibility.eligible) {
      try { boundaryHash = sha256File(eligibility.mediaArtifact.artifact_path); } catch { /* refused below */ }
    }
    if (
      !qc.authorizing
      || !eligibility.eligible
      || !qc.artifact
      || qc.artifact.artifactPath !== eligibility.mediaArtifact.artifact_path
      || boundaryHash !== qc.analysedSha256
      || boundaryHash !== eligibility.mediaArtifact.artifact_checksum
    ) {
      const qcReason = qc.reason ?? 'BOUNDARY_HASH_MISMATCH';
      // The central verifier already logged its refusal. Only log here when
      // an otherwise-authorizing decision failed this independent boundary
      // rehash immediately before the ledger/status write.
      if (qc.authorizing || !eligibility.eligible) {
        logDecision(storage, {
          publicationId, runId,
          decision: DECISION_LOG_DECISION.VIDEO_QC_NOT_AUTHORIZING,
          reason: `publication_reconciliation_video_qc_non_authorizing_${qcReason}`,
          now: nowISO()
        });
      }
      return { outcome: 'VIDEO_QC_NOT_AUTHORIZING', reason: qcReason, publication: row };
    }
  }

  const signature = row.request_json ? requestSignature(JSON.parse(row.request_json)) : requestSignature({});
  const ledger = new UploadReconciliationLedger(storage, { now: nowISO });
  const before = ledger.get({ contentSha256: ledgerSha, provider: row.provider });
  if (before?.status === UPLOAD_LEDGER_STATUS.SUCCESS && confirmedStatus !== UPLOAD_LEDGER_STATUS.SUCCESS) {
    return { outcome: 'SUCCESS_IMMUTABLE', reason: 'ledger already records a confirmed success' };
  }
  const now = nowISO();
  const evidenceRecord = {
    confirmedStatus,
    evidence: {
      source: String(evidence.source).trim(),
      confirmedAt: evidence.confirmedAt,
      providerItemId: evidence.providerItemId ?? null,
      providerUrl: evidence.providerUrl ?? null,
      detail: evidence.detail ?? null
    },
    operator: operator.trim(),
    reason: reason.trim(),
    reconciledAt: now
  };

  // All checks are repeated against the row as it exists INSIDE the write
  // transaction, and every outcome UPDATE is guarded by the state_version read
  // in that same transaction. A concurrent writer therefore wins cleanly
  // instead of being overwritten by stale evidence. Better-sqlite3 commits on
  // a normal return, so the "raced" paths below return before any write and
  // the loss-of-CAS path throws to roll the ledger writes back.
  let raced = null;
  let publication;
  try {
    publication = storage.transaction(() => {
    const latest = storage.get('SELECT * FROM publications WHERE id = ?', [row.id]);
    if (!latest) { raced = 'PUBLICATION_NOT_FOUND'; return null; }
    if (latest.status === PUBLICATION_STATUS.PUBLISHED) { raced = 'ALREADY_RECONCILED'; return null; }
    if (hasUnresolvedOwnership(latest)) { raced = 'OWNED_ATTEMPT_PROTECTED'; return null; }
    if (![PUBLICATION_STATUS.PENDING, PUBLICATION_STATUS.AMBIGUOUS, PUBLICATION_STATUS.FAILED].includes(latest.status)) {
      raced = 'INELIGIBLE_STATUS'; return null;
    }
    if (latest.status === PUBLICATION_STATUS.FAILED && latest.failure_reason !== VISIBILITY_MISMATCH_FAILURE_REASON) {
      raced = 'INELIGIBLE_STATUS'; return null;
    }
    if (Number(latest.state_version) !== Number(row.state_version)) {
      raced = 'CONCURRENT_MODIFICATION'; return null;
    }

    const expectedVersion = latest.state_version;
    if (!before) {
      ledger.recordStarted({
        contentSha256: ledgerSha, provider: row.provider, signature,
        publicationId: row.id, runId
      });
    }
    ledger.recordResult({
      contentSha256: ledgerSha,
      provider: row.provider,
      status: confirmedStatus,
      providerItemId: evidence.providerItemId ?? null,
      providerUrl: evidence.providerUrl ?? null,
      error: confirmedStatus === UPLOAD_LEDGER_STATUS.SUCCESS ? null : String(evidence.detail ?? confirmedStatus)
    });

    const result = { ...(JSON.parse(latest.result_json || '{}')), operatorReconciliation: evidenceRecord };
    let update;
    if (confirmedStatus === UPLOAD_LEDGER_STATUS.SUCCESS) {
      update = storage.run(
        `UPDATE publications
            SET status = 'PUBLISHED', provider_item_id = ?, provider_url = ?, result_json = ?,
                failure_reason = NULL, state_version = state_version + 1, updated_at = ?
          WHERE id = ? AND status = ? AND state_version = ?`,
        [String(evidence.providerItemId).trim(), evidence.providerUrl ?? null, JSON.stringify(result),
          now, row.id, latest.status, expectedVersion]
      );
    } else if (confirmedStatus === UPLOAD_LEDGER_STATUS.EXPLICIT_FAILURE) {
      update = storage.run(
        `UPDATE publications SET status = 'FAILED', failure_reason = ?, result_json = ?,
                state_version = state_version + 1, updated_at = ?
          WHERE id = ? AND status = ? AND state_version = ?`,
        [RECONCILE_REASON, JSON.stringify(result), now, row.id, latest.status, expectedVersion]
      );
    } else {
      update = storage.run(
        `UPDATE publications SET status = 'AMBIGUOUS', result_json = ?,
                state_version = state_version + 1, updated_at = ?
          WHERE id = ? AND status = ? AND state_version = ?`,
        [JSON.stringify(result), now, row.id, latest.status, expectedVersion]
      );
    }
    if (update.changes !== 1) {
      const lost = new Error('publication_reconcile_cas_lost');
      lost.code = 'PUBLICATION_RECONCILE_CAS_LOST';
      throw lost;
    }
    logDecision(storage, {
      publicationId: row.id, runId, decision: 'PUBLICATION_RECONCILED',
      reason: `publication_${row.id}_${confirmedStatus.toLowerCase()}_by_${operator.trim()}_source_${String(evidence.source).trim()}`,
      now
    });
    return storage.get('SELECT * FROM publications WHERE id = ?', [row.id]);
    });
  } catch (err) {
    // The row changed between the pre-checks and the guarded UPDATE. The
    // transaction (including its ledger writes) is already rolled back.
    if (err.code === 'PUBLICATION_RECONCILE_CAS_LOST') {
      return {
        outcome: 'CONCURRENT_MODIFICATION',
        publication: storage.get('SELECT * FROM publications WHERE id = ?', [row.id])
      };
    }
    throw err;
  }

  if (raced) {
    if (raced === 'OWNED_ATTEMPT_PROTECTED') {
      return {
        outcome: 'OWNED_ATTEMPT_PROTECTED',
        reason: 'durable attempt ownership must be resolved by the owning execution path',
        publication: storage.get('SELECT * FROM publications WHERE id = ?', [row.id])
      };
    }
    return { outcome: raced, publication: null };
  }

  return { outcome: 'RECONCILED', publication, evidence: evidenceRecord };
}
