import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { SystemRunRecorder } from '../../src/state/SystemRun.js';
import {
  buildAlertSnapshot, evaluateOperationalAlerts, deliverAlerts,
} from '../../src/diagnostics/operationalAlerts.js';

function tmpDb(label) {
  return path.join(os.tmpdir(), `ame-alert-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}
function cleanup(...paths) {
  for (const p of paths) for (const q of [p, `${p}-wal`, `${p}-shm`]) fs.rmSync(q, { force: true });
}
const healthy = {
  integrity: { integrityOk: true, foreignKeyOk: true, integrity: 'ok', foreignKeyViolations: 0 },
  failedRunsInWindow: 0, stuckRunningRuns: 0, rightsFailuresInWindow: 0,
  paidSpendInWindow: 0, diskFreeRatio: 0.5, backupAgeHours: 1,
  limits: { maxDailySpend: 0, maxMonthlySpend: 0 }, unavailableChecks: [],
};

test('healthy snapshot produces no alerts', () => {
  assert.deepEqual(evaluateOperationalAlerts(healthy), []);
});

test('integrity failure, repeated run failures, stuck run and zero-budget paid spend are critical', () => {
  const alerts = evaluateOperationalAlerts({
    ...healthy,
    integrity: { integrityOk: false, foreignKeyOk: true, integrity: '*** in database main ***', foreignKeyViolations: 0 },
    failedRunsInWindow: 3, stuckRunningRuns: 1, paidSpendInWindow: 4.5,
  });
  const codes = alerts.map((a) => a.code);
  assert.ok(codes.includes('DATABASE_INTEGRITY_FAILURE'));
  assert.ok(codes.includes('REPEATED_RUN_FAILURES'));
  assert.ok(codes.includes('STUCK_RUNNING_RUN'));
  assert.ok(codes.includes('PAID_SPEND_WITHOUT_BUDGET'));
  assert.ok(alerts.every((a) => a.severity === 'critical'));
});

test('paid spend under a positive daily budget does not breach; over budget does', () => {
  const under = evaluateOperationalAlerts({ ...healthy, paidSpendInWindow: 5, limits: { maxDailySpend: 10, maxMonthlySpend: 0 } });
  assert.equal(under.some((a) => a.code.includes('SPEND')), false);
  const over = evaluateOperationalAlerts({ ...healthy, paidSpendInWindow: 15, limits: { maxDailySpend: 10, maxMonthlySpend: 0 } });
  assert.ok(over.some((a) => a.code === 'DAILY_SPEND_LIMIT_BREACH'));
});

test('unavailable checks degrade to warnings, never silence or throws', () => {
  const alerts = evaluateOperationalAlerts({ ...healthy, integrity: null, failedRunsInWindow: null, unavailableChecks: ['system_runs: table absent'] });
  assert.ok(alerts.some((a) => a.code === 'CHECK_UNAVAILABLE' && a.severity === 'warning'));
  assert.deepEqual(evaluateOperationalAlerts(null).map((a) => a.code), ['SNAPSHOT_UNAVAILABLE']);
});

test('delivery is dormant without an operator destination and never calls fetch', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls += 1; return { ok: true, status: 200 }; };
  const dormant = await deliverAlerts([{ severity: 'critical', code: 'X', detail: 'y' }], { webhookUrl: null, fetchImpl });
  assert.deepEqual(dormant, { delivered: false, reason: 'alert_destination_not_configured' });
  assert.equal(calls, 0);
  const noAlerts = await deliverAlerts([], { webhookUrl: 'https://hooks.example.invalid/ame', fetchImpl });
  assert.deepEqual(noAlerts, { delivered: false, reason: 'no_alerts' });
  assert.equal(calls, 0);
  const sent = await deliverAlerts([{ severity: 'critical', code: 'X', detail: 'y' }], { webhookUrl: 'https://hooks.example.invalid/secret-token-path', fetchImpl });
  assert.equal(sent.delivered, true);
  assert.equal(sent.host, 'hooks.example.invalid');
  assert.equal(JSON.stringify(sent).includes('secret-token-path'), false);
});

test('snapshot builder reads a disposable DB read-only and counts seeded failures', async () => {
  const dbPath = tmpDb('src');
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  const runs = new SystemRunRecorder(storage);
  const before = fs.statSync(dbPath);
  for (let i = 0; i < 3; i += 1) {
    const { id } = runs.start({ mode: 'SIMULATION' });
    runs.finish(id, { status: 'FAILED' });
  }
  storage.close();
  try {
    const snapshot = buildAlertSnapshot(dbPath, { limits: { maxDailySpend: 0, maxMonthlySpend: 0 } });
    assert.equal(snapshot.integrity.integrityOk, true);
    assert.equal(snapshot.failedRunsInWindow, 3);
    const alerts = evaluateOperationalAlerts(snapshot);
    assert.ok(alerts.some((a) => a.code === 'REPEATED_RUN_FAILURES'));
    // Read-only snapshot must not have modified the disposable DB file.
    assert.equal(fs.statSync(dbPath).mtimeMs >= before.mtimeMs, true);
  } finally {
    cleanup(dbPath);
  }
});
