import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { verifyDatabaseFile } from '../state/databaseBackup.js';

/**
 * Dormant external-alerting evaluator (B-17 / Gate H).
 *
 * Design rule: three separated layers, and only the first two exist by
 * default.
 *   1. Local diagnostics   - run-process journals (existing), trace logs.
 *   2. Persisted events    - decision_log / system_runs / provider_calls
 *                            (existing tables; this module only READS them).
 *   3. External notify     - OPTIONAL. Sends only when the operator has
 *                            supplied a destination via AME_ALERT_WEBHOOK_URL.
 *                            With no destination configured this module is
 *                            a local report generator and sends nothing.
 *
 * The evaluator is a pure function over a snapshot object so it can be
 * unit-tested with synthetic fixtures and disposable databases. The
 * snapshot builder opens a database READ-ONLY (never through the
 * migrating storage driver) and every query is guarded by table
 * existence, so a missing/older table degrades to a `check_unavailable`
 * warning instead of a crash.
 *
 * No destination, account, or paid service is created by this code.
 */

export const DEFAULT_ALERT_THRESHOLDS = Object.freeze({
  windowHours: 24,
  failedRunsCriticalAt: 3,
  stuckRunningHours: 2,
  rightsFailuresWarningAt: 1,
  backupMaxAgeHours: 48,
  diskFreeRatioWarningBelow: 0.1,
});

function isoHoursAgo(nowMs, hours) {
  return new Date(nowMs - hours * 3600_000).toISOString();
}

/**
 * Build a snapshot from a SQLite file opened read-only.
 * `limits` mirrors src/config cost limits: 0 means "no budget allocated",
 * so any paid spend is critical rather than silently allowed.
 */
export function buildAlertSnapshot(dbPath, {
  now = new Date(),
  limits = {},
  backupPath = null,
} = {}) {
  const nowMs = now.getTime();
  const snapshot = {
    generatedAt: now.toISOString(),
    dbPath: dbPath ?? null,
    integrity: null,
    failedRunsInWindow: null,
    stuckRunningRuns: null,
    rightsFailuresInWindow: null,
    providerFailureDecisionsInWindow: null,
    paidSpendInWindow: null,
    diskFreeRatio: null,
    backupAgeHours: null,
    limits: {
      maxDailySpend: limits.maxDailySpend ?? 0,
      maxMonthlySpend: limits.maxMonthlySpend ?? 0,
    },
    unavailableChecks: [],
  };
  const unavailable = (name, why) => snapshot.unavailableChecks.push(`${name}: ${why}`);

  if (dbPath && fs.existsSync(dbPath)) {
    try {
      snapshot.integrity = verifyDatabaseFile(dbPath);
    } catch (e) {
      unavailable('integrity', e.message);
    }
    const dir = path.dirname(path.resolve(dbPath));
    try {
      const st = fs.statfsSync(dir);
      snapshot.diskFreeRatio = st.blocks > 0 ? st.bfree / st.blocks : null;
    } catch (e) {
      unavailable('disk', e.message);
    }
    let db = null;
    try {
      db = new Database(dbPath, { readonly: true, fileMustExist: true });
      const tables = new Set(
        db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all().map((r) => r.name),
      );
      const windowStart = isoHoursAgo(nowMs, DEFAULT_ALERT_THRESHOLDS.windowHours);
      if (tables.has('system_runs')) {
        snapshot.failedRunsInWindow = db.prepare(
          "SELECT COUNT(*) AS n FROM system_runs WHERE status = 'FAILED' AND started_at >= ?",
        ).get(windowStart).n;
        snapshot.stuckRunningRuns = db.prepare(
          "SELECT COUNT(*) AS n FROM system_runs WHERE status = 'RUNNING' AND started_at < ?",
        ).get(isoHoursAgo(nowMs, DEFAULT_ALERT_THRESHOLDS.stuckRunningHours)).n;
      } else unavailable('system_runs', 'table absent');
      if (tables.has('decision_log')) {
        snapshot.rightsFailuresInWindow = db.prepare(
          "SELECT COUNT(*) AS n FROM decision_log WHERE created_at >= ? AND (decision IN ('NOT_VERIFIED','DISPUTED') OR reason LIKE '%no_policy_for_provider%' OR reason LIKE '%license_not_approved%')",
        ).get(windowStart).n;
        snapshot.providerFailureDecisionsInWindow = db.prepare(
          "SELECT COUNT(*) AS n FROM decision_log WHERE created_at >= ? AND (decision = 'STRUCTURAL_FAILURE' OR reason LIKE '%all eligible%provider%failed%')",
        ).get(windowStart).n;
      } else unavailable('decision_log', 'table absent');
      if (tables.has('provider_calls')) {
        const row = db.prepare(
          'SELECT COALESCE(SUM(COALESCE(actual_cost, estimated_cost, 0)), 0) AS total FROM provider_calls WHERE is_paid = 1 AND timestamp >= ?',
        ).get(windowStart);
        snapshot.paidSpendInWindow = row?.total ?? 0;
      } else unavailable('provider_calls', 'table absent');
    } catch (e) {
      unavailable('database_read', e.message);
    } finally {
      try { db?.close(); } catch { /* read-only close is best-effort */ }
    }
  } else {
    unavailable('database', dbPath ? 'database file not found' : 'no database path supplied');
    unavailable('integrity', 'no database to verify');
    unavailable('disk', 'no database directory to inspect');
  }

  if (backupPath) {
    try {
      const st = fs.statSync(backupPath);
      snapshot.backupAgeHours = (nowMs - st.mtimeMs) / 3600_000;
    } catch (e) {
      unavailable('backup', e.message);
    }
  }
  return snapshot;
}

/**
 * Pure evaluator: snapshot in, alerts out. Never throws on null snapshot
 * fields; an unmeasurable check becomes a warning, not silence.
 */
export function evaluateOperationalAlerts(snapshot, thresholds = DEFAULT_ALERT_THRESHOLDS) {
  const t = { ...DEFAULT_ALERT_THRESHOLDS, ...thresholds };
  const alerts = [];
  const push = (severity, code, detail) => alerts.push({ severity, code, detail });
  if (!snapshot || typeof snapshot !== 'object') {
    return [{ severity: 'warning', code: 'SNAPSHOT_UNAVAILABLE', detail: 'no operational snapshot was supplied' }];
  }

  if (snapshot.integrity && (!snapshot.integrity.integrityOk || !snapshot.integrity.foreignKeyOk)) {
    push('critical', 'DATABASE_INTEGRITY_FAILURE',
      `integrity=${snapshot.integrity.integrity} foreignKeyViolations=${snapshot.integrity.foreignKeyViolations}`);
  }
  if (snapshot.failedRunsInWindow !== null && snapshot.failedRunsInWindow >= t.failedRunsCriticalAt) {
    push('critical', 'REPEATED_RUN_FAILURES', `${snapshot.failedRunsInWindow} FAILED system_run(s) in the last ${t.windowHours}h (threshold ${t.failedRunsCriticalAt})`);
  }
  if (snapshot.stuckRunningRuns !== null && snapshot.stuckRunningRuns > 0) {
    push('critical', 'STUCK_RUNNING_RUN', `${snapshot.stuckRunningRuns} run(s) still RUNNING after ${t.stuckRunningHours}h; inspect the run-process journal before any manual intervention`);
  }
  if (snapshot.rightsFailuresInWindow !== null && snapshot.rightsFailuresInWindow >= t.rightsFailuresWarningAt) {
    push('warning', 'RIGHTS_VERIFICATION_FAILURES', `${snapshot.rightsFailuresInWindow} rights NOT_VERIFIED/DISPUTED decision(s) in window; unknown providers stay blocked by design`);
  }
  if (snapshot.paidSpendInWindow !== null && snapshot.paidSpendInWindow > 0) {
    const daily = snapshot.limits?.maxDailySpend ?? 0;
    if (daily <= 0) {
      push('critical', 'PAID_SPEND_WITHOUT_BUDGET', `paid effective spend ${snapshot.paidSpendInWindow} in window while MAX_DAILY_SPEND=0 (no budget allocated)`);
    } else if (snapshot.paidSpendInWindow > daily) {
      push('critical', 'DAILY_SPEND_LIMIT_BREACH', `paid effective spend ${snapshot.paidSpendInWindow} exceeds MAX_DAILY_SPEND=${daily}`);
    }
  }
  if (snapshot.diskFreeRatio !== null && snapshot.diskFreeRatio < t.diskFreeRatioWarningBelow) {
    push('warning', 'DISK_SPACE_LOW', `free disk ratio ${(snapshot.diskFreeRatio * 100).toFixed(1)}% is below ${(t.diskFreeRatioWarningBelow * 100).toFixed(0)}%`);
  }
  if (snapshot.backupAgeHours === null && snapshot.backupPathRequested) {
    push('warning', 'BACKUP_UNMEASURED', 'a backup path was requested but its age could not be measured');
  } else if (snapshot.backupAgeHours !== null && snapshot.backupAgeHours > t.backupMaxAgeHours) {
    push('warning', 'BACKUP_STALE', `newest measured backup is ${snapshot.backupAgeHours.toFixed(1)}h old (limit ${t.backupMaxAgeHours}h)`);
  }
  for (const u of snapshot.unavailableChecks ?? []) {
    push('warning', 'CHECK_UNAVAILABLE', u);
  }
  return alerts;
}

export function formatAlertReport(alerts, snapshot = null) {
  const lines = [
    `AME operational alert report generatedAt=${snapshot?.generatedAt ?? 'unknown'} alerts=${alerts.length}`,
  ];
  for (const a of alerts) lines.push(`${a.severity.toUpperCase()}\t${a.code}\t${a.detail}`);
  if (alerts.length === 0) lines.push('OK\tno alert conditions detected');
  return lines.join('\n');
}

/**
 * Dormant external delivery. Without an operator-supplied webhook URL
 * this sends nothing and says so. The URL is never echoed back (it may
 * embed a token); only its host is returned.
 */
export async function deliverAlerts(alerts, { webhookUrl = null, fetchImpl = fetch } = {}) {
  if (!webhookUrl) return { delivered: false, reason: 'alert_destination_not_configured' };
  if (!alerts || alerts.length === 0) return { delivered: false, reason: 'no_alerts' };
  let host = 'unknown-host';
  try { host = new URL(webhookUrl).host; } catch { /* keep unknown-host */ }
  const res = await fetchImpl(webhookUrl, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ source: 'ame-operational-alerts', alerts }),
    signal: typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(10000) : undefined,
  });
  return { delivered: Boolean(res?.ok), status: res?.status ?? null, host };
}
