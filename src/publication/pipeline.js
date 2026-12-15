import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  PUBLICATION_STAGE,
  PUBLICATION_STATUS,
  OWNERSHIP_STATE,
  PUBLICATION_RESULT_STATUS,
  OUTCOME,
  DECISION_LOG_DECISION,
  THUMBNAIL_STATUS,
  publicationActionId,
  VISIBILITY_MISMATCH_FAILURE_REASON,
  REQUESTED_VISIBILITY_PUBLIC,
  publicationTargetForProvider,
  D6_INELIGIBLE_CANDIDATE,
  createD6CandidateMetadata,
  isD6ExcludedLocalFailure
} from './constants.js';
import { generateThumbnail } from '../media/thumbnail.js';
import { resolveThumbnailStyle, pickThumbnailImage, generateThumbnailFromImage } from '../media/thumbnailPhoto.js';
import { finalizeArtifact, sha256File } from '../media/artifactStore.js';
import { resolveMediaForPublication } from './eligibility.js';
import { verifyPublicationVideoQc } from './videoQc.js';
import { buildPublicationRequest } from './PublicationRequest.js';
import { resolveProvider } from './providerRegistry.js';
import { assertExternalActionAllowed, SideEffectDeniedError } from '../state/SideEffectAuthorization.js';
import { canTransition, transition } from '../state/ContentStateMachine.js';
import { verifyGate2Pass, verifyShortFormBinding } from '../compliance/verify.js';
import { Gate2PolicyLoadError } from '../compliance/policy.js';
import { InvalidPublicationMetadataError } from './metadataValidation.js';
import { AssetProvenanceRepository } from '../state/AssetProvenance.js';
import { isQuarantined, recordFailedAttempt, RETRY_STAGE } from '../state/StageRetryPolicy.js';
import { createPublicationSnapshot } from './snapshotStore.js';

/** Same shape/discipline as every other stage's local logDecision helper. */
function logDecision(storage, { runId = null, subjectType, subjectId, decision, reason, resultingState = null }, nowISO = () => new Date().toISOString()) {
  const id = crypto.randomUUID();
  storage.run(
    `INSERT INTO decision_log
      (id, run_id, subject_type, subject_id, decision, reason, provider, config_snapshot, confidence, risk_level, resulting_state, created_at, stage)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, ?, ?, ?)`,
    [id, runId, subjectType, subjectId, decision, reason, resultingState, nowISO(), PUBLICATION_STAGE]
  );
  return id;
}

/**
 * ADR-0030 Open Item 4 (Owner Option 2): a FAILED row whose failure_reason
 * is VISIBILITY_MISMATCH records an upload that DID happen (the provider
 * returned an item id) with a provider-confirmed visibility different from
 * the requested PUBLIC. It is the one narrow exception to FAILED being
 * reclaimable: it is terminal for the automatic workflow. Every other
 * FAILED reason keeps its existing reclaim behavior.
 */
function isVisibilityMismatchRow(row) {
  return row?.status === PUBLICATION_STATUS.FAILED && row.failure_reason === VISIBILITY_MISMATCH_FAILURE_REASON;
}

function visibilityMismatchResult(row, reason = 'previously_visibility_mismatch_not_auto_retried') {
  return { outcome: OUTCOME.VISIBILITY_MISMATCH, reason, publication: row };
}

/**
 * AUD-008 Stage 1 (WS1): durable attempt ownership primitives.
 *
 * owner_token is the authority to write this attempt, execution_token is
 * scoped to one adapter invocation, attempt_token identifies the attempt
 * across claim/reclaim cycles, and state_version is the CAS token. None of
 * these is derived from provider_state_json.
 */
function createOwnershipTokens() {
  return {
    attemptToken: crypto.randomUUID(),
    ownerToken: crypto.randomUUID(),
    executionToken: crypto.randomUUID()
  };
}

const ACTIVE_OWNERSHIP_CAS = `status = '${PUBLICATION_STATUS.PENDING}'
  AND owner_token = ?
  AND execution_token = ?
  AND attempt_token = ?
  AND state_version = ?
  AND ownership_state = '${OWNERSHIP_STATE.ACTIVE}'`;

function isUnownedLegacyPending(row) {
  return row?.status === PUBLICATION_STATUS.PENDING
    && row.owner_token == null
    && row.ownership_state == null
    && Number(row.state_version ?? 0) === 0;
}

function hasActiveOwnership(row) {
  return Boolean(
    row?.owner_token
    && row?.execution_token
    && row?.attempt_token
    && row?.ownership_state === OWNERSHIP_STATE.ACTIVE
  );
}

function staleOwnershipWrite(storage, { contentVersionId, publicationId, runId, reason, nowISO }) {
  const row = publicationId
    ? storage.get('SELECT * FROM publications WHERE id = ?', [publicationId])
    : null;
  logDecision(storage, {
    runId,
    subjectType: 'content_version',
    subjectId: contentVersionId,
    decision: DECISION_LOG_DECISION.STALE_OWNER_WRITE_REJECTED,
    reason
  }, nowISO);
  return { outcome: OUTCOME.STALE_OWNER_WRITE_REJECTED, reason, publication: row };
}

/** Diagnoses a failed ownership CAS without ever logging token values. */
function diagnoseOwnershipCasFailure(storage, claim, expectedVersion) {
  const row = storage.get(
    `SELECT status, owner_token, execution_token, attempt_token, state_version, ownership_state
       FROM publications WHERE id = ?`,
    [claim.publicationId]
  );
  if (!row) return 'publication_missing';
  if (row.status !== PUBLICATION_STATUS.PENDING) return `status_${String(row.status).toLowerCase()}`;
  if (row.ownership_state !== OWNERSHIP_STATE.ACTIVE) return `ownership_state_${String(row.ownership_state ?? 'null').toLowerCase()}`;
  if (row.owner_token !== claim.ownerToken) return 'owner_token_changed';
  if (row.execution_token !== claim.executionToken) return 'execution_token_changed';
  if (row.attempt_token !== claim.attemptToken) return 'attempt_token_changed';
  if (Number(row.state_version) !== Number(expectedVersion)) return 'state_version_changed';
  return 'cas_failed';
}

function staleOwnershipWriteReason(storage, claim, expectedVersion, operation) {
  return `${operation}_${diagnoseOwnershipCasFailure(storage, claim, expectedVersion)}`;
}

/**
 * Phase 2B: best-effort, idempotent thumbnail generation. Runs once per
 * media_artifacts row (guarded by `thumbnail_path IS NULL` at the UPDATE
 * below, exactly mirroring the claim-race discipline used throughout
 * this file) using the SAME already-normalized title the publication
 * request itself carries (see ./metadataValidation.js via
 * ./PublicationRequest.js) -- never a second, independently-invented
 * title. Written via the existing tmp-file + atomic-rename artifact
 * convention (../media/artifactStore.js#finalizeArtifact), into the
 * same per-content_version directory the rendered .mp4 already lives
 * in, so no parallel artifact layout is introduced.
 *
 * A generation failure (e.g. FFmpeg missing/misconfigured) is
 * deliberately NEVER allowed to fail or block the underlying video
 * publication -- it is logged and swallowed, leaving
 * media_artifacts.thumbnail_path NULL so attemptThumbnailUpload() below
 * simply has nothing to upload (see step 9's `existsSync` guard also
 * covering a since-deleted file).
 *
 * @returns {object} the current (possibly freshly updated) media_artifacts row
 */
function ensureThumbnailArtifact(storage, { mediaArtifact, title, runId, nowISO }) {
  if (mediaArtifact.thumbnail_path && fs.existsSync(mediaArtifact.thumbnail_path)) {
    return mediaArtifact;
  }
  const dir = path.dirname(mediaArtifact.artifact_path);
  const finalPath = path.join(dir, 'thumbnail.png');
  const tmpPath = path.join(dir, `.thumbnail-${process.pid}-${Date.now()}.png`);
  try {
    // Photo thumbnail from the video's own (already rights-checked) image whose search tags best match the title;
    // no image sharing a word with the title -> typography-only thumbnail instead of an off-topic photo;
    // any problem falls back to the typography-only canvas thumbnail.
    let madePhoto = false;
    try {
      const img = resolveThumbnailStyle() === 'photo'
        ? pickThumbnailImage(mediaArtifact.render_spec_json, {
          title,
          notesFor: (assetId) => (assetId ? storage.get('SELECT provenance_notes FROM assets WHERE id = ?', [assetId])?.provenance_notes : null)
        })
        : null;
      if (img) { generateThumbnailFromImage({ title, imagePath: img, outputPath: tmpPath }); madePhoto = true; }
    } catch { fs.rmSync(tmpPath, { force: true }); }
    if (!madePhoto) generateThumbnail(title, tmpPath);
    finalizeArtifact(tmpPath, finalPath);
    const checksum = sha256File(finalPath);
    storage.run(
      `UPDATE media_artifacts SET thumbnail_path = ?, thumbnail_checksum = ? WHERE id = ? AND thumbnail_path IS NULL`,
      [finalPath, checksum, mediaArtifact.id]
    );
  } catch (err) {
    fs.rmSync(tmpPath, { force: true });
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: mediaArtifact.content_version_id,
      decision: DECISION_LOG_DECISION.THUMBNAIL_GENERATION_FAILED, reason: `thumbnail_generation_failed_${err.message}`
    }, nowISO);
  }
  return storage.get('SELECT * FROM media_artifacts WHERE id = ?', [mediaArtifact.id]);
}

/**
 * Phase 2B: thumbnail upload as a SECOND, independently observable
 * external step against an already-PUBLISHED publications row --
 * tracked via the thumbnail_* columns on that same row (see
 * 0023_thumbnail_columns.sql), never a second `publications` row and
 * never a reason to touch `status`/`provider_item_id` (the video's own
 * confirmed-success fields, which this function only ever reads).
 *
 * This is what makes the required recovery shape possible:
 *   video upload -> provider video ID persisted
 *   -> thumbnail upload fails -> retry thumbnail -> NO second video upload
 * because runPublication's existing idempotency check (step 3) already
 * returns the ALREADY_PUBLISHED publications row unchanged on every
 * subsequent call for this (content_version, provider) -- this function
 * is called from that exact path (and from the fresh-publish success
 * path) and never claims or re-claims a video upload itself.
 *
 * Non-throwing and side-effect-safe to call repeatedly: a row whose
 * thumbnail_status is already SUCCESS or AMBIGUOUS is left untouched
 * (SUCCESS = nothing to do; AMBIGUOUS = never auto-retried, mirrors the
 * video AMBIGUOUS precedent -- requires the same kind of explicit
 * reconciliation). FAILED and NULL/never-attempted are both retried.
 *
 * @returns {object} the current (possibly freshly updated) publications row
 */
async function attemptThumbnailUpload(storage, {
  publication, mediaArtifact, contentVersion, provider, adapter, action, mode, runId, nowISO,
  videoQcOptions = {}
}) {
  if (!mediaArtifact?.thumbnail_path || !fs.existsSync(mediaArtifact.thumbnail_path)) {
    return publication;
  }
  if (publication.thumbnail_status === THUMBNAIL_STATUS.SUCCESS || publication.thumbnail_status === THUMBNAIL_STATUS.AMBIGUOUS) {
    return publication;
  }
  if (typeof adapter.publishThumbnail !== 'function') {
    return publication;
  }
  if (!publication.provider_item_id) {
    // Defensive only: this function is only ever called once the video
    // is confirmed PUBLISHED, at which point provider_item_id is always
    // set. Nothing to upload a thumbnail against without it.
    return publication;
  }

  // ADR-0032 A3: the Gate 2 publication boundary applies to this external
  // call too. The PUBLISHED-row retry path (runPublication step 3) never
  // reaches step 4.7, so the PASS is re-verified here, fresh, before D-C2
  // and before anything is written or sent. A refusal leaves
  // thumbnail_status exactly as it is (like a D-C2 denial below) so a later
  // run with a currently valid PASS can still retry.
  let gate2;
  try {
    gate2 = verifyGate2Pass(storage, contentVersion.id);
  } catch (err) {
    if (!(err instanceof Gate2PolicyLoadError)) throw err;
    gate2 = { authorizing: false, reason: `GATE2_POLICY_LOAD_FAILURE_${err.code}` };
  }
  if (!gate2.authorizing) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.THUMBNAIL_GATE2_NOT_AUTHORIZING,
      reason: `thumbnail_gate2_non_authorizing_${gate2.reason}${gate2.detail ? `_${gate2.detail}` : ''}`
    }, nowISO);
    return publication;
  }

  // AUD-007: the thumbnail upload is a second external action against the
  // already-published item. It gets its own fresh enforce-mode QC against the
  // exact media artifact this provider target publishes, before D-C2 and
  // before publishThumbnail(). A refusal leaves thumbnail_status untouched so
  // a later run with valid QC can still retry.
  const thumbnailQc = verifyPublicationVideoQc({
    storage,
    contentVersionId: contentVersion.id,
    provider,
    target: publicationTargetForProvider(provider),
    mediaArtifact,
    mediaArtifactId: mediaArtifact.id,
    runId,
    subjectType: 'content_version',
    subjectId: contentVersion.id,
    nowISO,
    ...videoQcOptions
  });
  let thumbnailBoundaryHash = null;
  if (thumbnailQc.authorizing) {
    try { thumbnailBoundaryHash = sha256File(mediaArtifact.artifact_path); } catch { /* refused below */ }
  }
  if (
    !thumbnailQc.authorizing
    || !thumbnailQc.artifact
    || thumbnailQc.artifact.artifactPath !== mediaArtifact.artifact_path
    || thumbnailBoundaryHash !== thumbnailQc.analysedSha256
    || thumbnailBoundaryHash !== mediaArtifact.artifact_checksum
  ) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.THUMBNAIL_VIDEO_QC_NOT_AUTHORIZING,
      reason: `thumbnail_video_qc_non_authorizing_${thumbnailQc.reason ?? 'BOUNDARY_HASH_MISMATCH'}${thumbnailQc.detail ? `_${thumbnailQc.detail}` : ''}`
    }, nowISO);
    return publication;
  }

  // Same D-C2 external-action authorization gate as the video upload,
  // re-checked fresh immediately before this external call (never
  // cached from the earlier video-publish attempt, which may have been
  // a different runPublication() invocation entirely on a retry).
  let grant;
  try {
    grant = assertExternalActionAllowed({ action, mode });
  } catch (err) {
    if (!(err instanceof SideEffectDeniedError)) throw err;
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.THUMBNAIL_AUTHORIZATION_DENIED, reason: err.message
    }, nowISO);
    // Left exactly as-is (thumbnail_status untouched) so a future,
    // authorized run can still attempt it -- an authorization denial is
    // not an external attempt at all, so it is never persisted as FAILED.
    return publication;
  }
  void grant; // audited above via decision_log only; carries no thumbnail-specific visibility concept.

  storage.run(
    `UPDATE publications SET thumbnail_status = ?, thumbnail_attempt_count = thumbnail_attempt_count + 1, thumbnail_updated_at = ? WHERE id = ?`,
    [THUMBNAIL_STATUS.PENDING, nowISO(), publication.id]
  );

  let result;
  try {
    result = await adapter.publishThumbnail({ videoId: publication.provider_item_id, thumbnailFilePath: mediaArtifact.thumbnail_path });
  } catch (err) {
    result = { status: PUBLICATION_RESULT_STATUS.AMBIGUOUS, provider, reconciliationInfo: { note: `thumbnail_adapter_threw_${err.message}` } };
  }

  const nextStatus = result.status === PUBLICATION_RESULT_STATUS.SUCCESS
    ? THUMBNAIL_STATUS.SUCCESS
    : result.status === PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE
      ? THUMBNAIL_STATUS.FAILED
      : THUMBNAIL_STATUS.AMBIGUOUS;

  storage.run(
    `UPDATE publications SET thumbnail_status = ?, thumbnail_result_json = ?, thumbnail_updated_at = ? WHERE id = ?`,
    [nextStatus, JSON.stringify(result), nowISO(), publication.id]
  );

  const decision = nextStatus === THUMBNAIL_STATUS.SUCCESS
    ? DECISION_LOG_DECISION.THUMBNAIL_SUCCESS
    : nextStatus === THUMBNAIL_STATUS.FAILED
      ? DECISION_LOG_DECISION.THUMBNAIL_FAILURE
      : DECISION_LOG_DECISION.THUMBNAIL_AMBIGUOUS;
  logDecision(storage, {
    runId, subjectType: 'content_version', subjectId: contentVersion.id,
    decision, reason: `thumbnail_${publication.id}_${nextStatus.toLowerCase()}`
  }, nowISO);

  return storage.get('SELECT * FROM publications WHERE id = ?', [publication.id]);
}

/**
 * Runs Publication v1 for the current Script/content_version of a
 * content item that Media Production has already rendered (a
 * `media_artifacts` row exists). This function may be invoked directly
 * by any caller, mirroring every prior stage's manual-trigger-surface
 * convention, and is also invoked automatically by
 * src/autonomous/runner.js's buildStages() as part of the Owner-authorized
 * runner stage order (ADR-0010), with the run's mode (D-C2) propagated
 * into assertExternalActionAllowed() as documented at the call site.
 *
 * This is the ONLY place FINAL_COMPLIANCE -> PUBLISHED is transitioned, and
 * only after a confirmed provider SUCCESS result (see step 7 below). There is
 * no PRODUCED -> PUBLISHED path (ADR-0032): Gate 2 is verified independently
 * here at the publication boundary (step 4.7) for every attempt that could
 * reach the provider, so calling this function directly cannot bypass it.
 *
 * Provider-neutral core: this function knows nothing about YouTube. It
 * resolves a PublicationProvider via ../publication/providerRegistry.js
 * and interacts with it only through the normalized
 * publish()/PUBLICATION_RESULT_STATUS contract in ./PublicationProvider.js.
 *
 * @param {object} deps
 * @param {import('../storage/StorageDriver.js').StorageDriver} deps.storage
 * @param {string} deps.contentBriefId
 * @param {string} [deps.provider] - provider id, defaults to 'youtube'
 * @param {import('./PublicationProvider.js').PublicationProvider} [deps.adapter] - injectable for tests; defaults to providerRegistry's resolution of `provider`
 * @param {string|null} [deps.requestedPublishAt]
 * @param {string} [deps.runId]
 * @param {string} [deps.mode] - 'SIMULATION' | 'LIVE', the authoritative
 *   mode of the enclosing run (e.g. the value returned by
 *   SystemRunRecorder.start()). Forwarded verbatim to
 *   assertExternalActionAllowed() below (D-C2 §3.1.1/§3.3) so
 *   authorization is checked against the actual run's mode rather than
 *   process-global config. Left undefined by existing direct callers,
 *   in which case assertExternalActionAllowed() keeps its own existing
 *   fallback to config.runMode -- unchanged behavior for every caller
 *   that does not pass this.
 */
export async function runPublication({
  storage,
  contentBriefId,
  provider = 'youtube',
  adapter = resolveProvider(provider),
  requestedPublishAt = null,
  runId = null,
  mode,
  videoQcOptions = {},
  snapshotRoot: snapshotRootOverride = null
}) {
  const nowISO = () => new Date().toISOString();

  // --- 1. Eligibility: resolve Script/content_brief + the Media
  // Production artifact. Short-form derivative production (provider =
  // 'youtube_shorts') resolves the short-form artifact instead of the
  // long-form one -- see ./constants.js#publicationTargetForProvider
  // and ../media/eligibility.js's `target` param. Every other provider
  // is unaffected (defaults to 'LONGFORM', unchanged behavior). ---
  const target = publicationTargetForProvider(provider);
  const eligibility = resolveMediaForPublication(storage, contentBriefId, { target });
  if (!eligibility.eligible) {
    const decision = eligibility.reason === 'NOT_YET_RENDERED'
      ? DECISION_LOG_DECISION.NOT_YET_RENDERED
      : DECISION_LOG_DECISION.STRUCTURAL_FAILURE;
    logDecision(storage, {
      runId, subjectType: 'content_brief', subjectId: contentBriefId,
      decision, reason: eligibility.reason
    }, nowISO);
    const outcome = eligibility.reason === 'NOT_YET_RENDERED' ? OUTCOME.NOT_YET_RENDERED : OUTCOME.STRUCTURAL_FAILURE;
    return { outcome, reason: eligibility.reason, publication: null };
  }
  const { contentVersion, script, contentBrief } = eligibility;
  let { mediaArtifact } = eligibility;

  // --- 2. Lifecycle precondition. States that could still be relevant to
  // an existing publication record are let through so the short-circuits
  // below (PUBLISHED / AMBIGUOUS / VISIBILITY_MISMATCH / PENDING /
  // quarantine) behave exactly as before: PUBLISHED (a media_artifacts row +
  // PUBLISHED state is the normal steady state after a successful prior run
  // -- of ANY provider; multi-provider publication means this ALSO covers a
  // different provider's own first attempt on the same content_version, not
  // only this same provider's idempotent retry/thumbnail-retry path -- see
  // step 3's existing-row lookup, keyed on (content_version_id, provider)),
  // FINAL_COMPLIANCE (ADR-0032: the only state from which a NEW provider's
  // upload may proceed) and PRODUCED (legacy items whose publication record
  // may already be AMBIGUOUS / VISIBILITY_MISMATCH / PENDING). Admitting
  // PRODUCED here does NOT let it publish: step 4.7 (Gate 2) requires
  // FINAL_COMPLIANCE-or-PUBLISHED and a currently valid PASS before
  // authorization, the claim or the provider. ---
  if (contentVersion.state !== 'PRODUCED' && contentVersion.state !== 'FINAL_COMPLIANCE' && contentVersion.state !== 'PUBLISHED') {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.INELIGIBLE_STATE, reason: `not_eligible_from_state_${contentVersion.state}`
    }, nowISO);
    return { outcome: OUTCOME.INELIGIBLE_STATE, reason: contentVersion.state, publication: null };
  }

  // --- 3. Idempotency / restart-safety: consult the durable
  // publication record for this (content_version, provider) BEFORE
  // doing anything else. A confirmed PUBLISHED row is returned
  // unchanged, never re-uploaded (Publication v1 spec §10). An
  // AMBIGUOUS row is also never retried automatically (§11/§12) -- it
  // requires explicit reconciliation outside this pipeline. A PENDING
  // row found here means a prior run was interrupted after claiming the
  // attempt but before a provider result was confirmed one way or the
  // other; since we cannot safely tell "never sent" from "sent but the
  // process died before the response," it is treated the same as an
  // ambiguous result rather than blindly retried (§18: a crash must not
  // cause the engine to unknowingly create duplicate publications). ---
  const existing = storage.get(
    'SELECT * FROM publications WHERE content_version_id = ? AND provider = ?',
    [contentVersion.id, provider]
  );
  if (existing?.status === PUBLICATION_STATUS.PUBLISHED) {
    // Phase 2B: the video itself is never re-uploaded here (this is the
    // existing, unchanged idempotency short-circuit) -- but this is
    // exactly the path a thumbnail retry takes ("video already
    // PUBLISHED, thumbnail not yet SUCCESS"), so a not-yet-successful
    // thumbnail is (re)attempted before returning. thumbnailAction is
    // computed here (pure, no side effect) since step 5's D-C2 grant
    // below is never reached on this short-circuit path.
    const thumbnailAction = publicationActionId(provider, contentVersion.id);
    const updated = await attemptThumbnailUpload(storage, {
      publication: existing, mediaArtifact, contentVersion, provider, adapter,
      action: thumbnailAction, mode, runId, nowISO,
      videoQcOptions
    });
    return { outcome: OUTCOME.ALREADY_PUBLISHED, publication: updated };
  }
  if (existing?.status === PUBLICATION_STATUS.AMBIGUOUS) {
    return { outcome: OUTCOME.AMBIGUOUS, reason: 'previously_ambiguous_not_auto_retried', publication: existing };
  }
  // ADR-0030 Open Item 4: a confirmed visibility mismatch is terminal for
  // the automatic workflow -- the upload already happened, so it is never
  // reclaimed, re-uploaded, or re-authorized here. No provider call, no
  // new claim, no retry-budget consumption.
  if (isVisibilityMismatchRow(existing)) {
    return visibilityMismatchResult(existing);
  }
  if (existing?.status === PUBLICATION_STATUS.PENDING) {
    // AUD-008 Stage 1: PENDING is never a fresh-attempt signal. A row with
    // durable active ownership is protected from this invocation. A legacy
    // row without ownership metadata is protected too: it may be marked
    // AMBIGUOUS (fail closed), but no adapter call, ownership backfill or
    // provider-session replacement may follow.
    if (!isUnownedLegacyPending(existing)) {
      return {
        outcome: OUTCOME.AMBIGUOUS,
        reason: hasActiveOwnership(existing) ? 'active_owner_protected' : 'legacy_pending_unowned',
        publication: existing
      };
    }

    const legacyReason = existing.provider_state_json
      ? 'legacy_pending_unowned_no_reentry'
      : 'interrupted_prior_attempt';
    const interrupted = storage.transaction(() => {
      storage.run(
        `UPDATE publications
            SET status = ?, result_json = ?, state_version = state_version + 1, updated_at = ?
          WHERE id = ? AND status = 'PENDING'
            AND owner_token IS NULL AND execution_token IS NULL
            AND attempt_token IS NULL
            AND ownership_state IS NULL AND state_version = 0`,
        [PUBLICATION_STATUS.AMBIGUOUS, JSON.stringify({ note: legacyReason }), nowISO(), existing.id]
      );
      return storage.get('SELECT * FROM publications WHERE id = ?', [existing.id]);
    });
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.INTERRUPTED_ATTEMPT, reason: `publication_${existing.id}_${legacyReason}`
    }, nowISO);
    return { outcome: OUTCOME.AMBIGUOUS, reason: legacyReason, publication: interrupted };
  }

  // --- 3.5. Bounded-retry governance: a quarantined (FAILED-cap-exhausted)
  // publication is refused on direct invocation as well as by selection.
  // publications.status stays FAILED; quarantine is a separate record. ---
  if (isQuarantined(storage, contentVersion.id, RETRY_STAGE.PUBLICATION, provider)) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: 'QUARANTINE_REFUSED', reason: 'publication_quarantined_owner_reactivation_required'
    }, nowISO);
    return { outcome: OUTCOME.QUARANTINED, reason: 'publication_quarantined', publication: existing ?? null };
  }

  // --- 4. Media artifact must still exist on disk. ---
  if (!fs.existsSync(mediaArtifact.artifact_path)) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.ARTIFACT_MISSING, reason: `media_artifact_file_missing_${mediaArtifact.artifact_path}`
    }, nowISO);
    return { outcome: OUTCOME.ARTIFACT_MISSING, publication: null };
  }

  // --- 4.5. F2-G Open Decision 1 (ADR-0013 §6 "Publication redesign")
  // -- Owner decision: publication-time blocking rights gate. Re-reads
  // assets.verification_status fresh, right now, via the same
  // AssetProvenanceRepository.getAssetsForContent() relationship
  // Production and Media Production each already use to determine
  // which assets belong to this content_version (asset_usages join) --
  // never a status cached from an earlier stage. Placed after artifact
  // existence (step 4) and before D-C2 authorization/the durable claim
  // (steps 5-6), so a DISPUTED/UNVERIFIED asset stops this attempt
  // before authorization is checked, before a publications row is
  // claimed, and before the provider adapter is ever reached -- mirrors
  // Media Production's own placement and non-transitioning behavior
  // (content_version.state is left exactly as it is; Publication does
  // not own a BLOCKED transition here, matching Media Production's
  // precedent rather than Production's, since both Media Production and
  // Publication run on an already-PRODUCED content_version and neither
  // transitions state on this outcome). ---
  const assets = new AssetProvenanceRepository(storage).getAssetsForContent(contentVersion.id);
  const unsafeAsset = assets.find((a) => a.verification_status === 'DISPUTED' || a.verification_status === 'UNVERIFIED');
  if (unsafeAsset) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.ASSET_RIGHTS_BLOCKED,
      reason: `asset_${unsafeAsset.id}_verification_status_${unsafeAsset.verification_status}`
    }, nowISO);
    return { outcome: OUTCOME.ASSET_RIGHTS_BLOCKED, reason: unsafeAsset.verification_status, publication: null };
  }

  // --- 4.7. ADR-0032 Gate 2 / FINAL_COMPLIANCE publication-boundary
  // verification. Runs AFTER every existing short-circuit (step 3), the media
  // file check (step 4) and the publication-time rights re-read (step 4.5), and
  // BEFORE D-C2 authorization, the durable PENDING claim and any provider call,
  // so it covers every attempt capable of reaching the provider -- including
  // reclaim of a FAILED row. It independently re-verifies the newest compliance
  // record, all bindings, the actual file checksum, the fresh policy pack and
  // the evidence references (see compliance/verify.js). It is read-only: it
  // never repairs or regenerates compliance, never transitions state, never
  // consumes retry budget, and a refusal here is not a BLOCK/NEEDS_REVIEW/FAILED
  // (a non-authorizing PASS is simply not authorizing). ---
  let gate2;
  try {
    gate2 = verifyGate2Pass(storage, contentVersion.id);
  } catch (err) {
    if (!(err instanceof Gate2PolicyLoadError)) throw err;
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.GATE2_POLICY_LOAD_FAILURE, reason: `${err.code}: ${err.message}`
    }, nowISO);
    return { outcome: OUTCOME.GATE2_POLICY_LOAD_FAILURE, reason: err.code, publication: null };
  }
  if (!gate2.authorizing) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.GATE2_NOT_AUTHORIZING,
      reason: `gate2_pass_non_authorizing_${gate2.reason}${gate2.detail ? `_${gate2.detail}` : ''}`
    }, nowISO);
    return { outcome: OUTCOME.GATE2_NOT_AUTHORIZING, reason: gate2.reason, publication: null };
  }

  // --- 4.75. SHORT_FORM artifact binding. Gate 2 PASS verification above
  // covers the long-form artifact; a SHORT_FORM provider uploads a different
  // file, so that exact file must be the artifact bound into the PASS and must
  // re-hash to the bound checksum. It is kept ahead of AUD-007 QC (and D-C2)
  // so an already-invalidated short-form binding retains its existing Gate 2
  // refusal contract; failure still leaves nothing claimed, no authorization
  // granted and the adapter unreached. ---
  if (target === 'SHORT_FORM') {
    const sfBinding = verifyShortFormBinding(storage, {
      contentVersionId: contentVersion.id,
      record: gate2.record,
      resolvedShortFormId: mediaArtifact.short_form_media_artifact_id ?? null,
      mediaFilePath: mediaArtifact.artifact_path
    });
    if (!sfBinding.authorizing) {
      logDecision(storage, {
        runId, subjectType: 'content_version', subjectId: contentVersion.id,
        decision: DECISION_LOG_DECISION.GATE2_NOT_AUTHORIZING,
        reason: `gate2_short_form_binding_non_authorizing_${sfBinding.reason}`
      }, nowISO);
      return { outcome: OUTCOME.GATE2_NOT_AUTHORIZING, reason: sfBinding.reason, publication: null };
    }
  }

  // --- 4.8. AUD-007 mandatory publication QC. Gate 2 proves compliance
  // identity, not video quality. A fresh enforce-mode QC run is therefore
  // performed here against the exact artifact this provider target will
  // upload, before D-C2 authorization, the durable claim and the provider
  // call. The verifier forces enforce mode, re-hashes the exact bytes, and
  // binds them to the resolved database artifact checksum. Nothing here
  // consumes retry budget, changes lifecycle state or trusts an old report. ---
  const publicationQc = verifyPublicationVideoQc({
    storage,
    contentVersionId: contentVersion.id,
    provider,
    target,
    mediaArtifact,
    mediaArtifactId: mediaArtifact.id,
    runId,
    subjectType: 'content_version',
    subjectId: contentVersion.id,
    nowISO,
    ...videoQcOptions
  });

  // Final independent boundary hash, immediately before D-C2, closes the
  // window between the verifier's post-QC rehash and authorization. A file
  // changed here can no longer be authorized.
  let boundaryHash = null;
  if (publicationQc.authorizing) {
    try { boundaryHash = sha256File(mediaArtifact.artifact_path); } catch { /* refused below */ }
  }
  if (
    !publicationQc.authorizing
    || !publicationQc.artifact
    || publicationQc.artifact.artifactPath !== mediaArtifact.artifact_path
    || boundaryHash !== publicationQc.analysedSha256
    || boundaryHash !== mediaArtifact.artifact_checksum
  ) {
    // The central verifier already logged a refusal when it did not
    // authorize. Only a boundary-hash change AFTER that successful decision
    // needs its own log here.
    if (publicationQc.authorizing) {
      logDecision(storage, {
        runId, subjectType: 'content_version', subjectId: contentVersion.id,
        decision: DECISION_LOG_DECISION.VIDEO_QC_NOT_AUTHORIZING,
        reason: `publication_video_qc_boundary_hash_mismatch_${path.basename(mediaArtifact.artifact_path)}`
      }, nowISO);
    }
    return {
      outcome: OUTCOME.VIDEO_QC_NOT_AUTHORIZING,
      reason: publicationQc.reason ?? 'BOUNDARY_HASH_MISMATCH',
      publication: null
    };
  }

  // --- 5. D-C2 external side-effect authorization. Checked immediately
  // before the external action, never cached, and identifies exactly
  // this content_version's publish action (see
  // constants.js#publicationActionId) -- never a blanket
  // "publish:<provider>" that would authorize every future video at
  // once (ADR-0008 §3.1). The provider adapter is never invoked before
  // this passes, so a caller cannot bypass D-C2 by reaching the adapter
  // directly through this pipeline. ---
  //
  // ADR-0030: assertExternalActionAllowed() also reports WHICH grant
  // authorized this action (exact per-item, or the dormant standing
  // YouTube PUBLIC entry) and the authorization-derived requested
  // visibility. Precedence when both match: the exact per-item grant wins
  // and supplies no visibility (baseline/private default preserved); the
  // standing grant supplies 'public'. The grant is chosen solely inside
  // SideEffectAuthorization from the Owner-controlled file -- nothing
  // passed to runPublication (caller, runner, content, provider) selects it.
  const action = publicationActionId(provider, contentVersion.id);
  let grant;
  try {
    grant = assertExternalActionAllowed({ action, mode });
  } catch (err) {
    if (!(err instanceof SideEffectDeniedError)) throw err;
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.AUTHORIZATION_DENIED, reason: err.message
    }, nowISO);
    return { outcome: OUTCOME.AUTHORIZATION_DENIED, reason: err.message, publication: null };
  }
  // Audit (ADR-0030): record which mechanism matched. Contains only the
  // grant name, the action id and the requested visibility -- no secrets.
  logDecision(storage, {
    runId, subjectType: 'content_version', subjectId: contentVersion.id,
    decision: DECISION_LOG_DECISION.AUTHORIZATION_GRANTED,
    reason: `authorization_grant_${grant.grant}_action_${action}_requested_visibility_${grant.requestedVisibility ?? 'provider_default'}`
  }, nowISO);

  // --- 5.5. AUD-008 Stage 2C: create and independently verify an
  // immutable snapshot of the exact approved artifact. This happens after
  // all approval, rights, Gate 2, QC and D-C2 checks, but before any
  // durable attempt claim or provider call. The adapter will receive this
  // snapshot path, never the original mutable artifact path. ---
  const snapshotSourceArtifactId = target === 'SHORT_FORM'
    ? mediaArtifact.short_form_media_artifact_id
    : mediaArtifact.id;
  const snapshotApprovedArtifact = {
    id: snapshotSourceArtifactId,
    content_version_id: contentVersion.id,
    target,
    artifact_path: mediaArtifact.artifact_path,
    artifact_checksum: mediaArtifact.artifact_checksum
  };
  // Snapshot storage lives beside the media-artifacts directory that actually
  // produced this artifact, not beside the process-global default. Deriving it
  // from the artifact path keeps injected/rehearsal artifact directories
  // self-contained (a publication must never write into the repository's
  // data/ when the caller supplied its own artifactsDir) and still resolves to
  // `data/publication_snapshots` for the production layout
  // `<mediaArtifactsDir>/<contentVersionId>/video.mp4`.
  const artifactDir = path.dirname(mediaArtifact.artifact_path);
  const mediaArtifactsRoot = path.dirname(artifactDir);
  // Production layout is <mediaArtifactsDir>/<contentVersionId>/video.mp4,
  // which resolves to data/publication_snapshots as before. Any other
  // (shallower) layout — e.g. an artifact directly in os.tmpdir() on
  // POSIX, where dirname-twice lands on the filesystem root and the
  // snapshot directory creation fails with EACCES — falls back to a
  // publication_snapshots directory BESIDE the artifact file, which is
  // always writable relative to the artifact's own location. (Remote
  // CI run 49348933738: every publication test hit this on Ubuntu.)
  const snapshotRoot = snapshotRootOverride
    ?? (path.basename(artifactDir) === contentVersion.id
      ? path.join(path.dirname(mediaArtifactsRoot), 'publication_snapshots')
      : path.join(artifactDir, 'publication_snapshots'));
  let snapshotResult;
  try {
    snapshotResult = createPublicationSnapshot({
      artifact: snapshotApprovedArtifact,
      snapshotRoot
    });
  } catch (err) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.STRUCTURAL_FAILURE,
      reason: `snapshot_creation_failed_${err?.code ?? 'unknown'}`
    }, nowISO);
    return { outcome: OUTCOME.STRUCTURAL_FAILURE, reason: `snapshot_creation_failed_${err?.code ?? 'unknown'}`, publication: null };
  }
  const snapshotMediaArtifact = {
    ...mediaArtifact,
    artifact_path: snapshotResult.snapshotPath,
    artifact_checksum: snapshotResult.sha256
  };

  // --- 6. Build the provider-neutral request and durably claim this
  // attempt (PENDING row) BEFORE calling the provider, so a crash
  // between here and the provider result is itself detectable as an
  // interrupted attempt on the next run (step 3 above), rather than
  // leaving no trace at all that an external call may have been made. ---
  // Phase 2A: buildPublicationRequest() normalizes title/description
  // (./metadataValidation.js) and throws InvalidPublicationMetadataError
  // for metadata that is fundamentally invalid (missing/empty/wrong
  // type) rather than merely over a length limit. That is a structural
  // precondition failure, same as every other precondition check above
  // (eligibility, lifecycle state, Gate 2) -- it fails clearly via the
  // existing STRUCTURAL_FAILURE outcome/decision-log contract, before
  // any PENDING row is claimed and before the adapter is ever reached,
  // rather than inventing replacement metadata.
  let request;
  try {
    request = buildPublicationRequest({
      contentVersion, script, contentBrief, mediaArtifact: snapshotMediaArtifact, assets, requestedPublishAt,
      requestedVisibility: grant.requestedVisibility
    });
  } catch (err) {
    if (!(err instanceof InvalidPublicationMetadataError)) throw err;
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.STRUCTURAL_FAILURE, reason: err.message
    }, nowISO);
    return { outcome: OUTCOME.STRUCTURAL_FAILURE, reason: err.message, publication: null };
  }
  // Phase 2B: best-effort thumbnail generation, from the SAME
  // already-normalized title just placed on `request` -- never a
  // second, independently-derived title. Idempotent (a no-op once
  // media_artifacts.thumbnail_path is set) and never blocks or fails
  // the video publication attempt itself (see ensureThumbnailArtifact).
  mediaArtifact = ensureThumbnailArtifact(storage, { mediaArtifact, title: request.title, runId, nowISO });

  const requestJson = JSON.stringify(request);

  const snapshotBinding = {
    snapshotId: crypto.randomUUID(),
    contentVersionId: contentVersion.id,
    target,
    sourceArtifactId: snapshotSourceArtifactId,
    snapshotSha256: snapshotResult.sha256,
    snapshotByteLength: snapshotResult.byteLength,
    snapshotPath: snapshotResult.snapshotPath,
    sourceArtifactChecksum: mediaArtifact.artifact_checksum,
    gate2RecordId: gate2.record?.id ?? null,
    qcEvidenceJson: JSON.stringify({ analysedSha256: publicationQc.analysedSha256, profile: publicationQc.profile }),
    rightsEvidenceJson: JSON.stringify({ assets: assets.map((a) => ({ id: a.id, verification_status: a.verification_status })) }),
    createdAt: nowISO()
  };
  // (Thumbnail generation already ran above, before the snapshot binding was
  // built; the second identical call that used to be here was a duplicate
  // database read for the same idempotent no-op.)

  // Performs the claim attempt (race re-check + INSERT) inside a single
  // transaction, obtaining a fresh SQLite snapshot each time it is
  // invoked. Factored out only so the SQLITE_BUSY_SNAPSHOT recovery
  // path below can perform its one bounded retry as a brand-new
  // transaction without duplicating this body.
  const attemptClaim = (snapshotBinding) => storage.transaction(() => {
    // Re-check for a race: a concurrent run may have already claimed or
    // completed this (content_version, provider) while this run was
    // getting here.
    const raceExisting = storage.get(
      'SELECT * FROM publications WHERE content_version_id = ? AND provider = ?',
      [contentVersion.id, provider]
    );
    if (raceExisting) {
      // AUD-008 Stage 1: a PENDING row is never re-entered by a new
      // invocation. It either has a durable active owner or is a protected
      // legacy row; both are reported as a race/ambiguous outcome below.
      // Re-entry/resume requires a later stage with provenance and explicit
      // ownership credentials.

      // ADR-0030: a VISIBILITY_MISMATCH FAILED row is deliberately excluded
      // from reclaim (falls through to `raced` below, never flipped to
      // PENDING, never re-uploaded). All other FAILED rows are unchanged.
      if (raceExisting.status === PUBLICATION_STATUS.FAILED && !isVisibilityMismatchRow(raceExisting)) {
        // FAILED is documented (0010_publication.sql, PublicationProvider.js)
        // as safe to retry -- no external side effect occurred. Reuse
        // this exact row (the UNIQUE(content_version_id, provider)
        // index forbids a second one anyway) and atomically transition
        // it back to PENDING, but ONLY if it is still FAILED at the
        // moment of this UPDATE, in this same transaction/snapshot as
        // the read above. A second, concurrent reclaim attempt loses
        // this race the identical way any other claim race already
        // does: its stale snapshot throws SQLITE_BUSY_SNAPSHOT on this
        // same UPDATE, which the existing recovery path below already
        // handles by re-reading and mapping non-PUBLISHED -> AMBIGUOUS.
        const ownership = createOwnershipTokens();
        storage.run(
          `INSERT INTO publication_snapshots
             (id, content_version_id, target, long_form_media_artifact_id,
              short_form_media_artifact_id, snapshot_sha256, snapshot_byte_length,
              snapshot_path, source_artifact_checksum, gate2_record_id,
              qc_evidence_json, rights_evidence_json, created_at, schema_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
          [snapshotBinding.snapshotId, snapshotBinding.contentVersionId, snapshotBinding.target,
           target === 'SHORT_FORM' ? null : snapshotBinding.sourceArtifactId,
           target === 'SHORT_FORM' ? snapshotBinding.sourceArtifactId : null,
           snapshotBinding.snapshotSha256, snapshotBinding.snapshotByteLength,
           snapshotBinding.snapshotPath, mediaArtifact.artifact_checksum,
           snapshotBinding.gate2RecordId, snapshotBinding.qcEvidenceJson,
           snapshotBinding.rightsEvidenceJson, snapshotBinding.createdAt]
        );
        storage.run(
          `INSERT INTO publication_attempt_snapshots
             (attempt_token, publication_id, content_version_id, snapshot_id,
              attempt_number, state_version, created_at, schema_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)`,
          [ownership.attemptToken, raceExisting.id, contentVersion.id,
           snapshotBinding.snapshotId, raceExisting.attempt_count + 1,
           raceExisting.state_version + 1, nowISO()]
        );
        const reclaim = storage.run(
          `UPDATE publications
             SET status = 'PENDING', request_json = ?, provider_state_json = NULL,
                 attempt_count = attempt_count + 1, updated_at = ?,
                  attempt_token = ?, owner_token = ?, execution_token = ?,
                  ownership_state = '${OWNERSHIP_STATE.ACTIVE}',
                  state_version = state_version + 1,
                  snapshot_id = ?, publication_target = ?
           WHERE id = ? AND status = 'FAILED'
                            AND (ownership_state IS NULL OR ownership_state = '${OWNERSHIP_STATE.RELEASED}')`,
          [requestJson, nowISO(), ownership.attemptToken, ownership.ownerToken, ownership.executionToken,
           snapshotBinding.snapshotId, snapshotBinding.target, raceExisting.id]
        );
        if (reclaim.changes === 1) {
          const reclaimed = storage.get('SELECT * FROM publications WHERE id = ?', [raceExisting.id]);
          return {
            publicationId: raceExisting.id,
            attemptToken: ownership.attemptToken,
            ownerToken: ownership.ownerToken,
            executionToken: ownership.executionToken,
            stateVersion: reclaimed.state_version
          };
        }
        // The guarded UPDATE matched zero rows AFTER this transaction already
        // inserted an immutable snapshot row and a durable attempt-history row.
        // better-sqlite3 commits on any normal return, so returning here would
        // durably orphan both rows. Throw instead: the transaction rolls back
        // and the caller maps this to a defined ambiguous outcome.
        const raceLost = new Error('publication_reclaim_race_lost');
        raceLost.code = 'PUBLICATION_RECLAIM_RACE_LOST';
        throw raceLost;
      }
      return { raced: true, existing: raceExisting };
    }
    const publicationId = crypto.randomUUID();
    const ownership = createOwnershipTokens();
    storage.run(
      `INSERT INTO publication_snapshots
         (id, content_version_id, target, long_form_media_artifact_id,
          short_form_media_artifact_id, snapshot_sha256, snapshot_byte_length,
          snapshot_path, source_artifact_checksum, gate2_record_id,
          qc_evidence_json, rights_evidence_json, created_at, schema_version)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 1)`,
      [snapshotBinding.snapshotId, snapshotBinding.contentVersionId, snapshotBinding.target,
       target === 'SHORT_FORM' ? null : snapshotBinding.sourceArtifactId,
       target === 'SHORT_FORM' ? snapshotBinding.sourceArtifactId : null,
       snapshotBinding.snapshotSha256, snapshotBinding.snapshotByteLength,
       snapshotBinding.snapshotPath, mediaArtifact.artifact_checksum,
       snapshotBinding.gate2RecordId, snapshotBinding.qcEvidenceJson,
       snapshotBinding.rightsEvidenceJson, snapshotBinding.createdAt]
    );
    storage.run(
      `INSERT INTO publications
        (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count,
          created_at, updated_at, snapshot_id, attempt_token, owner_token, execution_token,
          ownership_state, state_version)
       VALUES (?, ?, ?, ?, 'PENDING', ?, 0, ?, ?, NULL, NULL, NULL, NULL, NULL, 0)`,
      [publicationId, contentVersion.id, mediaArtifact.id, provider, requestJson, nowISO(), nowISO()]
    );
    storage.run(
      `INSERT INTO publication_attempt_snapshots
         (attempt_token, publication_id, content_version_id, snapshot_id,
          attempt_number, state_version, created_at, schema_version)
       VALUES (?, ?, ?, ?, 1, 1, ?, 1)`,
      [ownership.attemptToken, publicationId, contentVersion.id, snapshotBinding.snapshotId, nowISO()]
    );
    const bound = storage.run(
      `UPDATE publications
         SET snapshot_id = ?, publication_target = ?, attempt_token = ?, owner_token = ?,
             execution_token = ?, ownership_state = '${OWNERSHIP_STATE.ACTIVE}',
             state_version = 1, attempt_count = 1, updated_at = ?
       WHERE id = ? AND snapshot_id IS NULL AND attempt_token IS NULL AND attempt_count = 0`,
      [snapshotBinding.snapshotId, snapshotBinding.target, ownership.attemptToken, ownership.ownerToken,
       ownership.executionToken, nowISO(), publicationId]
    );
    if (bound.changes !== 1) {
      throw new Error('snapshot_binding_failed');
    }
    return {
       publicationId,
       attemptToken: ownership.attemptToken,
       ownerToken: ownership.ownerToken,
       executionToken: ownership.executionToken,
       stateVersion: 1
     };
  });

  let claim;
  try {
    claim = attemptClaim(snapshotBinding);
  } catch (err) {
    // A reclaim transaction that inserted its immutable snapshot/attempt rows
    // but then lost the guarded FAILED->PENDING update must not commit those
    // orphans. It throws this tagged error; the transaction is already rolled
    // back, so report the race's current durable state instead.
    if (err.code === 'PUBLICATION_RECLAIM_RACE_LOST') {
      const freshRow = storage.get(
        'SELECT * FROM publications WHERE content_version_id = ? AND provider = ?',
        [contentVersion.id, provider]
      );
      if (freshRow?.status === PUBLICATION_STATUS.PUBLISHED) {
        return { outcome: OUTCOME.ALREADY_PUBLISHED, publication: freshRow };
      }
      if (isVisibilityMismatchRow(freshRow)) {
        return visibilityMismatchResult(freshRow);
      }
      return {
        outcome: OUTCOME.AMBIGUOUS,
        reason: 'reclaim_race_lost',
        publication: freshRow ?? null
      };
    }
    // A stale-snapshot conflict on the claim transaction: this
    // connection's deferred-transaction read snapshot (established by
    // the raceExisting SELECT above) predates a commit made elsewhere
    // in the database, so SQLite refuses the subsequent write. This is
    // a storage-level condition, not a normal claim.raced outcome, so
    // it is caught narrowly by exact SQLite error code -- every other
    // exception (including plain SQLITE_BUSY) propagates unchanged.
    if (err.code !== 'SQLITE_BUSY_SNAPSHOT') {
      throw err;
    }

    // Let the failed transaction unwind completely (it already has,
    // since storage.transaction() has returned via throw), then take a
    // fresh autocommit read -- never from inside a transaction -- to
    // see whether the conflict was actually a competing Publication
    // claimant for this exact (content_version, provider) pair.
    const freshRow = storage.get(
      'SELECT * FROM publications WHERE content_version_id = ? AND provider = ?',
      [contentVersion.id, provider]
    );

    if (freshRow) {
      // A competing claimant is responsible for the conflict. Map its
      // status exactly the same way the ordinary claim.raced path
      // below does.
      if (freshRow.status === PUBLICATION_STATUS.PUBLISHED) {
        return { outcome: OUTCOME.ALREADY_PUBLISHED, publication: freshRow };
      }
      if (isVisibilityMismatchRow(freshRow)) {
        return visibilityMismatchResult(freshRow);
      }
      return { outcome: OUTCOME.AMBIGUOUS, reason: 'concurrent_attempt_in_progress', publication: freshRow };
    }

    // No competing Publication row: the conflict must have come from
    // some other writer elsewhere in the shared SQLite database. Give
    // this attempt exactly one more try, as a brand-new transaction
    // (and therefore a fresh snapshot) -- never a general retry loop.
    try {
      claim = attemptClaim(snapshotBinding);
    } catch (retryErr) {
      if (retryErr.code !== 'SQLITE_BUSY_SNAPSHOT') {
        throw retryErr;
      }
      // The single bounded retry itself hit another stale-snapshot
      // conflict. Do not retry again and do not call the provider;
      // report a defined, reconcilable outcome instead.
      return { outcome: OUTCOME.AMBIGUOUS, reason: 'busy_snapshot_retry_exhausted', publication: null };
    }
  }

  if (claim.raced) {
    // Another run already owns this attempt. Do not call the provider
    // twice for the same content_version/provider pair; report the
    // race's current state rather than guessing.
    if (claim.existing.status === PUBLICATION_STATUS.PUBLISHED) {
      return { outcome: OUTCOME.ALREADY_PUBLISHED, publication: claim.existing };
    }
    if (isVisibilityMismatchRow(claim.existing)) {
      return visibilityMismatchResult(claim.existing);
    }
    return { outcome: OUTCOME.AMBIGUOUS, reason: 'concurrent_attempt_in_progress', publication: claim.existing };
  }

  // AUD-008 Stage 1: all subsequent provider-state and terminal writes must
  // prove the current owner/execution/attempt/version tuple. The version is
  // advanced locally after every successful provider-state CAS so the same
  // owner always writes with the latest durably committed value.
  let currentStateVersion = claim.stateVersion;

  // --- 7. Perform the external side effect via the provider adapter.
  // The publication core never inspects YouTube-specific fields on the
  // result -- only the normalized PUBLICATION_RESULT_STATUS contract. ---
  let result;
  try {
    const providerState = claim.providerStateJson
      ? JSON.parse(claim.providerStateJson)
      : null;

    const saveProviderState = (state) => {
      const serialized = state == null ? null : JSON.stringify(state);
      const expectedVersion = currentStateVersion;
      const saved = storage.run(
        `UPDATE publications
            SET provider_state_json = ?, state_version = state_version + 1, updated_at = ?
          WHERE id = ? AND ${ACTIVE_OWNERSHIP_CAS}`,
        [serialized, nowISO(), claim.publicationId,
          claim.ownerToken, claim.executionToken, claim.attemptToken, expectedVersion]
      );
      if (saved?.changes === 1) {
        currentStateVersion = expectedVersion + 1;
        return;
      }
      // Persisting state must not silently no-op (e.g. the row was moved out
      // of PENDING or another owner/version won the CAS): the adapter relies
      // on this being durable before it sends any media byte. Clearing
      // (null) against a row that already left PENDING is a legitimate
      // no-op and stays silent; the later terminal CAS still rejects a
      // stale owner.
      if (serialized !== null) {
        throw new Error('provider_state_not_persisted');
      }
    };

    result = await adapter.publish(request, {
      providerState,
      saveProviderState
    });
  } catch (err) {
    // A provider adapter throwing is a programmer/contract error (see
    // PublicationProvider.js docstring), not a normal outcome -- but we
    // still must not leave the row silently PENDING forever, and we
    // must not guess success or failure, so this is treated as
    // ambiguous and requires reconciliation like any other
    // undetermined outcome. The write is ownership-CAS guarded: if a
    // concurrent writer already changed the row, this owner does not
    // get to overwrite that state.
    const ambiguousResult = { status: PUBLICATION_RESULT_STATUS.AMBIGUOUS, provider, reconciliationInfo: { note: `adapter_threw_${err.message}` } };
    const expectedVersion = currentStateVersion;
    const owned = storage.transaction(() => {
      const update = storage.run(
        `UPDATE publications
            SET status = 'AMBIGUOUS', result_json = ?, state_version = state_version + 1, updated_at = ?
          WHERE id = ? AND ${ACTIVE_OWNERSHIP_CAS}`,
        [JSON.stringify(ambiguousResult), nowISO(), claim.publicationId,
          claim.ownerToken, claim.executionToken, claim.attemptToken, expectedVersion]
      );
      if (update.changes !== 1) return { stale: true };
      return { row: storage.get('SELECT * FROM publications WHERE id = ?', [claim.publicationId]) };
    });
    if (owned.stale) {
      return staleOwnershipWrite(storage, {
        contentVersionId: contentVersion.id,
        publicationId: claim.publicationId,
        runId,
        reason: staleOwnershipWriteReason(storage, claim, expectedVersion, 'adapter_threw_ambiguous_write'),
        nowISO
      });
    }
    currentStateVersion = expectedVersion + 1;
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.AMBIGUOUS, reason: `adapter_threw_${err.message}`
    }, nowISO);
    return { outcome: OUTCOME.AMBIGUOUS, reason: err.message, publication: owned.row };
  }

  // --- 8. Interpret the normalized result and persist accordingly. ---
  if (result.status === PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE) {
    // R-004/D6: attach additive, fail-closed candidate metadata for primary
    // publication failures only. This is NOT trusted fatality evidence and it
    // never changes ADR-0023 accounting. Production approved-kind allowlist is
    // empty, so eligible is false unless a separately approved kind is present.
    const d6 = result.d6 && typeof result.d6 === 'object'
      ? createD6CandidateMetadata(result.d6)
      : D6_INELIGIBLE_CANDIDATE;
    result = { ...result, d6: isD6ExcludedLocalFailure(result) ? D6_INELIGIBLE_CANDIDATE : d6 };

    // One Publication attempt = one confirmed EXPLICIT_FAILURE persisted as
    // FAILED. The FAILED ownership-CAS update, counter increment and (on the
    // 3rd) the quarantine record commit together; failure propagates. A
    // stale owner/version cannot consume retry budget or overwrite another
    // writer's state.
    const expectedVersion = currentStateVersion;
    const owned = storage.transaction(() => {
      const update = storage.run(
        `UPDATE publications
            SET status = 'FAILED', result_json = ?, failure_reason = ?, provider_state_json = NULL,
                ownership_state = '${OWNERSHIP_STATE.RELEASED}', state_version = state_version + 1, updated_at = ?
          WHERE id = ? AND ${ACTIVE_OWNERSHIP_CAS}`,
        [JSON.stringify(result), result.errorClass ?? 'PROVIDER_FAILURE', nowISO(), claim.publicationId,
          claim.ownerToken, claim.executionToken, claim.attemptToken, expectedVersion]
      );
      if (update.changes !== 1) return { stale: true };
      const retryResult = recordFailedAttempt(storage, {
        contentVersionId: contentVersion.id, stage: RETRY_STAGE.PUBLICATION, provider,
        reason: `publication_failed_${result.errorClass ?? 'PROVIDER_FAILURE'}`, runId, nowISO
      });
      return {
        row: storage.get('SELECT * FROM publications WHERE id = ?', [claim.publicationId]),
        retry: retryResult,
        stale: false
      };
    });
    if (owned.stale) {
      return staleOwnershipWrite(storage, {
        contentVersionId: contentVersion.id,
        publicationId: claim.publicationId,
        runId,
        reason: staleOwnershipWriteReason(storage, claim, expectedVersion, 'explicit_failure_write'),
        nowISO
      });
    }
    currentStateVersion = expectedVersion + 1;
    const { row, retry } = owned;
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.PROVIDER_FAILURE, reason: `publication_${claim.publicationId}_failed_${result.errorClass}`
    }, nowISO);
    return {
      outcome: OUTCOME.PROVIDER_FAILURE,
      reason: result.errorClass,
      publication: row,
      attempt: retry.attempt,
      quarantined: retry.quarantined,
      // Additive metadata for runner D6 eligibility gate. Not fatal evidence.
      provider,
      contentVersionId: contentVersion.id,
      d6: result.d6
    };
  }

  if (result.status === PUBLICATION_RESULT_STATUS.AMBIGUOUS) {
    // AMBIGUOUS is an application outcome, not an ownership release: the
    // row keeps its ACTIVE owner/execution/attempt tokens so the unresolved
    // attempt cannot be silently stolen or resumed from provider state.
    const expectedVersion = currentStateVersion;
    const owned = storage.transaction(() => {
      const update = storage.run(
        `UPDATE publications
            SET status = 'AMBIGUOUS', result_json = ?, state_version = state_version + 1, updated_at = ?
          WHERE id = ? AND ${ACTIVE_OWNERSHIP_CAS}`,
        [JSON.stringify(result), nowISO(), claim.publicationId,
          claim.ownerToken, claim.executionToken, claim.attemptToken, expectedVersion]
      );
      if (update.changes !== 1) return { stale: true };
      return { row: storage.get('SELECT * FROM publications WHERE id = ?', [claim.publicationId]) };
    });
    if (owned.stale) {
      return staleOwnershipWrite(storage, {
        contentVersionId: contentVersion.id,
        publicationId: claim.publicationId,
        runId,
        reason: staleOwnershipWriteReason(storage, claim, expectedVersion, 'ambiguous_write'),
        nowISO
      });
    }
    currentStateVersion = expectedVersion + 1;
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.AMBIGUOUS, reason: `publication_${claim.publicationId}_ambiguous`
    }, nowISO);
    return { outcome: OUTCOME.AMBIGUOUS, publication: owned.row };
  }

  // result.status === SUCCESS: this is the ONLY path that transitions
  // the lifecycle, and only now, with a confirmed provider item id in
  // hand (Publication v1 spec §13).
  if (result.status !== PUBLICATION_RESULT_STATUS.SUCCESS || !result.providerItemId) {
    throw new Error(`Publication provider "${provider}" returned an unrecognized or incomplete result: ${JSON.stringify(result)}`);
  }

  // --- 8.5. ADR-0030 §8 / Open Item 4 (Owner Option 2): requested PUBLIC
  // but the provider did not CONFIRM public. A returned video id alone is
  // never a successful PUBLIC publication. The upload has already
  // happened, so this is recorded as FAILED with failure_reason
  // VISIBILITY_MISMATCH -- a terminal, non-reclaimable exception to FAILED
  // (see isVisibilityMismatchRow). The provider-confirmed value (or null if
  // the provider reported none) is preserved verbatim in result_json as
  // factual evidence, together with the item id/url so the Owner can
  // reconcile manually. Deliberately NOT done here: no
  // recordFailedAttempt() (no retry budget, no quarantine), no
  // content_versions transition (stays FINAL_COMPLIANCE), no provider_item_id /
  // provider_url columns (documented as set only on PUBLISHED), no
  // follow-up call to change visibility, no second upload, no AMBIGUOUS.
  // A missing confirmed visibility fails closed the same way: PUBLIC was
  // not confirmed.
  if (request.requestedVisibility === REQUESTED_VISIBILITY_PUBLIC && result.confirmedVisibility !== REQUESTED_VISIBILITY_PUBLIC) {
    const confirmed = result.confirmedVisibility ?? null;
    const expectedVersion = currentStateVersion;
    const owned = storage.transaction(() => {
      const update = storage.run(
        `UPDATE publications
            SET status = 'FAILED', result_json = ?, failure_reason = ?, provider_state_json = NULL,
                ownership_state = '${OWNERSHIP_STATE.RELEASED}', state_version = state_version + 1, updated_at = ?
          WHERE id = ? AND ${ACTIVE_OWNERSHIP_CAS}`,
        [
          JSON.stringify({ ...result, visibilityMismatch: { requested: request.requestedVisibility, confirmed } }),
          VISIBILITY_MISMATCH_FAILURE_REASON, nowISO(), claim.publicationId,
          claim.ownerToken, claim.executionToken, claim.attemptToken, expectedVersion
        ]
      );
      if (update.changes !== 1) return { stale: true };
      return { row: storage.get('SELECT * FROM publications WHERE id = ?', [claim.publicationId]) };
    });
    if (owned.stale) {
      return staleOwnershipWrite(storage, {
        contentVersionId: contentVersion.id,
        publicationId: claim.publicationId,
        runId,
        reason: staleOwnershipWriteReason(storage, claim, expectedVersion, 'visibility_mismatch_write'),
        nowISO
      });
    }
    currentStateVersion = expectedVersion + 1;
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.PROVIDER_FAILURE,
      reason: `publication_${claim.publicationId}_failed_${VISIBILITY_MISMATCH_FAILURE_REASON}_requested_${request.requestedVisibility}_confirmed_${confirmed ?? 'none'}`
    }, nowISO);
    return { outcome: OUTCOME.VISIBILITY_MISMATCH, reason: VISIBILITY_MISMATCH_FAILURE_REASON, requestedVisibility: request.requestedVisibility, confirmedVisibility: confirmed, publication: owned.row };
  }

  const expectedVersion = currentStateVersion;
  const publishedResult = storage.transaction(() => {
    // Ownership CAS is checked FIRST: a confirmed result may only be
    // recorded by the owner/execution/version that made the attempt. A
    // stale owner must not transition content state or overwrite another
    // writer's publication row.
    const update = storage.run(
      `UPDATE publications
          SET status = 'PUBLISHED', provider_item_id = ?, provider_url = ?, result_json = ?, provider_state_json = NULL,
              ownership_state = '${OWNERSHIP_STATE.RELEASED}', state_version = state_version + 1, updated_at = ?
        WHERE id = ? AND ${ACTIVE_OWNERSHIP_CAS}`,
      [result.providerItemId, result.providerUrl ?? null, JSON.stringify(result), nowISO(), claim.publicationId,
        claim.ownerToken, claim.executionToken, claim.attemptToken, expectedVersion]
    );
    if (update.changes !== 1) return { stale: true };

    const row = storage.get('SELECT * FROM publications WHERE id = ?', [claim.publicationId]);
    const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersion.id]);
    let resultingState = cv.state;
    // ADR-0032 s16: FINAL_COMPLIANCE -> PUBLISHED is the successful-publication
    // transition (Gate 2 already verified it above, before the claim). This
    // block must NEVER throw: the provider has already CONFIRMED the upload, so
    // a local state-machine rejection here would leave a confirmed upload
    // unrecorded (the row stuck PENDING). FINAL_COMPLIANCE -> PUBLISHED is
    // always legal, so the guard below is belt-and-braces; if the state is
    // anything else (it cannot be, barring an out-of-band state edit) the
    // external truth is still recorded and the state is left exactly as it is.
    if (cv.state === 'FINAL_COMPLIANCE' && canTransition(cv.state, 'PUBLISHED')) {
      resultingState = transition(cv.state, 'PUBLISHED');
      storage.run('UPDATE content_versions SET state = ? WHERE id = ?', [resultingState, cv.id]);
    }
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.PUBLISHED, reason: `publication_${claim.publicationId}_persisted`, resultingState
    }, nowISO);
    return { row, stale: false };
  });
  if (publishedResult.stale) {
    return staleOwnershipWrite(storage, {
      contentVersionId: contentVersion.id,
      publicationId: claim.publicationId,
      runId,
      reason: staleOwnershipWriteReason(storage, claim, expectedVersion, 'published_write'),
      nowISO
    });
  }
  currentStateVersion = expectedVersion + 1;
  const published = publishedResult.row;

  // Phase 2B: thumbnail upload only NOW, after the video upload is
  // durably PUBLISHED (a confirmed provider_item_id is on the row) --
  // never before (see ../youtube/YouTubeAdapter.js#publishThumbnail's
  // own MISSING_VIDEO_ID guard as a second, defensive layer). Reuses the
  // exact `action`/`mode` already authorized for this same publish
  // action above (step 5) -- no second authorization prompt for the
  // attempt that immediately follows a fresh video upload.
  const withThumbnail = await attemptThumbnailUpload(storage, {
    publication: published, mediaArtifact, contentVersion, provider, adapter,
    action, mode, runId, nowISO,
    videoQcOptions
  });

  return { outcome: OUTCOME.PUBLISHED, publication: withThumbnail };
}

export default runPublication;