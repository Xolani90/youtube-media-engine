// AUD-007: central publication-time QC verifier.
//
// This module deliberately does NOT trust a historical video-qc.json /
// video-qc-short.json report. Every protected operation gets a fresh
// enforce-mode QC run against the exact artifact path that will be handed to
// the provider, and the QC identity is re-hashed against the database artifact
// checksum before D-C2 authorization is even requested.
//
// The verifier is synchronous because the existing media QC gate uses
// spawnSync and because operator reconciliation is synchronous. It makes no
// provider call, no lifecycle transition and no publication row write.
import crypto from 'node:crypto';
import path from 'node:path';
import { sha256File } from '../media/artifactStore.js';
import { VIDEO_QC_SCHEMA } from '../media/videoQc.js';
import { runVideoQcGate, VIDEO_QC_PROFILE_FOR_STAGE } from '../media/videoQcGate.js';
import { DECISION_LOG_DECISION, PUBLICATION_STAGE, publicationTargetForProvider } from './constants.js';

const SHA256_RE = /^[a-f0-9]{64}$/;

export const PUBLICATION_QC_REFUSAL = Object.freeze({
  MISSING_ARTIFACT: 'VIDEO_QC_MISSING_ARTIFACT',
  WRONG_ARTIFACT: 'VIDEO_QC_WRONG_ARTIFACT',
  WRONG_ARTIFACT_PATH: 'VIDEO_QC_WRONG_ARTIFACT_PATH',
  INVALID_CHECKSUM: 'VIDEO_QC_INVALID_CHECKSUM',
  CHECKSUM_MISMATCH: 'VIDEO_QC_CHECKSUM_MISMATCH',
  DISABLED: 'VIDEO_QC_DISABLED',
  PROCESS_FAILURE: 'VIDEO_QC_PROCESS_FAILURE',
  TIMEOUT: 'VIDEO_QC_TIMEOUT',
  MISSING_RESULT: 'VIDEO_QC_MISSING_RESULT',
  MALFORMED_REPORT: 'VIDEO_QC_MALFORMED_REPORT',
  ERROR_VERDICT: 'VIDEO_QC_ERROR_VERDICT',
  FAILED: 'VIDEO_QC_FAILED',
  INCOMPLETE: 'VIDEO_QC_INCOMPLETE',
  ANALYSED_DIGEST_MISMATCH: 'VIDEO_QC_ANALYSED_DIGEST_MISMATCH',
  CHANGED_DURING_QC: 'VIDEO_QC_CHANGED_DURING_QC',
  CHANGED_AFTER_QC: 'VIDEO_QC_CHANGED_AFTER_QC',
  WRONG_PROFILE: 'VIDEO_QC_WRONG_PROFILE'
});

function logDecision(storage, { runId, subjectType, subjectId, decision, reason, provider, nowISO }) {
  storage.run(
    `INSERT INTO decision_log
      (id, run_id, subject_type, subject_id, decision, reason, provider, config_snapshot,
       confidence, risk_level, resulting_state, created_at, stage)
     VALUES (?, ?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?)`,
    [
      crypto.randomUUID(), runId ?? null, subjectType, subjectId, decision,
      String(reason).slice(0, 500), provider ?? null, nowISO(), PUBLICATION_STAGE
    ]
  );
}

function resolveQcArtifact(storage, { contentVersionId, target, mediaArtifact, mediaArtifactId }) {
  const longForm = storage.get(
    'SELECT * FROM media_artifacts WHERE content_version_id = ?',
    [contentVersionId]
  );
  if (!longForm) return { refusal: PUBLICATION_QC_REFUSAL.MISSING_ARTIFACT };
  if (
    (mediaArtifactId && mediaArtifactId !== longForm.id)
    || (mediaArtifact?.id && mediaArtifact.id !== longForm.id)
  ) {
    return { refusal: PUBLICATION_QC_REFUSAL.WRONG_ARTIFACT };
  }

  if (target === 'SHORT_FORM') {
    const shortForm = storage.get(
      'SELECT * FROM short_form_media_artifacts WHERE content_version_id = ?',
      [contentVersionId]
    );
    if (!shortForm) return { refusal: PUBLICATION_QC_REFUSAL.MISSING_ARTIFACT };
    if (
      shortForm.media_artifact_id !== longForm.id
      || (
        mediaArtifact?.short_form_media_artifact_id
        && mediaArtifact.short_form_media_artifact_id !== shortForm.id
      )
    ) {
      return { refusal: PUBLICATION_QC_REFUSAL.WRONG_ARTIFACT };
    }
    return {
      artifact: {
        id: shortForm.id,
        contentVersionId,
        artifactPath: shortForm.artifact_path,
        artifactChecksum: shortForm.artifact_checksum,
        kind: 'short_form'
      }
    };
  }

  return {
    artifact: {
      id: longForm.id,
      contentVersionId,
      artifactPath: longForm.artifact_path,
      artifactChecksum: longForm.artifact_checksum,
      kind: 'long_form'
    }
  };
}

function refusalResult(reason, detail = null) {
  return { authorizing: false, reason, ...(detail ? { detail: String(detail).slice(0, 500) } : {}) };
}

const MECHANICAL_FAILURE_REASONS = new Set([
  PUBLICATION_QC_REFUSAL.PROCESS_FAILURE,
  PUBLICATION_QC_REFUSAL.TIMEOUT,
  PUBLICATION_QC_REFUSAL.MISSING_RESULT,
  PUBLICATION_QC_REFUSAL.MALFORMED_REPORT
]);

function classifyGateFailure(gate) {
  const result = gate?.result;
  const blocking = Array.isArray(result?.blocking) ? result.blocking : [];
  const first = String(blocking[0] ?? result?.error ?? '');
  if (/timeout/i.test(first)) return PUBLICATION_QC_REFUSAL.TIMEOUT;
  if (/spawn|crash/i.test(first)) return PUBLICATION_QC_REFUSAL.PROCESS_FAILURE;
  if (/report_missing/i.test(first)) return PUBLICATION_QC_REFUSAL.MISSING_RESULT;
  if (/malformed|unparseable/i.test(first)) return PUBLICATION_QC_REFUSAL.MALFORMED_REPORT;
  if (result?.verdict === 'ERROR') return PUBLICATION_QC_REFUSAL.ERROR_VERDICT;
  if (!gate || !result) return PUBLICATION_QC_REFUSAL.MISSING_RESULT;
  if (result.passed !== true) return PUBLICATION_QC_REFUSAL.FAILED;
  return PUBLICATION_QC_REFUSAL.INCOMPLETE;
}

/**
 * Runs a fresh, enforce-mode QC check for the exact artifact this publication
 * target will upload. Returns the resolved artifact identity on success and a
 * deterministic refusal reason on every failure mode. Never throws.
 */
export function verifyPublicationVideoQc({
  storage,
  contentVersionId,
  provider = null,
  target = publicationTargetForProvider(provider),
  mediaArtifact = null,
  mediaArtifactId = null,
  runId = null,
  subjectType = 'content_version',
  subjectId = contentVersionId,
  nowISO = () => new Date().toISOString(),
  runQc = runVideoQcGate,
  qcOptions = {}
}) {
  const stage = target === 'SHORT_FORM' ? 'short_form' : 'long_form';
  const profile = VIDEO_QC_PROFILE_FOR_STAGE[stage];
  let result = target !== 'LONGFORM' && target !== 'SHORT_FORM'
    ? refusalResult(PUBLICATION_QC_REFUSAL.WRONG_PROFILE, target)
    : !profile
      ? refusalResult(PUBLICATION_QC_REFUSAL.WRONG_PROFILE)
      : null;

  if (!result) try {
    const resolved = resolveQcArtifact(storage, { contentVersionId, target, mediaArtifact, mediaArtifactId });
    if (resolved.refusal) {
      result = refusalResult(resolved.refusal);
    } else {
      const artifact = resolved.artifact;
      if (typeof artifact.artifactPath !== 'string' || !artifact.artifactPath) {
        result = refusalResult(PUBLICATION_QC_REFUSAL.WRONG_ARTIFACT_PATH);
      } else if (typeof artifact.artifactChecksum !== 'string' || !SHA256_RE.test(artifact.artifactChecksum)) {
        result = refusalResult(PUBLICATION_QC_REFUSAL.INVALID_CHECKSUM);
      } else if (mediaArtifact && mediaArtifact.artifact_path !== artifact.artifactPath) {
        result = refusalResult(PUBLICATION_QC_REFUSAL.WRONG_ARTIFACT_PATH);
      } else if (mediaArtifact && mediaArtifact.artifact_checksum !== artifact.artifactChecksum) {
        result = refusalResult(PUBLICATION_QC_REFUSAL.CHECKSUM_MISMATCH);
      } else {
        const beforeHash = sha256File(artifact.artifactPath);
        if (beforeHash !== artifact.artifactChecksum) {
          result = refusalResult(PUBLICATION_QC_REFUSAL.CHECKSUM_MISMATCH);
        } else {
          // VIDEO_QC=enforce is forced here, independently of process.env,
          // VIDEO_QC=off and any caller-supplied qcOptions.env.
          const enforcedEnv = { ...process.env, ...(qcOptions.env ?? {}), VIDEO_QC: 'enforce' };
          const gate = runQc(artifact.artifactPath, stage, { ...qcOptions, env: enforcedEnv });

          // Re-resolve the DB artifact after QC. A changed DB binding is a
          // substitution of the evidence the authorization would rely on.
          const refreshed = resolveQcArtifact(storage, { contentVersionId, target, mediaArtifact, mediaArtifactId });
          if (refreshed.refusal) {
            result = refusalResult(refreshed.refusal);
          } else if (
            refreshed.artifact.artifactPath !== artifact.artifactPath
            || refreshed.artifact.artifactChecksum !== artifact.artifactChecksum
          ) {
            result = refusalResult(PUBLICATION_QC_REFUSAL.CHANGED_AFTER_QC);
          } else if (!gate || gate.disabled) {
            result = refusalResult(gate?.disabled ? PUBLICATION_QC_REFUSAL.DISABLED : PUBLICATION_QC_REFUSAL.MISSING_RESULT);
          } else {
            const gateResult = gate.result;
            const gateFile = typeof gateResult?.file === 'string' ? gateResult.file : null;
            const mechanical = classifyGateFailure(gate);
            if (MECHANICAL_FAILURE_REASONS.has(mechanical)) {
              result = refusalResult(mechanical, gateResult?.blocking?.[0] ?? gateResult?.error ?? null);
            } else if (gateResult?.profile !== profile) {
              result = refusalResult(PUBLICATION_QC_REFUSAL.WRONG_PROFILE, gateResult?.profile ?? null);
            } else if (!gateFile || path.resolve(gateFile) !== path.resolve(artifact.artifactPath)) {
              result = refusalResult(PUBLICATION_QC_REFUSAL.WRONG_ARTIFACT_PATH);
            } else if (
              gateResult.schema !== VIDEO_QC_SCHEMA
              || typeof gateResult.verdict !== 'string'
              || !Array.isArray(gateResult.blocking)
              || !Array.isArray(gateResult.warnings)
            ) {
              result = refusalResult(PUBLICATION_QC_REFUSAL.INCOMPLETE);
            } else if (gateResult.verdict !== 'PASS' && gateResult.verdict !== 'WARN') {
              result = refusalResult(
                gateResult.verdict === 'ERROR'
                  ? PUBLICATION_QC_REFUSAL.ERROR_VERDICT
                  : PUBLICATION_QC_REFUSAL.FAILED,
                gateResult.blocking[0] ?? gateResult.verdict
              );
            } else if (gate.blocked || gateResult.passed !== true || gateResult.blocking.length > 0) {
              result = refusalResult(
                PUBLICATION_QC_REFUSAL.FAILED,
                gateResult.blocking[0] ?? mechanical
              );
            } else if (
              typeof gate.analysedSha256 !== 'string'
              || !SHA256_RE.test(gate.analysedSha256)
              || gate.analysedSha256 !== beforeHash
              || gate.analysedSha256 !== refreshed.artifact.artifactChecksum
            ) {
              result = refusalResult(PUBLICATION_QC_REFUSAL.ANALYSED_DIGEST_MISMATCH);
            } else {
              const afterHash = sha256File(artifact.artifactPath);
              if (afterHash !== gate.analysedSha256) {
                result = refusalResult(PUBLICATION_QC_REFUSAL.CHANGED_DURING_QC);
              } else if (afterHash !== refreshed.artifact.artifactChecksum) {
                result = refusalResult(PUBLICATION_QC_REFUSAL.CHANGED_AFTER_QC);
              } else {
                result = {
                  authorizing: true,
                  reason: 'VIDEO_QC_AUTHORIZED',
                  profile,
                  artifact: refreshed.artifact,
                  analysedSha256: afterHash,
                  result: gateResult
                };
              }
            }
          }
        }
      }
    }
  } catch (err) {
    result = refusalResult(PUBLICATION_QC_REFUSAL.PROCESS_FAILURE, err?.message ?? err);
  }

  if (result.authorizing) {
    logDecision(storage, {
      runId, subjectType, subjectId, provider,
      decision: DECISION_LOG_DECISION.VIDEO_QC_AUTHORIZED,
      reason: `publication_video_qc_authorized_profile_${profile}_sha256_${result.analysedSha256}`,
      nowISO
    });
  } else {
    logDecision(storage, {
      runId, subjectType, subjectId, provider,
      decision: DECISION_LOG_DECISION.VIDEO_QC_NOT_AUTHORIZING,
      reason: `${result.reason}${result.detail ? `_${result.detail}` : ''}_profile_${profile}`,
      nowISO
    });
  }

  return result;
}
