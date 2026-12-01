// Publication v1 — the provider-agnostic core that takes an already
// rendered `media_artifacts` row and, via a provider adapter (see
// ./PublicationProvider.js and ./youtube/YouTubeAdapter.js), produces a
// confirmed external publication. Publication owns this vocabulary; it
// is not shared with or imported from Media Production, Production, or
// any earlier stage.
//
// This is the ONLY stage that transitions content_versions.state from
// FINAL_COMPLIANCE -> PUBLISHED (ContentStateMachine's one legal step past
// FINAL_COMPLIANCE; ADR-0032 removed the direct PRODUCED -> PUBLISHED step so
// Gate 2 cannot be bypassed), and only after a confirmed provider result —
// never on authorization, request construction, or a successful HTTP send alone.
//
// ADR-0026 D6 (R-004): provider-wide publication failure / invocation-fatal
// handling. This module defines only additive, fail-closed D6 candidate
// metadata. The production approved-kind allowlist is intentionally empty:
// no provider-wide HTTP/API/error/text mapping is approved, and no candidate
// may enter D6 repetition counting in normal production until a separate owner
// approval adds a qualifying kind. This is an in-process API/data-flow trust
// boundary, not cryptographic provenance.

export const PUBLICATION_STAGE = 'PUBLICATION';

// Durable status values for the `publications` table (see
// 0010_publication.sql for the full meaning of each).
export const PUBLICATION_STATUS = Object.freeze({
  PENDING: 'PENDING',
  PUBLISHED: 'PUBLISHED',
  FAILED: 'FAILED',
  AMBIGUOUS: 'AMBIGUOUS'
});

// AUD-008 Stage 1: durable publication-attempt ownership state. This is
// distinct from PUBLICATION_STATUS above: AMBIGUOUS is a publication outcome,
// not an ownership release. NULL/absent means an unowned legacy row.
export const OWNERSHIP_STATE = Object.freeze({
  ACTIVE: 'ACTIVE',
  NORMAL_COMPLETION_PENDING: 'NORMAL_COMPLETION_PENDING',
  RELEASED: 'RELEASED',
  STALE_UNRESOLVED: 'STALE_UNRESOLVED'
});

// Normalized result shape a provider adapter returns from publish()
// (see ./PublicationProvider.js). The publication core interprets only
// these three, never a provider-specific shape.
export const PUBLICATION_RESULT_STATUS = Object.freeze({
  SUCCESS: 'SUCCESS',
  EXPLICIT_FAILURE: 'EXPLICIT_FAILURE',
  AMBIGUOUS: 'AMBIGUOUS'
});

// runPublication()'s outcome (distinct from PUBLICATION_STATUS, which
// is the persisted row status — mirrors the existing
// OUTCOME-vs-persisted-state split used by every prior stage).
export const OUTCOME = Object.freeze({
  STRUCTURAL_FAILURE: 'STRUCTURAL_FAILURE',
  NOT_YET_RENDERED: 'NOT_YET_RENDERED',
  INELIGIBLE_STATE: 'INELIGIBLE_STATE',
  ARTIFACT_MISSING: 'ARTIFACT_MISSING',
  ALREADY_PUBLISHED: 'ALREADY_PUBLISHED',
  // F2-G Open Decision 1 (ADR-0013 §6 "Publication redesign") — Owner
  // decision: publication-time blocking rights gate. Re-reads the
  // current assets.verification_status immediately before the D-C2
  // authorization/provider-call sequence, exactly mirroring the
  // existing ASSET_RIGHTS_BLOCKED vocabulary already used identically
  // by src/production/pipeline.js and src/media/pipeline.js (each
  // module re-declares its own copy per this repository's existing
  // per-stage decoupling convention -- this is not a new value, just
  // this module's own copy of an established cross-stage vocabulary).
  ASSET_RIGHTS_BLOCKED: 'ASSET_RIGHTS_BLOCKED',
  // ADR-0032 (Gate 2 / FINAL_COMPLIANCE) publication-boundary outcomes.
  // GATE2_NOT_AUTHORIZING: no currently valid Gate 2 PASS (the newest
  // compliance record is absent/non-PASS, or any bound value, the file
  // checksum, the policy version, the rule-ID set or an evidence reference no
  // longer matches, or the item is not in FINAL_COMPLIANCE). The `reason`
  // carries a deterministic code from compliance/constants.js NON_AUTHORIZING.
  // GATE2_POLICY_LOAD_FAILURE: the Gate 2 policy pack is missing/malformed/
  // wrong, so no PASS can be accepted. Neither outcome changes state, claims
  // a publication, or reaches authorization or the provider.
  GATE2_NOT_AUTHORIZING: 'GATE2_NOT_AUTHORIZING',
  GATE2_POLICY_LOAD_FAILURE: 'GATE2_POLICY_LOAD_FAILURE',
  // AUD-007: a fresh enforce-mode publication QC run did not authorize the
  // exact target artifact. No D-C2 grant, claim, provider call or lifecycle
  // transition may follow this outcome.
  VIDEO_QC_NOT_AUTHORIZING: 'VIDEO_QC_NOT_AUTHORIZING',
  AUTHORIZATION_DENIED: 'AUTHORIZATION_DENIED',
  PROVIDER_FAILURE: 'PROVIDER_FAILURE',
  // ADR-0030 §8: the upload happened and the provider returned an item id,
  // but the provider-confirmed visibility is not the requested PUBLIC.
  // Persisted as publications.status='FAILED' + failure_reason
  // VISIBILITY_MISMATCH (see below). Distinct from PROVIDER_FAILURE so the
  // runner's PROVIDER_FAILURE-keyed retry accounting is not consumed.
  VISIBILITY_MISMATCH: 'VISIBILITY_MISMATCH',
  QUARANTINED: 'QUARANTINED',
  AMBIGUOUS: 'AMBIGUOUS',
  // AUD-008 Stage 1: a stale owner/version/execution token failed its CAS
  // before a terminal or evidence write. No publication state was changed.
  STALE_OWNER_WRITE_REJECTED: 'STALE_OWNER_WRITE_REJECTED',
  PUBLISHED: 'PUBLISHED'
});

export const DECISION_LOG_DECISION = Object.freeze({
  STRUCTURAL_FAILURE: 'STRUCTURAL_FAILURE',
  NOT_YET_RENDERED: 'NOT_YET_RENDERED',
  INELIGIBLE_STATE: 'INELIGIBLE_STATE',
  ARTIFACT_MISSING: 'ARTIFACT_MISSING',
  ASSET_RIGHTS_BLOCKED: 'ASSET_RIGHTS_BLOCKED',
  GATE2_NOT_AUTHORIZING: 'GATE2_NOT_AUTHORIZING',
  GATE2_POLICY_LOAD_FAILURE: 'GATE2_POLICY_LOAD_FAILURE',
  // AUD-007: publication-time QC decision and refusal, written by the
  // central verifier before any external action is authorized.
  VIDEO_QC_AUTHORIZED: 'VIDEO_QC_AUTHORIZED',
  VIDEO_QC_NOT_AUTHORIZING: 'VIDEO_QC_NOT_AUTHORIZING',
  AUTHORIZATION_DENIED: 'AUTHORIZATION_DENIED',
  PROVIDER_FAILURE: 'PROVIDER_FAILURE',
  AMBIGUOUS: 'AMBIGUOUS',
  // AUD-008 Stage 1: stale ownership/CAS rejection; no state transition occurs.
  STALE_OWNER_WRITE_REJECTED: 'STALE_OWNER_WRITE_REJECTED',
  // ADR-0030 audit: which grant authorized the external action.
  AUTHORIZATION_GRANTED: 'AUTHORIZATION_GRANTED',
  INTERRUPTED_ATTEMPT: 'INTERRUPTED_ATTEMPT',
  PUBLISHED: 'PUBLISHED',
  // Phase 2B: thumbnail upload is a second, independently observable
  // external action against an already-PUBLISHED video (see
  // pipeline.js#attemptThumbnailUpload). Distinct decision values so a
  // thumbnail outcome is never conflated with the video's own
  // PROVIDER_FAILURE/AMBIGUOUS/PUBLISHED audit trail.
  THUMBNAIL_GENERATION_FAILED: 'THUMBNAIL_GENERATION_FAILED',
  THUMBNAIL_AUTHORIZATION_DENIED: 'THUMBNAIL_AUTHORIZATION_DENIED',
  // ADR-0032 A3: a thumbnail upload re-verifies Gate 2 first; a refusal
  // (including a Gate 2 policy-load failure) is recorded with this value.
  THUMBNAIL_GATE2_NOT_AUTHORIZING: 'THUMBNAIL_GATE2_NOT_AUTHORIZING',
  // AUD-007: the thumbnail retry is a separate external action and gets its
  // own fresh publication-QC decision before D-C2.
  THUMBNAIL_VIDEO_QC_NOT_AUTHORIZING: 'THUMBNAIL_VIDEO_QC_NOT_AUTHORIZING',
  THUMBNAIL_SUCCESS: 'THUMBNAIL_SUCCESS',
  THUMBNAIL_FAILURE: 'THUMBNAIL_FAILURE',
  THUMBNAIL_AMBIGUOUS: 'THUMBNAIL_AMBIGUOUS'
});

// Phase 2B: durable `publications.thumbnail_status` vocabulary -- the
// thumbnail-upload analogue of PUBLICATION_STATUS above, tracked on the
// SAME row (never a second `publications` row: see
// 0023_thumbnail_columns.sql). NULL/absent means "never attempted".
export const THUMBNAIL_STATUS = Object.freeze({
  PENDING: 'PENDING',
  SUCCESS: 'SUCCESS',
  FAILED: 'FAILED',
  AMBIGUOUS: 'AMBIGUOUS'
});

// D-C2 action-id convention (ADR-0008 §3.1.3/§3.2; matches the worked
// example already present in
// tests/unit/side-effect-authorization.test.js, 'publish:youtube:abc123'):
// authorization is granted per external action, not per run and not for
// an entire content item's future actions in the abstract — so the
// action id is scoped to this exact content_version + provider, never
// just `publish:${provider}` alone.
export function publicationActionId(provider, contentVersionId) {
  return `publish:${provider}:${contentVersionId}`;
}

// ADR-0030 §8 / Owner Open Item 4 decision (Option 2). A confirmed upload
// whose provider-returned visibility is not the requested PUBLIC is stored
// as publications.status = FAILED with this failure_reason. This is a
// NARROW, terminal exception to FAILED's otherwise-reclaimable semantics:
// the external upload already occurred, so a FAILED row with THIS reason
// is never reclaimed, re-uploaded, selected for automatic re-publication,
// or counted against the bounded retry budget. No other failure_reason is
// affected. No new lifecycle status exists.
export const VISIBILITY_MISMATCH_FAILURE_REASON = 'VISIBILITY_MISMATCH';

// Visibility values the YouTube adapter supports (ADR-0030 open item 3).
export const REQUESTED_VISIBILITY_PUBLIC = 'public';

// Short-form derivative production: which media artifact target a given
// provider id publishes. Every provider not listed here publishes the
// long-form (default) artifact -- this map only needs an entry for a
// provider that publishes the SHORT_FORM derivative instead (see
// ../media/eligibility.js's `target` param and providerRegistry.js's
// `youtube_shorts` entry, the only such provider at implementation
// time).
export const PUBLICATION_TARGET_BY_PROVIDER = Object.freeze({
  youtube_shorts: 'SHORT_FORM',
  tiktok: 'SHORT_FORM',
  facebook_reels: 'SHORT_FORM'
});

export function publicationTargetForProvider(provider) {
  return PUBLICATION_TARGET_BY_PROVIDER[provider] ?? 'LONGFORM';
}

// ---------------------------------------------------------------------------
// ADR-0026 D6 / R-004: provider-wide publication failure, invocation-fatal
// handling. All exports below are additive and fail closed.
// ---------------------------------------------------------------------------

// Canonical stage used for D6 repetition grouping (D9). Runner may execute
// `publication` or `publication:<provider>`; those are preserved separately as
// diagnostics/runnerStage, never as the repetition key.
export const D6_CANONICAL_STAGE_PUBLICATION = 'publication';

// Machine-readable local-vs-provider credential/configuration scope (D1, D2).
// These are metadata only; they never make a failure D6-eligible by themselves.
export const CREDENTIAL_SCOPE = Object.freeze({
  LOCAL_CONFIG: 'LOCAL_CONFIG',
  PROVIDER_AUTH: 'PROVIDER_AUTH'
});

// Item-specific/local failures that must never enter D6 repetition counting.
// They may still be EXPLICIT_FAILURE for ADR-0023 accounting.
// CREDENTIALS_UNAVAILABLE is intentionally NOT blanket-excluded here: adapters
// may emit it for provider-side auth/token-refresh failures with
// credentialScope === PROVIDER_AUTH. Only positively identified local-config
// failures and missing-media failures are excluded.
export const D6_EXCLUDED_LOCAL_ERROR_CLASSES = Object.freeze([
  'MEDIA_FILE_MISSING'
]);

// Production-approved D6 qualifying failure kinds. INTENTIONALLY EMPTY.
// A separate owner approval is required before any kind is added. The empty
// allowlist means no candidate enters D6 repetition counting in normal
// production. Do not add HTTP/API/error/text/status mappings here.
export const APPROVED_D6_REPETITION_KINDS = Object.freeze([]);

// Convenience Set for internal checks; frozen array above is the authoritative
// declaration. Do not mutate.
export const APPROVED_D6_REPETITION_KIND_SET = new Set(APPROVED_D6_REPETITION_KINDS);

export function isApprovedD6RepetitionKind(kind) {
  return typeof kind === 'string' && APPROVED_D6_REPETITION_KIND_SET.has(kind);
}

// Additive normalized-result metadata shape for primary publication candidates.
// This is candidate metadata only, never trusted fatality evidence.
export function createD6CandidateMetadata({ eligible = false, failureKind = null } = {}) {
  const normalizedKind = typeof failureKind === 'string' && failureKind.length > 0 ? failureKind : null;
  return Object.freeze({
    eligible: eligible === true,
    failureKind: normalizedKind
  });
}

export const D6_INELIGIBLE_CANDIDATE = createD6CandidateMetadata();

export function isD6ExcludedLocalFailure(result) {
  const errorClass = typeof result?.errorClass === 'string' ? result.errorClass : null;
  const credentialScope = typeof result?.credentialScope === 'string' ? result?.credentialScope : null;
  // Missing media is always item-specific/local for D6 purposes.
  if (D6_EXCLUDED_LOCAL_ERROR_CLASSES.includes(errorClass)) return true;
  // Only positively identified local configuration failures are excluded.
  // Provider-side auth failures (PROVIDER_AUTH) and unknown/unscoped credential
  // failures must not be excluded here; they remain subject to the normal
  // positive D6 eligibility gates and approved-kind allowlist.
  return credentialScope === CREDENTIAL_SCOPE.LOCAL_CONFIG;
}

export function isD6EligiblePrimaryPublicationCandidate(result) {
  if (!result || typeof result !== 'object') return false;
  if (result.status !== PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE) return false;
  if (isD6ExcludedLocalFailure(result)) return false;
  const d6 = result.d6;
  if (!d6 || d6.eligible !== true) return false;
  return isApprovedD6RepetitionKind(d6.failureKind);
}