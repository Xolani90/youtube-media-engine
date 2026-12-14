import { REGISTRY } from './candidates.js';
import { config } from '../../config/index.js';
import { traceAsync, traceEvent } from '../../diagnostics/trace.js';
import { isProviderCoolingDown, providerCooldownRemainingMs } from './providerHealth.js';

/**
 * LLMRouter selects a usable provider from config.llmProviderPriority,
 * in order. This is the ONLY place provider selection logic lives —
 * business services call router.complete(...) and never see individual
 * provider adapters.
 *
 * Hard rule (Owner constraint): if no free/R0 provider in the priority
 * list is currently usable, the router does NOT silently fall back to a
 * paid provider. A paid provider is only ever tried if:
 *   (a) config.allowPaidProviders === true, AND
 *   (b) it is explicitly present in the priority list.
 *
 * D-B1 (ADR-0002): when constructed with a `costTracker`, the router is
 * also the cost-enforcement boundary — the ONE place a billable provider
 * call is gated, so callers cannot bypass cost control by invoking a
 * provider through some other path. This reuses CostTracker.record()'s
 * existing throw-before-insert behavior unchanged: `costTracker` is not
 * redesigned, `maxCostPerContent` remains the existing per-call ceiling,
 * and no cumulative/monthly budgeting is introduced here. Enforcement is
 * opt-in — a router constructed without a `costTracker` behaves exactly
 * as before.
 */
export class LLMRouter {
  constructor({
    priority = config.llmProviderPriority,
    allowPaidProviders = config.allowPaidProviders,
    registry = REGISTRY,
    costTracker = null,
    requireCostTracker = false
  } = {}) {
    if (requireCostTracker !== undefined && typeof requireCostTracker !== 'boolean') {
      throw new TypeError(`LLMRouter: requireCostTracker must be a boolean when supplied, got ${typeof requireCostTracker}.`);
    }
    this.priority = priority;
    this.allowPaidProviders = allowPaidProviders;
    this.registry = registry;
    // Enforcement fields are non-writable after construction (the holder
    // cannot silently disarm requireCostTracker/costTracker), while the
    // instance stays extensible for diagnostic state attached by callers.
    Object.defineProperty(this, 'costTracker', { value: costTracker, writable: false, configurable: false, enumerable: true });
    Object.defineProperty(this, 'requireCostTracker', { value: requireCostTracker === true, writable: false, configurable: false, enumerable: true });
    // NOTE: instance intentionally not frozen — existing callers/tests
    // attach diagnostic state to router instances; the fail-closed
    // guarantee is enforced by entrypoint wiring + requireCostTracker
    // at complete() time, not by object immutability.
  }

  _instantiate(id) {
    const factory = this.registry[id];
    if (!factory) throw new Error(`Unknown LLM provider id in priority list: ${id}`);
    return factory();
  }

  /**
   * Walks the full priority list once, applying the existing paid/health
   * eligibility checks, and returns every eligible provider in priority
   * order (not just the first). `attempted` carries the skip reasons for
   * providers that were ruled out (paid-not-allowed / failed health
   * check), in the same shape as before this method existed.
   */
  async _selectEligibleProviders() {
    const eligible = [];
    const attempted = [];
    for (const id of this.priority) {
      const provider = this._instantiate(id);
      if (provider.isPaid && !this.allowPaidProviders) {
        attempted.push({ id, skipped: 'paid provider not enabled (ALLOW_PAID_PROVIDERS=false)' });
        continue;
      }
      // Phase 1 (provider cooldown/health-memory): a provider that a prior,
      // independent complete() call already established is rate-limited is
      // skipped without a network call -- same "skip, don't select" shape
      // as the health-check case just below, so it counts the same way in
      // `attempted` and never reaches provider.complete(). Checked before
      // healthCheck() (synchronous, no network call) purely so a cooling-
      // down provider doesn't pay for an unnecessary health check.
      if (isProviderCoolingDown(id)) {
        const remainingMs = providerCooldownRemainingMs(id);
        traceEvent('llm.provider.cooldown.skip', { provider: id, remainingMs });
        attempted.push({ id, skipped: `cooling down after a recent rate limit (${remainingMs}ms remaining)` });
        continue;
      }
      const healthy = await provider.healthCheck();
      if (!healthy) {
        attempted.push({ id, skipped: 'failed health check (missing key or quota exhausted)' });
        continue;
      }
      eligible.push({ id, provider });
    }
    return { eligible, attempted };
  }

  /**
   * Returns { result, providerUsed, attempted } where result matches the
   * shape defined by LLMProvider#complete, or throws if no provider in
   * the priority list is currently usable under current configuration.
   *
   * D-B1: if this router was constructed with a `costTracker`, the cost
   * boundary is enforced here, BEFORE `provider.complete()` is invoked —
   * the selected provider is never called for a request the cost boundary
   * rejects. `context` (runId/contentId/jobStage) is passed straight
   * through to `costTracker.record()`'s existing fields; `request` may
   * carry an `estimatedCost` for the call being made (defaults to 0,
   * matching CostTracker's existing "free call has cost = 0" accounting
   * for calls that don't supply one). If a BudgetExceededError is thrown,
   * it propagates from `complete()` unchanged — the router does not catch
   * it and try another provider, preserving the existing
   * no-silent-paid-fallback rule.
   *
   * Failover: if the selected provider's own `complete()` throws (e.g. a
   * transient 429 that its internal retry logic didn't absorb), the
   * router moves on to the next eligible provider in priority order and
   * tries that one instead. Each eligible provider is tried at most once
   * per call — there is no retrying the same provider. If every eligible
   * provider fails, the router throws a single error summarizing every
   * failure encountered.
   */
  async complete(request, context = {}) {
    if (this.requireCostTracker && !this.costTracker) {
      const err = new Error('LLMRouter: costTracker is required (requireCostTracker) but none was supplied; refusing provider call (fail-closed).');
      err.code = 'COST_TRACKER_REQUIRED';
      throw err;
    }
    const { eligible, attempted } = await this._selectEligibleProviders();
    if (eligible.length === 0) {
      const detail = attempted.map((a) => `${a.id}: ${a.skipped}`).join('; ');
      const noProvider = new Error(
        `No usable LLM provider available under current configuration. Attempted: ${detail || '(empty priority list)'}`
      );
      // Machine-readable marker (ADR-0039): lets callers classify this as a
      // provider-wide/infrastructure condition without parsing message text.
      noProvider.code = 'NO_USABLE_PROVIDER';
      throw noProvider;
    }

    const failures = [];
    let attemptIndex = 0;
    for (const { id, provider } of eligible) {
      attemptIndex++;
      let reservationId = null;
      if (this.costTracker) {
        // Fail closed: a paid provider with no positive estimate would
        // reserve 0 and bypass every ceiling. Require an explicit
        // positive estimatedCost for paid calls on the enforced path.
        if (provider.isPaid && !(typeof request?.estimatedCost === 'number' && request.estimatedCost > 0)) {
          const err = new Error(`Paid provider ${provider.id} requires a positive estimatedCost on the request; refusing unenforced paid call (fail-closed).`);
          err.name = 'BudgetExceededError';
          err.code = 'PAID_ESTIMATE_REQUIRED';
          throw err;
        }
        const { runId = null, contentId = null, jobStage = null } = context;
        reservationId = this.costTracker.record({
          runId,
          contentId,
          jobStage,
          provider: provider.id,
          model: null,
          requestId: null,
          inputTokens: null,
          outputTokens: null,
          estimatedCost: request?.estimatedCost ?? 0,
          actualCost: null,
          isPaid: provider.isPaid,
          // Per-attempt idempotency only when caller supplies a base key:
          // retrying complete() with the same request+key reuses the
          // same reservation per provider attempt instead of double-counting.
          idempotencyKey: typeof request?.idempotencyKey === 'string' ? `${request.idempotencyKey}:${provider.id}:${attemptIndex}` : null
        });
      }

      try {
        const result = await traceAsync(
          'llm.complete',
          { provider: provider.id, maxTokens: request?.maxTokens, promptChars: request?.prompt?.length },
          () => provider.complete(request),
          (r) => ({ model: r?.model, inTokens: r?.inputTokens, outTokens: r?.outputTokens })
        );
        // Reconcile ONLY on reliable actual-cost data from the provider
        // result; never fabricate one from estimates. Without it the
        // reservation stays RESERVED at the estimate (conservative).
        // A reconciliation failure after a successful (paid) call must
        // not discard the result or double-spend via failover: surface
        // it enumerably (message) on the result instead.
        if (reservationId && result && typeof this.costTracker?.reconcileCost === 'function'
            && 'actualCost' in result && result.actualCost !== null && result.actualCost !== undefined) {
          try {
            this.costTracker.reconcileCost(reservationId, result.actualCost);
          } catch (costErr) {
            // Enumerable + message-only: callers serialising the result
            // must see that accounting reconciliation failed.
            result.costAccountingError = costErr.message;
          }
        }
        return { result, providerUsed: provider.id, attempted };
      } catch (err) {
        // Record the failed attempt against its reservation: known cost
        // if the provider error carries one, else estimate retained.
        // Accounting failures here must not abort failover to the next
        // eligible provider; they are attached to the failure detail.
        let costAccountingError = null;
        if (reservationId && typeof this.costTracker?.failCost === 'function') {
          const rawCost = (err && typeof err === 'object' && 'actualCost' in err) ? err.actualCost
            : (err && typeof err === 'object' && 'cost' in err ? err.cost : null);
          let knownCost = null;
          if (rawCost !== null && rawCost !== undefined) {
            if (typeof rawCost === 'number' && Number.isFinite(rawCost) && rawCost >= 0) knownCost = rawCost;
            else costAccountingError = new Error('provider error carried an invalid actual cost; recording FAILED at the estimate');
          }
          try {
            this.costTracker.failCost(reservationId, knownCost);
          } catch (costErr) {
            costAccountingError ??= costErr;
          }
        }
        const detail = {
          id,
          error: err?.message ?? String(err),
          // Machine-readable details, preserved so callers can classify the
          // failure (e.g. an empty completion vs. a transport error).
          code: err?.code ?? null,
          status: err?.status ?? null,
          finishReason: err?.finishReason ?? null,
          name: err?.name ?? null,
          causeCode: err?.cause?.code ?? null
        };
        // The provider's ORIGINAL error (e.g. undici's TypeError with its cause chain), kept for diagnosis.
        // Non-enumerable: JSON serialisation and spreading of the detail are exactly as before.
        Object.defineProperty(detail, 'original', { value: err, enumerable: false });
        if (costAccountingError) detail.costAccountingError = costAccountingError.message;
        failures.push(detail);
      }
    }

    const detail = failures.map((f) => `${f.id}: ${f.error}`).join('; ');
    const allFailed = new Error(`All eligible LLM providers failed. Failures: ${detail}`);
    allFailed.failures = failures;
    throw allFailed;
  }
}

/**
 * True for an error that means "the LLM provider layer could not answer" (every eligible provider failed,
 * no provider was usable, or the cost/workload boundary refused) -- as opposed to a provider ANSWERING with
 * content a caller then rejects. Structural only: reads the shapes this router and the cost/workload layers
 * throw, never message text.
 */
export function isLlmProviderFailure(err) {
  return Array.isArray(err?.failures) || err?.code === 'NO_USABLE_PROVIDER' ||
    err?.name === 'BudgetExceededError' || err?.name === 'LlmWorkloadError';
}

export default LLMRouter;