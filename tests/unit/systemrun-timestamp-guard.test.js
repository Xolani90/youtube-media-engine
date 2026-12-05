import { test } from 'node:test';
import assert from 'assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { reclaimOrphanedRun, OwnerReclamationError } from '../../src/state/SystemRun.js';

async function makeStorage() {
  const dbPath = path.join(os.tmpdir(), `systemrun-timestamp-guard-${crypto.randomUUID()}.db`);
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  storage.__dbPath = dbPath;
  return storage;
}

function closeStorage(storage) {
  const dbPath = storage.__dbPath;
  storage.close();
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(file, { force: true });
}

// Ensure a clean state: start with a RUNNING row, then reclaim it.
function setupRunningRun(storage, override = {}) {
  const runId = crypto.randomUUID();
  storage.run(
    `INSERT INTO system_runs (id, mode, autonomous_enabled, status, started_at, config_snapshot) VALUES (?, ?, 1, 'RUNNING', ?, '{}')`,
    [runId, 'SIMULATION', new Date('2026-01-15T10:00:00.000Z').toISOString()]
  );
  return runId;
}

test('timestamp guard: normal recovery with a later current timestamp', async () => {
  const storage = await makeStorage();
  const runId = setupRunningRun(storage);

  // Current time well after the run's started_at
  const laterTime = new Date('2026-01-15T11:00:00.000Z').toISOString();
  const result = await reclaimOrphanedRun(storage, {
    runId,
    actor: 'OWNER',
    reason: 'normal recovery',
    now: () => new Date(laterTime)
  });

  // finished_at should be the later time, not started_at
  const row = storage.get(`SELECT finished_at, status, stop_reason FROM system_runs WHERE id = '${runId}'`);
  assert.strictEqual(row.status, 'STOPPED');
  assert.strictEqual(row.stop_reason, 'OWNER_RECLAIMED: normal recovery');
  assert.strictEqual(row.finished_at, laterTime);
  // started_at must be preserved
  const started = storage.get(`SELECT started_at FROM system_runs WHERE id = '${runId}'`);
  assert.strictEqual(started.started_at, '2026-01-15T10:00:00.000Z');

  closeStorage(storage);
});

test('timestamp guard: current timestamp earlier than started_at', async () => {
  const storage = await makeStorage();
  const runId = setupRunningRun(storage);

  // Current time BEFORE the run's started_at — should anchor to started_at
  const result = await reclaimOrphanedRun(storage, {
    runId,
    actor: 'OWNER',
    reason: 'clock-before-start',
    now: () => new Date('2026-01-15T09:00:00.000Z')
  });

  // finished_at should be anchored to started_at, not the earlier wall-clock time
  const row = storage.get(`SELECT finished_at, status, stop_reason FROM system_runs WHERE id = '${runId}'`);
  assert.strictEqual(row.status, 'STOPPED');
  assert.strictEqual(row.stop_reason, 'OWNER_RECLAIMED: clock-before-start');
  // finished_at should equal started_at when clock is earlier
  assert.strictEqual(row.finished_at, '2026-01-15T10:00:00.000Z');
  // started_at preserved
  const started = storage.get(`SELECT started_at FROM system_runs WHERE id = '${runId}'`);
  assert.strictEqual(started.started_at, '2026-01-15T10:00:00.000Z');

  closeStorage(storage);
});

test('timestamp guard: current timestamp after started_at uses raw time', async () => {
  const storage = await makeStorage();
  const runId = setupRunningRun(storage);

  // Current time after started_at → finished_at should be the raw current time
  const nowISO = new Date('2026-01-15T11:00:00.000Z').toISOString();
  const result = await reclaimOrphanedRun(storage, {
    runId,
    actor: 'OWNER',
    reason: 'raw time path',
    now: () => new Date('2026-01-15T11:00:00.000Z')
  });

  const row = storage.get(`SELECT finished_at, status, stop_reason FROM system_runs WHERE id = '${runId}'`);
  assert.strictEqual(row.status, 'STOPPED');
  // finished_at should be the raw current time (clock after started_at)
  assert.strictEqual(row.finished_at, nowISO);

  closeStorage(storage);
});

test('timestamp guard: repeated recovery of already stopped run', async () => {
  const storage = await makeStorage();
  const runId = setupRunningRun(storage);

  // First reclamation
  const first = await reclaimOrphanedRun(storage, {
    runId,
    actor: 'OWNER',
    reason: 'first reclaim',
    now: () => new Date('2026-01-15T11:00:00.000Z')
  });
  assert.strictEqual(first.previousStatus, 'RUNNING');

  // Second reclamation on the same (now STOPPED) run should throw
  let threw = false;
  try {
    await reclaimOrphanedRun(storage, {
      runId,
      actor: 'OWNER',
      reason: 'second reclaim',
      now: () => new Date('2026-01-15T12:00:00.000Z')
    });
  } catch (err) {
    threw = err instanceof OwnerReclamationError;
  }
  assert.strictEqual(threw, true, 'second reclamation must throw OwnerReclamationError');

  closeStorage(storage);
});

test('timestamp guard: warning emitted when clock precedes started_at', async () => {
  const storage = await makeStorage();
  const runId = setupRunningRun(storage);

  // Capture console.warn
  const warnings = [];
  const originalWarn = console.warn;
  console.warn = (...args) => warnings.push(args[0]);

  try {
    const result = await reclaimOrphanedRun(storage, {
      runId,
      actor: 'OWNER',
      reason: 'warning test',
      now: () => new Date('2026-01-15T09:00:00.000Z')
    });

    // Warning should have been emitted about clock anomaly
    const warningText = warnings.join(' ');
    assert.ok(
      /precedes/.test(warningText) || /anchoring/.test(warningText),
      `expected warning about clock anomaly, got: ${warningText}`
    );
  } finally {
    console.warn = originalWarn;
  }

  closeStorage(storage);
});
