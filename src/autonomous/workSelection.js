import { BRIEF_STAGE } from '../brief/constants.js';
import { FORMAT_DECISION, decisionsExcludingProvider, decisionsExcludingTarget } from '../media/formatSelection.js';
import { selectEligibleKeyClaims } from '../brief/claims.js';
import { AssetProvenanceRepository } from '../state/AssetProvenance.js';
import { VISUAL_ASSET_TYPES, MEDIA_STAGE, DECISION_LOG_DECISION as MEDIA_DECISION } from '../media/constants.js';
import { RIGHTS_VERIFICATION_STAGE, DECISION_LOG_DECISION as RIGHTS_DECISION } from '../rights-verification/constants.js';

/**
 * Work-selection queries for Autonomous Operation (checkpoint §14, Gap 1
 * in §8). Each function is a single, plain SQL SELECT against an
 * existing state/status column -- no new table, no queue, no new state
 * machine (see checkpoint §15). Every query mirrors the verified
 * state/status -> stage mapping in checkpoint §10, re-derived directly
 * from each stage's own source during this pass (see the Autonomous
 * Operation Checkpoint document for the re-verification notes).
 *
 * Each function returns the exact shape of `item` the matching stage's
 * run*() entry point in src/autonomous/runner.js expects -- never a raw
 * row, so runner.js never needs to know column names itself.
 */

export function selectEligibleResearch(storage) {
  // opportunities.status is set once at Discovery time and never
  // updated afterward (verified: no `UPDATE opportunities` anywhere in
  // src/research/pipeline.js). Dedup is therefore against the existence
  // of a research_projects row at all, matching the same
  // UNIQUE(opportunity_id) guarantee src/research/pipeline.js itself
  // relies on (createResearchProject) -- this is a pure efficiency
  // pre-filter, not a second source of truth.
  const fresh = storage
    .all(
      `SELECT id FROM opportunities
       WHERE status = 'HANDED_TO_RESEARCH'
       AND id NOT IN (SELECT opportunity_id FROM research_projects)`
    )
    .map((row) => ({ opportunityId: row.id }));
  // ADR-0039 (B4): a project left RESEARCHING (an attempt abandoned for a
  // transient/infrastructure reason, or a hard interruption) is resumable from
  // its checkpoints. It is re-selected only while (a) it is not RESEARCH-
  // quarantined and (b) resuming cannot duplicate evidence: either its
  // SOURCES_PERSISTED checkpoint exists, or it has no sources at all. A
  // pre-checkpoint partial project (sources, no checkpoint) is never selected.
  const resumable = storage
    .all(
      `SELECT rp.opportunity_id AS opportunity_id
       FROM research_projects rp
       JOIN opportunities o ON o.id = rp.opportunity_id
       WHERE rp.status = 'RESEARCHING'
       AND o.status = 'HANDED_TO_RESEARCH'
       AND NOT EXISTS (
         SELECT 1 FROM stage_retry_state s
         WHERE s.stage = 'RESEARCH' AND s.subject_id = rp.id AND s.quarantined_at IS NOT NULL
       )
       AND (
         EXISTS (SELECT 1 FROM research_checkpoints c WHERE c.research_project_id = rp.id AND c.checkpoint = 'SOURCES_PERSISTED')
         OR NOT EXISTS (SELECT 1 FROM sources x WHERE x.research_project_id = rp.id)
       )`
    )
    // Same item shape as a fresh item (the stage only needs the opportunity), so the
    // runner's eligibility signature does not change when a project row appears.
    .map((row) => ({ opportunityId: row.opportunity_id }));
  return [...fresh, ...resumable];
}

// A4 bounded-retry governance (Owner-authorized): every A4 selector below
// additionally skips subjects quarantined for THAT stage only (stage isolation:
// a quarantine under another stage, or under the same id in another stage,
// never hides an item). Each stage filters on its own identity - Brief on
// research_projects.id, Script on content_briefs.id, all others on
// content_versions.id - matching the (stage, subject_id) retry key. These are
// pure efficiency pre-filters; every stage also refuses a quarantined subject
// on direct invocation.

// Deterministic-exclusion (ADR-0026 A6 / rule 4), Brief edition. Brief's
// KEY_CLAIMS gate (createBrief: selectEligibleKeyClaims -> zero -> rejected
// NO_ELIGIBLE_KEY_CLAIMS) is a pure function of the project's persisted
// claims (VERIFIED FACT/INFERENCE, no unresolved contradiction). The
// rejection consumes no A4 attempt, writes no stage_retry_state and does not
// quarantine (it is not a generation failure), and the project stays
// RESEARCH_COMPLETE with no content_briefs row -- so nothing ever removed it
// from this selector and the runner re-selected it on every sweep/run
// (legacy projects completed before Research's NO_BRIEF_ELIGIBLE_CLAIMS
// completeness guard existed).
//
// A project is skipped only while BOTH hold: (1) the gate already logged
// decision_log stage='BRIEF_KEY_CLAIM_ELIGIBILITY' decision='REJECTED'
// reason='NO_ELIGIBLE_KEY_CLAIMS' for it (so it is evaluated once, and the
// gate still runs and logs first), and (2) it STILL has zero eligible key
// claims per the very same predicate the gate uses. If its claims later
// change so one becomes eligible, (2) fails and it is selected normally
// again. Selection-only: the gate, eligibility rules, Research state and
// retry state are unchanged and a direct createBrief still re-validates.
export function selectEligibleBriefs(storage) {
  return storage
    .all(
      `SELECT id FROM research_projects
       WHERE status = 'RESEARCH_COMPLETE'
       AND id NOT IN (
         SELECT research_project_id FROM content_briefs
         WHERE research_project_id IS NOT NULL
       )
       AND id NOT IN (SELECT subject_id FROM stage_retry_state WHERE stage = 'BRIEF' AND quarantined_at IS NOT NULL)`
    )
    .filter((row) => !isDeterministicallyKeyClaimless(storage, row.id))
    .map((row) => ({ researchProjectId: row.id }));
}

function isDeterministicallyKeyClaimless(storage, researchProjectId) {
  const logged = storage.get(
    `SELECT 1 FROM decision_log
     WHERE stage = ? AND decision = 'REJECTED' AND reason = 'NO_ELIGIBLE_KEY_CLAIMS'
       AND subject_type = 'research_project' AND subject_id = ?
     LIMIT 1`,
    [BRIEF_STAGE.KEY_CLAIM_ELIGIBILITY, researchProjectId]
  );
  if (!logged) return false;
  return selectEligibleKeyClaims(storage, researchProjectId).length === 0;
}

export function selectEligibleScripts(storage) {
  return storage
    .all(
      `SELECT content_brief_id FROM content_versions
       WHERE state = 'BRIEF_CREATED'
       AND content_brief_id NOT IN (SELECT subject_id FROM stage_retry_state WHERE stage = 'SCRIPT' AND quarantined_at IS NOT NULL)`
    )
    .map((row) => ({ contentBriefId: row.content_brief_id }));
}

// Deterministic-exclusion (ADR-0026 A6 / rule 4: a deterministic content
// failure ends in terminal/exclusion, never in re-evaluation forever). A
// Fact-check STRUCTURAL_FAILURE recorded against a specific Script (spec §11:
// decision_log stage='FACT_CHECK', decision='STRUCTURAL_FAILURE',
// subject_type='script', subject_id=scripts.id) is a pure function of that
// Script's immutable persisted claim_links and the Research claims it names,
// so re-running it can never produce a different answer. The exact Script the
// content version currently points at is therefore excluded from autonomous
// selection. This is selection-only: no lifecycle transition (spec §12: state
// stays SCRIPT_DRAFT), no fact_checks row, no stage_retry_state row and no
// quarantine (ADR-0025 §3), and runFactCheck itself is unchanged, so a direct
// invocation still re-validates and still returns STRUCTURAL_FAILURE. Keyed on
// scripts.id, so a new Script version for the same content item (a different
// id) is evaluated normally. Eligibility-level failures logged against a
// content_brief (no Script exists) are deliberately NOT excluded here.
export function selectEligibleFactChecks(storage) {
  return storage
    .all(
      `SELECT content_brief_id FROM content_versions
       WHERE state = 'SCRIPT_DRAFT'
       AND id NOT IN (SELECT subject_id FROM stage_retry_state WHERE stage = 'FACT_CHECK' AND quarantined_at IS NOT NULL)
       AND NOT EXISTS (
         SELECT 1 FROM decision_log d
         WHERE d.stage = 'FACT_CHECK'
           AND d.decision = 'STRUCTURAL_FAILURE'
           AND d.subject_type = 'script'
           AND d.subject_id = content_versions.script_id
       )`
    )
    .map((row) => ({ contentBriefId: row.content_brief_id }));
}

export function selectEligibleOriginalityChecks(storage) {
  return storage
    .all(
      `SELECT content_brief_id FROM content_versions
       WHERE state = 'FACT_CHECK'
       AND id NOT IN (SELECT subject_id FROM stage_retry_state WHERE stage = 'ORIGINALITY' AND quarantined_at IS NOT NULL)`
    )
    .map((row) => ({ contentBriefId: row.content_brief_id }));
}

export function selectEligibleQualityGates(storage) {
  return storage
    .all(
      `SELECT content_brief_id FROM content_versions
       WHERE state = 'ORIGINALITY_CHECK'
       AND id NOT IN (SELECT subject_id FROM stage_retry_state WHERE stage = 'QUALITY_GATE' AND quarantined_at IS NOT NULL)`
    )
    .map((row) => ({ contentBriefId: row.content_brief_id }));
}

export function selectEligibleProductions(storage) {
  return storage
    .all(
      `SELECT content_brief_id FROM content_versions
       WHERE state = 'PRODUCTION_READY'
       AND id NOT IN (SELECT subject_id FROM stage_retry_state WHERE stage = 'PRODUCTION' AND quarantined_at IS NOT NULL)`
    )
    .map((row) => ({ contentBriefId: row.content_brief_id }));
}

export function selectEligibleMediaProductions(storage) {
  return storage
    .all(
      `SELECT id, content_brief_id FROM content_versions
       WHERE state = 'PRODUCED'
       AND id NOT IN (SELECT subject_id FROM stage_retry_state WHERE stage = 'MEDIA_PRODUCTION' AND quarantined_at IS NOT NULL)`
    )
    .filter((row) => !isDeterministicallyAssetless(storage, row.id, { stage: MEDIA_STAGE, decision: MEDIA_DECISION.NO_VISUAL_ASSETS, visualOnly: true }))
    .map((row) => ({ contentBriefId: row.content_brief_id }));
}

// Deterministic-exclusion (ADR-0026 A6 / rule 4), assetless-PRODUCED edition
// (autonomous run 36682410614). Rights Verification and Media Production both
// select every PRODUCED content_version. For a version with no attached
// asset (Asset Provisioning found none), they can only return
// NO_ASSETS_ATTACHED / NO_VISUAL_ASSETS -- a pure function of the persisted
// attached assets -- on every sweep and every run: no A4 attempt, no state
// change, no progress (no_progress stop). The version stays PRODUCED, so
// nothing ever removed it from their selectors.
//
// A version is skipped by a stage's selector only while BOTH hold: (1) that
// stage already logged its own NO_ASSETS_ATTACHED / NO_VISUAL_ASSETS decision
// for it (so it is evaluated once, and the stage still runs and logs first),
// and (2) it STILL has no attached asset (Rights) / no attached visual asset
// and no media artifact (Media), evaluated with the same repository and
// VISUAL_ASSET_TYPES the stages use. Once any asset appears (for example a
// later Asset Provisioning attempt or an Owner reactivation succeeds) (2)
// fails and the stage is selected normally again. This deliberately does NOT
// consult Asset Provisioning's quarantine: per-stage isolation is preserved
// (a quarantine in one stage never hides an item from another). The stages'
// own checks, outcomes and logging are unchanged and remain the sole
// authority on a direct invocation.
function isDeterministicallyAssetless(storage, contentVersionId, { stage, decision, visualOnly }) {
  const logged = storage.get(
    `SELECT 1 FROM decision_log
     WHERE stage = ? AND decision = ? AND subject_type = 'content_version' AND subject_id = ?
     LIMIT 1`,
    [stage, decision, contentVersionId]
  );
  if (!logged) return false;
  if (visualOnly) {
    const rendered = storage.get('SELECT 1 FROM media_artifacts WHERE content_version_id = ? LIMIT 1', [contentVersionId]);
    if (rendered) return false;
  }
  const assets = new AssetProvenanceRepository(storage).getAssetsForContent(contentVersionId);
  const relevant = visualOnly ? assets.filter((a) => VISUAL_ASSET_TYPES.includes(a.asset_type)) : assets;
  return relevant.length === 0;
}

// Same structural precondition as selectEligibleMediaProductions
// (content_version.state === 'PRODUCED') -- Asset Provisioning's own
// eligibility.js (resolveProducedContentForProvisioning) additionally
// requires a `productions` row, which is a structural guarantee of
// state === 'PRODUCED' itself, so no extra filter is needed here. This
// is a pure efficiency pre-filter, matching the discipline used by every
// other selector in this file; Asset Provisioning's own eligibility
// check (and its own idempotency guard against re-provisioning) remains
// the sole authority and is never bypassed, duplicated, or
// second-guessed here.
export function selectEligibleAssetProvisioning(storage) {
  return storage
    .all(
      `SELECT content_brief_id FROM content_versions
       WHERE state = 'PRODUCED'
       AND id NOT IN (SELECT subject_id FROM stage_retry_state WHERE stage = 'ASSET_PROVISIONING' AND quarantined_at IS NOT NULL)`
    )
    .map((row) => ({ contentBriefId: row.content_brief_id }));
}

// Same structural precondition as selectEligibleAssetProvisioning /
// selectEligibleMediaProductions (content_version.state === 'PRODUCED')
// -- Rights Verification sits between the two in stage order but does
// not transition content_versions.state, so it shares their same
// selection query rather than a state of its own. Rights Verification's
// own eligibility check (src/rights-verification/eligibility.js,
// resolveProducedContentForRightsVerification + selectEligibleAssets)
// additionally requires a `productions` row and per-asset lazy
// re-verification gating; that remains the sole authority and is never
// bypassed, duplicated, or second-guessed here -- this is a pure
// efficiency pre-filter, matching every other selector in this file.
export function selectEligibleRightsVerification(storage) {
  return storage
    .all(`SELECT id, content_brief_id FROM content_versions WHERE state = 'PRODUCED'`)
    .filter((row) => !isDeterministicallyAssetless(storage, row.id, { stage: RIGHTS_VERIFICATION_STAGE, decision: RIGHTS_DECISION.NO_ASSETS_ATTACHED, visualOnly: false }))
    .map((row) => ({ contentBriefId: row.content_brief_id }));
}

// Latest persisted FORMAT_* decision for a content_versions row (same ordering as
// formatSelection.getFormatDecision: newest wins, so a reconsidered UNDECIDED is
// superseded by its replacement). The values are module constants, never input.
const FORMAT_DECISION_LIST_SQL = Object.values(FORMAT_DECISION).map((d) => `'${d}'`).join(', ');
function latestFormatDecisionSql() {
  return `(SELECT d.decision FROM decision_log d
            WHERE d.subject_type = 'content_version' AND d.subject_id = content_versions.id
              AND d.decision IN (${FORMAT_DECISION_LIST_SQL})
            ORDER BY d.created_at DESC, d.rowid DESC LIMIT 1)`;
}

// Short-form derivative production: the selection domain is PRODUCED or
// FINAL_COMPLIANCE items that already have a long-form media artifact but no
// short-form derivative yet. This is an efficiency pre-filter ONLY;
// runShortFormProduction (src/media/pipeline.js) is the sole authority and
// is itself idempotent (ALREADY_RENDERED when the row exists). It never
// transitions content_versions.state.
// Format decision (formatSelection.js, ADR-0040): an item whose LATEST FORMAT_*
// decision does not authorise short-form (LONG_FORM_ONLY, UNDECIDED,
// REVIEW_REQUIRED) gets no new short-form production. formatsForDecision() is
// the single authority for which decisions those are. An item with no decision
// stays eligible: the stage itself records the decision.
export function selectEligibleShortFormProductions(storage) {
  const excluded = decisionsExcludingTarget('SHORT_FORM');
  return storage
    .all(
      `SELECT content_brief_id FROM content_versions
       WHERE state IN ('PRODUCED', 'FINAL_COMPLIANCE')
       AND id IN (SELECT content_version_id FROM media_artifacts)
       AND id NOT IN (SELECT content_version_id FROM short_form_media_artifacts)
       AND COALESCE(${latestFormatDecisionSql()}, '') NOT IN (${excluded.map(() => '?').join(', ')})`,
      excluded
    )
    .map((row) => ({ contentBriefId: row.content_brief_id }));
}

// ADR-0032 (Gate 2 / FINAL_COMPLIANCE): the final-compliance stage's selection
// domain -- (A) PRODUCED items that have a media artifact, and (B)
// FINAL_COMPLIANCE items (whose PASS may have gone stale). This is an
// efficiency pre-filter ONLY: whether a PASS is currently valid needs a fresh
// policy read, an actual file checksum and current bindings, so the stage
// itself (src/compliance/pipeline.js) is the sole authority and returns
// ALREADY_VALID for a FINAL_COMPLIANCE item that needs nothing. No grandfathering:
// every qualifying PRODUCED item with a media artifact is selected.
export function selectEligibleFinalCompliance(storage) {
  return storage
    .all(
      `SELECT content_brief_id FROM content_versions
       WHERE state IN ('PRODUCED', 'FINAL_COMPLIANCE')
       AND id IN (SELECT content_version_id FROM media_artifacts)`
    )
    .map((row) => ({ contentBriefId: row.content_brief_id }));
}

export function selectEligiblePublications(storage, provider = 'youtube') {
  // Publication's own structural eligibility (src/publication/eligibility.js,
  // resolveMediaForPublication) additionally requires an existing
  // media_artifacts row for this content_version -- Media Production
  // must have already rendered and validated a real .mp4. Filtering on
  // that here is a pure efficiency pre-filter (avoid an unnecessary
  // call that would just report NOT_YET_RENDERED); Publication's own
  // eligibility check remains the sole authority and is never
  // bypassed, duplicated, or second-guessed here.
  //
  // Deliberately NOT filtered by publications.status: an item that
  // already has a FAILED publication attempt is intentionally still
  // selected here, because FAILED is documented as retryable and
  // Publication v1's own claim logic (frozen, §3/§4) is what performs
  // the actual, safe reclaim -- this query does not need to know FAILED
  // exists. The ONE exception is ADR-0030's VISIBILITY_MISMATCH (a FAILED
  // row recording an upload that already happened with a non-PUBLIC
  // provider-confirmed visibility): it is terminal for the automatic
  // workflow and is not selected again. Every other FAILED reason is
  // unchanged. An AMBIGUOUS attempt is also still selected -- Publication's
  // own guard (never auto-retried, §4) is what makes a redundant call
  // safe: it no-ops rather than mis-selecting.
  //
  // ADR-0032: publication now selects FINAL_COMPLIANCE items (a Gate 2 PASS
  // moved them there). A PRODUCED item can never be published: it is not
  // selected here for a NEW attempt, and the publication boundary
  // independently rejects it (Gate 2 runs before authorization, claim and
  // provider). The one exception is a PRODUCED item that ALREADY has a
  // publications row: it is selected only so the pipeline's existing
  // short-circuit/reconciliation (PENDING -> AMBIGUOUS, etc.) can run.
  //
  // Multi-provider publication: a PUBLISHED content_version is also
  // selected -- PUBLISHED means at least one provider has already
  // succeeded (see ../publication/constants.js), never that every
  // intended provider has. This lets a run configured for a DIFFERENT
  // provider (`provider`, sourced from deps.publication.provider by the
  // one caller -- src/autonomous/runner.js's buildStages) reach the
  // pipeline for its own, independent (content_version_id, provider)
  // attempt. It is scoped by THIS run's own provider (excluded below,
  // via a NOT EXISTS on a PUBLISHED row for exactly that provider) rather
  // than left unscoped, so a run repeatedly configured for the SAME
  // provider stops seeing an already-PUBLISHED-by-it item on the very
  // next sweep -- preserving the existing no_work/no_progress sweep
  // termination in src/autonomous/runner.js (an unscoped PUBLISHED
  // selection would otherwise never stop being "eligible," turning every
  // completed run into an infinite no-progress loop instead of a clean
  // no_work stop). This is a pure efficiency pre-filter, same as every
  // other clause here: runPublication()'s own step-3 idempotency check
  // (keyed on (content_version_id, provider), unique-indexed in
  // 0010_publication.sql) remains the actual authority and still no-ops
  // (ALREADY_PUBLISHED, no new insert) on any redundant call this filter
  // fails to catch -- it creates no duplicate row either way. A FAILED or
  // AMBIGUOUS row for THIS provider on an otherwise-PUBLISHED item is
  // still selected for reconciliation/retry, exactly as the pre-existing
  // FAILED/AMBIGUOUS handling above already does for PRODUCED items.
  // Quarantine exclusion is scoped to THIS run's own provider (0026:
  // provider-scoped PUBLICATION retry identity is (stage, subject_id,
  // provider)) -- a YouTube quarantine must never exclude Facebook
  // selection, and vice versa; each provider retries/quarantines
  // independently.
  // Format decision (formatSelection.js, ADR-0040). The item's LATEST FORMAT_*
  // decision is checked against THIS provider's publication target using
  // formatsForDecision() as the single authority:
  //   short-form providers (youtube_shorts, tiktok, facebook_reels) are excluded
  //     by LONG_FORM_ONLY, UNDECIDED and REVIEW_REQUIRED;
  //   long-form providers (youtube, mock, ...) are excluded by SHORT_FORM_ONLY
  //     and REVIEW_REQUIRED only. UNDECIDED (a missing format signal) does NOT
  //     block long-form: format decisions govern format eligibility, not
  //     content compliance, and Gate 2 / D-C2 / rights stay the publication gates.
  // The exclusion removes only items with no publications row for this
  // provider. An existing row (PENDING / AMBIGUOUS / retryable FAILED) must stay
  // selectable so the pipeline can still reconcile an attempt made before, or
  // despite, the decision -- an AMBIGUOUS upload may really be live.
  const excludedDecisions = decisionsExcludingProvider(provider);
  return storage
    .all(
      `SELECT content_brief_id FROM content_versions
       WHERE (state = 'FINAL_COMPLIANCE'
              OR (state = 'PUBLISHED' AND id NOT IN (
                    SELECT content_version_id FROM publications WHERE provider = ? AND status = 'PUBLISHED'
                  ))
              OR (state = 'PRODUCED' AND id IN (SELECT content_version_id FROM publications)))
       AND id IN (SELECT content_version_id FROM media_artifacts)
       AND id NOT IN (
             SELECT subject_id FROM stage_retry_state
             WHERE stage = 'PUBLICATION' AND provider = ? AND quarantined_at IS NOT NULL
           )
       AND id NOT IN (SELECT content_version_id FROM publications WHERE status = 'FAILED' AND failure_reason = 'VISIBILITY_MISMATCH')
       AND NOT (
             COALESCE(${latestFormatDecisionSql()}, '') IN (${excludedDecisions.map(() => '?').join(', ')})
             AND id NOT IN (SELECT content_version_id FROM publications WHERE provider = ?)
           )`,
      [provider, provider, ...excludedDecisions, provider]
    )
    .map((row) => ({ contentBriefId: row.content_brief_id }));
}