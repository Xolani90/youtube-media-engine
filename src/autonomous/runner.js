import { SystemRunRecorder } from '../state/SystemRun.js';
import { config } from '../config/index.js';
import { runResearchProject } from '../research/pipeline.js';
import { createBrief } from '../brief/pipeline.js';
import { createScript } from '../script/pipeline.js';
import { runFactCheck } from '../fact-check/pipeline.js';
import { runOriginalityCheck } from '../originality/pipeline.js';
import { runQualityGate } from '../quality-gate/pipeline.js';
import { runProduction } from '../production/pipeline.js';
import { runAssetProvisioning } from '../asset-provisioning/pipeline.js';
import { runRightsVerification } from '../rights-verification/pipeline.js';
import { runMediaProduction, runShortFormProduction } from '../media/pipeline.js';
import { runFormatAwareShortForm } from '../media/formatSelection.js';
import { runFinalCompliance } from '../compliance/pipeline.js';
import { runPublication } from '../publication/pipeline.js';
import { PROVIDER_REGISTRY } from '../publication/providerRegistry.js';
import { OUTCOME as PRODUCTION_OUTCOME } from '../production/constants.js';
import { OUTCOME as PUBLICATION_OUTCOME } from '../publication/constants.js';
import { OUTCOME as ASSET_PROVISIONING_OUTCOME } from '../asset-provisioning/constants.js';
import { OUTCOME as RIGHTS_VERIFICATION_OUTCOME } from '../rights-verification/constants.js';
import { OUTCOME as MEDIA_OUTCOME } from '../media/constants.js';
import { OUTCOME as FINAL_COMPLIANCE_OUTCOME } from '../compliance/constants.js';
import { RESEARCH_PROJECT_STATUS } from '../research/constants.js';
import { FACT_CHECK_STATUS } from '../fact-check/constants.js';
import { CHECK_RESULT as QUALITY_GATE_CHECK_RESULT } from '../quality-gate/constants.js';
import { traceAsync, traceEvent, traceEnabled } from '../diagnostics/trace.js';
import { RunOutcomeAccumulator, CALL_CLASS, TIER } from './runOutcome.js';
import { createInvocationFailureTracker } from '../state/FailureClassification.js';
import {
  D6_CANONICAL_STAGE_PUBLICATION,
  APPROVED_D6_REPETITION_KIND_SET,
  isD6ExcludedLocalFailure
} from '../publication/constants.js';
import {
  selectEligibleResearch,
  selectEligibleBriefs,
  selectEligibleScripts,
  selectEligibleFactChecks,
  selectEligibleOriginalityChecks,
  selectEligibleQualityGates,
  selectEligibleProductions,
  selectEligibleAssetProvisioning,
  selectEligibleRightsVerification,
  selectEligibleMediaProductions,
  selectEligibleShortFormProductions,
  selectEligibleFinalCompliance,
  selectEligiblePublications
} from './workSelection.js';

/**
 * Ordered list of stages the runner sweeps, in ContentStateMachine
 * order (checkpoint §9/§14). Each entry pairs a work-selection query
 * with the stage's own existing, UNMODIFIED run*() entry point -- the
 * runner never reimplements, wraps, or second-guesses stage logic
 * (checkpoint §15). `deps` is the same deps object passed to
 * runAutonomousOperation(); per-stage extra dependencies (an LLM
 * router, a research source provider, artifact directories, a
 * publication provider/adapter) are read from it here, with a
 * stage-specific override taking priority over a shared default.
 *
 * `deps.stageFns`, if provided, replaces one or more stages' actual
 * run*() entry point with a substitute of the same call signature
 * `(callArgs) => result`. This exists solely so tests can inject a
 * stage-function spy/mock per stage (checkpoint §16 item 2) without
 * touching real pipeline modules or real storage side effects; it is
 * never used by runAutonomousOperation itself in normal operation,
 * where every stage's real, unmodified run*() function is called.
 *
 * `startedMode` is the authoritative mode of this run, as returned by
 * SystemRunRecorder.start() (never the process-global config value on
 * its own -- see D-C2/ADR-0008 §3.1.1). It is forwarded only to the
 * publication stage, which is the only stage that performs a D-C2
 * external side effect.
 */
// Stage order: research -> brief -> script -> fact-check -> originality
// -> quality-gate -> production -> asset-provisioning -> rights-verification
// -> media-production -> final-compliance -> publication (checkpoint §9/§14,
// extended per ADR-0032 for the Gate 2 / FINAL_COMPLIANCE stage, inserted
// between Media Production and Publication; and extended for
// Milestone D's Asset Provisioning stage, inserted between Production and
// Media Production per its own frozen contract -- see
// src/asset-provisioning/pipeline.js -- and further extended per ADR-0013
// for Rights Verification, inserted between Asset Provisioning and Media
// Production per its own frozen contract -- see
// src/rights-verification/pipeline.js).
// A4: an item consumes its one automatic retry slot for this invocation only
// when the stage actually recorded a failed attempt (the stage result carries
// the recorded `attempt`). Outcomes that record no attempt (excluded outcomes,
// successes, refusals) never consume the slot, so their behavior is unchanged.
const recordedFailedAttempt = (result) => Number.isInteger(result?.attempt);

// ADR-0028 (WS2-A) invocation aggregation. Each stage entry exposes its
// EXISTING success contract as `isSuccess(result)`, evaluated only on a result
// that stage.run() returned normally. Everything else a stage returns
// normally (rejections, quarantines, prerequisite/not-ready and other
// contained outcomes) is a contained non-success. No new outcome vocabulary
// is introduced here; predicates read each stage's own existing constants.

function buildStages(deps, startedMode) {
  const fn = deps.stageFns ?? {};
  return [
    {
      name: 'research',
      select: selectEligibleResearch,
      // Normal completion = the pipeline ran through completeness evaluation
      // (RESEARCH_COMPLETE or INSUFFICIENT_EVIDENCE). A project that ended
      // FAILED (e.g. SOURCE_DISCOVERY_FAILED returned normally) and an
      // already-terminal replay are contained non-success.
      isSuccess: (result) =>
        result?.alreadyTerminal !== true &&
        (result?.project?.status === RESEARCH_PROJECT_STATUS.RESEARCH_COMPLETE ||
          result?.project?.status === RESEARCH_PROJECT_STATUS.INSUFFICIENT_EVIDENCE),
      // ADR-0039: only a genuine transient failure records a RESEARCH attempt
      // (the result then carries `attempt`), and that item is not retried again
      // in this invocation. Infrastructure/unclassified failures record none.
      // INSUFFICIENT_EVIDENCE is a completed evaluation with a terminal "no".
      classify: (result) =>
        result?.alreadyTerminal !== true && result?.project?.status === RESEARCH_PROJECT_STATUS.RESEARCH_COMPLETE
          ? CALL_CLASS.SUCCESS
          : result?.alreadyTerminal !== true && result?.project?.status === RESEARCH_PROJECT_STATUS.INSUFFICIENT_EVIDENCE
            ? CALL_CLASS.VERDICT
            : CALL_CLASS.FAILURE,
      consumedRetryAttempt: recordedFailedAttempt,
      // A Research item's identity is its opportunity: a fresh item has no
      // project yet, and the same item must keep one key once it has one.
      retryIdentity: (item) => item.opportunityId,
      run: (item, runId) =>
        (fn.research ?? runResearchProject)({
          storage: deps.storage,
          opportunityId: item.opportunityId,
          sourceProvider: deps.research?.sourceProvider,
          llmRouter: deps.research?.llmRouter ?? deps.llmRouter,
          policy: deps.research?.policy ?? deps.researchPolicy,
          classification: deps.research?.classification,
          retrieveImpl: deps.research?.retrieveImpl,
          fetchImpl: deps.research?.fetchImpl,
          detectContradiction: deps.research?.detectContradiction,
          runId
        })
    },
    {
      name: 'brief',
      select: selectEligibleBriefs,
      isSuccess: (result) => result?.rejected === false,
      classify: (result) =>
        result?.rejected === false ? CALL_CLASS.SUCCESS : result?.rejected === true ? CALL_CLASS.VERDICT : CALL_CLASS.FAILURE,
      consumedRetryAttempt: recordedFailedAttempt,
      run: (item, runId) =>
        (fn.brief ?? createBrief)({
          storage: deps.storage,
          researchProjectId: item.researchProjectId,
          llmRouter: deps.brief?.llmRouter ?? deps.llmRouter,
          policy: deps.brief?.policy ?? deps.briefPolicy,
          runId
        })
    },
    {
      name: 'script',
      select: selectEligibleScripts,
      isSuccess: (result) => result?.rejected === false,
      classify: (result) =>
        result?.rejected === false ? CALL_CLASS.SUCCESS : result?.rejected === true ? CALL_CLASS.VERDICT : CALL_CLASS.FAILURE,
      consumedRetryAttempt: recordedFailedAttempt,
      run: (item, runId) =>
        (fn.script ?? createScript)({
          storage: deps.storage,
          contentBriefId: item.contentBriefId,
          llmRouter: deps.script?.llmRouter ?? deps.llmRouter,
          policy: deps.script?.policy ?? deps.scriptPolicy,
          runId
        })
    },
    {
      name: 'fact-check',
      select: selectEligibleFactChecks,
      isSuccess: (result) =>
        result?.outcome === FACT_CHECK_STATUS.PASS ||
        result?.outcome === FACT_CHECK_STATUS.REVIEW ||
        result?.outcome === 'EXISTING_RESULT_RETURNED',
      // A fact-check REVIEW is a completed evaluation that holds the item.
      classify: (result) =>
        result?.outcome === FACT_CHECK_STATUS.PASS || result?.outcome === 'EXISTING_RESULT_RETURNED'
          ? CALL_CLASS.SUCCESS
          : result?.outcome === FACT_CHECK_STATUS.REVIEW ? CALL_CLASS.VERDICT : CALL_CLASS.FAILURE,
      consumedRetryAttempt: recordedFailedAttempt,
      run: (item, runId) =>
        (fn['fact-check'] ?? runFactCheck)({ storage: deps.storage, contentBriefId: item.contentBriefId, runId })
    },
    {
      name: 'originality',
      select: selectEligibleOriginalityChecks,
      isSuccess: (result) =>
        (result?.outcome === 'EVALUATED' || result?.outcome === 'EMPTY_CORPUS') && result?.transitioned === true,
      consumedRetryAttempt: recordedFailedAttempt,
      run: (item, runId) =>
        (fn.originality ?? runOriginalityCheck)({ storage: deps.storage, contentBriefId: item.contentBriefId, runId })
    },
    {
      name: 'quality-gate',
      select: selectEligibleQualityGates,
      isSuccess: (result) =>
        result?.aggregate === QUALITY_GATE_CHECK_RESULT.PASS && result?.transitioned === true,
      // A transitioned REVIEW/BLOCK aggregate is a quality rejection: a
      // completed evaluation, never an approval and never an execution failure.
      classify: (result) =>
        result?.transitioned !== true
          ? CALL_CLASS.FAILURE
          : result?.aggregate === QUALITY_GATE_CHECK_RESULT.PASS
            ? CALL_CLASS.SUCCESS
            : result?.aggregate === QUALITY_GATE_CHECK_RESULT.REVIEW || result?.aggregate === QUALITY_GATE_CHECK_RESULT.BLOCK
              ? CALL_CLASS.VERDICT
              : CALL_CLASS.FAILURE,
      consumedRetryAttempt: recordedFailedAttempt,
      run: (item, runId) =>
        (fn['quality-gate'] ?? runQualityGate)({ storage: deps.storage, contentBriefId: item.contentBriefId, runId })
    },
    {
      name: 'production',
      select: selectEligibleProductions,
      isSuccess: (result) =>
        result?.outcome === PRODUCTION_OUTCOME.PRODUCED || result?.outcome === PRODUCTION_OUTCOME.ALREADY_PRODUCED,
      // ADR-0023: a Production attempt is one runProduction() call
      // returning ARTIFACT_WRITE_FAILED; it consumes this item's single
      // automatic retry slot for the current invocation.
      consumedRetryAttempt: (result) => result?.outcome === PRODUCTION_OUTCOME.ARTIFACT_WRITE_FAILED,
      run: (item, runId) =>
        (fn.production ?? runProduction)({
          storage: deps.storage,
          contentBriefId: item.contentBriefId,
          artifactsDir: deps.production?.artifactsDir,
          runId
        })
    },
    {
      name: 'asset-provisioning',
      select: selectEligibleAssetProvisioning,
      isSuccess: (result) =>
        result?.outcome === ASSET_PROVISIONING_OUTCOME.PROVISIONED ||
        result?.outcome === ASSET_PROVISIONING_OUTCOME.ALREADY_PROVISIONED,
      consumedRetryAttempt: recordedFailedAttempt,
      run: (item, runId) =>
        (fn['asset-provisioning'] ?? runAssetProvisioning)({
          storage: deps.storage,
          contentBriefId: item.contentBriefId,
          provider: deps.assetProvisioning?.provider,
          runId
        })
    },
    {
      name: 'rights-verification',
      select: selectEligibleRightsVerification,
      isSuccess: (result) =>
        result?.outcome === RIGHTS_VERIFICATION_OUTCOME.PROCESSED ||
        result?.outcome === RIGHTS_VERIFICATION_OUTCOME.ALREADY_VERIFIED,
      run: (item, runId) =>
        (fn['rights-verification'] ?? runRightsVerification)({
          storage: deps.storage,
          contentBriefId: item.contentBriefId,
          runId
        })
    },
    {
      name: 'media-production',
      select: selectEligibleMediaProductions,
      isSuccess: (result) =>
        result?.outcome === MEDIA_OUTCOME.RENDERED || result?.outcome === MEDIA_OUTCOME.ALREADY_RENDERED,
      consumedRetryAttempt: recordedFailedAttempt,
      run: (item, runId) =>
        (fn['media-production'] ?? runMediaProduction)({
          storage: deps.storage,
          contentBriefId: item.contentBriefId,
          artifactsDir: deps.media?.artifactsDir,
          runId
        })
    },
    {
      name: 'short-form-production',
      // Optional derivative work: never decides the mandatory production result.
      tier: TIER.OPTIONAL,
      // Derives the SHORT_FORM artifact that youtube_shorts / tiktok /
      // facebook_reels publication requires (resolveMediaForPublication,
      // target SHORT_FORM). Calls the existing, unmodified
      // runShortFormProduction; never transitions content_versions.state.
      //
      // Autonomous format selection (src/media/formatSelection.js) runs first,
      // inside this stage: it records one FORMAT_* decision_log row per
      // content_version (LONG_FORM_ONLY / SHORT_FORM_ONLY / BOTH / REVIEW_REQUIRED / UNDECIDED)
      // and the derivative is produced only when the decision includes it.
      // SHORT_FORM_NOT_SELECTED and FORMAT_REVIEW_REQUIRED are normal
      // completed outcomes (the selector then skips the item), not render failures.
      select: selectEligibleShortFormProductions,
      isSuccess: (result) =>
        result?.outcome === MEDIA_OUTCOME.RENDERED ||
        result?.outcome === MEDIA_OUTCOME.ALREADY_RENDERED ||
        result?.outcome === MEDIA_OUTCOME.SHORT_FORM_NOT_SELECTED ||
        result?.outcome === MEDIA_OUTCOME.FORMAT_REVIEW_REQUIRED,
      classify: (result) =>
        result?.outcome === MEDIA_OUTCOME.RENDERED ||
        result?.outcome === MEDIA_OUTCOME.ALREADY_RENDERED ||
        result?.outcome === MEDIA_OUTCOME.SHORT_FORM_NOT_SELECTED
          ? CALL_CLASS.SUCCESS
          : result?.outcome === MEDIA_OUTCOME.FORMAT_REVIEW_REQUIRED ? CALL_CLASS.VERDICT : CALL_CLASS.FAILURE,
      // Run-local pacing only (in-memory, this invocation): a failed render or
      // validation is not repeated on every sweep. Records no durable attempt.
      consumedRetryAttempt: (result) =>
        result?.outcome === MEDIA_OUTCOME.RENDER_FAILED || result?.outcome === MEDIA_OUTCOME.VALIDATION_FAILED,
      run: (item, runId) =>
        fn['short-form-production']
          ? fn['short-form-production']({
              storage: deps.storage,
              contentBriefId: item.contentBriefId,
              artifactsDir: deps.media?.artifactsDir,
              runId
            })
          : runFormatAwareShortForm({
              storage: deps.storage,
              contentBriefId: item.contentBriefId,
              artifactsDir: deps.media?.artifactsDir,
              runId,
              produceShortForm: runShortFormProduction
            })
    },
    {
      name: 'final-compliance',
      // ADR-0032 (Gate 2). Never publishes and never touches authorization:
      // it only evaluates Gate 2, persists the compliance record and performs
      // the authorized state transition. The stage itself decides whether a
      // PASS is currently valid -- the selector is an efficiency filter.
      select: selectEligibleFinalCompliance,
      // A normal, completed Gate 2 evaluation (PASS / REVIEW / BLOCK) or an
      // item whose PASS is already valid is a normal completion. A policy-load
      // failure, an ineligible/unrendered item, or a concurrent state change
      // is a contained non-success.
      isSuccess: (result) =>
        result?.outcome === FINAL_COMPLIANCE_OUTCOME.PASS ||
        result?.outcome === FINAL_COMPLIANCE_OUTCOME.REVIEW ||
        result?.outcome === FINAL_COMPLIANCE_OUTCOME.BLOCK ||
        result?.outcome === FINAL_COMPLIANCE_OUTCOME.ALREADY_VALID,
      // PASS and ALREADY_VALID are both non-failing completions, but only a
      // NEW PASS is production clearance: RunOutcomeAccumulator counts
      // ALREADY_VALID separately (clearance.alreadyValid) and records item-level
      // linkage for PASS only. REVIEW and BLOCK are completed evaluations
      // (terminal verdicts), counted separately.
      classify: (result) =>
        result?.outcome === FINAL_COMPLIANCE_OUTCOME.PASS || result?.outcome === FINAL_COMPLIANCE_OUTCOME.ALREADY_VALID
          ? CALL_CLASS.SUCCESS
          : result?.outcome === FINAL_COMPLIANCE_OUTCOME.REVIEW || result?.outcome === FINAL_COMPLIANCE_OUTCOME.BLOCK
            ? CALL_CLASS.VERDICT
            : CALL_CLASS.FAILURE,
      run: (item, runId) =>
        (fn['final-compliance'] ?? runFinalCompliance)({
          storage: deps.storage,
          contentBriefId: item.contentBriefId,
          runId
        })
    },
    // FROZEN stage logic -- see checkpoint §3/§13. Called exactly as any
    // other caller would: same function, same parameters, no bypass of
    // assertExternalActionAllowed, no write to
    // config/authorized_external_actions.json from here. The one
    // addition, `mode: startedMode`, is not a bypass -- it is what lets
    // runPublication's existing, unmodified
    // assertExternalActionAllowed({ action, mode }) call use this run's
    // actual persisted mode (D-C2) instead of silently falling back to
    // process-global config.runMode.
    //
    // V1 production-wiring audit fix: previously this was a single stage
    // entry hardcoded to `deps.publication?.provider`, which src/index.js
    // never supplied -- so every real production invocation silently
    // published only to runPublication's own 'youtube' default, and
    // youtube_shorts/tiktok/facebook_reels were unreachable regardless of
    // how many sweeps ran. `publicationProviders` below resolves, in
    // order: an explicit multi-provider override (`deps.publication.providers`),
    // a caller-supplied single provider (`deps.publication.provider` --
    // preserves every existing single-provider test byte-for-byte,
    // including its adapter injection and the literal stage name
    // 'publication' that `result.processed` assertions and
    // `deps.stageFns.publication` key off of), or -- the real production
    // default -- `config.publicationProviderPriority` (the V1 target
    // list). One publication sub-stage is built per resolved provider so
    // a single invocation's sweep loop attempts every configured
    // provider for each eligible item; each sub-stage keeps its own
    // per-provider selection (see selectEligiblePublications in
    // workSelection.js) so a PUBLISHED item is only re-selected for a
    // provider that hasn't published it yet, preserving the sweep's
    // no_work/no_progress termination.
    ...(() => {
      const requestedProviders =
        deps.publication?.providers ??
        (deps.publication?.provider
          ? [deps.publication.provider]
          : (deps.publication?.adapter ? ['youtube'] : config.publicationProviderPriority));
      // Unlike config.publicationProviderPriority (validated against
      // PROVIDER_REGISTRY at config-load time by envPublicationProviders in
      // src/config/index.js) and deps.publication.provider (resolved by
      // runPublication itself), an explicit deps.publication.providers
      // override reached this point with no registry check at all -- an
      // unknown id would otherwise only surface as a thrown "Unknown
      // provider" error deep inside runPublication, at first-sweep time for
      // that provider, not here at stage-build time. Reject it immediately
      // instead, same as the config path.
      if (deps.publication?.providers) {
        // An explicitly-supplied empty array (`providers: []`) would
        // otherwise pass both checks below vacuously -- zero unknown ids,
        // zero duplicates -- and reach the `.map()` beyond this block with
        // zero elements, silently building zero publication stages for
        // this invocation. Reject it here, analogous to the empty-list
        // error in envPublicationProviders (src/config/index.js).
        if (deps.publication.providers.length === 0) {
          throw new Error(
            'deps.publication.providers was supplied as an empty array, which would silently ' +
            'disable all publication for this invocation. Supply at least one known provider id, ' +
            'or omit deps.publication.providers entirely to use deps.publication.provider or the ' +
            'config.publicationProviderPriority default.'
          );
        }
        const unknown = deps.publication.providers.filter(
          (id) => !Object.prototype.hasOwnProperty.call(PROVIDER_REGISTRY, id)
        );
        if (unknown.length > 0) {
          throw new Error(
            `deps.publication.providers contains unknown publication provider id(s): ${unknown.join(', ')}. ` +
            `Known provider ids: ${Object.keys(PROVIDER_REGISTRY).join(', ')}.`
          );
        }
      }
      // Defensive de-duplication: config.publicationProviderPriority is
      // already deduped at config-load time (see envPublicationProviders in
      // src/config/index.js), but a caller-supplied deps.publication.providers
      // override bypasses that validation entirely -- de-dupe here too so a
      // caller passing e.g. ['tiktok', 'tiktok'] can never build two
      // identical sub-stages racing the same (content_version, provider) row.
      const publicationProviders = [...new Set(requestedProviders)];
      const singleProvider = publicationProviders.length === 1;

      return publicationProviders.map((provider) => ({
        name: singleProvider ? 'publication' : `publication:${provider}`,
        // Optional work: publication disabled by D-C2 authorization is a
        // policy skip, never a mandatory failure and never "published".
        tier: TIER.OPTIONAL,
        select: (storage) => selectEligiblePublications(storage, provider),
        isSuccess: (result) =>
          result?.outcome === PUBLICATION_OUTCOME.PUBLISHED || result?.outcome === PUBLICATION_OUTCOME.ALREADY_PUBLISHED,
        classify: (result) =>
          result?.outcome === PUBLICATION_OUTCOME.PUBLISHED || result?.outcome === PUBLICATION_OUTCOME.ALREADY_PUBLISHED
            ? CALL_CLASS.SUCCESS
            : result?.outcome === PUBLICATION_OUTCOME.AUTHORIZATION_DENIED ? CALL_CLASS.SKIPPED_BY_POLICY : CALL_CLASS.FAILURE,
        // ADR-0023: a Publication attempt is one confirmed provider
        // EXPLICIT_FAILURE persisted as FAILED, surfaced by
        // runPublication() as OUTCOME.PROVIDER_FAILURE. AMBIGUOUS,
        // AUTHORIZATION_DENIED and every other outcome deliberately do
        // NOT consume the slot.
        consumedRetryAttempt: (result) => result?.outcome === PUBLICATION_OUTCOME.PROVIDER_FAILURE,
        run: (item, runId) =>
          (fn.publication ?? runPublication)({
            storage: deps.storage,
            contentBriefId: item.contentBriefId,
            provider,
            // An explicit test/controlled-caller adapter override only
            // applies when there is exactly one configured provider (its
            // original single-provider shape); a multi-provider fan-out
            // always resolves each provider's real adapter via
            // providerRegistry.js inside runPublication.
            adapter: singleProvider ? deps.publication?.adapter : undefined,
            requestedPublishAt: deps.publication?.requestedPublishAt,
            runId,
            mode: startedMode
          })
      }));
    })()
  ];
}

/**
 * Classifies one stage.run() result that returned normally. A stage without
 * an explicit `classify` falls back to its existing success contract
 * (isSuccess), everything else being a failure; no stage ever gets a
 * SUCCESS the stage itself did not define.
 */
function classifyCall(stage, result) {
  if (typeof stage.classify === 'function') return stage.classify(result);
  return stage.isSuccess(result) ? CALL_CLASS.SUCCESS : CALL_CLASS.FAILURE;
}

function isValidD6KindString(kind) {
  return typeof kind === 'string' && kind.length > 0 && kind.length <= 128 && kind === kind.trim() && !/[\u0000-\u001f\u007f]/.test(kind);
}

function normalizeD6ApprovedKinds(input) {
  // Test-only/internal seam. Production default remains the empty allowlist.
  // Not exposed via env/CLI/config; callers must pass an explicit in-process dep.
  // This seam must not bypass the tracker, force fatality, or inject fatal evidence.
  // Production misuse risk: a production caller could pass kinds and weaken fail-closed
  // behavior; keep this internal to controlled tests/callers.
  if (input == null) return new Set(APPROVED_D6_REPETITION_KIND_SET);
  const values = input instanceof Set ? [...input] : Array.isArray(input) ? input : null;
  if (!values) return new Set(APPROVED_D6_REPETITION_KIND_SET);
  const out = new Set();
  for (const kind of values) {
    // Accept only valid kind-shaped strings in the explicit test seam.
    if (isValidD6KindString(kind)) out.add(kind);
  }
  return out;
}

function isPrimaryPublicationStage(stageName) {
  return stageName === 'publication' || (typeof stageName === 'string' && stageName.startsWith('publication:'));
}

function evaluateD6PublicationFailure({ stage, result, d6Tracker, runId, approvedKinds }) {
  if (!isPrimaryPublicationStage(stage?.name)) return null;
  if (!result || typeof result !== 'object') return null;
  // Positive eligibility gate (fail closed). Only primary publication explicit failures.
  if (result.outcome !== PUBLICATION_OUTCOME.PROVIDER_FAILURE) return null;
  if (result.status && result.status !== 'EXPLICIT_FAILURE') return null;
  if (result.outcome === PUBLICATION_OUTCOME.AMBIGUOUS || result.ambiguous === true) return null;
  if (result.thumbnail === true || result.thumbnailOnly === true) return null;
  const d6 = result.d6;
  if (!d6 || d6.eligible !== true) return null;
  const kind = typeof d6.failureKind === 'string' ? d6.failureKind : null;
  if (!kind || !approvedKinds?.has(kind)) return null;
  const provider = typeof result.provider === 'string' && result.provider ? result.provider : null;
  const itemId = typeof result.contentVersionId === 'string' && result.contentVersionId ? result.contentVersionId : null;
  if (!provider || !itemId) return null;
  // R-004 defensive exclusion: local configuration and missing-media failures
  // must never enter D6 repetition counting, even if an upstream candidate
  // incorrectly arrives with d6.eligible === true. Exclusion is based only on
  // structured machine-readable fields: result.errorClass === 'MEDIA_FILE_MISSING'
  // or result.credentialScope === 'LOCAL_CONFIG'. A provider-side auth failure
  // is NOT excluded merely because result.errorClass === 'CREDENTIALS_UNAVAILABLE';
  // unknown/absent scope is not inferred. All positive eligibility gates above
  // and the approved-kind check still apply before tracker registration.
  if (isD6ExcludedLocalFailure(result)) return null;

  const trackerRecord = d6Tracker.classify({
    provider,
    stage: D6_CANONICAL_STAGE_PUBLICATION,
    itemId,
    outcome: typeof result.outcome === 'string' ? result.outcome : null,
    kind
  });

  if (trackerRecord.classification === 'PROVIDER_WIDE' && trackerRecord.classifiedBy === 'INVOCATION_REPETITION') {
    return {
      fatal: {
        trackerRecord,
        runId,
        provider,
        canonicalStage: D6_CANONICAL_STAGE_PUBLICATION,
        runnerStage: stage.name,
        failureKind: kind,
        triggerItemId: itemId
      }
    };
  }
  return { trackerRecord };
}

function eligibilitySignature(sweepEligible) {
  return sweepEligible
    .map(({ stage, items }) => `${stage.name}:${items.map((item) => JSON.stringify(item)).sort().join(',')}`)
    .join('|');
}

/**
 * Minimum Autonomous Operation runner (checkpoint §14, implementing Gap
 * 3 in §8). Once per invocation -- matching SchedulerDriver's own
 * documented "process is invoked once, run-to-completion, by an
 * external cron/GitHub Actions" contract, so there is no in-process
 * scheduling loop across invocations, no queue, and no new locking
 * (checkpoint §15):
 *
 * 1. Starts a system_runs record via the existing SystemRunRecorder.
 * 2. Repeatedly sweeps every stage, in ContentStateMachine order,
 *    running one plain SELECT per stage (src/autonomous/workSelection.js)
 *    to find eligible work, and invoking that stage's existing,
 *    unmodified run*() function for each eligible item -- so a single
 *    invocation carries an item through as many consecutive stages as
 *    it becomes eligible for, rather than deferring later stages to the
 *    next invocation.
 * 3. Stops the sweep loop as soon as a full sweep finds the exact same
 *    eligible-item set as the sweep before it -- this is the
 *    within-invocation infinite-loop guard: if a stage's own idempotent
 *    guard causes a call to legitimately no-op (e.g. Publication safely
 *    refusing to auto-retry an AMBIGUOUS attempt, checkpoint §4), the
 *    eligible set stops shrinking and the runner stops rather than
 *    looping forever on the same stuck item. It is not a new state
 *    machine, table, or lock -- purely a guard on this function's own
 *    loop.
 * 4. Finishes the system_runs record.
 *
 * Never touches Publication's internal claim/authorization logic, never
 * writes to config/authorized_external_actions.json, never grants
 * itself elevated permission (checkpoint §13, §15).
 *
 * @param {object} deps
 * @param {import('../storage/StorageDriver.js').StorageDriver} deps.storage
 * @param {object} [deps.llmRouter] - default LLM router for any stage below that doesn't get a more specific one
 * @param {object} [deps.researchPolicy] - default policy for Research (falls back to deps.research.policy override)
 * @param {object} [deps.briefPolicy] - default policy for Brief
 * @param {object} [deps.scriptPolicy] - default policy for Script
 * @param {object} [deps.research] - { sourceProvider, llmRouter, policy, classification, retrieveImpl, fetchImpl, detectContradiction } -- Research-stage overrides. detectContradiction defaults to the RG-02 production detector (src/research/contradictionDetector.js) when not overridden -- see src/index.js.
 * @param {object} [deps.brief] - { llmRouter, policy } -- Brief-stage overrides
 * @param {object} [deps.script] - { llmRouter, policy } -- Script-stage overrides
 * @param {object} [deps.production] - { artifactsDir }
 * @param {object} [deps.assetProvisioning] - { provider } -- Asset Provisioning-stage AssetSourceProvider override
 * @param {object} [deps.media] - { artifactsDir }
 * @param {object} [deps.publication] - { provider, providers, adapter, requestedPublishAt }. `providers` (array) fans out to one publication sub-stage per id; a single `provider` string preserves the original single-stage behavior (name 'publication', adapter override honored); neither supplied falls back to config.publicationProviderPriority (V1 production default: youtube_shorts, tiktok, facebook_reels).
 * @param {string} [deps.mode] - 'SIMULATION' | 'LIVE', forwarded to SystemRunRecorder.start(); defaults to config.runMode there
 * @param {SystemRunRecorder} [deps.systemRunRecorder] - injectable for tests; defaults to `new SystemRunRecorder(deps.storage)`
 * @param {(stageName: string, item: object, error: Error) => void} [deps.onStageError] - if provided, a thrown stage error is reported here and swallowed so the sweep continues with the next item; without it, a thrown error aborts the whole run (the system_runs record is marked FAILED) and is rethrown to the caller
 * @param {(stageName: string) => void} [deps.onStageComplete] - optional diagnostics-only hook, called after a stage's items have all been processed. Never affects execution; not used by the runner itself.
 * @param {object} [deps.stageFns] - test-only per-stage function substitutes, keyed by stage name ('research', 'brief', 'script', 'fact-check', 'originality', 'quality-gate', 'production', 'asset-provisioning', 'rights-verification', 'media-production', 'short-form-production', 'final-compliance', 'publication'). `stageFns.publication` substitutes runPublication for every publication sub-stage: with a single resolved provider the one stage is literally named 'publication'; with a multi-provider fan-out each dynamically-named sub-stage (`publication:<provider>`) still resolves its run function through this same `stageFns.publication` key (not a per-provider key) and is called with that sub-stage's own `provider` argument, so a substitute needing per-provider behavior must branch on the `provider` it receives. Never used in normal operation.
 * @returns {Promise<{ runId: string, mode: string, sweeps: number, processed: Array<{ stage: string, count: number }>, stopReason: 'no_work' | 'no_progress' }>}
 */
export async function runAutonomousOperation(deps) {
  if (!deps || !deps.storage) {
    throw new Error('runAutonomousOperation requires deps.storage');
  }
  const { storage, mode, onStageError } = deps;
  const recorder = deps.systemRunRecorder ?? new SystemRunRecorder(storage);
  // Forwarded to finish() only when the caller supplied one (see src/index.js);
  // otherwise the key is absent and the column is never touched.
  const ceilingSummaryOption = Object.prototype.hasOwnProperty.call(deps, 'ceilingSummary')
    ? { ceilingSummary: deps.ceilingSummary }
    : {};

  const { id: runId, mode: startedMode } = recorder.start(mode ? { mode } : {});
  const stages = buildStages(deps, startedMode);
  const processed = new Map(stages.map((s) => [s.name, 0]));
  let sweeps = 0;
  let stopReason = 'no_work';

  // ADR-0023 run-local retry pacing: keys `${stage.name}:${contentBriefId}`
  // of items that have already consumed their one automatic retry attempt
  // in THIS invocation. Deliberately in-memory and invocation-scoped (never
  // module-global, never persisted): it disappears when this function
  // returns, so the next autonomous invocation starts empty. The durable
  // 3-attempt counter/quarantine (StageRetryPolicy) remains authoritative.
  // The runner item identity is contentBriefId for every stage except Brief,
  // whose items are keyed by researchProjectId (no content brief exists yet).
  // It is only a pacing key: the durable counter is keyed by each stage's own
  // (stage, subject_id) identity inside the stage itself.
  const retryConsumed = new Set();

  // ADR-0028 invocation aggregation: counts of stage.run() calls that
  // returned normally in THIS invocation, and how many of those met the
  // stage's own success contract. Retry-paced skips, selector absence and
  // swallowed onStageError throws never reach the increment.
  // Completion integrity: every call is classified (SUCCESS / VERDICT /
  // SKIPPED_BY_POLICY / FAILURE), aggregated and persisted as ONE evidence
  // row with the run release (see runOutcome.js). The run status is derived
  // from those counts, never from stopReason or from "anything succeeded".
  const outcome = new RunOutcomeAccumulator();
  // R-004 D6: invocation-local tracker/fatal state only. No cross-invocation state.
  const d6Tracker = createInvocationFailureTracker({ runId });
  let d6InvocationFatal = null;
  // Test-only/internal seam (spec 14.2): narrows production-empty allowlist for
  // mechanism tests only. Not exposed via env/CLI/config. Must not bypass tracker,
  // must not force fatality directly, must not inject trusted fatal evidence.
  const d6ApprovedKinds = normalizeD6ApprovedKinds(deps?.failureClassification?.approvedKinds);
  let mandatoryThrew = false;
  const release = (status, stopReasonValue) => {
    const evidence = outcome.summarize({ mode: startedMode, stopReason: stopReasonValue, sweeps, status });
    if (typeof recorder.finishWithEvidence === 'function') {
      recorder.finishWithEvidence(runId, evidence, { stopReason: stopReasonValue, ...ceilingSummaryOption });
    } else {
      // Injected recorder without evidence support (tests only).
      recorder.finish(runId, { status: evidence.status, stopReason: stopReasonValue, ...ceilingSummaryOption });
    }
  };

  try {
    let previousSignature = null;

    for (;;) {
      if (d6InvocationFatal) {
        stopReason = 'd6_provider_wide_publication_failure';
        break;
      }
      sweeps += 1;
      const sweepEligible = stages.map((stage) => ({ stage, items: stage.select(storage) }));
      const totalEligible = sweepEligible.reduce((sum, s) => sum + s.items.length, 0);
      outcome.noteInitialEligibility(sweepEligible);
      if (traceEnabled()) {
        traceEvent('runner.sweep', {
          sweep: sweeps,
          eligible: totalEligible,
          byStage: sweepEligible.filter((s) => s.items.length > 0).map((s) => `${s.stage.name}:${s.items.length}`).join(',') || 'none'
        });
      }

      if (totalEligible === 0) {
        stopReason = 'no_work';
        break;
      }

      const signature = eligibilitySignature(sweepEligible);
      if (signature === previousSignature) {
        stopReason = 'no_progress';
        break;
      }

      for (const { stage, items } of sweepEligible) {
        if (d6InvocationFatal) break;
        const stageStartedAt = Date.now();
        console.log(`[runner] stage ${stage.name}: ${items.length} item(s) starting`);
        for (const item of items) {
          if (d6InvocationFatal) break;
          // Skip only at execution time; the eligible lists and the
          // signature above are intentionally NOT filtered by this set, so
          // no_work / no_progress semantics are unchanged.
          const retryKey = `${stage.name}:${stage.retryIdentity ? stage.retryIdentity(item) : (item.contentBriefId ?? item.researchProjectId)}`;
          if (stage.consumedRetryAttempt && retryConsumed.has(retryKey)) continue;
          try {
            const result = await traceAsync(
              `runner.stage.${stage.name}`,
              { item: item.contentBriefId ?? item.researchProjectId ?? item.opportunityId },
              () => stage.run(item, runId),
              (r) => ({ outcome: typeof r?.outcome === 'string' ? r.outcome : undefined })
            );
            processed.set(stage.name, processed.get(stage.name) + 1);
            outcome.record(stage, classifyCall(stage, result), result?.outcome, result);
            if (stage.consumedRetryAttempt?.(result)) retryConsumed.add(retryKey);
            const d6 = evaluateD6PublicationFailure({ stage, result, d6Tracker, runId, approvedKinds: d6ApprovedKinds });
            if (d6?.fatal) {
              d6InvocationFatal = d6.fatal;
              outcome.markInvocationFatal(d6.fatal);
              stopReason = 'd6_provider_wide_publication_failure';
              recorder.logDecision(runId, {
                subjectType: 'system_run',
                subjectId: runId,
                decision: 'D6_PROVIDER_WIDE_PUBLICATION_FAILURE',
                reason: JSON.stringify({
                  provider: d6.fatal.provider,
                  canonicalStage: d6.fatal.canonicalStage,
                  runnerStage: d6.fatal.runnerStage,
                  failureKind: d6.fatal.failureKind,
                  triggerItemId: d6.fatal.triggerItemId,
                  distinctItemIds: d6.fatal.distinctItemIds
                })
              });
              break;
            }
          } catch (err) {
            if (onStageError) {
              // A swallowed throw is still an execution failure: it is counted,
              // and a mandatory one fails the whole run (never hidden by
              // another item's success).
              outcome.record(stage, CALL_CLASS.FAILURE, 'THROWN');
              if (stage.tier !== TIER.OPTIONAL) mandatoryThrew = true;
              onStageError(stage.name, item, err);
            } else {
              throw err;
            }
          }
        }
        console.log(`[runner] stage ${stage.name}: completed in ${Date.now() - stageStartedAt} ms`);
        // Diagnostics only (optional): records the last fully completed stage
        // for crash forensics. A broken hook must never affect the sweep.
        try { deps.onStageComplete?.(stage.name); } catch { /* diagnostics only */ }
      }

      if (d6InvocationFatal) break;
      previousSignature = signature;
    }

    // Status is derived from the classified mandatory counts (decideRunStatus):
    // no mandatory attempt -> COMPLETED_NO_WORK; a mandatory failure ->
    // COMPLETED_WITH_FAILURES (or FAILED when nothing else advanced); verdicts
    // are never failures and never approvals. A swallowed mandatory throw
    // forces FAILED. Optional outcomes never decide the mandatory result.
    // ADR-0038: deps.ceilingSummary, when the caller supplied one, is
    // persisted with the release exactly as before.
    release(d6InvocationFatal || mandatoryThrew ? 'FAILED' : null, stopReason);
  } catch (err) {
    // The same option is forwarded on the failure release so a run that fails
    // after the caller computed its ceilingSummary (e.g. Discovery funnel
    // stats) still persists it. Status and stop_reason are unchanged.
    // The evidence gathered so far is persisted with the FAILED release. If the
    // evidence-backed release fails, do NOT fall back to plain finish(): that
    // would release a terminal run without its required RUN_COMPLETION_EVIDENCE
    // row. Fail closed instead and leave the RUNNING row for Owner reclamation.
    // Recorders without finishWithEvidence (tests only) use plain finish in
    // release(); a plain-finish fallback is only acceptable on that path.
    try {
      release('FAILED', err.message);
    } catch (releaseErr) {
      if (typeof recorder.finishWithEvidence !== 'function') {
        try {
          recorder.finish(runId, { status: 'FAILED', stopReason: err.message, ...ceilingSummaryOption });
        } catch (fallbackErr) {
          try { console.error('[runner] plain finish fallback failed:', fallbackErr); } catch { /* ignore */ }
        }
      } else {
        try { console.error('[runner] evidence-backed release failed; leaving run unreleased:', releaseErr); } catch { /* ignore */ }
        try {
          if (err !== null && typeof err === 'object' && Object.isExtensible(err)) {
            err.releaseFailure = releaseErr;
          }
        } catch {
          // preserve original error
        }
      }
    }
    throw err;
  }

  return {
    runId,
    mode: startedMode,
    sweeps,
    processed: [...processed.entries()].map(([stage, count]) => ({ stage, count })),
    stopReason
  };
}

export default runAutonomousOperation;