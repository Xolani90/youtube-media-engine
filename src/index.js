import { pathToFileURL } from 'node:url';
import { createStorage } from './storage/index.js';
import { LLMRouter, isLlmProviderFailure } from './providers/llm/router.js';
import { CostTracker } from './state/CostTracker.js';
import { SQLITE_IMMEDIATE_BRAND } from './storage/StorageDriver.js';
import { detectContradiction as detectContradictionProd } from './research/contradictionDetector.js';
import { RssSource } from './providers/opportunity/RssSource.js';
import { PixabayAssetSourceProvider } from './providers/asset/PixabayAssetSourceProvider.js';
import { TavilySearchProvider } from './providers/research/TavilySearchProvider.js';
import { GoogleNewsRssSearchProvider } from './providers/research/GoogleNewsRssSearchProvider.js';
import { DuckDuckGoSearchProvider } from './providers/research/DuckDuckGoSearchProvider.js';
import { GdeltSearchProvider } from './providers/research/GdeltSearchProvider.js';
import { FallbackResearchSourceProvider } from './providers/research/FallbackResearchSourceProvider.js';
import { runDiscoveryPipeline } from './discovery/pipeline.js';
import { runAutonomousOperation } from './autonomous/runner.js';
import { writeRunResultFileIfConfigured } from './autonomous/runResultFile.js';
import { computeRawFeatures } from './discovery/featureComputation.js';
import { config } from './config/index.js';
import { prepareDiscoveryMemory, recordDiscoveryOutcomes } from './autonomous/discoveryMemory.js';
import { createDiscoveryEvaluationStore } from './autonomous/discoveryEvaluationStore.js';
import { createDiscoveryEvaluationSchedule } from './autonomous/discoveryEvaluationSchedule.js';
import { SystemRunRecorder, assertRunAllowed, AUTONOMOUS_RUN_ACTIVE } from './state/SystemRun.js';
import { resetRunDiagnostics, timeDiscovery, formatRunDiagnostics } from './diagnostics/runWorkloadDiagnostics.js';
import { startTrace, traceAsync, traceSync, traceEvent } from './diagnostics/trace.js';
import { classifyProviderError, ISOLATE, RESEARCH_FAILURE_NATURE } from './research/researchFailure.js';
import { createRunShutdownSupervisor } from './state/runShutdown.js';
import { assessRunLiveness, formatLivenessLine } from './state/runLiveness.js';
import { readRunJournal } from './diagnostics/runProcessJournal.js';

/**
 * Process exit code used when an invocation is REFUSED because another
 * autonomous invocation holds the single-run guard (ADR-0024). Distinct from
 * 0 (ran) and 1 (failed); nothing retries automatically.
 */
export const REFUSED_EXIT_CODE = 3;

/** decision_log.decision of the classified record written when a guarded run fails (subject = the system_run). */
export const RUN_FAILED_DECISION = 'RUN_FAILED';

/**
 * Human-readable stop reason for ANY thrown value. An Error keeps its message exactly as before; a primitive
 * or a message-less object is described instead of becoming NULL, and null/undefined never throw here.
 */
/**
 * Production cost wiring (§5.1, V-01): builds the CostTracker every
 * production LLM call must account through. Atomic storage is REQUIRED
 * when this entrypoint owns the storage (the real deployment path) or
 * the supplied storage supports transactionImmediate (real driver);
 * test doubles injected by callers without it keep the legacy fallback.
 * On real-driver storage, abandoned reservations from prior processes
 * are marked RECOVERY_REQUIRED at startup (amounts retained, never
 * silently released). Exported for tests; used by the entrypoint below.
 */
export function buildProductionCostTracker(storage, { ownsStorage = false } = {}) {
  const brandedAtomic = Object.prototype.hasOwnProperty.call(storage ?? {}, SQLITE_IMMEDIATE_BRAND)
    && storage?.[SQLITE_IMMEDIATE_BRAND] === true && typeof storage?.transactionImmediate === 'function';
  const requireAtomicStorage = ownsStorage === true || brandedAtomic;
  const costTracker = new CostTracker(storage, config.costLimits, { requireAtomicStorage });
  if (typeof storage?.all === 'function' && brandedAtomic) {
    const integrity = costTracker.verifyAccountingLedgerIntegrity();
    if (!integrity.ok) {
      throw new Error(`CostTracker: accounting ledger integrity check failed at startup (fail-closed): ${integrity.reason} (event ${integrity.brokenAtEventId ?? '?'})`);
    }
    costTracker.recoverAbandonedReservations({ olderThanIso: new Date().toISOString() });
  }
  return costTracker;
}

export function describeThrown(err) {
  try {
    if (err !== null && typeof err === 'object' && typeof err.message === 'string') return err.message;
    return `non-Error thrown value (${err === null ? 'null' : typeof err}): ${String(err)}`;
  } catch {
    return `non-Error thrown value (${err === null ? 'null' : typeof err})`;
  }
}

/**
 * Classifies why a guarded run failed, from structured fields only (never the message text). LLM provider
 * failures reuse the Research classifier (ADR-0039): TRANSIENT only when EVERY provider failure is a
 * transport/timeout/429/5xx condition; auth/billing/no-usable-provider is INFRASTRUCTURE; anything else,
 * and any non-provider error, is UNCLASSIFIED (fails closed). A permanent rejection is never reported as
 * transient. Returns the per-provider evidence the decision rests on.
 */
export function classifyRunFailure(err) {
  if (!isLlmProviderFailure(err)) return { nature: RESEARCH_FAILURE_NATURE.UNCLASSIFIED, basis: 'not_a_provider_failure', evidence: [] };
  const verdict = classifyProviderError(err);
  const evidence = (Array.isArray(err?.failures) && err.failures.length ? err.failures : [err])
    .map((f) => ({ provider: f?.id ?? null, name: f?.name ?? null, code: f?.code ?? null, status: f?.status ?? null, causeCode: f?.causeCode ?? f?.cause?.code ?? null }));
  return { nature: verdict === ISOLATE ? RESEARCH_FAILURE_NATURE.UNCLASSIFIED : verdict, basis: 'llm_provider_failure', evidence };
}

/**
 * Default Research sourceProvider selection (R0). TavilySearchProvider is
 * preferred only when TAVILY_API_KEY is actually configured (it still has
 * a real, if generous, free allocation with a plan-limit surface). Absent
 * that key, GoogleNewsRssSearchProvider -- a fully unauthenticated public
 * search-feed endpoint with no plan/billing surface at all -- is the R0
 * default, so a fresh checkout with no Tavily key still gets a working
 * Research source provider instead of crashing on
 * `provider.discoverCandidates` the way an undefined sourceProvider did
 * before ADR-0015's TavilySearchProvider wiring. The no-key default is
 * wrapped in a FallbackResearchSourceProvider with GdeltSearchProvider
 * (also unauthenticated) behind it: live evidence shows any single
 * keyless source can yield zero usable candidates (feed-shape changes,
 * anomaly blocks, rate limits), and the fallback keeps acquisition
 * fail-closed-but-attempting instead of silently empty. Per-candidate
 * provider stamping preserves originating-provider provenance (date
 * trust stays per-provider; GDELT crawl dates are never trusted).
 * Exported for tests; not part of the public module surface.
 *
 * When TAVILY_API_KEY IS configured, TavilySearchProvider is wrapped in
 * FallbackResearchSourceProvider with DuckDuckGoSearchProvider (R0,
 * genuinely $0/no-key) as its fallback: if Tavily produces a
 * provider-level failure or an unusable (empty) discovery result,
 * DuckDuckGo is attempted once. This is the smallest fallback needed --
 * it does not change GoogleNewsRssSearchProvider's no-key default path
 * at all.
 */
export function selectDefaultResearchSourceProvider() {
  if (process.env.TAVILY_API_KEY) {
    return new FallbackResearchSourceProvider({
      primary: new TavilySearchProvider(),
      fallback: new DuckDuckGoSearchProvider(),
      stampProviderId: true
    });
  }
  // Wrapper resolution enabled on this default path: since Google's
  // RSS feed switched to opaque /rss/articles/ wrapper links, the
  // unresolving provider yields zero candidates live. Resolution is
  // bounded (per-result attempt cap + cache + circuit breaker),
  // pinned, and fail-closed per item. GDELT (keyless, pinned
  // transport) is the fallback when Google News yields nothing.
  return new FallbackResearchSourceProvider({
    primary: new GoogleNewsRssSearchProvider({ resolveWrapperUrls: true }),
    fallback: new GdeltSearchProvider(),
    stampProviderId: true
  });
}

/**
 * THE canonical autonomous entrypoint and the single-run protection boundary
 * (ADR-0024). One autonomous invocation may be active at a time:
 *
 *   migrate -> ACQUIRE guard (atomic, fail fast) -> Discovery RSS fetch
 *   -> Discovery Memory Ledger -> Discovery pipeline -> outcome recording
 *   -> runAutonomousOperation (all sweeps) -> RELEASE (COMPLETED / FAILED)
 *
 * The guard is the system_runs RUNNING row. It is acquired before ANY
 * Discovery/ledger work and released only by finish(). If the guard is held
 * the invocation is REFUSED: nothing after acquisition executes, no
 * system_runs row is created, and this function RETURNS
 * `{ refused: true, reason: 'AUTONOMOUS_RUN_ACTIVE', ... }` (it does not
 * throw). A crashed run leaves its RUNNING row, which is never inferred
 * stale; only explicit Owner reclamation (reclaimOrphanedRun) clears it.
 *
 * migrate() runs before acquisition because the guard lives in the database
 * schema. Concurrent FIRST-TIME migrations on a brand-new database are
 * outside this guard (pre-existing behavior; steady-state migrate is a no-op).
 *
 * Direct callers of runAutonomousOperation() (tests/helpers) are outside this
 * contract and are not protected by it. deps.systemRunRecorder is not honored
 * here: the entrypoint owns the run lifecycle.
 */
export async function runAutonomousEntrypoint(deps = {}) {
  resetRunDiagnostics(); // diagnostics only: counters are per autonomous run
  const ownsStorage = !deps.storage;
  const storage = deps.storage ?? createStorage();
  const recorder = new SystemRunRecorder(storage);
  // Optional graceful-termination supervisor (installed by main(); absent for
  // direct/test callers so this module never adds process-level side effects
  // on their behalf).
  const shutdown = deps.shutdown ?? null;
  let guard = null;
  let released = false;
  // True only when guardedRecorder.finishWithEvidence() has actually delegated to
  // the underlying evidence-backed release. Used to distinguish "no evidence-backed
  // release attempted" (Case A, plain-finish cleanup permitted) from "evidence-backed
  // release attempted and failed" (Case B, plain finish forbidden).
  let evidenceBackedReleaseAttempted = false;
  // Built as soon as Discovery's stats exist (see below) so the outer failure
  // release can persist it too. Stays null when Discovery itself never
  // returned, in which case no summary is written (column left untouched).
  let ceilingSummary = null;
  // Which part of the run was executing, for the classified failure record below.
  let phase = 'MIGRATE';

  try {
    await traceAsync('entrypoint.migrate', {}, () => storage.migrate());

    const acquisition = traceSync('entrypoint.acquireGuard', {}, () => recorder.acquireExclusive({ mode: deps.mode }));
    if (!acquisition.acquired) {
      return {
        refused: true,
        reason: AUTONOMOUS_RUN_ACTIVE,
        activeRuns: acquisition.activeRuns,
        recorded: recorder.recordRefusal(acquisition),
        discovery: null,
        runner: null
      };
    }
    guard = acquisition;

    // Register the acquired run with the optional supervisor BEFORE any work
    // starts, so a SIGTERM/SIGINT in Discovery is still attributed to this
    // run. Never let diagnostics break acquisition.
    try {
      shutdown?.onRunAcquired?.({ runId: guard.id, mode: guard.mode, recorder, storage });
    } catch { /* diagnostics only */ }

    // The runner is handed the ALREADY-ACQUIRED run, so one invocation has
    // exactly one system_runs row. start() keeps the original Owner-override
    // ordering (assertRunAllowed at runner start, after Discovery); finish()
    // is the single release path.
    const guardedRecorder = {
      start: () => {
        assertRunAllowed({ mode: guard.mode });
        return { id: guard.id, mode: guard.mode };
      },
      finish: (runId, opts) => {
        // The shutdown handler already wrote a terminal STOPPED row and is
        // about to exit; do not overwrite it with a completion.
        if (shutdown?.isFinalised?.(runId)) {
          released = true;
          return 0;
        }
        const changes = recorder.finish(runId, opts);
        released = true;
        try { shutdown?.onRunReleased?.({ runId, status: opts?.status ?? null }); } catch { /* diagnostics only */ }
        return changes;
      },
      finishWithEvidence: (runId, evidence, opts) => {
        if (shutdown?.isFinalised?.(runId)) {
          released = true;
          evidenceBackedReleaseAttempted = true;
          return 0;
        }
        evidenceBackedReleaseAttempted = true;
        const changes = recorder.finishWithEvidence(runId, evidence, opts);
        released = true;
        try { shutdown?.onRunReleased?.({ runId, status: evidence?.status ?? null }); } catch { /* diagnostics only */ }
        return changes;
      },
      logDecision: (runId, entry) => recorder.logDecision(runId, entry)
    };

    const costTracker = buildProductionCostTracker(storage, { ownsStorage });
    // A caller-injected router (tests/controlled callers) is honoured as
    // before, but the seam is visible: warn when it carries no tracker.
    if (deps.llmRouter && !deps.llmRouter.costTracker) {
      try { traceEvent('entrypoint.injected_router_without_cost_tracker', {}); } catch { /* diagnostics only */ }
    }
    const llmRouter =
      deps.llmRouter ??
      new LLMRouter({
        priority: config.llmProviderPriority,
        allowPaidProviders: config.allowPaidProviders,
        costTracker,
        requireCostTracker: true
      });

    const opportunitySource =
      deps.discovery?.opportunitySource ??
      new RssSource({
        feedUrls: config.opportunityProviderPriority.includes('rss')
          ? (process.env.RSS_FEED_URLS || '')
              .split(',')
              .map((url) => url.trim())
              .filter(Boolean)
          : []
      });

    if (!opportunitySource.feedUrls?.length) {
      console.log('[entrypoint] no RSS discovery feeds configured (RSS_FEED_URLS unset/empty): discovery will find 0 candidates. Set RSS_FEED_URLS to a comma-separated list of public feed URLs; see .env.example and docs/OPERATING-HANDOVER.md (sections D/F) for a safe simulation configuration. API keys are optional for keyless paths.');
    }

    // M2: deps.discovery.rawFeatures remains an explicit override (used by
    // tests and controlled callers). When not supplied, fall back to the
    // production feature-computation function, bound to the same
    // llmRouter constructed/injected above — Discovery itself is never
    // responsible for constructing providers.
    const rawFeatures =
      deps.discovery?.rawFeatures ??
      ((observation) => computeRawFeatures(observation, llmRouter));

    phase = 'DISCOVERY_RSS_FETCH';
    const {
      candidates,
      failures,
      ceilings: rssCeilings
    } = await traceAsync(
      'discovery.rss.fetchCandidates', { feeds: opportunitySource.feedUrls?.length },
      () => opportunitySource.fetchCandidates(),
      (r) => ({ candidates: r?.candidates?.length, failures: r?.failures?.length })
    );

    // ADR-0038: occurrence-level RSS ceiling events. A run can contain
    // multiple RSS_PER_FEED_CAP_REACHED occurrences (one per feed that
    // independently reached its per-feed cap), so each is logged
    // independently rather than collapsed into a single scalar value.
    if (rssCeilings) {
      for (const feedUrl of rssCeilings.perFeedCapReached) {
        guardedRecorder.logDecision(guard.id, {
          subjectType: 'rss_feed', subjectId: feedUrl,
          decision: 'CEILING_REACHED', reason: 'RSS_PER_FEED_CAP_REACHED'
        });
      }
      if (rssCeilings.globalCapReached) {
        guardedRecorder.logDecision(guard.id, {
          subjectType: 'rss_feed', subjectId: 'GLOBAL',
          decision: 'CEILING_REACHED', reason: 'RSS_GLOBAL_CAP_REACHED'
        });
      }
    }

    const observations = candidates.map((candidate) =>
      opportunitySource.normalize(candidate)
    );

    const discoveryPolicy =
      deps.discovery?.discoveryPolicy ?? config.discoveryPolicy;

    // Discovery Observation Memory Ledger: derive identities, read memory
    // (fail closed), apply the cooldown policy, and mark admitted
    // observations NOT_EVALUATED -- BEFORE any Discovery LLM call. Only
    // currently-eligible observations enter the unmodified pipeline.
    phase = 'DISCOVERY_MEMORY';
    const memory = traceSync('discovery.memory.prepare', { observations: observations.length }, () => prepareDiscoveryMemory({
      storage,
      observations,
      sourceScope: opportunitySource.id ?? null,
      discoveryPolicy,
      now: deps.discovery?.now
    }), (m) => ({ admitted: m?.admitted?.length }));

    // ADR-0033: durable per-observation Discovery evaluation state. Always
    // constructed for the production entrypoint (an evaluationStore override
    // is honored for tests/controlled callers, mirroring the rawFeatures
    // pattern above); Discovery itself is never responsible for constructing
    // it from scratch when a caller does not supply one.
    const evaluationStore =
      deps.discovery?.evaluationStore ??
      createDiscoveryEvaluationStore({
        storage,
        sourceScope: opportunitySource.id ?? null,
        now: deps.discovery?.now
      });

    // ADR-0034: fresh-evaluation scheduling/budget state. Mirrors the
    // evaluationStore construction pattern above -- always built for the
    // production entrypoint, overridable for tests/controlled callers.
    const evaluationSchedule =
      deps.discovery?.evaluationSchedule ??
      createDiscoveryEvaluationSchedule({
        storage,
        sourceScope: opportunitySource.id ?? null
      });

    const freshEvaluationBudget =
      deps.discovery?.freshEvaluationBudget ?? config.discoveryFreshEvaluationBudget;

    phase = 'DISCOVERY_PIPELINE';
    console.log('[entrypoint] discovery pipeline starting (admitted=' + (memory.admitted?.length ?? 0) + ')');
    const discoveryResult = await timeDiscovery(() => traceAsync('discovery.pipeline', { admitted: memory.admitted?.length }, () => runDiscoveryPipeline({
      storage,
      runId: deps.discovery?.runId ?? null,
      observations: memory.admitted,
      llmRouter,
      discoveryPolicy,
      scoringWeights:
        deps.discovery?.scoringWeights ?? config.scoringWeights,
      alreadyProducedCorpus:
        deps.discovery?.alreadyProducedCorpus ?? [],
      topK: deps.discovery?.topK ?? config.discoveryTopK,
      rawFeatures,
      evaluationStore,
      evaluationSchedule,
      freshEvaluationBudget
    }), (r) => ({ selected: r?.stats?.selected, scored: r?.stats?.scored })));

    // ADR-0038: run-level structured ceiling summary combining RSS admission
    // and Discovery dedup workload ceilings, persisted on this run's
    // system_runs row (via runAutonomousOperation -> recorder.finish) so the
    // autonomous orchestration layer can distinguish normal/exhaustive
    // Discovery completion from workload-bounded Discovery completion. The
    // exact shape is an implementation detail -- not decided by ADR-0038.
    //
    // `discoveryStats` is the existing, unmodified `discoveryResult.stats`
    // (candidates/dedupRejected/eligibilityRejected/featureRejected/scored/
    // selected/...). It rides the same persistence path as the rest of the
    // summary (system_runs.ceiling_summary via finish()), so the funnel of every
    // run is queryable after the fact instead of living only in the CI log. The
    // summary is built BEFORE outcome recording so that a failure from there on
    // (outcome recording, the runner) can still release the run with it.
    ceilingSummary = {
      rss: rssCeilings ?? { perFeedCapReached: [], globalCapReached: false },
      dedup: discoveryResult.ceilings ?? { l2ComparisonCapReached: false, l3SemanticCallCapReached: false },
      bounded: Boolean(
        (rssCeilings?.perFeedCapReached?.length > 0) ||
        rssCeilings?.globalCapReached ||
        discoveryResult.ceilings?.l2ComparisonCapReached ||
        discoveryResult.ceilings?.l3SemanticCallCapReached
      ),
      discoveryStats: discoveryResult.stats ?? null
    };

    // Record outcomes only after Discovery returned successfully. If
    // Discovery threw, the rows stay NOT_EVALUATED (non-suppressing). A
    // failed write fails closed: the runner does not start.
    phase = 'DISCOVERY_OUTCOME_RECORDING';
    traceSync('discovery.recordOutcomes', {}, () => recordDiscoveryOutcomes({
      storage,
      plan: memory.plan,
      discoveryResult,
      now: deps.discovery?.now
    }));

    phase = 'RUNNER';
    try { shutdown?.notePhase?.('RUNNER'); } catch { /* diagnostics only */ }
    console.log('[entrypoint] runner starting');
    const runnerResult = await traceAsync('runner.operation', {}, () => runAutonomousOperation({
      ...deps,
      storage,
      systemRunRecorder: guardedRecorder,
      ceilingSummary,
      // Diagnostics only: records the last fully completed stage in the run
      // journal. Inert when no supervisor is supplied.
      ...(shutdown ? {
        onStageComplete: (stageName) => { try { shutdown.noteStage?.(stageName); } catch { /* diagnostics only */ } }
      } : {}),
      llmRouter,
      costTracker,
      researchPolicy: deps.researchPolicy ?? config.researchPolicy,
      // RG-02: the production path must actually receive a concrete
      // contradiction detector (§10) -- deps.research.detectContradiction
      // was previously always undefined here, so Research silently ran
      // with contradiction checking disabled. A caller-supplied override
      // (tests, controlled callers) still takes priority.
      //
      // ADR-0015: the production path must also receive a concrete
      // sourceProvider -- deps.research.sourceProvider was previously
      // always undefined here, so SOURCE_DISCOVERY crashed on
      // `provider.discoverCandidates` in every real run that reached
      // Research. Default to TavilySearchProvider when TAVILY_API_KEY is
      // configured, else fall back to the unauthenticated R0 GoogleNewsRssSearchProvider
      // (no key, no plan/billing surface to exceed) so Research remains R0
      // in the common case where no paid-adjacent key has been set up; a
      // caller-supplied override (tests, controlled callers) still takes
      // priority.
      research: {
        ...deps.research,
        classification: deps.research?.classification ?? config.researchSourceClassification,
        detectContradiction: deps.research?.detectContradiction ?? detectContradictionProd,
        sourceProvider: deps.research?.sourceProvider ?? selectDefaultResearchSourceProvider()
      },
      briefPolicy: deps.briefPolicy ?? config.briefPolicy,
      scriptPolicy: deps.scriptPolicy ?? config.scriptPolicy,
      // Asset Provisioning previously had no default provider in the real
      // entrypoint: deps.assetProvisioning?.provider was always undefined
      // outside tests, so runAssetProvisioning() ran with no concrete
      // AssetSourceProvider. Default to the existing PixabayAssetSourceProvider;
      // a caller-supplied override (tests, controlled callers) still wins.
      assetProvisioning: {
        ...deps.assetProvisioning,
        provider:
          deps.assetProvisioning?.provider ??
          new PixabayAssetSourceProvider({ downloadDir: config.assetDownloadDir })
      },
      production: {
        ...deps.production,
        artifactsDir:
          deps.production?.artifactsDir ?? config.productionArtifactsDir
      },
      media: {
        ...deps.media,
        artifactsDir:
          deps.media?.artifactsDir ?? config.mediaArtifactsDir
      }
    }), (r) => ({ sweeps: r?.sweeps, stopReason: r?.stopReason }));

    return {
      discovery: {
        ...discoveryResult,
        memory: memory.summary,
        failures,
        ceilingSummary
      },
      runner: runnerResult
    };
  } catch (err) {
    // Any failure after acquisition (Discovery, ledger, Owner override, the
    // runner) must release the guard as FAILED. If the runner already
    // released it, this is skipped. If release itself cannot be written the
    // RUNNING row remains and the next invocation refuses (fail closed).
    // The failure is classified (structured fields only) and attached to the error for the caller. Nothing
    // in this handler may throw: a primitive (`throw 'x'`, `throw 123`, `throw null`), a frozen error or a
    // hostile object must never mask the original value or skip the release below.
    let failure;
    try {
      failure = { ...classifyRunFailure(err), phase };
    } catch {
      failure = { nature: RESEARCH_FAILURE_NATURE.UNCLASSIFIED, basis: 'classification_failed', evidence: [], phase };
    }
    try {
      if (err !== null && typeof err === 'object' && Object.isExtensible(err)) err.runFailure = failure;
    } catch {
      // read-only / non-configurable property: the caller still gets the original error unchanged
    }
    // A run the shutdown handler already terminated must not be re-labelled
    // FAILED by an error observed afterwards (defence in depth for in-process
    // callers; in production the handler exits immediately after its write).
    if (guard && !released && !shutdown?.isFinalised?.(guard.id)) {
      // Classified record of WHY the run failed, written before the release so it survives even if the
      // release write fails. Best effort: it must never mask the original error or block the release.
      try {
        recorder.logDecision(guard.id, {
          subjectType: 'system_run', subjectId: guard.id, decision: RUN_FAILED_DECISION,
          reason: `${failure.nature}:${failure.phase}:${failure.basis}:${JSON.stringify(failure.evidence)}`
        });
      } catch {
        // the FAILED release below still records the failure
      }
      if (!evidenceBackedReleaseAttempted) {
        try {
          recorder.finish(guard.id, {
            status: 'FAILED',
            stopReason: describeThrown(err),
            // Only when Discovery's stats were already computed; otherwise the
            // option is omitted and the column stays untouched.
            ...(ceilingSummary ? { ceilingSummary } : {})
          });
        } catch {
          // fail closed: RUNNING evidence stays for Owner reclamation
        }
      }
      // Case B: evidence-backed release was attempted and failed. The runner has
      // already failed closed and rethrown; do not call plain finish() here, as it
      // would release a terminal run without its required RUN_COMPLETION_EVIDENCE.
    }
    throw err;
  } finally {
    if (ownsStorage) {
      storage.close();
    }
  }
}

async function main() {
  startTrace();
  traceEvent('main.begin');
  // Graceful SIGTERM/SIGINT handling (best effort; see src/state/runShutdown.js).
  // Installed only for the real CLI entrypoint, never for direct/test callers.
  const shutdown = createRunShutdownSupervisor({ journalDir: config.runDiagnosticsDir });
  shutdown.install();
  let result;
  try {
    // No deps.discovery.rawFeatures supplied: runAutonomousEntrypoint falls
    // back to the production feature-computation function (M2).
    result = await runAutonomousEntrypoint({ shutdown });
  } finally {
    shutdown.dispose();
  }
  traceEvent('main.entrypoint.returned', { refused: Boolean(result?.refused) });

  if (result.refused) {
    const ids = result.activeRuns.map((r) => r.id).join(', ') || 'unknown';
    console.error(
      `Autonomous entrypoint REFUSED: ${result.reason} (active run(s): ${ids}). ` +
      'Nothing was executed. If that run crashed, the Owner may reclaim it with ' +
      'scripts/reclaim-autonomous-run.js.'
    );
    // ADVISORY ONLY: never reclaims and never changes a row. Distinguishes
    // "the recorded process is gone" from "cannot tell", so the Owner has
    // evidence before deciding. Old rows without a journal stay UNKNOWN.
    try {
      for (const active of result.activeRuns) {
        const assessment = assessRunLiveness({
          run: { ...active, status: 'RUNNING' },
          journal: readRunJournal(config.runDiagnosticsDir, active.id)
        });
        if (assessment.verdict !== 'ALIVE') {
          console.error(`[liveness] ${formatLivenessLine(assessment)}`);
        }
      }
      console.error('Read-only check: node scripts/inspect-run-liveness.js --list');
    } catch { /* diagnostics only */ }
    process.exitCode = REFUSED_EXIT_CODE;
    return;
  }

  // Completion-gate evidence for the scheduled workflow (inert unless
  // AME_RUN_RESULT_FILE is set). Written ONLY after a normal, non-refused
  // return and BEFORE the diagnostics below. It is a pointer to this run's
  // system_runs row, not proof of success: the verifier checks the row. A
  // write failure throws, so the process exits 1 and nothing is saved.
  writeRunResultFileIfConfigured(result.runner?.runId);

  console.log(
    `Autonomous entrypoint complete: discovered=${result.discovery.stats.discovered}, ` +
    `selected=${result.discovery.stats.selected}, ` +
    `processed=${result.runner.processed.reduce((sum, item) => sum + item.count, 0)}`
  );

  // Discovery dedup workload / LLM rate-limit diagnostics (numeric counters
  // only; see src/diagnostics/runWorkloadDiagnostics.js).
  console.log(formatRunDiagnostics());

  // TEMPORARY DIAGNOSTIC -- full Discovery stats breakdown. The summary
  // line above only ever exposed discovered/selected/processed, so a run
  // that ends with selected=0 gives no way to tell which pipeline stage
  // (dedup, hard eligibility, proposition validation, risk gate, the
  // fresh-evaluation budget, or an unresolved dedup workload ceiling)
  // accounted for it. Read-only: logs the same `stats` object
  // runDiscoveryPipeline already returns, does not alter Discovery
  // behavior, thresholds, budgets, or persistence in any way. Remove once
  // verification is complete (mirrors the existing temp-diagnostic-then-
  // revert pattern already used for the Research diagnostic below).
  console.log(
    '[discovery-diagnostic] stats=' + JSON.stringify({
      dedupRejected: result.discovery.stats.dedupRejected,
      eligibilityRejected: result.discovery.stats.eligibilityRejected,
      propositionRejected: result.discovery.stats.propositionRejected,
      featureRejected: result.discovery.stats.featureRejected,
      riskVetoed: result.discovery.stats.riskVetoed,
      scored: result.discovery.stats.scored,
      budgetSkipped: result.discovery.stats.budgetSkipped,
      dedupUnresolved: result.discovery.stats.dedupUnresolved,
      reused: result.discovery.stats.reused,
      freshEvaluated: result.discovery.stats.freshEvaluated,
      selected: result.discovery.stats.selected
    })
  );

  // TEMPORARY DIAGNOSTIC -- Google News RSS R0 Research verification.
  // Read-only visibility into this run's actual Research outcome, since
  // the summary line above is a cross-stage total and says nothing about
  // research_projects.status. Opens its own short-lived storage handle
  // (the same sqlite file this run just wrote) purely to SELECT; does not
  // alter pipeline behavior, provider selection, or write anything.
  // Remove this block once verification is complete (mirrors the earlier
  // temp-diagnostic-then-revert pattern used for GDELT R0 rollout).
  const diagnosticStorage = createStorage();
  try {
    const projects = diagnosticStorage.all(
      'SELECT id, opportunity_id, status, stop_reason FROM research_projects WHERE run_id = ?',
      [result.runner.runId]
    );
    if (projects.length === 0) {
      console.log('[research-diagnostic] no research_projects rows for this run_id');
    }
    for (const project of projects) {
      const sourceRows = diagnosticStorage.all(
        'SELECT retrieval_status, COUNT(*) as count FROM sources WHERE research_project_id = ? GROUP BY retrieval_status',
        [project.id]
      );
      const sourceSummary = sourceRows.map((r) => `${r.retrieval_status}=${r.count}`).join(', ') || 'none';
      console.log(
        `[research-diagnostic] project=${project.id} opportunity=${project.opportunity_id} ` +
        `status=${project.status} stop_reason=${project.stop_reason ?? 'null'} sources={${sourceSummary}}`
      );
    }
  } finally {
    diagnosticStorage.close();
  }
  traceEvent('main.done');
}

if (import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.log(formatRunDiagnostics());
    const f = err?.runFailure;
    console.error(`Autonomous entrypoint failed${f ? ` (${f.nature} during ${f.phase}; run recorded FAILED)` : ''}:`, err);
    process.exitCode = 1;
  });
}
