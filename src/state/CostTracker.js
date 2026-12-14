import crypto from 'node:crypto';
import { config } from '../config/index.js';
import { SQLITE_IMMEDIATE_BRAND } from '../storage/StorageDriver.js';

export class BudgetExceededError extends Error {
  constructor(message) {
    super(message);
    this.name = 'BudgetExceededError';
  }
}

/**
 * F-02: single monetary-amount policy for every cost-ingestion boundary in
 * this class. An amount must be an actual JS number, finite, and >= 0.
 * NaN / Infinity / -Infinity / negative / null / explicit undefined /
 * strings / objects are rejected fail-closed: never coerced to 0, never
 * silently ignored, and never inserted (a negative or NaN row would
 * otherwise pollute SUM(estimated_cost) and could make an exhausted
 * budget appear available).
 */
function validateCostAmount(value, field) {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) {
    throw new RangeError(`Invalid ${field}: expected a finite non-negative number, got ${typeof value === 'string' ? JSON.stringify(value) : String(value)} (${typeof value}).`);
  }
  return value;
}

const LIMIT_FIELDS = ['maxDailySpend', 'maxMonthlySpend', 'maxCostPerContent', 'maxCumulativeCostPerContent'];

/**
 * Master completion §5.5: fixed billing timezone Africa/Johannesburg
 * (SAST = UTC+2 year-round; South Africa does not observe DST), used for
 * daily/monthly budget windows regardless of host timezone. Billing-month
 * attribution uses the reservation row's timestamp: a reservation made in
 * billing month M reconciles against month M even if reconciled later.
 */
export const BILLING_TIME_ZONE = 'Africa/Johannesburg';
const BILLING_OFFSET_MS = 2 * 60 * 60 * 1000;

export function billingDayStartIso(instant = new Date()) {
  const shifted = new Date(instant.getTime() + BILLING_OFFSET_MS);
  const startShifted = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), shifted.getUTCDate());
  return new Date(startShifted - BILLING_OFFSET_MS).toISOString();
}

export function billingMonthStartIso(instant = new Date()) {
  const shifted = new Date(instant.getTime() + BILLING_OFFSET_MS);
  const startShifted = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth(), 1);
  return new Date(startShifted - BILLING_OFFSET_MS).toISOString();
}

export function billingNextMonthStartIso(instant = new Date()) {
  const shifted = new Date(instant.getTime() + BILLING_OFFSET_MS);
  const startShifted = Date.UTC(shifted.getUTCFullYear(), shifted.getUTCMonth() + 1, 1);
  return new Date(startShifted - BILLING_OFFSET_MS).toISOString();
}

export function billingNextDayStartIso(instant = new Date()) {
  return new Date(Date.parse(billingDayStartIso(instant)) + 86400000).toISOString();
}

export function billingMonthStartIsoFor(isoTimestamp) {
  const t = new Date(isoTimestamp);
  if (Number.isNaN(t.getTime())) throw new RangeError(`Invalid timestamp for billing month: ${String(isoTimestamp)}`);
  return billingMonthStartIso(t);
}

// Effective accounting amount of a provider_calls row: RELEASED counts 0,
// RECONCILED/FAILED with a known actual counts the actual (replacing the
// estimate, never adding to it), everything else counts the estimate
// (conservative: an unreconciled reservation is still spent budget).
const EFFECTIVE_COST_EXPR = `(CASE WHEN accounting_state = 'RELEASED' THEN 0 WHEN accounting_state IN ('RECONCILED', 'FAILED') AND actual_cost IS NOT NULL THEN actual_cost ELSE estimated_cost END)`;

function effectiveAmountOf(row) {
  if (row.accounting_state === 'RELEASED') return 0;
  if ((row.accounting_state === 'RECONCILED' || row.accounting_state === 'FAILED') && row.actual_cost != null) return row.actual_cost;
  return row.estimated_cost;
}

/**
 * CostTracker records every provider call — free or paid — through the
 * same accounting path (spec: "a free call should simply have cost = 0
 * rather than bypassing the cost accounting system").
 *
 * It also enforces the configured hard limits (spec §20): a call that
 * would exceed MAX_DAILY_SPEND, MAX_MONTHLY_SPEND, or MAX_COST_PER_CONTENT
 * is refused before being recorded as spent.
 */
export class CostTracker {
  constructor(storage, limits = config.costLimits, options = {}) {
    // F-02/F-06 defence-in-depth: constructor-injected limits must not be
    // able to bypass env validation. A field that is present (not
    // undefined) must be a finite number >= 0 -- Infinity/NaN/negative/
    // non-number limits are rejected here instead of silently disabling
    // checks (every comparison against NaN is false). Fields left
    // undefined keep their legacy "not checked" semantics, preserving
    // existing callers that pass a partial limits object.
    if (limits === null || typeof limits !== 'object') {
      throw new TypeError(`Invalid limits: expected an object, got ${limits === null ? 'null' : typeof limits}.`);
    }
    if (options === null || typeof options !== 'object') {
      throw new TypeError(`Invalid options: expected an object, got ${options === null ? 'null' : typeof options}.`);
    }
    if (options.requireAtomicStorage !== undefined && typeof options.requireAtomicStorage !== 'boolean') {
      throw new TypeError(`Invalid option requireAtomicStorage: expected a boolean, got ${typeof options.requireAtomicStorage}.`);
    }
    const validatedLimits = {};
    for (const field of LIMIT_FIELDS) {
      const value = limits[field];
      if (value !== undefined && (typeof value !== 'number' || !Number.isFinite(value) || value < 0)) {
        throw new RangeError(`Invalid limit ${field}: expected a finite non-negative number, got ${typeof value === 'string' ? JSON.stringify(value) : String(value)} (${typeof value}).`);
      }
      if (value !== undefined) validatedLimits[field] = value;
    }
    // V-02: snapshot + freeze so mutating the caller's object (or this
    // limits object) after construction cannot change active limits.
    this.storage = storage;
    this.limits = Object.freeze(validatedLimits);
    this._requireAtomicStorage = options.requireAtomicStorage === true;
    Object.freeze(this);
  }

  dailySpend(sinceIso) {
    const row = this.storage.get(
      `SELECT COALESCE(SUM(${EFFECTIVE_COST_EXPR}), 0) as total FROM provider_calls WHERE timestamp >= ?`,
      [sinceIso]
    );
    return row?.total ?? 0;
  }

  monthlySpend(sinceIso) {
    return this.dailySpend(sinceIso); // same query shape, different window supplied by caller
  }

  /**
   * D-B2: lifetime cumulative spend recorded so far for a single
   * content_id, across all job_stage values. Same estimated/reserved-cost
   * accounting basis as dailySpend/monthlySpend — this is not, and does
   * not claim to be, the provider's actual invoiced cost.
   */
  contentSpend(contentId) {
    const row = this.storage.get(
      `SELECT COALESCE(SUM(${EFFECTIVE_COST_EXPR}), 0) as total FROM provider_calls WHERE content_id = ?`,
      [contentId]
    );
    return row?.total ?? 0;
  }

  /**
   * Records a provider call. Throws BudgetExceededError BEFORE recording
   * if the incoming cost would exceed a configured limit that is > 0.
   * A limit of 0 is treated as "not enforced" only when the call itself
   * is free (estimatedCost === 0) — a nonzero paid call against a 0 limit
   * is always rejected, since 0 means "no budget allocated".
   *
   * D-B2 adds a lifetime cumulative-per-content_id ceiling
   * (maxCumulativeCostPerContent), enforced additively alongside the
   * existing per-call maxCostPerContent ceiling (D-B1) — a call must
   * satisfy both. The cumulative scope is the content_id itself and is
   * NOT reset by reruns/reprocessing of that content_id; only a new
   * content_id starts a new cumulative scope. Like the D-B1 checks
   * above, this only applies when a content_id is present — there is no
   * cumulative scope to check against when the call isn't associated
   * with any content.
   *
   * F-03: the budget checks (daily/monthly/cumulative SUMs) and the
   * reservation insert (the provider_calls row carrying estimated_cost,
   * which is the existing accounting basis -- there is no separate
   * reservation table/model) run inside one immediate write transaction
   * when the storage driver supports it. Two independent processes on
   * the same SQLite file therefore serialize at BEGIN IMMEDIATE: the
   * loser re-reads the SUM after the winner commits and is rejected if
   * the shared remaining budget is now insufficient. No in-memory lock
   * is relied upon. Storages without a transaction API (in-memory test
   * mocks) fall back to direct execution, preserving their contract.
   * Transaction/busy failures propagate (fail-closed, never fail-open).
   * Month window semantics (§5.5): fixed Africa/Johannesburg billing
   * month/day (UTC+2, no DST), independent of host timezone; stored
   * timestamps are UTC ISO strings produced by this method, and the
   * query is timestamp >= since. A row belongs to the billing period of
   * its reservation timestamp, including after later reconciliation.
   *
   * Accounting lifecycle (§5.4): record() creates a RESERVED reservation
   * (or RECONCILED if a reliable actualCost is supplied at record time).
   * reconcileCost() atomically replaces the estimate with a known actual
   * (never adds both); releaseReservation() zeroes the effective amount
   * only with an explicit reason (evidence of no charge);
   * failCost() records a failed attempt (known actual if supplied, else
   * estimate retained); recoverAbandonedReservations() marks stale
   * RESERVED rows RECOVERY_REQUIRED (amounts unchanged). Every
   * transition appends to the immutable cost_accounting_events ledger
   * (real-driver path). Transition methods require a storage exposing
   * `all()` (the production SqliteStorageDriver); in-memory test doubles
   * without it fail closed for transitions.
   */
  record(input) {
    if (input === null || typeof input !== 'object') {
      throw new TypeError(`Invalid record input: expected an object, got ${input === null ? 'null' : typeof input}.`);
    }
    const { runId, contentId = null, jobStage = null, provider, model = null, requestId = null, inputTokens = null, outputTokens = null, isPaid = false, idempotencyKey = null } = input;
    // Omitted estimatedCost keeps its legacy default of 0 (free call);
    // an explicitly-supplied undefined is present-but-invalid and is
    // rejected like null / NaN / a malformed string -- never coerced to 0.
    // Same presence rule for actualCost (explicit undefined != omitted).
    const estimatedCost = ('estimatedCost' in input) ? validateCostAmount(input.estimatedCost, 'estimatedCost') : 0;
    const actualCost = ('actualCost' in input) ? input.actualCost : null;
    if (actualCost !== null) validateCostAmount(actualCost, 'actualCost');
    // A reliably-known actual at record time is budget-checked at the
    // greater of estimate/actual, so it can never bypass ceilings.
    const budgetAmount = actualCost !== null ? Math.max(estimatedCost, actualCost) : estimatedCost;
    if (idempotencyKey !== null && (typeof idempotencyKey !== 'string' || idempotencyKey.length === 0 || idempotencyKey.length > 512)) {
      throw new TypeError(`Invalid idempotencyKey: expected a non-empty string (<=512 chars) or null, got ${typeof idempotencyKey === 'string' ? JSON.stringify(idempotencyKey.slice(0, 32)) : typeof idempotencyKey}.`);
    }
    const attempt = () => {
    // Idempotent reservation: a repeated submission with the same key
    // returns the original reservation without re-checking budget or
    // double-inserting (real-driver path; see _ledgerEnabled). A key
    // reused with a different amount is a caller error, rejected.
    if (idempotencyKey !== null && this._ledgerEnabled()) {
      const existing = this.storage.get('SELECT id, provider, is_paid, estimated_cost, actual_cost, accounting_state FROM provider_calls WHERE idempotency_key = ?', [idempotencyKey]);
      if (existing && existing.id) {
        if (existing.provider !== provider || existing.is_paid !== (isPaid ? 1 : 0) || existing.estimated_cost !== estimatedCost) {
          throw new RangeError(`Invalid idempotencyKey: key ${JSON.stringify(idempotencyKey)} was already reserved with different provider/estimatedCost/isPaid; refusing ambiguous reuse.`);
        }
        if (existing.accounting_state === 'RELEASED') {
          throw new Error(`Invalid idempotencyKey: key ${JSON.stringify(idempotencyKey)} belongs to a RELEASED reservation; refusing reuse of a terminal reservation.`);
        }
        if (actualCost !== null && existing.actual_cost !== actualCost) {
          throw new RangeError(`Invalid idempotencyKey: key ${JSON.stringify(idempotencyKey)} already exists with actualCost=${existing.actual_cost} (state ${existing.accounting_state}), cannot reuse at actualCost=${actualCost}.`);
        }
        return existing.id;
      }
    }
    if (isPaid || budgetAmount > 0) {
      const spentToday = this.dailySpend(billingDayStartIso());

      if (this.limits.maxCostPerContent > 0 && budgetAmount > this.limits.maxCostPerContent) {
        throw new BudgetExceededError(`Call cost ${budgetAmount} exceeds MAX_COST_PER_CONTENT (${this.limits.maxCostPerContent})`);
      }
      if (this.limits.maxCostPerContent === 0 && budgetAmount > 0) {
        throw new BudgetExceededError('MAX_COST_PER_CONTENT is 0 (no budget allocated) but a nonzero-cost call was attempted.');
      }
      if (this.limits.maxDailySpend > 0 && spentToday + budgetAmount > this.limits.maxDailySpend) {
        throw new BudgetExceededError(`Daily spend limit (${this.limits.maxDailySpend}) would be exceeded.`);
      }
      if (this.limits.maxDailySpend === 0 && budgetAmount > 0) {
        throw new BudgetExceededError('MAX_DAILY_SPEND is 0 (no budget allocated) but a nonzero-cost call was attempted.');
      }
      // Monthly ceiling (documented in the class contract above): same
      // 0 = no-budget-allocated rule as the daily/per-call ceilings.
      // Window = Africa/Johannesburg billing month (§5.5), host-TZ independent.
      const spentThisMonth = this.monthlySpend(billingMonthStartIso());
      if (this.limits.maxMonthlySpend > 0 && spentThisMonth + budgetAmount > this.limits.maxMonthlySpend) {
        throw new BudgetExceededError(`Monthly spend limit (${this.limits.maxMonthlySpend}) would be exceeded.`);
      }
      if (this.limits.maxMonthlySpend === 0 && budgetAmount > 0) {
        throw new BudgetExceededError('MAX_MONTHLY_SPEND is 0 (no budget allocated) but a nonzero-cost call was attempted.');
      }
      if (contentId != null) {
        const cumulativeLimit = this.limits.maxCumulativeCostPerContent;
        const spentForContent = this.contentSpend(contentId);
        if (cumulativeLimit > 0 && spentForContent + budgetAmount > cumulativeLimit) {
          throw new BudgetExceededError(`Cumulative content spend (${spentForContent} + ${budgetAmount}) would exceed MAX_CUMULATIVE_COST_PER_CONTENT (${cumulativeLimit}) for content_id ${contentId}.`);
        }
        if (cumulativeLimit === 0 && budgetAmount > 0) {
          throw new BudgetExceededError('MAX_CUMULATIVE_COST_PER_CONTENT is 0 (no budget allocated) but a nonzero-cost call was attempted.');
        }
      }
    }

    const id = crypto.randomUUID();
    const state = actualCost !== null ? 'RECONCILED' : 'RESERVED';
    this.storage.run(
      `INSERT INTO provider_calls
        (id, run_id, content_id, job_stage, provider, model, request_id, input_tokens, output_tokens, estimated_cost, actual_cost, is_paid, timestamp, accounting_state, idempotency_key)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [id, runId, contentId, jobStage, provider, model, requestId, inputTokens, outputTokens, estimatedCost, actualCost, isPaid ? 1 : 0, new Date().toISOString(), state, idempotencyKey]
    );
    if (this._ledgerEnabled()) {
      this._recordLedgerEvent({
        providerCallId: id, idempotencyKey, eventType: 'RESERVED',
        amount: estimatedCost, previousEffectiveAmount: null,
        newEffectiveAmount: estimatedCost,
        reason: null,
      });
      if (state === 'RECONCILED') {
        this._recordLedgerEvent({
          providerCallId: id, idempotencyKey, eventType: 'RECONCILED',
          amount: actualCost, previousEffectiveAmount: estimatedCost,
          newEffectiveAmount: actualCost,
          reason: 'actual cost supplied at record time',
        });
      }
    }
    return id;
    };
    return this._runAtomically(attempt);
  }

  _ledgerEnabled() {
    return typeof this.storage.all === 'function';
  }

  _ledgerHash(prevHash, providerCallId, idempotencyKey, eventType, amount, previousEffectiveAmount, newEffectiveAmount, reason, createdAt) {
    // Typed JSON encoding: null stays distinct from '' and numbers are
    // not string-mangled (no delimiter ambiguity). NOTE: an unkeyed hash
    // detects modification/deletion of existing events; a writer with DB
    // access can still forge a correctly-chained extension — tamper
    // EVIDENCE, not tamper PROOF (documented limitation).
    const payload = JSON.stringify([prevHash, providerCallId, idempotencyKey, eventType, amount, previousEffectiveAmount, newEffectiveAmount, reason, createdAt]);
    return crypto.createHash('sha256').update(payload).digest('hex');
  }

  _recordLedgerEvent({ providerCallId, idempotencyKey = null, eventType, amount = null, previousEffectiveAmount = null, newEffectiveAmount = null, reason = null }) {
    // Hash chain (sqlite-audit-log donor pattern): each event commits to
    // the previous event's hash, so EDITING/DELETING existing history is
    // detectable via verifyAccountingLedgerIntegrity(); a writer who can
    // append a correctly-chained forged event is not stopped (no MAC key
    // in this deployment) — tamper evidence, not tamper proof.
    const prev = this.storage.get('SELECT event_hash FROM cost_accounting_events ORDER BY rowid DESC LIMIT 1', []);
    const prevHash = prev?.event_hash ?? null;
    const createdAt = new Date().toISOString();
    const eventHash = this._ledgerHash(prevHash, providerCallId, idempotencyKey, eventType, amount, previousEffectiveAmount, newEffectiveAmount, reason, createdAt);
    this.storage.run(
      `INSERT INTO cost_accounting_events
         (id, provider_call_id, idempotency_key, event_type, amount, previous_effective_amount, new_effective_amount, reason, created_at, prev_hash, event_hash)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [crypto.randomUUID(), providerCallId, idempotencyKey, eventType, amount, previousEffectiveAmount, newEffectiveAmount, reason, createdAt, prevHash, eventHash],
    );
  }

  /**
   * Recompute the ledger hash chain AND cross-check provider_calls rows
   * against their latest ledger event (effective amount must match).
   * Detects direct-SQL rewrites of provider_calls that bypass the
   * tracker. Rows with no ledger events (pre-0039 legacy) are skipped.
   * Returns first broken event/call if any.
   */
  verifyAccountingLedgerIntegrity() {
    this._requireTransitionsCapable();
    const events = this.storage.all('SELECT * FROM cost_accounting_events ORDER BY rowid ASC', []);
    let prevHash = null;
    const lastByCall = new Map();
    for (const e of events) {
      if ((e.prev_hash ?? null) !== prevHash) return { ok: false, events: events.length, brokenAtEventId: e.id, reason: 'prev_hash linkage broken' };
      const expected = this._ledgerHash(e.prev_hash, e.provider_call_id, e.idempotency_key, e.event_type, e.amount, e.previous_effective_amount, e.new_effective_amount, e.reason, e.created_at);
      if (expected !== e.event_hash) return { ok: false, events: events.length, brokenAtEventId: e.id, reason: 'event_hash mismatch (tampered row)' };
      prevHash = e.event_hash;
      lastByCall.set(e.provider_call_id, e);
    }
    // Sequence consistency per call: each event's previousEffective must
    // equal the prior event's newEffective for the same provider_call.
    const prevNewByCall = new Map();
    for (const e of events) {
      if (prevNewByCall.has(e.provider_call_id) && e.previous_effective_amount !== prevNewByCall.get(e.provider_call_id)) {
        return { ok: false, events: events.length, brokenAtEventId: e.id, providerCallId: e.provider_call_id, reason: 'ledger event sequence inconsistent (previous_effective mismatch)' };
      }
      prevNewByCall.set(e.provider_call_id, e.new_effective_amount);
    }
    for (const [callId, last] of lastByCall) {
      const row = this.storage.get('SELECT estimated_cost, actual_cost, accounting_state FROM provider_calls WHERE id = ?', [callId]);
      if (!row) return { ok: false, events: events.length, brokenAtEventId: last.id, providerCallId: callId, reason: 'ledger references missing provider_call row' };
      if (effectiveAmountOf(row) !== last.new_effective_amount) {
        return { ok: false, events: events.length, brokenAtEventId: last.id, providerCallId: callId, reason: `provider_call effective amount diverges from ledger (row=${effectiveAmountOf(row)} ledger=${last.new_effective_amount})` };
      }
    }
    return { ok: true, events: events.length, brokenAtEventId: null };
  }

  _findReservation(idOrKey) {
    if (typeof idOrKey !== 'string' || idOrKey.length === 0) {
      throw new TypeError(`Invalid reservation reference: expected a provider_calls id or idempotency key string, got ${typeof idOrKey}.`);
    }
    const byId = this.storage.get('SELECT * FROM provider_calls WHERE id = ?', [idOrKey]);
    if (byId && byId.id) return byId;
    const byKey = this.storage.get('SELECT * FROM provider_calls WHERE idempotency_key = ?', [idOrKey]);
    if (byKey && byKey.id) return byKey;
    return null;
  }

  _requireTransitionsCapable() {
    if (!this._ledgerEnabled()) {
      throw new Error('CostTracker: accounting transitions require a storage exposing all() (production SqliteStorageDriver); refusing on a test double without query support (fail-closed).');
    }
  }

  /**
   * Reconcile a reservation to a known actual cost. The actual replaces
   * the estimate (never adds to it). Idempotent for the same actual;
   * a different actual on an already-reconciled row is rejected (history
   * is immutable via the ledger). If the actual breaches a limit for the
   * reservation's billing period, the actual is still recorded (the
   * spend already happened) and an OVERRUN ledger event is appended;
   * the return value reports it explicitly.
   */
  reconcileCost(idOrKey, actualCost) {
    this._requireTransitionsCapable();
    validateCostAmount(actualCost, 'actualCost');
    return this._runAtomically(() => {
      const row = this._findReservation(idOrKey);
      if (!row) throw new Error(`CostTracker: reservation not found: ${JSON.stringify(idOrKey)}`);
      const previousEffective = effectiveAmountOf(row);
      if (row.accounting_state === 'RECONCILED' && row.actual_cost === actualCost) {
        return { id: row.id, state: 'RECONCILED', effectiveCost: actualCost, idempotentReplay: true, overrun: null };
      }
      if (row.accounting_state === 'RECONCILED') {
        throw new Error(`CostTracker: reservation ${row.id} already reconciled at actualCost=${row.actual_cost}; refusing to rewrite accounting history.`);
      }
      if (row.accounting_state === 'RELEASED') {
        throw new Error(`CostTracker: reservation ${row.id} is RELEASED; cannot reconcile.`);
      }
      if (row.accounting_state === 'FAILED' && row.actual_cost != null) {
        // Known incurred cost recorded at failure is immutable history:
        // reconcile must not rewrite it to a different amount.
        throw new Error(`CostTracker: reservation ${row.id} already FAILED with known incurred cost ${row.actual_cost}; refusing to rewrite via reconcile.`);
      }
      const changed = this.storage.run(
        `UPDATE provider_calls SET actual_cost = ?, accounting_state = 'RECONCILED', reconciled_at = ?
         WHERE id = ? AND accounting_state IN ('RESERVED', 'RECOVERY_REQUIRED', 'FAILED')`,
        [actualCost, new Date().toISOString(), row.id],
      );
      if (!changed || changed.changes !== 1) {
        throw new Error(`CostTracker: concurrent transition conflict for reservation ${row.id}; no change applied.`);
      }
      this._recordLedgerEvent({
        providerCallId: row.id, idempotencyKey: row.idempotency_key, eventType: 'RECONCILED',
        amount: actualCost, previousEffectiveAmount: previousEffective, newEffectiveAmount: actualCost, reason: null,
      });
      let overrun = null;
      const monthStart = billingMonthStartIsoFor(row.timestamp);
      // Bounded windows [start, nextStart): an unbounded >= since would
      // falsely attribute later-period spend to this reservation's period.
      const boundedSpend = (fromIso, toIso) => {
        const r = this.storage.get(
          `SELECT COALESCE(SUM(${EFFECTIVE_COST_EXPR}), 0) as total FROM provider_calls WHERE timestamp >= ? AND timestamp < ?`,
          [fromIso, toIso],
        );
        return r?.total ?? 0;
      };
      const checks = [
        ['maxMonthlySpend', boundedSpend(monthStart, billingNextMonthStartIso(new Date(row.timestamp)))],
        ['maxDailySpend', boundedSpend(billingDayStartIso(new Date(row.timestamp)), billingNextDayStartIso(new Date(row.timestamp)))],
      ];
      if (row.content_id != null) checks.push(['maxCumulativeCostPerContent', this.contentSpend(row.content_id)]);
      for (const [limitField, effectiveTotal] of checks) {
        const limit = this.limits[limitField];
        if (limit !== undefined && effectiveTotal > limit) {
          overrun = { limitField, limit, effectiveTotal, excess: effectiveTotal - limit };
          this._recordLedgerEvent({
            providerCallId: row.id, idempotencyKey: row.idempotency_key, eventType: 'OVERRUN',
            amount: actualCost, previousEffectiveAmount: previousEffective, newEffectiveAmount: actualCost,
            reason: `${limitField} exceeded: effective total ${effectiveTotal} > limit ${limit} (excess ${effectiveTotal - limit}) for reservation in billing period starting ${monthStart}.`,
          });
          break;
        }
      }
      return { id: row.id, state: 'RECONCILED', effectiveCost: actualCost, overrun };
    });
  }

  /**
   * Release a reservation (effective amount -> 0). Requires an explicit
   * reason as evidence the operation incurred no charge; an uncertain
   * reservation must NOT be released on crash suspicion alone (use
   * recoverAbandonedReservations instead, which preserves the amount).
   */
  releaseReservation(idOrKey, reason) {
    this._requireTransitionsCapable();
    if (typeof reason !== 'string' || reason.trim().length === 0) {
      throw new TypeError('Invalid release reason: expected a non-empty string evidencing no charge.');
    }
    return this._runAtomically(() => {
      const row = this._findReservation(idOrKey);
      if (!row) throw new Error(`CostTracker: reservation not found: ${JSON.stringify(idOrKey)}`);
      if (row.accounting_state === 'RELEASED') return { id: row.id, state: 'RELEASED', effectiveCost: 0, idempotentReplay: true };
      if (row.accounting_state === 'RECONCILED') {
        throw new Error(`CostTracker: reservation ${row.id} is RECONCILED; cannot release a reconciled actual cost.`);
      }
      if (row.accounting_state === 'FAILED' && row.actual_cost != null) {
        throw new Error(`CostTracker: reservation ${row.id} is FAILED with known incurred cost ${row.actual_cost}; cannot erase it by releasing.`);
      }
      const previousEffective = effectiveAmountOf(row);
      const changed = this.storage.run(
        `UPDATE provider_calls SET accounting_state = 'RELEASED', reconciled_at = ?
         WHERE id = ? AND accounting_state IN ('RESERVED', 'RECOVERY_REQUIRED', 'FAILED') AND NOT (accounting_state = 'FAILED' AND actual_cost IS NOT NULL)`,
        [new Date().toISOString(), row.id],
      );
      if (!changed || changed.changes !== 1) {
        throw new Error(`CostTracker: concurrent transition conflict for reservation ${row.id}; no change applied.`);
      }
      this._recordLedgerEvent({
        providerCallId: row.id, idempotencyKey: row.idempotency_key, eventType: 'RELEASED',
        amount: 0, previousEffectiveAmount: previousEffective, newEffectiveAmount: 0, reason: reason.trim(),
      });
      return { id: row.id, state: 'RELEASED', effectiveCost: 0 };
    });
  }

  /**
   * Record a failed execution against a reservation. With a known actual
   * cost (validated) the actual becomes effective; with null/undefined
   * the estimate is retained (uncertain charge, conservative) and the
   * state is FAILED.
   */
  failCost(idOrKey, actualCost = null) {
    this._requireTransitionsCapable();
    if (actualCost !== null && actualCost !== undefined) validateCostAmount(actualCost, 'actualCost');
    const knownActual = (actualCost === null || actualCost === undefined) ? null : actualCost;
    return this._runAtomically(() => {
      const row = this._findReservation(idOrKey);
      if (!row) throw new Error(`CostTracker: reservation not found: ${JSON.stringify(idOrKey)}`);
      if (row.accounting_state === 'FAILED' && row.actual_cost === knownActual) {
        return { id: row.id, state: 'FAILED', effectiveCost: effectiveAmountOf(row), idempotentReplay: true };
      }
      if (row.accounting_state === 'FAILED') {
        throw new Error(`CostTracker: reservation ${row.id} already FAILED at actualCost=${row.actual_cost}; refusing to rewrite failure history.`);
      }
      if (row.accounting_state === 'RECONCILED' || row.accounting_state === 'RELEASED') {
        throw new Error(`CostTracker: reservation ${row.id} is ${row.accounting_state}; cannot fail-transition.`);
      }
      const previousEffective = effectiveAmountOf(row);
      const changed = this.storage.run(
        `UPDATE provider_calls SET actual_cost = ?, accounting_state = 'FAILED', reconciled_at = ?
         WHERE id = ? AND accounting_state IN ('RESERVED', 'RECOVERY_REQUIRED')`,
        [knownActual, new Date().toISOString(), row.id],
      );
      if (!changed || changed.changes !== 1) {
        throw new Error(`CostTracker: concurrent transition conflict for reservation ${row.id}; no change applied.`);
      }
      const newEffective = effectiveAmountOf({ accounting_state: 'FAILED', actual_cost: knownActual, estimated_cost: row.estimated_cost });
      this._recordLedgerEvent({
        providerCallId: row.id, idempotencyKey: row.idempotency_key, eventType: 'FAILED',
        amount: knownActual, previousEffectiveAmount: previousEffective, newEffectiveAmount: newEffective,
        reason: knownActual === null ? 'failed with unknown incurred cost; estimate retained' : 'failed with known incurred cost',
      });
      return { id: row.id, state: 'FAILED', effectiveCost: newEffective };
    });
  }

  /**
   * Startup recovery: mark RESERVED rows older than `olderThanIso` as
   * RECOVERY_REQUIRED. Amounts are unchanged (never silently released);
   * rows can still be reconciled/released/failed afterwards. Returns the
   * number of rows transitioned. Safe to run concurrently: transitions
   * are conditional updates inside immediate transactions.
   */
  recoverAbandonedReservations({ olderThanIso } = {}) {
    this._requireTransitionsCapable();
    if (typeof olderThanIso !== 'string' || Number.isNaN(Date.parse(olderThanIso))) {
      throw new TypeError(`Invalid olderThanIso: expected an ISO timestamp string, got ${JSON.stringify(olderThanIso)}.`);
    }
    // Normalize explicit-offset inputs to canonical UTC Z form, and compare
    // via julianday() so stored offset-formatted timestamps also compare
    // chronologically rather than lexicographically.
    const normalizedOlderThanIso = new Date(olderThanIso).toISOString();
    return this._runAtomically(() => {
      const stale = this.storage.all(
        `SELECT id, idempotency_key, estimated_cost, actual_cost, accounting_state FROM provider_calls
         WHERE accounting_state = 'RESERVED' AND julianday(timestamp) < julianday(?)`, [normalizedOlderThanIso],
      );
      let recovered = 0;
      for (const row of stale) {
        const changed = this.storage.run(
          `UPDATE provider_calls SET accounting_state = 'RECOVERY_REQUIRED' WHERE id = ? AND accounting_state = 'RESERVED'`,
          [row.id],
        );
        if (changed && changed.changes === 1) {
          recovered++;
          this._recordLedgerEvent({
            providerCallId: row.id, idempotencyKey: row.idempotency_key, eventType: 'RECOVERY_REQUIRED',
            amount: row.estimated_cost, previousEffectiveAmount: effectiveAmountOf(row), newEffectiveAmount: effectiveAmountOf(row),
            reason: `abandoned reservation recovered at startup (reserved before ${normalizedOlderThanIso}); amount retained`,
          });
        }
      }
      return recovered;
    });
  }

  _runAtomically(fn) {
    if (this._requireAtomicStorage) {
      // Brand check (own property), not name check: a wrapper merely
      // delegating to a deferred/direct execution does not satisfy atomicity.
      if (!Object.prototype.hasOwnProperty.call(this.storage ?? {}, SQLITE_IMMEDIATE_BRAND)
          || this.storage[SQLITE_IMMEDIATE_BRAND] !== true || typeof this.storage.transactionImmediate !== 'function') {
        throw new Error('CostTracker: storage is not a branded SqliteStorageDriver with transactionImmediate; refusing non-atomic budget operation (fail-closed).');
      }
      return this.storage.transactionImmediate(fn);
    }
    if (typeof this.storage.transactionImmediate === 'function') {
      return this.storage.transactionImmediate(fn);
    }
    if (typeof this.storage.transaction === 'function') {
      return this.storage.transaction(fn);
    }
    return fn();
  }
}

export default CostTracker;
