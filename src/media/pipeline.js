import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { MEDIA_STAGE, OUTCOME, DECISION_LOG_DECISION, RENDER_DEFAULTS, CAPTION_DEFAULTS, SHORT_FORM_RENDER_DEFAULTS, SHORT_FORM_CAPTION_DEFAULTS, ASR_PROVIDER, TIMING_SOURCE } from './constants.js';
import { resolveProductionForMedia } from './eligibility.js';
import { selectVisualAssets } from './visualTiming.js';
import { computeVisualSequencing, computeSequenceSlotTexts } from './visualSequencing.js';
import { resolveSceneAssignmentMode, assignAssetsForSlots } from './sceneAssignment.js';
import { computeSceneSequencing } from './sceneSequencing.js';
import { parseSceneUsageContext } from '../asset-provisioning/scenePlan.js';
import { segmentCaptions, computeCaptionTiming } from './captionTiming.js';
import { buildRenderSpec, renderSpecChecksum } from './renderSpec.js';
import { synthesizeNarration, probeDurationSeconds, assertValidNarrationWav } from './narration.js';
import { buildCaptionsFromAsr } from './asrCaptions.js';
import { resolveAsrMode, transcribeAudio, writeTranscriptArtifact } from './asrWorker.js';
import { scriptBodyToNarrationText, ScriptBodyContractError } from './scriptText.js';
import { renderSilentVideo, muxNarration, writeSrtFile } from './render.js';
import { renderSilentVideoChunked, resolveChunkedRenderEnabled, resolveChunkSeconds, renderChunkKey, preserveChunkEvidence } from './chunkedRender.js';
import { resolveShortFormMusic } from './shortMusic.js';
import { selectMusicAsset, resolveMusicMixEnabled, resolveMixParams, probeMusicFile } from './audioMix.js';
import { resolveMotionEnabled, annotateTimingWithMotion, prepareMotionClips } from './motion.js';
import { resolveSaliencyCropEnabled, computeSaliencyCropsSafe } from './saliencyCrop.js';
import { validateMediaArtifact } from './validate.js';
import { runVideoQcGate, summarizeVideoQc, writeVideoQcReport, writeFailedVideoQcReport, verifyVideoQcAnalysedBytes } from './videoQcGate.js';
import { analyzeMediaQa, resolveMediaQaEnabled, writeQaReportArtifact } from './qaWorker.js';
import { resolveFinishProfile, resolveRenderSize, finishRenderedVideo, FINISH_PROFILE } from './finish.js';
import { mediaDir, finalizeArtifact, sha256File } from './artifactStore.js';
import { selectShortFormSegment, trimVisualTiming, trimCaptionTiming } from './shortFormSelection.js';
import { AssetProvenanceRepository } from '../state/AssetProvenance.js';
import { config } from '../config/index.js';
import { traceSync, traceEvent } from '../diagnostics/trace.js';
import { isQuarantined, recordFailedAttemptIfRetryable, retryFields, FAILURE_NATURE, RETRY_STAGE } from '../state/StageRetryPolicy.js';

/** Same shape/discipline as every other stage's local logDecision helper. Media Production never transitions content_versions.state, so resultingState is always null here. */
function logDecision(storage, { runId = null, subjectType, subjectId, decision, reason }, nowISO = () => new Date().toISOString()) {
  const id = crypto.randomUUID();
  storage.run(
    `INSERT INTO decision_log
      (id, run_id, subject_type, subject_id, decision, reason, provider, config_snapshot, confidence, risk_level, resulting_state, created_at, stage)
     VALUES (?, ?, ?, ?, ?, ?, NULL, NULL, NULL, NULL, NULL, ?, ?)`,
    [id, runId, subjectType, subjectId, decision, reason, nowISO(), MEDIA_STAGE]
  );
  return id;
}

/**
 * Blocking video QC on the validated, not-yet-promoted bytes. Returns a disabled sentinel
 * when VIDEO_QC=off, otherwise the gate result ({ result, analysedSha256, blocked, disabled? }). Never throws.
 */
function runBlockingVideoQc(videoPath, stage) {
  try { return runVideoQcGate(videoPath, stage); } catch (err) {
    return { blocked: true, analysedSha256: null, result: { profile: stage, verdict: 'ERROR', passed: false, blocking: ['qc_gate_crashed'], warnings: [], defects: [], error: String(err?.message ?? err).slice(0, 500) } };
  }
}

/** Turns a post-QC byte substitution into the same fail-closed shape as a blocked QC verdict. */
function qcBytesChangedResult(gate, actualSha256) {
  const result = gate?.result ?? {};
  return {
    ...result,
    verdict: 'ERROR',
    passed: false,
    blocking: [...new Set([...(Array.isArray(result.blocking) ? result.blocking : []), 'file_changed_after_qc'])],
    error: `artifact bytes changed after QC: expected ${gate?.analysedSha256 ?? 'none'}, actual ${actualSha256}`.slice(0, 500)
  };
}

/** Records the checksum-bound QC report beside the promoted artifact plus one decision_log row. Evidence only; never throws. */
function recordVideoQc(storage, { runId, contentVersionId, gate, artifactPath, filename, stage = null }, nowISO) {
  if (!gate) return;
  try {
    if (gate.disabled) {
      logDecision(storage, {
        runId, subjectType: 'content_version', subjectId: contentVersionId,
        decision: DECISION_LOG_DECISION.VIDEO_QC_DISABLED,
        reason: stage ? `video_qc_disabled_stage_${stage}` : 'video_qc_disabled'
      }, nowISO);
      return;
    }
    const w = writeVideoQcReport({ dir: path.dirname(artifactPath), filename, result: gate.result, analysedSha256: gate.analysedSha256, artifactPath });
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersionId,
      decision: w.written ? DECISION_LOG_DECISION.VIDEO_QC_RECORDED : DECISION_LOG_DECISION.VIDEO_QC_NOT_RECORDED,
      reason: w.written ? `artifact_${w.artifactChecksum}_report_${w.checksum}_${summarizeVideoQc(gate.result)}`.slice(0, 500) : `video_qc_report_${w.reason}`
    }, nowISO);
  } catch { /* evidence-only */ }
}

/**
 * Diagnostic final-video QA (src/media/qaWorker.js). Evidence only: it can NEVER
 * change a media outcome, reject a render, touch retry state or throw. Returns
 * null when disabled (MEDIA_QA=off), otherwise { report } or { error }.
 */
function runDiagnosticQa(videoPath, context) {
  if (!resolveMediaQaEnabled()) return null;
  try {
    // The finished file is normalised to FINISH_AUDIO_TARGETS (-14 LUFS), so QA must judge it against that target.
    const finished = resolveFinishProfile() === FINISH_PROFILE.CINEMATIC;
    return { report: analyzeMediaQa(videoPath, { context: { ...context, finished_audio_target: finished } }) };
  } catch (err) {
    return { error: String(err?.message ?? err).split('\n')[0].slice(0, 200) };
  }
}

/** Adds the scene report (and a scene_alignment WARN finding when degraded) to a QA report. */
function withSceneReport(report, sceneReport) {
  if (!sceneReport) return report;
  const findings = [...(report.findings ?? [])];
  if (sceneReport.degraded) {
    findings.push({ check: 'scene_alignment', severity: 'WARN', enforced: false, detail: `scene_alignment_degraded: ${sceneReport.fallback_reason}` });
  }
  return { ...report, findings, scene_report: sceneReport, clean: report.clean && findings.length === 0 };
}

/** Writes the checksum-bound report beside the promoted artifact and records one decision_log row. Never throws. */
function recordDiagnosticQa(storage, { runId, contentVersionId, qa, artifactPath, filename, sceneReport = null }, nowISO) {
  if (!qa) return;
  try {
    let reason;
    if (qa.report) {
      const written = writeQaReportArtifact({ dir: path.dirname(artifactPath), filename, report: withSceneReport(qa.report, sceneReport), artifactPath });
      reason = written.written
        ? `artifact_${written.artifactChecksum}_report_${written.checksum}_status_${qa.report.status}`
        : `report_not_written_${written.reason}`;
      logDecision(storage, {
        runId, subjectType: 'content_version', subjectId: contentVersionId,
        decision: written.written ? DECISION_LOG_DECISION.MEDIA_QA_RECORDED : DECISION_LOG_DECISION.MEDIA_QA_NOT_RECORDED, reason
      }, nowISO);
    } else {
      logDecision(storage, {
        runId, subjectType: 'content_version', subjectId: contentVersionId,
        decision: DECISION_LOG_DECISION.MEDIA_QA_NOT_RECORDED, reason: `qa_error_${qa.error}`
      }, nowISO);
    }
  } catch { /* evidence-only: a QA persistence problem must never alter the media outcome */ }
}

/**
 * Honest scene report for the render (JSON-pure). `provisioning` is the parsed
 * SCENE_PROVISIONING_SUMMARY decision_log row, or null if none was recorded.
 * degraded = a multi-scene plan existed but the render could not be narration-aligned
 * (a deliberate single-asset configuration is NOT degraded).
 */
function buildSceneReport({ visualAssets, timing, aligned, provisioning }) {
  const counts = visualAssets.map((a) => parseSceneUsageContext(a.usage_context)?.count ?? 0);
  const planned = Math.max(provisioning?.planned_scenes ?? 0, ...counts);
  const distinct = new Set(timing.map((t) => t.asset_id)).size;
  let fallbackReason = null;
  let degraded = false;
  if (!aligned) {
    if (provisioning?.fallback_reason === 'multi_scene_disabled') fallbackReason = 'multi_scene_disabled';
    else if (planned > 1) {
      fallbackReason = visualAssets.length < 2 ? 'scene_assets_unavailable' : 'scene_sequencing_unavailable';
      degraded = true;
    } else fallbackReason = provisioning?.fallback_reason ?? 'no_scene_plan';
  }
  return {
    mode: aligned ? 'scene_aligned' : (visualAssets.length === 1 ? 'single_asset' : 'cyclic'),
    narration_aligned: aligned,
    planned_scenes: planned,
    accepted_assets: visualAssets.length,
    rendered_scenes: aligned ? timing.length : distinct,
    distinct_rendered_assets: distinct,
    fallback_reason: fallbackReason,
    degraded
  };
}

function readSceneProvisioningSummary(storage, contentVersionId) {
  try {
    const row = storage.get(
      `SELECT reason FROM decision_log WHERE subject_id = ? AND decision = 'SCENE_PROVISIONING_SUMMARY' ORDER BY created_at DESC, rowid DESC`,
      [contentVersionId]
    );
    return row ? JSON.parse(row.reason) : null;
  } catch { return null; }
}

/** D-G2 assets currently attached to this content_version, with usage_context merged in. Read-only. Identical helper to src/production/pipeline.js's own (deliberately re-implemented, per the existing per-stage decoupling convention). */
function fetchAssetsWithUsageContext(storage, contentVersionId) {
  const repo = new AssetProvenanceRepository(storage);
  const assets = repo.getAssetsForContent(contentVersionId);
  const usageRows = storage.all(
    'SELECT asset_id, usage_context FROM asset_usages WHERE content_version_id = ?',
    [contentVersionId]
  );
  const usageByAssetId = new Map(usageRows.map((u) => [u.asset_id, u.usage_context]));
  return assets.map((a) => ({ ...a, usage_context: usageByAssetId.get(a.id) ?? null }));
}

/**
 * Optional local ASR step (whisper.cpp). Returns null when ASR is disabled
 * (the default), so the default pipeline result is unchanged. Otherwise
 * returns { status, timingSource, ... } and NEVER throws: an ASR failure is
 * recorded (decision_log + trace) and media production continues with the
 * existing text-estimated caption timing -- estimated timing is never
 * labelled as ASR timing. Caption timing itself is NOT altered here; the
 * ASR segments are only exposed for the later captions pass.
 */
function runAsrStep({ storage, runId, contentVersionId, dir, narrationPath, narrationDurationSeconds, nowISO }) {
  try {
    if (resolveAsrMode() === ASR_PROVIDER.NONE) return null;
    const result = traceSync('child.asr', { provider: ASR_PROVIDER.WHISPER_CPP }, () => transcribeAudio(narrationPath, { durationSeconds: narrationDurationSeconds }));
    const artifact = writeTranscriptArtifact(dir, result, { audioPath: narrationPath });
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersionId,
      decision: DECISION_LOG_DECISION.ASR_TIMESTAMPS_RECORDED, reason: `asr_transcript_${ASR_PROVIDER.WHISPER_CPP}_${artifact.checksum}`
    }, nowISO);
    return {
      status: 'TIMESTAMPS_RECORDED', provider: result.provider, timestampsSource: TIMING_SOURCE.ASR,
      captionTimingSource: TIMING_SOURCE.TEXT_ESTIMATED,
      transcriptPath: artifact.path, transcriptChecksum: artifact.checksum,
      language: result.language, duration: result.duration, segments: result.segments
    };
  } catch (err) {
    const reason = err?.reason ?? 'ASR_UNEXPECTED_ERROR';
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersionId,
      decision: DECISION_LOG_DECISION.ASR_FAILED, reason: `asr_failed_${String(err?.message ?? err).split('\n')[0].slice(0, 300)}`
    }, nowISO);
    return { status: 'FAILED', reason, timestampsSource: null, captionTimingSource: TIMING_SOURCE.TEXT_ESTIMATED };
  }
}

/**
 * Runs Real Media Production v1 for the current Script of a content
 * item that Production MVP has already produced (Owner brief). Standalone,
 * explicitly-invoked stage — no orchestrator calls this automatically,
 * mirroring every prior stage's manual-trigger-surface convention.
 *
 * Entry precondition: content_version.state === 'PRODUCED' and a
 * `productions` row exists for it (Production MVP already ran). This
 * stage never transitions content_versions.state itself — see
 * constants.js's module docstring for why.
 *
 * @param {object} deps
 * @param {import('../storage/StorageDriver.js').StorageDriver} deps.storage
 * @param {string} deps.contentBriefId
 * @param {string} [deps.artifactsDir] - defaults to config.mediaArtifactsDir
 * @param {string} [deps.runId]
 */
export function runMediaProduction({ storage, contentBriefId, artifactsDir = config.mediaArtifactsDir, runId = null, narrationEngines = null, acceptanceEvidenceDir = null }) {
  const nowISO = () => new Date().toISOString();

  const eligibility = resolveProductionForMedia(storage, contentBriefId);
  if (!eligibility.eligible) {
    const decision = eligibility.reason === 'NO_PRODUCTION_RECORD'
      ? DECISION_LOG_DECISION.NOT_YET_PRODUCED
      : DECISION_LOG_DECISION.STRUCTURAL_FAILURE;
    logDecision(storage, {
      runId, subjectType: 'content_brief', subjectId: contentBriefId,
      decision, reason: eligibility.reason
    }, nowISO);
    const outcome = eligibility.reason === 'NO_PRODUCTION_RECORD' ? OUTCOME.NOT_YET_PRODUCED : OUTCOME.STRUCTURAL_FAILURE;
    return { outcome, reason: eligibility.reason, mediaArtifact: null };
  }
  const { contentVersion, script, production } = eligibility;

  if (contentVersion.state !== 'PRODUCED') {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.NOT_YET_PRODUCED, reason: `content_version_state_${contentVersion.state}`
    }, nowISO);
    return { outcome: OUTCOME.NOT_YET_PRODUCED, reason: contentVersion.state, mediaArtifact: null };
  }

  // A4 bounded-retry governance: a quarantined content version is refused on
  // direct invocation too (no narration/render work is started). Owner-only
  // reactivation is the sole way out.
  if (isQuarantined(storage, contentVersion.id, RETRY_STAGE.MEDIA_PRODUCTION)) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: 'QUARANTINE_REFUSED', reason: 'media_production_quarantined_owner_reactivation_required'
    }, nowISO);
    return { outcome: OUTCOME.QUARANTINED, reason: 'MEDIA_PRODUCTION_QUARANTINED', mediaArtifact: null };
  }

  // A4: NARRATION_FAILED, RENDER_FAILED, VALIDATION_FAILED and
  // ASSET_CHECKSUM_MISMATCH are the four authorized named outcome CLASSES; they
  // share ONE budget under (MEDIA_PRODUCTION, content_version_id), but a
  // failure consumes it only if its evidence establishes a transient,
  // item-specific cause (see StageRetryPolicy assessRetryEligibility).
  // ASSET_CHECKSUM_MISMATCH is deterministic by default (stored bytes differ
  // from the declared checksum: re-checking cannot change that). No site below
  // currently establishes a transient cause, so every failure is logged and
  // returned exactly as before, records no attempt, and never quarantines;
  // formal classification is Slice 3. One invocation ends in at most one
  // failure and there is no in-invocation retry of any of them. The
  // decision_log entry and the (eligible-only) counter/quarantine commit in
  // ONE transaction; a persistence error propagates.
  const failWith = (outcome, decision, logReason, resultReason, evidence) => {
    const retry = storage.transaction(() => {
      logDecision(storage, {
        runId, subjectType: 'content_version', subjectId: contentVersion.id, decision, reason: logReason
      }, nowISO);
      return recordFailedAttemptIfRetryable(storage, {
        outcome, evidence,
        subjectId: contentVersion.id, stage: RETRY_STAGE.MEDIA_PRODUCTION, reason: `${outcome}_${logReason}`, runId, nowISO
      });
    });
    return { outcome, reason: resultReason, mediaArtifact: null, ...retryFields(retry) };
  };

  // Idempotency: one media_artifacts row per content_version (UNIQUE
  // index, mirrors productions' own precedent). Already-rendered ->
  // return the existing record unchanged, never re-render.
  const existingArtifact = storage.get('SELECT * FROM media_artifacts WHERE content_version_id = ?', [contentVersion.id]);
  if (existingArtifact) {
    return { outcome: OUTCOME.ALREADY_RENDERED, mediaArtifact: existingArtifact };
  }

  // Re-check D-G2 asset rights at render time (assets may have changed
  // since Production MVP ran) — identical discipline to Production MVP's
  // own re-check. usage_restrictions free text is never parsed.
  const assets = fetchAssetsWithUsageContext(storage, contentVersion.id);
  const unsafeAsset = assets.find((a) => a.verification_status === 'DISPUTED' || a.verification_status === 'UNVERIFIED');
  if (unsafeAsset) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.ASSET_RIGHTS_BLOCKED,
      reason: `asset_${unsafeAsset.id}_verification_status_${unsafeAsset.verification_status}`
    }, nowISO);
    return { outcome: OUTCOME.ASSET_RIGHTS_BLOCKED, reason: unsafeAsset.verification_status, mediaArtifact: null };
  }

  // Checksum verification where applicable (Owner brief §15): only for
  // assets that both declare a checksum AND whose file is present on
  // disk right now — a missing file is handled explicitly below, as a
  // render precondition, not silently treated as a rights problem.
  for (const asset of assets) {
    if (asset.checksum && fs.existsSync(asset.location)) {
      const actual = sha256File(asset.location);
      if (actual !== asset.checksum) {
        return failWith(
          OUTCOME.ASSET_CHECKSUM_MISMATCH, DECISION_LOG_DECISION.ASSET_CHECKSUM_MISMATCH,
          `asset_${asset.id}_checksum_mismatch`, `asset_${asset.id}`
        );
      }
    }
  }

  const visualAssets = selectVisualAssets(assets);
  if (visualAssets.length === 0) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.NO_VISUAL_ASSETS, reason: 'no_usable_visual_assets_attached'
    }, nowISO);
    return { outcome: OUTCOME.NO_VISUAL_ASSETS, mediaArtifact: null };
  }
  const missingAsset = visualAssets.find((a) => !fs.existsSync(a.location));
  if (missingAsset) {
    return failWith(
      OUTCOME.RENDER_FAILED, DECISION_LOG_DECISION.RENDER_FAILED,
      `missing_asset_file_${missingAsset.id}`, `missing_asset_file_${missingAsset.id}`
    );
  }

  // --- Script -> Media contract (B-01 / F-4) ---
  // scripts.body is the persisted structured (JSON) script. Convert it
  // ONCE, deterministically, into the human-readable prose that both
  // narration and caption segmentation consume (src/media/scriptText.js).
  // A body that cannot be interpreted per the Script contract fails
  // explicitly here -- before any narration or render work -- rather than
  // being spoken or captioned as raw JSON. No new outcome or state is
  // introduced: this is a narration-input failure.
  let narrationText;
  try {
    narrationText = scriptBodyToNarrationText(script.body);
  } catch (err) {
    if (!(err instanceof ScriptBodyContractError)) throw err;
    return failWith(
      OUTCOME.NARRATION_FAILED, DECISION_LOG_DECISION.NARRATION_FAILED,
      `script_body_contract_violation_${err.reason}`, err.reason,
      // The stored script body is the same on every run: deterministic.
      { nature: FAILURE_NATURE.DETERMINISTIC, basis: `script_body_contract_violation_${err.reason}` }
    );
  }

  const dir = mediaDir(artifactsDir, contentVersion.id);

  // --- Narration ---
  const narrationPath = path.join(dir, 'narration.wav');
  const narrationTmpPath = path.join(dir, `.narration.wav.tmp-${process.pid}-${Date.now()}`);
  let narrationDurationSeconds;
  let narrationProvider;
  let narrationPromoted = false;
  try {
    const narrationResult = traceSync('child.narration', { textChars: narrationText?.length }, () =>
      synthesizeNarration(narrationText, narrationTmpPath, narrationEngines ? { engines: narrationEngines } : {}));
    narrationProvider = narrationResult?.provider ?? null;
    if (narrationResult?.fallbackReason) {
      logDecision(storage, {
        runId, subjectType: 'content_version', subjectId: contentVersion.id,
        decision: DECISION_LOG_DECISION.NARRATION_PROVIDER_FALLBACK, reason: `kokoro_failed_used_${narrationProvider}: ${narrationResult.fallbackReason}`
      }, nowISO);
    }
    // Validate BEFORE promotion: a truncated/empty file from a provider that
    // exited 0 must never occupy the final deterministic path. (A hard kill
    // of this process cannot reach this point at all; the temp name stays.)
    assertValidNarrationWav(narrationTmpPath);
    fs.renameSync(narrationTmpPath, narrationPath);
    narrationPromoted = true;
    narrationDurationSeconds = traceSync('child.ffprobe.narration', {}, () => probeDurationSeconds(narrationPath));
  } catch (err) {
    fs.rmSync(narrationTmpPath, { force: true });
    // Only remove the final path if THIS attempt promoted it. A failure before
    // the rename must leave an earlier valid narration.wav untouched.
    if (narrationPromoted) fs.rmSync(narrationPath, { force: true });
    return failWith(
      OUTCOME.NARRATION_FAILED, DECISION_LOG_DECISION.NARRATION_FAILED,
      `narration_failed_${err.message}`, err.message
    );
  }

  // --- Optional ASR timestamps (whisper.cpp; off unless ASR_PROVIDER is set) ---
  const asr = runAsrStep({ storage, runId, contentVersionId: contentVersion.id, dir, narrationPath, narrationDurationSeconds, nowISO });

  // --- Captions (Media Production v1.1) ---
  // Caption text is the SAME narrationText the narrator speaks (the
  // canonical Script -> Media conversion above), deterministically
  // segmented — never an LLM, never a rewrite. No caption-worthy text
  // simply renders with no subtitles, exactly as v1 did. Computed before
  // visual sequencing (below) because v1.2's sequencing uses caption
  // segment boundaries as its script-structure signal.
  const captionSegments = segmentCaptions(narrationText, CAPTION_DEFAULTS.MAX_CAPTION_LENGTH);
  let captionTiming = [];
  if (captionSegments.length > 0) {
    try {
      captionTiming = computeCaptionTiming(captionSegments, narrationDurationSeconds);
    } catch (err) {
      return failWith(
        OUTCOME.RENDER_FAILED, DECISION_LOG_DECISION.RENDER_FAILED,
        `caption_timing_failed_${err.message}`, err.message
      );
    }
  }

  // --- Caption worker: real ASR timestamps replace the text-estimated timing ---
  // Only when ASR succeeded AND its captions pass every integrity check and
  // correspond to the narration text. Any rejection keeps the text-estimated
  // timing computed above (the safe fallback) -- never a failure.
  if (asr?.status === 'TIMESTAMPS_RECORDED') {
    try {
      captionTiming = buildCaptionsFromAsr(asr.segments, narrationDurationSeconds, { narrationText });
      asr.captionTimingSource = TIMING_SOURCE.ASR;
      logDecision(storage, {
        runId, subjectType: 'content_version', subjectId: contentVersion.id,
        decision: DECISION_LOG_DECISION.CAPTIONS_FROM_ASR, reason: `captions_asr_${captionTiming.length}_segments_${asr.transcriptChecksum}`
      }, nowISO);
    } catch (err) {
      asr.captionTimingSource = TIMING_SOURCE.TEXT_ESTIMATED;
      asr.captionFallbackReason = err?.reason ?? 'CAPTION_ASR_UNEXPECTED_ERROR';
      logDecision(storage, {
        runId, subjectType: 'content_version', subjectId: contentVersion.id,
        decision: DECISION_LOG_DECISION.CAPTIONS_ASR_FALLBACK, reason: `captions_asr_fallback_${String(err?.message ?? err).split('\n')[0].slice(0, 300)}`
      }, nowISO);
    }
  }

  // --- Visual sequencing (Media Production v1.2) ---
  // Deterministic, script-aware timing: uses caption segment boundaries
  // (computed just above) as scene-cut candidates instead of a flat
  // equal-share division. Falls back to the plain equal-division
  // timeline unchanged when there's no caption structure to key off of.
  const sceneTiming = computeSceneSequencing(visualAssets, captionTiming, narrationDurationSeconds);
  // Opt-in (SCENE_RELEVANCE_ASSIGN=on|batch|batch-all|global, default off): on the
  // fallback path only (no scene plan), reorder assets so each slot gets its
  // best-ranked asset. Scene-aligned timing keeps the planned order. Off => identical to main.
  const sequencingAssets = (sceneTiming === null && resolveSceneAssignmentMode() !== 'off')
    ? assignAssetsForSlots(visualAssets, computeSequenceSlotTexts(captionTiming))
    : visualAssets;
  const sequencedTiming = sceneTiming
    ?? computeVisualSequencing(sequencingAssets, captionTiming, narrationDurationSeconds);
  const sceneReport = buildSceneReport({
    visualAssets, timing: sequencedTiming, aligned: sceneTiming !== null,
    provisioning: readSceneProvisioningSummary(storage, contentVersion.id)
  });

  // --- Ken Burns motion (worker capability; src/media/motion.js) ---
  // Runs strictly AFTER the rights/checksum/existence gates above and AFTER
  // the existing timing contract has fixed every segment's slot. It only
  // annotates still-image segments with a deterministic motion descriptor
  // (a pure function of asset_id + segment index); slots are never altered.
  // The descriptor is recorded in render_spec, so it is covered by
  // render_spec_checksum. KEN_BURNS_MOTION=off restores the plain stills.
  let visualTiming;
  try {
    visualTiming = resolveMotionEnabled() ? annotateTimingWithMotion(sequencedTiming) : sequencedTiming;
  } catch (err) {
    return failWith(
      OUTCOME.RENDER_FAILED, DECISION_LOG_DECISION.RENDER_FAILED,
      `motion_planning_failed_${err.message}`, err.message
    );
  }

  // (saliency crop integration is performed after renderSize is resolved, below)

  // --- Background music (worker capability; src/media/audioMix.js) ---
  // Only an ATTACHED asset of type 'music' is ever used, and only after the
  // all-assets rights re-check and checksum gates above have passed for it (an
  // UNVERIFIED/DISPUTED music asset already returned ASSET_RIGHTS_BLOCKED
  // before reaching this point). Nothing here selects, acquires or authorizes
  // music. Absent / switched off / file missing -> the unchanged narration-only
  // path, with the reason recorded. A present-but-undecodable file is a
  // RENDER_FAILED (never a silently degraded artifact).
  let musicMix = null;
  const musicAsset = selectMusicAsset(assets);
  if (musicAsset) {
    try {
      if (!resolveMusicMixEnabled()) {
        logDecision(storage, { runId, subjectType: 'content_version', subjectId: contentVersion.id, decision: DECISION_LOG_DECISION.MUSIC_UNAVAILABLE, reason: `music_${musicAsset.id}_mixing_disabled` }, nowISO);
      } else if (!fs.existsSync(musicAsset.location)) {
        logDecision(storage, { runId, subjectType: 'content_version', subjectId: contentVersion.id, decision: DECISION_LOG_DECISION.MUSIC_UNAVAILABLE, reason: `music_${musicAsset.id}_file_missing` }, nowISO);
      } else {
        const info = probeMusicFile(musicAsset.location);
        musicMix = {
          asset_id: musicAsset.id,
          sha256: sha256File(musicAsset.location),
          duration_seconds: info.duration_seconds,
          params: resolveMixParams()
        };
      }
    } catch (err) {
      return failWith(
        OUTCOME.RENDER_FAILED, DECISION_LOG_DECISION.RENDER_FAILED,
        `music_mix_failed_${err.message}`, err.message
      );
    }
  }

  // --- Render spec ---
  // RENDER_RESOLUTION=720 (default) | 1080. Short-form keeps its own portrait frame.
  const renderSize = resolveRenderSize();

  // Saliency crop (opt-in). Attaches per-segment crop metadata to image segments
  // before the render spec is built. Failures become pre-render ineligibility
  // (legacy centred crop), never render failures.
  if (resolveMotionEnabled() && resolveSaliencyCropEnabled()) {
    try {
      const seen = new Set();
      const images = [];
      for (const seg of visualTiming) {
        if (seg.asset_type === 'image' && !seen.has(seg.location)) {
          seen.add(seg.location);
          images.push({ path: seg.location, targetWidth: renderSize.width, targetHeight: renderSize.height });
        }
      }
      const { results } = computeSaliencyCropsSafe({ images, timeoutMs: undefined });
      const byPath = new Map((results || []).map((r) => [r.path, r]));
      visualTiming = visualTiming.map((seg) => {
        if (seg.asset_type !== 'image') return seg;
        const r = byPath.get(seg.location);
        if (!r) return seg;
        // strip any prior crop, then attach new one
        const { crop: _old, ...rest } = seg;
        if (r.strategy === 'center') {
          // pre-render ineligible: leave no crop (motion uses legacy centred crop)
          return rest;
        }
        return { ...rest, crop: r };
      });
    } catch (err) {
      // Never fail a render for a visual enhancement
    }
  }

  const renderSpec = buildRenderSpec({ contentVersion, narrationPath, narrationDurationSeconds, narrationProvider, music: musicMix, visualTiming, captions: captionTiming, width: renderSize.width, height: renderSize.height });
  const { json: renderSpecJson, checksum: renderSpecChecksumValue } = renderSpecChecksum(renderSpec);

  // --- Render configuration (bounded, resumable long-form rendering) ---
  let chunkedRender;
  let chunkSeconds = null;
  let chunkKey = null;
  try {
    chunkedRender = resolveChunkedRenderEnabled();
    if (chunkedRender) {
      chunkSeconds = resolveChunkSeconds();
      chunkKey = renderChunkKey({
        renderSpecChecksum: renderSpecChecksumValue,
        width: renderSize.width,
        height: renderSize.height,
        fps: RENDER_DEFAULTS.FPS,
        videoEncoder: RENDER_DEFAULTS.VIDEO_ENCODER,
        targetChunkSeconds: chunkSeconds
      });
    }
  } catch (err) {
    return failWith(
      OUTCOME.RENDER_FAILED, DECISION_LOG_DECISION.RENDER_FAILED,
      `render_config_failed_${err.message}`, err.message
    );
  }
  // Stable tag so motion clips and chunks are reusable after an interruption.
  const motionTag = renderSpecChecksumValue.slice(0, 20);

  // --- Render (temporary paths; only promoted to final paths after validation) ---
  const silentVideoTmpPath = path.join(dir, `.silent.tmp-${process.pid}-${Date.now()}.mp4`);
  const concatListTmpPath = path.join(dir, `.concat.tmp-${process.pid}-${Date.now()}.txt`);
  const finalVideoTmpPath = path.join(dir, `.video.tmp-${process.pid}-${Date.now()}.mp4`);
  const finalVideoPath = path.join(dir, 'video.mp4');
  // Only written for the non-chunked path; the chunked path writes one
  // chunk-local .srt per chunk so global caption timestamps stay correct.
  const captionsSrtTmpPath = !chunkedRender && captionTiming.length > 0
    ? path.join(dir, `.captions.tmp-${process.pid}-${Date.now()}.srt`)
    : null;

  const finishProfile = resolveFinishProfile();
  const finishedVideoTmpPath = `${finalVideoTmpPath}.finish.mp4`;
  let motionClips = null;
  let chunkedResult = null;
  let renderCompleted = false;
  try {
    if (captionsSrtTmpPath) {
      writeSrtFile(captionTiming, captionsSrtTmpPath);
    }
    // Motion clips are durable intermediates in the same media dir. A resumed
    // run reuses clips that still match their slot; a failure keeps them.
    motionClips = traceSync('child.ffmpeg.motion', { segments: visualTiming?.length }, () => prepareMotionClips({
      visualTiming,
      width: renderSize.width,
      height: renderSize.height,
      fps: RENDER_DEFAULTS.FPS,
      dir,
      tag: motionTag,
      videoEncoder: RENDER_DEFAULTS.VIDEO_ENCODER,
      resume: true
    }));
    if (chunkedRender) {
      chunkedResult = traceSync('child.ffmpeg.render.chunked', { segments: visualTiming?.length, chunkSeconds }, () => renderSilentVideoChunked({
        visualTiming: motionClips.timing,
        captionTiming,
        width: renderSize.width,
        height: renderSize.height,
        fps: RENDER_DEFAULTS.FPS,
        videoEncoder: RENDER_DEFAULTS.VIDEO_ENCODER,
        dir,
        key: chunkKey,
        targetChunkSeconds: chunkSeconds,
        outputPath: silentVideoTmpPath,
        videoCodecName: RENDER_DEFAULTS.VIDEO_CODEC_NAME
      }));
    } else {
      traceSync('child.ffmpeg.render', { segments: visualTiming?.length }, () => renderSilentVideo({
        visualTiming: motionClips.timing,
        width: renderSize.width,
        height: renderSize.height,
        fps: RENDER_DEFAULTS.FPS,
        videoEncoder: RENDER_DEFAULTS.VIDEO_ENCODER,
        listPath: concatListTmpPath,
        outputPath: silentVideoTmpPath,
        subtitlesPath: captionsSrtTmpPath,
        durationSeconds: narrationDurationSeconds
      }));
    }
    traceSync('child.ffmpeg.mux', {}, () => muxNarration({
      silentVideoPath: silentVideoTmpPath,
      narrationPath,
      audioEncoder: RENDER_DEFAULTS.AUDIO_ENCODER,
      outputPath: finalVideoTmpPath,
      music: musicMix ? { path: musicAsset.location, narrationDurationSeconds, params: musicMix.params } : null
    }));
    // Cinematic finishing (finish.js): grade, BT.709 tags, fades, 2-pass loudness + true-peak limiter.
    // A failure is a render failure: the artifact is never silently left unfinished.
    if (finishProfile === FINISH_PROFILE.CINEMATIC) {
      traceSync('child.ffmpeg.finish', {}, () => finishRenderedVideo({ inputPath: finalVideoTmpPath, outputPath: finishedVideoTmpPath }));
      fs.renameSync(finishedVideoTmpPath, finalVideoTmpPath);
    }
    renderCompleted = true;
  } catch (err) {
    fs.rmSync(silentVideoTmpPath, { force: true });
    fs.rmSync(finalVideoTmpPath, { force: true });
    fs.rmSync(finishedVideoTmpPath, { force: true });
    return failWith(
      OUTCOME.RENDER_FAILED, DECISION_LOG_DECISION.RENDER_FAILED,
      `render_failed_${err.message}`, err.message
    );
  } finally {
    // Preserve completed chunks/clips after a failure so the next run resumes.
    if (renderCompleted) {
      // Acceptance evidence must be captured BEFORE the ordinary cleanup
      // removes the chunk directory. This is best-effort and never changes
      // render behaviour; the acceptance harness verifies the result.
      if (acceptanceEvidenceDir && chunkedResult) {
        try {
          const preserved = preserveChunkEvidence({
            chunkRoot: chunkedResult.chunkRoot,
            manifestPath: chunkedResult.manifestPath,
            destDir: path.join(acceptanceEvidenceDir, 'render')
          });
          traceEvent('child.ffmpeg.render.evidence_preserved', {
            preserved: preserved.preserved, chunkCount: preserved.chunkCount ?? 0, reason: preserved.reason ?? null
          });
        } catch (err) {
          traceEvent('child.ffmpeg.render.evidence_preserve_failed', { message: String(err?.message ?? err).slice(0, 200) });
        }
      }
      motionClips?.cleanup();
      chunkedResult?.cleanup();
    }
    fs.rmSync(finishedVideoTmpPath, { force: true });
    fs.rmSync(silentVideoTmpPath, { force: true });
    if (captionsSrtTmpPath) fs.rmSync(captionsSrtTmpPath, { force: true });
  }

  // --- Validate BEFORE persisting anything or promoting the tmp path ---
  const validation = traceSync('child.ffprobe.validate', {}, () => validateMediaArtifact(finalVideoTmpPath, {
    width: renderSize.width,
    height: renderSize.height,
    videoCodecName: RENDER_DEFAULTS.VIDEO_CODEC_NAME,
    audioCodecName: RENDER_DEFAULTS.AUDIO_CODEC_NAME
  }));
  if (!validation.valid) {
    fs.rmSync(finalVideoTmpPath, { force: true });
    return failWith(
      OUTCOME.VALIDATION_FAILED, DECISION_LOG_DECISION.VALIDATION_FAILED,
      `validation_failed_${validation.reason}`, validation.reason
    );
  }

  // Blocking video QC on the validated, not-yet-promoted bytes. A blocked render is deleted, never promoted.
  const videoQc = runBlockingVideoQc(finalVideoTmpPath, 'long_form');
  if (videoQc?.blocked) {
    writeFailedVideoQcReport({ dir: path.dirname(finalVideoPath), filename: 'video-qc.failed.json', result: videoQc.result });
    fs.rmSync(finalVideoTmpPath, { force: true });
    return failWith(
      OUTCOME.VALIDATION_FAILED, DECISION_LOG_DECISION.VIDEO_QC_BLOCKED,
      `video_qc_blocked_${summarizeVideoQc(videoQc.result)}`, `video_qc_blocked_${videoQc.result.blocking.join(',')}`
    );
  }

  // Diagnostic QA on the validated, not-yet-promoted bytes (evidence only).
  const qa = runDiagnosticQa(finalVideoTmpPath, { stage: 'long_form', kenBurnsMotion: resolveMotionEnabled(), music_attached: musicMix !== null });

  // Re-verify the exact bytes immediately before promotion: QC evidence must cover the artifact we persist.
  if (!videoQc?.disabled && !verifyVideoQcAnalysedBytes(finalVideoTmpPath, videoQc?.analysedSha256)) {
    let actual = 'unreadable';
    try { actual = sha256File(finalVideoTmpPath); } catch { /* already reflected as a mismatch */ }
    const changed = qcBytesChangedResult(videoQc, actual);
    writeFailedVideoQcReport({ dir: path.dirname(finalVideoPath), filename: 'video-qc.failed.json', result: changed });
    fs.rmSync(finalVideoTmpPath, { force: true });
    return failWith(
      OUTCOME.VALIDATION_FAILED, DECISION_LOG_DECISION.VIDEO_QC_BLOCKED,
      `video_qc_blocked_${summarizeVideoQc(changed)}`, 'video_qc_blocked_file_changed_after_qc'
    );
  }

  // Validated -> promote to the final deterministic path (atomic rename).
  finalizeArtifact(finalVideoTmpPath, finalVideoPath);
  const artifactChecksum = sha256File(finalVideoPath);

  // Close the check->rename gap: the promoted bytes themselves must still be the analysed bytes.
  // A mismatch must fail before any DB row or bound success evidence is written.
  if (!videoQc?.disabled && artifactChecksum !== videoQc?.analysedSha256) {
    const changed = qcBytesChangedResult(videoQc, artifactChecksum);
    writeFailedVideoQcReport({ dir: path.dirname(finalVideoPath), filename: 'video-qc.failed.json', result: changed });
    fs.rmSync(path.join(path.dirname(finalVideoPath), 'video-qc.json'), { force: true });
    fs.rmSync(finalVideoPath, { force: true });
    return failWith(
      OUTCOME.VALIDATION_FAILED, DECISION_LOG_DECISION.VIDEO_QC_BLOCKED,
      `video_qc_blocked_${summarizeVideoQc(changed)}`, 'video_qc_blocked_file_changed_after_qc'
    );
  }

  const outcome = storage.transaction(() => {
    // Re-check for a race: a concurrent run may have already inserted a
    // media_artifacts row for this content_version while this run was
    // rendering. If so, this run's file is an inconsequential duplicate
    // of what a concurrent successful run would also have produced
    // (same deterministic render spec/visual timing; narration audio
    // bytes are genuinely deterministic too, per constants.js's
    // documented espeak-ng finding) — no second DB row is inserted.
    const raceExisting = storage.get('SELECT * FROM media_artifacts WHERE content_version_id = ?', [contentVersion.id]);
    if (raceExisting) {
      return { raced: true };
    }
    const stillProduction = storage.get('SELECT * FROM productions WHERE id = ?', [production.id]);
    if (!stillProduction) {
      throw new Error(`productions row ${production.id} no longer exists; refusing to persist Media Production result.`);
    }

    const mediaArtifactId = crypto.randomUUID();
    storage.run(
      `INSERT INTO media_artifacts
        (id, production_id, content_version_id, render_spec_json, render_spec_checksum,
         narration_path, narration_duration_seconds, artifact_path, artifact_checksum,
         duration_seconds, width, height, video_codec, audio_codec, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        mediaArtifactId, production.id, contentVersion.id, renderSpecJson, renderSpecChecksumValue,
        narrationPath, narrationDurationSeconds, finalVideoPath, artifactChecksum,
        validation.duration, validation.width, validation.height, validation.videoCodec, validation.audioCodec,
        nowISO()
      ]
    );
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.RENDERED, reason: `media_artifact_persisted_${mediaArtifactId}`
    }, nowISO);
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: 'SCENE_SEQUENCING_REPORT', reason: JSON.stringify(sceneReport)
    }, nowISO);
    if (sceneReport.degraded) {
      logDecision(storage, {
        runId, subjectType: 'content_version', subjectId: contentVersion.id,
        decision: 'SCENE_ALIGNMENT_DEGRADED', reason: sceneReport.fallback_reason
      }, nowISO);
    }

    return { mediaArtifactId };
  });

  if (outcome.raced) {
    const existing = storage.get('SELECT * FROM media_artifacts WHERE content_version_id = ?', [contentVersion.id]);
    return { outcome: OUTCOME.ALREADY_RENDERED, mediaArtifact: existing ?? null, ...(asr ? { asr } : {}) };
  }

  recordVideoQc(storage, { runId, contentVersionId: contentVersion.id, gate: videoQc, artifactPath: finalVideoPath, filename: 'video-qc.json', stage: 'long_form' }, nowISO);
  recordDiagnosticQa(storage, { runId, contentVersionId: contentVersion.id, qa, artifactPath: finalVideoPath, filename: 'media-qa.json', sceneReport }, nowISO);
  const mediaArtifact = storage.get('SELECT * FROM media_artifacts WHERE id = ?', [outcome.mediaArtifactId]);
  return { outcome: OUTCOME.RENDERED, mediaArtifact, sceneReport, ...(asr ? { asr } : {}) };
}

/**
 * Short-form derivative production (v1): renders a bounded-duration,
 * vertical (1080x1920) derivative of an ALREADY-RENDERED long-form
 * media_artifacts row. Deliberately thin -- it re-reads the source's
 * own already-computed render_spec_json (visual_timing/captions/
 * narration duration) rather than recomputing anything from scratch,
 * selects a deterministic bounded segment (shortFormSelection.js), and
 * reuses the same render/mux/validate/artifact functions long-form uses
 * unmodified, just with different width/height/output-path/duration.
 *
 * No LLM, no Whisper, no "viral clip" heuristic -- this is
 * infrastructure, not content intelligence (see shortFormSelection.js).
 *
 * Entry precondition: an existing `media_artifacts` row for the
 * content_version (long-form must already be rendered). This stage
 * never transitions content_versions.state, exactly like
 * runMediaProduction above.
 *
 * @param {object} deps
 * @param {import('../storage/StorageDriver.js').StorageDriver} deps.storage
 * @param {string} deps.contentBriefId
 * @param {string} [deps.artifactsDir] - defaults to config.mediaArtifactsDir
 * @param {string} [deps.runId]
 */
export function runShortFormProduction({ storage, contentBriefId, artifactsDir = config.mediaArtifactsDir, runId = null }) {
  const nowISO = () => new Date().toISOString();

  // Same content_version resolution rule every stage uses independently
  // (content_briefs -> content_versions is a direct FK; no script/brief
  // lookup is needed here since this stage reads ONLY the long-form
  // media_artifacts row, never the script/brief themselves).
  const contentVersion = storage.get(
    'SELECT * FROM content_versions WHERE content_brief_id = ?',
    [contentBriefId]
  );
  if (!contentVersion) {
    logDecision(storage, {
      runId, subjectType: 'content_brief', subjectId: contentBriefId,
      decision: DECISION_LOG_DECISION.STRUCTURAL_FAILURE, reason: 'CONTENT_VERSION_NOT_FOUND'
    }, nowISO);
    return { outcome: OUTCOME.STRUCTURAL_FAILURE, reason: 'CONTENT_VERSION_NOT_FOUND', mediaArtifact: null };
  }

  const longFormArtifact = storage.get(
    'SELECT * FROM media_artifacts WHERE content_version_id = ?',
    [contentVersion.id]
  );
  if (!longFormArtifact) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.NOT_YET_PRODUCED, reason: 'LONG_FORM_NOT_YET_RENDERED'
    }, nowISO);
    return { outcome: OUTCOME.NOT_YET_PRODUCED, reason: 'LONG_FORM_NOT_YET_RENDERED', mediaArtifact: null };
  }

  // Idempotency: one short_form_media_artifacts row per content_version
  // (UNIQUE index, same one-row-per-subject precedent as media_artifacts
  // itself). Already-rendered -> return the existing record unchanged.
  const existingShortForm = storage.get(
    'SELECT * FROM short_form_media_artifacts WHERE content_version_id = ?',
    [contentVersion.id]
  );
  if (existingShortForm) {
    return { outcome: OUTCOME.ALREADY_RENDERED, mediaArtifact: existingShortForm };
  }

  // --- Read the source's own already-computed timing; never recompute. ---
  let sourceRenderSpec;
  try {
    sourceRenderSpec = JSON.parse(longFormArtifact.render_spec_json);
  } catch (err) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.STRUCTURAL_FAILURE, reason: `source_render_spec_unparseable_${err.message}`
    }, nowISO);
    return { outcome: OUTCOME.STRUCTURAL_FAILURE, reason: 'SOURCE_RENDER_SPEC_UNPARSEABLE', mediaArtifact: null };
  }

  const selection = selectShortFormSegment({
    visualTiming: sourceRenderSpec.visual_timing,
    captionTiming: sourceRenderSpec.captions,
    narrationDurationSeconds: sourceRenderSpec.narration?.duration_seconds,
    maxDurationSeconds: SHORT_FORM_RENDER_DEFAULTS.MAX_DURATION_SECONDS
  });
  if (!selection.selected) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.NO_VALID_SEGMENT, reason: selection.reason
    }, nowISO);
    return { outcome: OUTCOME.NO_VALID_SEGMENT, reason: selection.reason, mediaArtifact: null };
  }
  const { endSeconds } = selection;

  const shortVisualTiming = trimVisualTiming(sourceRenderSpec.visual_timing, endSeconds);
  const shortCaptionTiming = trimCaptionTiming(sourceRenderSpec.captions, endSeconds);

  // Saliency crop: recompute for the short-form (1080x1920) target. Never reuse
  // the long-form (16:9) crop rectangle.
  if (resolveMotionEnabled() && resolveSaliencyCropEnabled()) {
    try {
      const seen = new Set();
      const images = [];
      for (const seg of shortVisualTiming) {
        if (seg.asset_type === 'image' && !seen.has(seg.location)) {
          seen.add(seg.location);
          images.push({ path: seg.location, targetWidth: SHORT_FORM_RENDER_DEFAULTS.WIDTH, targetHeight: SHORT_FORM_RENDER_DEFAULTS.HEIGHT });
        }
      }
      const { results } = computeSaliencyCropsSafe({ images, timeoutMs: undefined });
      const byPath = new Map((results || []).map((r) => [r.path, r]));
      for (let i = 0; i < shortVisualTiming.length; i++) {
        const seg = shortVisualTiming[i];
        if (seg.asset_type !== 'image') continue;
        const r = byPath.get(seg.location);
        const { crop: _old, ...rest } = seg;
        if (!r || r.strategy === 'center') {
          shortVisualTiming[i] = rest;
        } else {
          shortVisualTiming[i] = { ...rest, crop: r };
        }
      }
    } catch (err) { /* noop */ }
  }

  // Background music: the short carries the same bed as its long-form source, re-verified (rights status,
  // checksum, file) from the source render spec. Any failure leaves the short narration-only, with the reason logged.
  const shortMusicDecision = resolveShortFormMusic({ storage, sourceRenderSpec });
  if (shortMusicDecision.reason) {
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.MUSIC_UNAVAILABLE, reason: `short_music_${shortMusicDecision.assetId}_${shortMusicDecision.reason}`
    }, nowISO);
  }
  const shortMusic = shortMusicDecision.music;

  // v1 always trims from 0 -- see shortFormSelection.js's module docstring
  // for why an arbitrary start offset is out of scope. The FULL narration
  // audio file is reused unchanged (never re-synthesized, never re-cut):
  // muxNarration's existing `-shortest` behavior bounds the muxed output
  // to the (shorter) trimmed visual track for us, exactly as it already
  // does for long-form.
  const renderSpec = buildRenderSpec({
    contentVersion,
    narrationPath: longFormArtifact.narration_path,
    narrationDurationSeconds: endSeconds,
    narrationProvider: sourceRenderSpec.narration?.provider ?? null,
    music: shortMusic ? sourceRenderSpec.music : null,
    visualTiming: shortVisualTiming,
    captions: shortCaptionTiming,
    width: SHORT_FORM_RENDER_DEFAULTS.WIDTH,
    height: SHORT_FORM_RENDER_DEFAULTS.HEIGHT,
    fps: RENDER_DEFAULTS.FPS,
    outputFormat: RENDER_DEFAULTS.OUTPUT_FORMAT,
    videoEncoder: RENDER_DEFAULTS.VIDEO_ENCODER,
    audioEncoder: RENDER_DEFAULTS.AUDIO_ENCODER
  });
  const { json: renderSpecJson, checksum: renderSpecChecksumValue } = renderSpecChecksum(renderSpec);

  // Same content_version directory long-form already uses (artifactStore.js
  // conventions), but a distinct deterministic filename so the two
  // artifacts never collide.
  const dir = mediaDir(artifactsDir, contentVersion.id);
  const silentVideoTmpPath = path.join(dir, `.silent-short.tmp-${process.pid}-${Date.now()}.mp4`);
  const concatListTmpPath = path.join(dir, `.concat-short.tmp-${process.pid}-${Date.now()}.txt`);
  const finalVideoTmpPath = path.join(dir, `.video-short.tmp-${process.pid}-${Date.now()}.mp4`);
  const finalVideoPath = path.join(dir, 'video-short.mp4');
  const captionsSrtTmpPath = shortCaptionTiming.length > 0
    ? path.join(dir, `.captions-short.tmp-${process.pid}-${Date.now()}.srt`)
    : null;

  let shortMotionClips = null;
  const shortFinishedTmpPath = `${finalVideoTmpPath}.finish.mp4`;
  try {
    if (captionsSrtTmpPath) {
      writeSrtFile(shortCaptionTiming, captionsSrtTmpPath);
    }
    // Consumes the motion descriptors RECORDED in the source render_spec
    // (carried through trimVisualTiming); nothing is re-derived. A source
    // rendered without motion has no descriptors and stays plain stills.
    shortMotionClips = traceSync('child.ffmpeg.motion.short', { segments: shortVisualTiming?.length }, () => prepareMotionClips({
      visualTiming: shortVisualTiming,
      width: SHORT_FORM_RENDER_DEFAULTS.WIDTH,
      height: SHORT_FORM_RENDER_DEFAULTS.HEIGHT,
      fps: RENDER_DEFAULTS.FPS,
      dir,
      tag: `short-${process.pid}-${Date.now()}`,
      videoEncoder: RENDER_DEFAULTS.VIDEO_ENCODER
    }));
    traceSync('child.ffmpeg.render.short', { segments: shortVisualTiming?.length }, () => renderSilentVideo({
      visualTiming: shortMotionClips.timing,
      width: SHORT_FORM_RENDER_DEFAULTS.WIDTH,
      height: SHORT_FORM_RENDER_DEFAULTS.HEIGHT,
      fps: RENDER_DEFAULTS.FPS,
      videoEncoder: RENDER_DEFAULTS.VIDEO_ENCODER,
      listPath: concatListTmpPath,
      outputPath: silentVideoTmpPath,
      subtitlesPath: captionsSrtTmpPath,
      captionStyle: {
        fontSizePx: SHORT_FORM_CAPTION_DEFAULTS.FONT_SIZE_PX,
        marginVPx: SHORT_FORM_CAPTION_DEFAULTS.MARGIN_V_PX,
        marginHPx: SHORT_FORM_CAPTION_DEFAULTS.MARGIN_H_PX
      }
    }));
    traceSync('child.ffmpeg.mux.short', {}, () => muxNarration({
      silentVideoPath: silentVideoTmpPath,
      narrationPath: longFormArtifact.narration_path,
      audioEncoder: RENDER_DEFAULTS.AUDIO_ENCODER,
      outputPath: finalVideoTmpPath,
      music: shortMusic
    }));
    // Same finishing pass as long-form (grade, BT.709 tags, fades, 2-pass -14 LUFS + true-peak
    // limiter), so a short never ships quieter or differently tagged than its long-form.
    if (resolveFinishProfile() === FINISH_PROFILE.CINEMATIC) {
      traceSync('child.ffmpeg.finish.short', {}, () => finishRenderedVideo({ inputPath: finalVideoTmpPath, outputPath: shortFinishedTmpPath }));
      fs.renameSync(shortFinishedTmpPath, finalVideoTmpPath);
    }
  } catch (err) {
    fs.rmSync(silentVideoTmpPath, { force: true });
    fs.rmSync(finalVideoTmpPath, { force: true });
    fs.rmSync(shortFinishedTmpPath, { force: true });
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.RENDER_FAILED, reason: `short_form_render_failed_${err.message}`
    }, nowISO);
    return { outcome: OUTCOME.RENDER_FAILED, reason: err.message, mediaArtifact: null };
  } finally {
    shortMotionClips?.cleanup();
    fs.rmSync(shortFinishedTmpPath, { force: true });
    fs.rmSync(silentVideoTmpPath, { force: true });
    if (captionsSrtTmpPath) fs.rmSync(captionsSrtTmpPath, { force: true });
  }

  const validation = traceSync('child.ffprobe.validate.short', {}, () => validateMediaArtifact(finalVideoTmpPath, {
    width: SHORT_FORM_RENDER_DEFAULTS.WIDTH,
    height: SHORT_FORM_RENDER_DEFAULTS.HEIGHT,
    videoCodecName: RENDER_DEFAULTS.VIDEO_CODEC_NAME,
    audioCodecName: RENDER_DEFAULTS.AUDIO_CODEC_NAME
  }));
  if (!validation.valid) {
    fs.rmSync(finalVideoTmpPath, { force: true });
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.VALIDATION_FAILED, reason: `short_form_validation_failed_${validation.reason}`
    }, nowISO);
    return { outcome: OUTCOME.VALIDATION_FAILED, reason: validation.reason, mediaArtifact: null };
  }

  const videoQc = runBlockingVideoQc(finalVideoTmpPath, 'short_form');
  if (videoQc?.blocked) {
    writeFailedVideoQcReport({ dir: path.dirname(finalVideoPath), filename: 'video-qc-short.failed.json', result: videoQc.result });
    fs.rmSync(finalVideoTmpPath, { force: true });
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.VIDEO_QC_BLOCKED, reason: `short_form_video_qc_blocked_${summarizeVideoQc(videoQc.result)}`
    }, nowISO);
    return { outcome: OUTCOME.VALIDATION_FAILED, reason: `video_qc_blocked_${videoQc.result.blocking.join(',')}`, mediaArtifact: null };
  }

  const qa = runDiagnosticQa(finalVideoTmpPath, { stage: 'short_form', kenBurnsMotion: resolveMotionEnabled(), music_attached: shortMusic !== null });

  // Same post-QC byte-binding recheck as long-form before the atomic rename.
  if (!videoQc?.disabled && !verifyVideoQcAnalysedBytes(finalVideoTmpPath, videoQc?.analysedSha256)) {
    let actual = 'unreadable';
    try { actual = sha256File(finalVideoTmpPath); } catch { /* already reflected as a mismatch */ }
    const changed = qcBytesChangedResult(videoQc, actual);
    writeFailedVideoQcReport({ dir: path.dirname(finalVideoPath), filename: 'video-qc-short.failed.json', result: changed });
    fs.rmSync(finalVideoTmpPath, { force: true });
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.VIDEO_QC_BLOCKED,
      reason: `short_form_video_qc_blocked_${summarizeVideoQc(changed)}`
    }, nowISO);
    return { outcome: OUTCOME.VALIDATION_FAILED, reason: 'video_qc_blocked_file_changed_after_qc', mediaArtifact: null };
  }

  finalizeArtifact(finalVideoTmpPath, finalVideoPath);
  const artifactChecksum = sha256File(finalVideoPath);

  // Same promoted-byte identity check as long-form: close the check->rename gap.
  if (!videoQc?.disabled && artifactChecksum !== videoQc?.analysedSha256) {
    const changed = qcBytesChangedResult(videoQc, artifactChecksum);
    writeFailedVideoQcReport({ dir: path.dirname(finalVideoPath), filename: 'video-qc-short.failed.json', result: changed });
    fs.rmSync(path.join(path.dirname(finalVideoPath), 'video-qc-short.json'), { force: true });
    fs.rmSync(finalVideoPath, { force: true });
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.VIDEO_QC_BLOCKED,
      reason: `short_form_video_qc_blocked_${summarizeVideoQc(changed)}`
    }, nowISO);
    return { outcome: OUTCOME.VALIDATION_FAILED, reason: 'video_qc_blocked_file_changed_after_qc', mediaArtifact: null };
  }

  const outcome = storage.transaction(() => {
    // Same race-safety discipline as runMediaProduction above.
    const raceExisting = storage.get('SELECT * FROM short_form_media_artifacts WHERE content_version_id = ?', [contentVersion.id]);
    if (raceExisting) {
      return { raced: true };
    }
    const stillLongForm = storage.get('SELECT * FROM media_artifacts WHERE id = ?', [longFormArtifact.id]);
    if (!stillLongForm) {
      throw new Error(`media_artifacts row ${longFormArtifact.id} no longer exists; refusing to persist short-form result.`);
    }

    const shortFormId = crypto.randomUUID();
    storage.run(
      `INSERT INTO short_form_media_artifacts
        (id, media_artifact_id, content_version_id, segment_start_seconds, segment_end_seconds,
         render_spec_json, render_spec_checksum, artifact_path, artifact_checksum,
         duration_seconds, width, height, video_codec, audio_codec, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        shortFormId, longFormArtifact.id, contentVersion.id, 0, endSeconds,
        renderSpecJson, renderSpecChecksumValue, finalVideoPath, artifactChecksum,
        validation.duration, validation.width, validation.height, validation.videoCodec, validation.audioCodec,
        nowISO()
      ]
    );
    logDecision(storage, {
      runId, subjectType: 'content_version', subjectId: contentVersion.id,
      decision: DECISION_LOG_DECISION.RENDERED, reason: `short_form_media_artifact_persisted_${shortFormId}`
    }, nowISO);

    return { shortFormId };
  });

  if (outcome.raced) {
    const existing = storage.get('SELECT * FROM short_form_media_artifacts WHERE content_version_id = ?', [contentVersion.id]);
    return { outcome: OUTCOME.ALREADY_RENDERED, mediaArtifact: existing ?? null };
  }

  recordVideoQc(storage, { runId, contentVersionId: contentVersion.id, gate: videoQc, artifactPath: finalVideoPath, filename: 'video-qc-short.json', stage: 'short_form' }, nowISO);
  recordDiagnosticQa(storage, { runId, contentVersionId: contentVersion.id, qa, artifactPath: finalVideoPath, filename: 'media-qa-short.json' }, nowISO);
  const shortFormArtifact = storage.get('SELECT * FROM short_form_media_artifacts WHERE id = ?', [outcome.shortFormId]);
  return { outcome: OUTCOME.RENDERED, mediaArtifact: shortFormArtifact };
}
