/**
 * Run outcome model (completion integrity).
 *
 * The runner classifies every stage.run() call, aggregates the counts and
 * persists them as ONE decision_log row per run (decision RUN_COMPLETION_EVIDENCE,
 * subject_type 'system_run'), written in the same transaction as the
 * system_runs release. scripts/verify-run-completion.js re-validates that row
 * independently with validateCompletionEvidence() below, so a status string
 * alone is never trusted.
 *
 * Status vocabulary (system_runs.status has no CHECK constraint, so no
 * migration is needed; RUNNING and STOPPED are unchanged):
 *   COMPLETED                 mandatory work ran, none of it failed
 *   COMPLETED_NO_WORK         no mandatory stage was attempted
 *   COMPLETED_WITH_FAILURES   some mandatory work succeeded or reached a
 *                             terminal verdict, but at least one mandatory
 *                             call failed (returned or swallowed throw)
 *   FAILED                    mandatory work failed and nothing else advanced,
 *                             or an exception aborted the run
 *
 * Per-call classes:
 *   SUCCESS            the stage met its own existing success contract
 *   VERDICT            a completed evaluation that is a terminal "no"/"hold"
 *                      (quality rejection, Gate 2 REVIEW/BLOCK, insufficient
 *                      evidence, brief/script rejection, fact-check REVIEW,
 *                      format review). Counted separately; never an
 *                      execution failure and never an approval.
 *   SKIPPED_BY_POLICY  publication denied by D-C2 authorization. Optional
 *                      work only; never a failure and never "published".
 *   FAILURE            anything else
 *
 * Tiers: short-form-production and publication* are OPTIONAL. Everything else
 * is MANDATORY. Optional outcomes never decide the mandatory result.
 *
 * Production proof (evidence v2, cross-run provenance). A PRODUCTION run needs
 * ITEM-LEVEL linkage, not aggregate counters: a NEW Gate 2 PASS written by THIS
 * run (never ALREADY_VALID, REVIEW or BLOCK) bound to a media artifact id and
 * checksum for a content version. The artifact itself need NOT have been
 * rendered in this run: an artifact genuinely rendered by this engine in an
 * earlier run (RENDERED outcome, ALREADY_RENDERED now) qualifies, so valid work
 * rendered in run 1 and cleared in run 2 is not stranded. What qualifies it is
 * persisted provenance, which scripts/verify-run-completion.js checks against
 * the database (media_artifacts row + the engine's own RENDERED decision_log row
 * written in the same transaction as the artifact, belonging to a real run),
 * never the evidence alone. A previous Gate 2 PASS never counts as new
 * clearance. `items.produced` lists artifacts rendered anew by this run
 * (informational; each is still re-verified); `items.cleared` lists the new PASSes.
 */

export const RUN_STATUS = Object.freeze({
  COMPLETED: 'COMPLETED',
  COMPLETED_NO_WORK: 'COMPLETED_NO_WORK',
  COMPLETED_WITH_FAILURES: 'COMPLETED_WITH_FAILURES',
  FAILED: 'FAILED'
});

// R-004 D6 invocation-fatal evidence constants. Keep minimal and explicit.
export const D6_INVOCATION_FATAL_BASIS = 'REPETITION_DISTINCT_ITEMS';
export const D6_INVOCATION_FATAL_SCOPE = 'INVOCATION';
export const D6_INVOCATION_FATAL_CLASSIFICATION = 'PROVIDER_WIDE';
export const D6_INVOCATION_FATAL_CLASSIFIED_BY = 'INVOCATION_REPETITION';
export const D6_CANONICAL_STAGE_PUBLICATION = 'publication';

export const CALL_CLASS = Object.freeze({
  SUCCESS: 'SUCCESS',
  VERDICT: 'VERDICT',
  SKIPPED_BY_POLICY: 'SKIPPED_BY_POLICY',
  FAILURE: 'FAILURE'
});

export const TIER = Object.freeze({ MANDATORY: 'mandatory', OPTIONAL: 'optional' });

export const EVIDENCE_DECISION = 'RUN_COMPLETION_EVIDENCE';
export const EVIDENCE_VERSION = 2;
export const EVIDENCE_VERSION_V3 = 3;
export const SUPPORTED_EVIDENCE_VERSIONS = Object.freeze([EVIDENCE_VERSION, EVIDENCE_VERSION_V3]);
/** Stage whose PASS outcome is the (new) production clearance. ALREADY_VALID is NOT clearance. */
export const CLEARANCE_STAGE = 'final-compliance';
/** Stage whose RENDERED outcome is new media production. ALREADY_RENDERED is NOT production. */
export const PRODUCTION_STAGE = 'media-production';
const MAX_ITEMS = 1000;
const MAX_FAILURE_SAMPLES = 20;
const MAX_STAGES = 64;
const MAX_ID = 200;

const isId = (v) => typeof v === 'string' && v.length > 0 && v.length <= MAX_ID;

const emptyCounts = () => ({ attempted: 0, succeeded: 0, failed: 0, verdicts: 0, skippedByPolicy: 0 });

export function decideRunStatus({ mandatory }) {
  if (mandatory.attempted === 0) return RUN_STATUS.COMPLETED_NO_WORK;
  if (mandatory.failed > 0) {
    return mandatory.succeeded + mandatory.verdicts > 0 ? RUN_STATUS.COMPLETED_WITH_FAILURES : RUN_STATUS.FAILED;
  }
  return RUN_STATUS.COMPLETED;
}

export class RunOutcomeAccumulator {
  constructor() {
    this.eligibleAtStart = null;
    this.mandatoryEligibleAtStart = null;
    this.stages = new Map();
    this.failures = [];
    this.production = { rendered: 0, alreadyRendered: 0 };
    this.clearance = { passed: 0, alreadyValid: 0, review: 0, block: 0 };
    this.items = { produced: [], cleared: [] };
    this._invocationFatal = null; // internal trusted fact only; never set from adapter/stage result
  }

  hasInvocationFatal() {
    return this._invocationFatal !== null;
  }

  /**
   * Narrow trusted R-004 D6 path. Accepts only a real tracker-derived
   * PROVIDER_WIDE / INVOCATION_REPETITION record plus runner context.
   * Rejects arbitrary/prebuilt invocationFatal payloads. In-process API/data-flow
   * trust boundary, not cryptographic provenance.
   */
  markInvocationFatal(fatalFact) {
    const fact = validateInvocationFatalFact(fatalFact, this._invocationFatal);
    this._invocationFatal = Object.freeze(fact);
    return this._invocationFatal;
  }

  /** Called with the first sweep's eligibility; later sweeps never change it. */
  noteInitialEligibility(sweepEligible) {
    if (this.eligibleAtStart !== null) return;
    this.eligibleAtStart = sweepEligible.reduce((n, s) => n + s.items.length, 0);
    this.mandatoryEligibleAtStart = sweepEligible
      .filter((s) => s.stage.tier !== TIER.OPTIONAL)
      .reduce((n, s) => n + s.items.length, 0);
  }

  /**
   * Derives the item-level production / clearance facts from a stage result
   * and returns the effective call class. A RENDERED or PASS result that does
   * not carry the identifiers needed to prove the relationship is downgraded
   * to a FAILURE: an unprovable "success" must never count as one.
   * @returns {{ cls: string, outcome: any }}
   */
  #noteItems(stageName, cls, outcome, result) {
    if (stageName === PRODUCTION_STAGE && cls === CALL_CLASS.SUCCESS) {
      if (outcome === 'ALREADY_RENDERED') {
        this.production.alreadyRendered += 1;
        return { cls, outcome };
      }
      const a = result?.mediaArtifact;
      const item = a && { contentVersionId: a.content_version_id, mediaArtifactId: a.id, artifactChecksum: a.artifact_checksum };
      if (outcome !== 'RENDERED' || !validItem(item, ['contentVersionId', 'mediaArtifactId', 'artifactChecksum'])) {
        return { cls: CALL_CLASS.FAILURE, outcome: 'PRODUCTION_WITHOUT_ARTIFACT_EVIDENCE' };
      }
      this.production.rendered += 1;
      this.items.produced.push(item);
      return { cls, outcome };
    }
    if (stageName === CLEARANCE_STAGE) {
      if (cls === CALL_CLASS.SUCCESS) {
        if (outcome === 'ALREADY_VALID') {
          this.clearance.alreadyValid += 1;
          return { cls, outcome };
        }
        const r = result?.record;
        const item = r && {
          contentVersionId: r.content_version_id,
          recordId: r.id,
          mediaArtifactId: r.bound_media_artifact_id,
          artifactChecksum: r.bound_artifact_checksum
        };
        if (outcome !== 'PASS' || r?.decision !== 'PASS' || !validItem(item, ['contentVersionId', 'recordId', 'mediaArtifactId', 'artifactChecksum'])) {
          return { cls: CALL_CLASS.FAILURE, outcome: 'CLEARANCE_WITHOUT_RECORD_EVIDENCE' };
        }
        this.clearance.passed += 1;
        this.items.cleared.push(item);
      } else if (cls === CALL_CLASS.VERDICT) {
        if (outcome === 'REVIEW') this.clearance.review += 1;
        else if (outcome === 'BLOCK') this.clearance.block += 1;
      }
    }
    return { cls, outcome };
  }

  /** @param {'SUCCESS'|'VERDICT'|'SKIPPED_BY_POLICY'|'FAILURE'} cls */
  record(stage, rawCls, rawOutcome, result = null) {
    const { cls, outcome } = this.#noteItems(stage.name, rawCls, rawOutcome, result);
    let s = this.stages.get(stage.name);
    if (!s) {
      s = { tier: stage.tier === TIER.OPTIONAL ? TIER.OPTIONAL : TIER.MANDATORY, ...emptyCounts() };
      this.stages.set(stage.name, s);
    }
    s.attempted += 1;
    if (cls === CALL_CLASS.SUCCESS) s.succeeded += 1;
    else if (cls === CALL_CLASS.VERDICT) s.verdicts += 1;
    else if (cls === CALL_CLASS.SKIPPED_BY_POLICY) s.skippedByPolicy += 1;
    else {
      s.failed += 1;
      if (this.failures.length < MAX_FAILURE_SAMPLES) {
        this.failures.push({ stage: stage.name, outcome: typeof outcome === 'string' ? outcome.slice(0, 80) : 'UNKNOWN' });
      }
    }
  }

  /** Build the persisted evidence object. `status` is derived, never supplied. */
  summarize({ mode, stopReason, sweeps, status: forcedStatus = null }) {
    const mandatory = emptyCounts();
    const optional = emptyCounts();
    const stages = {};
    for (const [name, s] of this.stages) {
      const { tier, ...counts } = s;
      stages[name] = { tier, ...counts };
      const bucket = tier === TIER.OPTIONAL ? optional : mandatory;
      for (const k of Object.keys(counts)) bucket[k] += counts[k];
    }
    const fatal = this._invocationFatal;
    const status = fatal ? RUN_STATUS.FAILED : (forcedStatus ?? decideRunStatus({ mandatory }));
    const evidence = {
      v: fatal ? EVIDENCE_VERSION_V3 : EVIDENCE_VERSION,
      status,
      mode: mode ?? null,
      stopReason: typeof stopReason === 'string' ? stopReason.slice(0, 200) : null,
      sweeps,
      eligible: { atStart: this.eligibleAtStart ?? 0, mandatoryAtStart: this.mandatoryEligibleAtStart ?? 0 },
      attempted: mandatory.attempted + optional.attempted,
      mandatory,
      optional,
      production: { ...this.production },
      clearance: { ...this.clearance },
      items: { produced: this.items.produced.map((i) => ({ ...i })), cleared: this.items.cleared.map((i) => ({ ...i })) },
      stages,
      failures: this.failures.slice()
    };
    if (fatal) evidence.invocationFatal = buildInvocationFatalEvidence(fatal);
    return evidence;
  }
}

function validItem(item, keys) {
  return item !== null && typeof item === 'object' && !Array.isArray(item) && keys.every((k) => isId(item[k]));
}
const PRODUCED_KEYS = ['contentVersionId', 'mediaArtifactId', 'artifactChecksum'];
const CLEARED_KEYS = ['contentVersionId', 'recordId', 'mediaArtifactId', 'artifactChecksum'];
const PRODUCTION_KEYS = ['rendered', 'alreadyRendered'];
const CLEARANCE_KEYS = ['passed', 'alreadyValid', 'review', 'block'];
const exactKeys = (o, keys) => o !== null && typeof o === 'object' && !Array.isArray(o) && Object.keys(o).length === keys.length && keys.every((k) => k in o);
const isCount = (n) => Number.isInteger(n) && n >= 0 && n <= 1e9;
const COUNT_KEYS = ['attempted', 'succeeded', 'failed', 'verdicts', 'skippedByPolicy'];
const INVOCATION_FATAL_KEYS = ['classification', 'scope', 'provider', 'canonicalStage', 'runnerStage', 'failureKind', 'basis', 'triggerItemId', 'distinctItemIds', 'runId'];

function validCounts(c) {
  return c !== null && typeof c === 'object' && !Array.isArray(c) &&
    COUNT_KEYS.every((k) => isCount(c[k])) &&
    c.succeeded + c.failed + c.verdicts + c.skippedByPolicy === c.attempted;
}

function uniqueIds(ids) {
  return Array.isArray(ids) && ids.length >= 2 && ids.length <= MAX_ITEMS && ids.every(isId) && new Set(ids).size === ids.length;
}

function validateInvocationFatalShape(fatal, { expectedRunId = null } = {}) {
  const reasons = [];
  if (fatal === null || typeof fatal !== 'object' || Array.isArray(fatal)) return ['invocationFatal must be an object'];
  if (!exactKeys(fatal, INVOCATION_FATAL_KEYS)) reasons.push('invocationFatal has missing, extra, or malformed keys');
  if (fatal.classification !== D6_INVOCATION_FATAL_CLASSIFICATION) reasons.push('invocationFatal.classification must be PROVIDER_WIDE');
  if (fatal.scope !== D6_INVOCATION_FATAL_SCOPE) reasons.push('invocationFatal.scope must be INVOCATION');
  if (!isId(fatal.provider)) reasons.push('invocationFatal.provider is malformed');
  if (fatal.canonicalStage !== D6_CANONICAL_STAGE_PUBLICATION) reasons.push('invocationFatal.canonicalStage must be publication');
  if (!isId(fatal.runnerStage)) reasons.push('invocationFatal.runnerStage is malformed');
  if (!isId(fatal.failureKind)) reasons.push('invocationFatal.failureKind is malformed');
  if (fatal.basis !== D6_INVOCATION_FATAL_BASIS) reasons.push('invocationFatal.basis must be REPETITION_DISTINCT_ITEMS');
  if (!isId(fatal.triggerItemId)) reasons.push('invocationFatal.triggerItemId is malformed');
  if (!uniqueIds(fatal.distinctItemIds)) reasons.push('invocationFatal.distinctItemIds must contain >=2 unique ids');
  if (uniqueIds(fatal.distinctItemIds) && !fatal.distinctItemIds.includes(fatal.triggerItemId)) {
    reasons.push('invocationFatal.triggerItemId must be present in distinctItemIds');
  }
  if (!isId(fatal.runId)) reasons.push('invocationFatal.runId is malformed');
  if (expectedRunId !== null && isId(fatal.runId) && fatal.runId !== expectedRunId) {
    reasons.push('invocationFatal.runId does not match the run');
  }
  return reasons;
}

function buildInvocationFatalEvidence(fact) {
  return Object.freeze({
    classification: D6_INVOCATION_FATAL_CLASSIFICATION,
    scope: D6_INVOCATION_FATAL_SCOPE,
    provider: fact.provider,
    canonicalStage: D6_CANONICAL_STAGE_PUBLICATION,
    runnerStage: fact.runnerStage,
    failureKind: fact.failureKind,
    basis: D6_INVOCATION_FATAL_BASIS,
    triggerItemId: fact.triggerItemId,
    distinctItemIds: Object.freeze([...fact.distinctItemIds]),
    runId: fact.runId
  });
}

function validateInvocationFatalFact(fact, existingFact) {
  if (fact === null || typeof fact !== 'object' || Array.isArray(fact)) {
    throw new Error('D6 invocation-fatal fact must be an object');
  }
  if ('invocationFatal' in fact || 'status' in fact) {
    throw new Error('D6 invocation-fatal fact must not be a prebuilt invocationFatal payload');
  }
  const { trackerRecord, runId, provider, canonicalStage, runnerStage, failureKind, triggerItemId } = fact;
  if (!isId(runId) || !isId(provider) || !isId(runnerStage) || !isId(failureKind) || !isId(triggerItemId)) {
    throw new Error('D6 invocation-fatal fact has malformed context fields');
  }
  if (canonicalStage !== D6_CANONICAL_STAGE_PUBLICATION) {
    throw new Error('D6 invocation-fatal canonicalStage must be publication');
  }
  if (trackerRecord === null || typeof trackerRecord !== 'object' || Array.isArray(trackerRecord)) {
    throw new Error('D6 invocation-fatal fact requires a tracker record object');
  }
  if (trackerRecord.classification !== D6_INVOCATION_FATAL_CLASSIFICATION) {
    throw new Error('D6 invocation-fatal fact requires a PROVIDER_WIDE tracker record');
  }
  if (trackerRecord.classifiedBy !== D6_INVOCATION_FATAL_CLASSIFIED_BY) {
    throw new Error('D6 invocation-fatal fact requires INVOCATION_REPETITION classification basis');
  }
  if (trackerRecord.provider !== provider || trackerRecord.stage !== D6_CANONICAL_STAGE_PUBLICATION) {
    throw new Error('D6 invocation-fatal tracker record provider/stage mismatch');
  }
  if (trackerRecord.kind !== failureKind) {
    throw new Error('D6 invocation-fatal tracker record kind mismatch');
  }
  if (trackerRecord.runId !== null && trackerRecord.runId !== undefined && trackerRecord.runId !== runId) {
    throw new Error('D6 invocation-fatal tracker record runId mismatch');
  }
  const rep = trackerRecord.repetition;
  if (!rep || rep.involved !== true || !uniqueIds(rep.itemIds) || rep.distinctItems !== rep.itemIds.length) {
    throw new Error('D6 invocation-fatal tracker repetition metadata is invalid');
  }
  if (!rep.itemIds.includes(triggerItemId)) {
    throw new Error('D6 invocation-fatal trigger item is not present in tracker repetition itemIds');
  }
  const normalized = {
    provider,
    canonicalStage: D6_CANONICAL_STAGE_PUBLICATION,
    runnerStage,
    failureKind,
    basis: D6_INVOCATION_FATAL_BASIS,
    triggerItemId,
    distinctItemIds: [...rep.itemIds],
    runId
  };
  const shapeReasons = validateInvocationFatalShape(buildInvocationFatalEvidence(normalized));
  if (shapeReasons.length > 0) throw new Error(`D6 invocation-fatal fact invalid: ${shapeReasons.join('; ')}`);
  if (existingFact) {
    const same = existingFact.provider === normalized.provider
      && existingFact.runnerStage === normalized.runnerStage
      && existingFact.failureKind === normalized.failureKind
      && existingFact.triggerItemId === normalized.triggerItemId
      && existingFact.runId === normalized.runId
      && existingFact.distinctItemIds.length === normalized.distinctItemIds.length
      && existingFact.distinctItemIds.every((id, i) => id === normalized.distinctItemIds[i]);
    if (!same) throw new Error('D6 invocation-fatal fact conflicts with an existing fatal fact');
  }
  return normalized;
}

/**
 * Strict structural + arithmetic validation of a persisted evidence object.
 * Supports v2 (historical) and v3 (fatal-capable). v2 with invocationFatal is rejected.
 * @returns {{ ok: true, evidence: object } | { ok: false, reasons: string[] }}
 */
export function validateCompletionEvidence(raw) {
  const reasons = [];
  let e = raw;
  if (typeof raw === 'string') {
    try { e = JSON.parse(raw); } catch { return { ok: false, reasons: ['completion evidence is not valid JSON'] }; }
  }
  if (e === null || typeof e !== 'object' || Array.isArray(e)) return { ok: false, reasons: ['completion evidence is not a JSON object'] };
  if (!SUPPORTED_EVIDENCE_VERSIONS.includes(e.v)) {
    reasons.push(`completion evidence version is ${JSON.stringify(e.v)}, expected one of ${SUPPORTED_EVIDENCE_VERSIONS.join(', ')}`);
  }
  if (!Object.values(RUN_STATUS).includes(e.status)) reasons.push('completion evidence status is not a known run status');
  if (e.v === EVIDENCE_VERSION && 'invocationFatal' in e) reasons.push('v2 completion evidence must not contain invocationFatal');
  if ('invocationFatal' in e && e.v !== EVIDENCE_VERSION_V3) reasons.push('invocationFatal requires completion evidence v3');
  if (!validCounts(e.mandatory)) reasons.push('mandatory counts are malformed or do not add up');
  if (!validCounts(e.optional)) reasons.push('optional counts are malformed or do not add up');
  if (!isCount(e.attempted)) reasons.push('attempted is malformed');
  if (!exactKeys(e.production, PRODUCTION_KEYS) || !PRODUCTION_KEYS.every((k) => isCount(e.production[k]))) reasons.push('production counts are malformed');
  if (!exactKeys(e.clearance, CLEARANCE_KEYS) || !CLEARANCE_KEYS.every((k) => isCount(e.clearance[k]))) reasons.push('clearance counts are malformed');
  const itemsOk = e.items !== null && typeof e.items === 'object' && !Array.isArray(e.items) &&
    Array.isArray(e.items.produced) && Array.isArray(e.items.cleared) &&
    e.items.produced.length <= MAX_ITEMS && e.items.cleared.length <= MAX_ITEMS &&
    e.items.produced.every((i) => exactKeys(i, PRODUCED_KEYS) && validItem(i, PRODUCED_KEYS)) &&
    e.items.cleared.every((i) => exactKeys(i, CLEARED_KEYS) && validItem(i, CLEARED_KEYS));
  if (!itemsOk) reasons.push('item-level production/clearance evidence is missing or malformed');
  const el = e.eligible;
  if (el === null || typeof el !== 'object' || !isCount(el.atStart) || !isCount(el.mandatoryAtStart) || el.mandatoryAtStart > el.atStart) {
    reasons.push('eligible counts are malformed');
  }
  if (e.stages === null || typeof e.stages !== 'object' || Array.isArray(e.stages) || Object.keys(e.stages).length > MAX_STAGES) {
    reasons.push('stages is malformed');
  } else if (reasons.length === 0 || reasons.every((r) => r.startsWith('completion evidence version') || r.includes('invocationFatal'))) {
    const sum = { mandatory: emptyCounts(), optional: emptyCounts() };
    for (const [name, s] of Object.entries(e.stages)) {
      if (!s || (s.tier !== TIER.MANDATORY && s.tier !== TIER.OPTIONAL) || !validCounts(s)) {
        reasons.push(`stage ${name} evidence is malformed`);
        continue;
      }
      for (const k of COUNT_KEYS) sum[s.tier][k] += s[k];
    }
    for (const tier of [TIER.MANDATORY, TIER.OPTIONAL]) {
      for (const k of COUNT_KEYS) {
        if (sum[tier]?.[k] !== e[tier]?.[k]) reasons.push(`${tier}.${k} does not match the per-stage evidence`);
      }
    }
    const prodStage = e.stages[PRODUCTION_STAGE] ?? emptyCounts();
    const clearStage = e.stages[CLEARANCE_STAGE] ?? emptyCounts();
    if (e.production?.rendered + e.production?.alreadyRendered !== prodStage.succeeded) {
      reasons.push('production rendered + alreadyRendered does not match the media-production stage evidence');
    }
    if (e.clearance?.passed + e.clearance?.alreadyValid !== clearStage.succeeded) {
      reasons.push('clearance passed + alreadyValid does not match the final-compliance stage evidence');
    }
    if (e.clearance?.review + e.clearance?.block !== clearStage.verdicts) {
      reasons.push('clearance review + block does not match the final-compliance verdict evidence');
    }
    if (itemsOk) {
      if (e.items.produced.length !== e.production.rendered) reasons.push('items.produced does not match production.rendered');
      if (e.items.cleared.length !== e.clearance.passed) reasons.push('items.cleared does not match clearance.passed (ALREADY_VALID is not new clearance)');
      if (new Set(e.items.produced.map((i) => i.mediaArtifactId)).size !== e.items.produced.length) reasons.push('items.produced repeats a media artifact');
      if (new Set(e.items.cleared.map((i) => i.recordId)).size !== e.items.cleared.length) reasons.push('items.cleared repeats a Gate 2 record');
    }
    if (e.attempted !== e.mandatory?.attempted + e.optional?.attempted) reasons.push('attempted does not equal mandatory + optional');
    if (e.mandatory?.skippedByPolicy !== 0) reasons.push('mandatory work cannot be skipped by policy');
    if ('invocationFatal' in e) {
    for (const r of validateInvocationFatalShape(e.invocationFatal)) reasons.push(`invocationFatal invalid: ${r}`);
    if (e.status !== RUN_STATUS.FAILED) reasons.push('invocation-fatal evidence requires status FAILED');
    if (e.v !== EVIDENCE_VERSION_V3) reasons.push('invocation-fatal evidence requires v3');
  } else {
    if (e.v === EVIDENCE_VERSION_V3) reasons.push('v3 completion evidence requires invocationFatal');
    if (e.status !== RUN_STATUS.FAILED && e.status !== decideRunStatus({ mandatory: e.mandatory })) {
      reasons.push(`evidence status ${e.status} is inconsistent with its own counts`);
    }
  }
  }
  if (!Array.isArray(e.failures)) reasons.push('failures is malformed');
  return reasons.length === 0 ? { ok: true, evidence: e } : { ok: false, reasons: [...new Set(reasons)] };
}

/**
 * Classifies a validated evidence object for the cache-save gate.
 * PRODUCTION requires: COMPLETED, no mandatory failure, mandatory work
 * succeeded, and at least one NEW Gate 2 PASS written by this run (not
 * ALREADY_VALID/REVIEW/BLOCK). The PASS's artifact may have been rendered in
 * this run or an earlier one; the verifier must then prove its render
 * provenance and the PASS binding against persisted rows (`linked`).
 * @returns {{ kind: 'PRODUCTION'|'NO_WORK'|'NO_PRODUCTION'|'REJECTED', reasons: string[], linked: object[] }}
 */
export function classifyEvidence(e) {
  const out = (kind, reasons, linked = []) => ({ kind, reasons, linked });
  if (e.invocationFatal) {
    const f = e.invocationFatal;
    return out('REJECTED', [
      `invocation-fatal D6 provider-wide publication failure: provider=${f.provider} canonicalStage=${f.canonicalStage} runnerStage=${f.runnerStage} failureKind=${f.failureKind} basis=${f.basis} triggerItemId=${f.triggerItemId} distinctItemIds=${Array.isArray(f.distinctItemIds) ? f.distinctItemIds.join(',') : ''}`
    ]);
  }
  if (e.status === RUN_STATUS.COMPLETED_NO_WORK) {
    return out('NO_WORK', [`no mandatory stage was attempted (${e.eligible.mandatoryAtStart} mandatory item(s) were eligible at start)`]);
  }
  if (e.status === RUN_STATUS.COMPLETED_WITH_FAILURES) {
    return out('REJECTED', [`${e.mandatory.failed} mandatory failure(s) alongside ${e.mandatory.succeeded} success(es)`]);
  }
  if (e.status === RUN_STATUS.FAILED) {
    return out('REJECTED', [`run failed (${e.mandatory.failed} mandatory failure(s))`]);
  }
  if (e.mandatory.failed > 0) return out('REJECTED', ['COMPLETED status contradicts recorded mandatory failures']);
  if (e.mandatory.succeeded === 0) {
    return out('NO_PRODUCTION', ['no mandatory stage advanced an item (terminal verdicts only)']);
  }
  if (e.clearance.passed === 0) {
    const why = e.clearance.alreadyValid > 0
      ? `no NEW Gate 2 PASS in this run (${e.clearance.alreadyValid} item(s) were ALREADY_VALID: previously valid, not new clearance)`
      : e.production.rendered > 0
        ? `render-only run: ${e.production.rendered} artifact(s) rendered but no new Gate 2 PASS (REVIEW/BLOCK or not reached); nothing was cleared`
        : 'no item was newly cleared by Gate 2 (PASS); REVIEW/BLOCK verdicts are not production clearance';
    return out('NO_PRODUCTION', [why]);
  }
  const linked = [];
  for (const c of e.items.cleared) {
    const produced = e.items.produced.filter((p) => p.contentVersionId === c.contentVersionId);
    const mismatch = produced.find((p) => p.mediaArtifactId !== c.mediaArtifactId || p.artifactChecksum !== c.artifactChecksum);
    if (mismatch) {
      return out('REJECTED', [`Gate 2 PASS ${c.recordId} for content version ${c.contentVersionId} is bound to a different media artifact than the one this run rendered for it`]);
    }
    linked.push({ produced: produced[0] ?? null, cleared: c });
  }
  return out('PRODUCTION', [], linked);
}
