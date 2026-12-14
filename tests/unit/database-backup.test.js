import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { SystemRunRecorder } from '../../src/state/SystemRun.js';
import { backupDatabase, verifyDatabaseFile, restoreDatabase } from '../../src/state/databaseBackup.js';

function tmpDb(label) {
  return path.join(os.tmpdir(), `ame-backup-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}
function cleanup(...paths) {
  for (const p of paths) for (const q of [p, `${p}-wal`, `${p}-shm`]) fs.rmSync(q, { force: true });
}

test('backup -> destroy original -> restore round-trips a migrated database', async () => {
  const dbPath = tmpDb('src');
  const backupPath = tmpDb('backup');
  const restoredPath = tmpDb('restored');
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  const runs = new SystemRunRecorder(storage);
  const { id: runId } = runs.start({ mode: 'SIMULATION' });
  runs.finish(runId, { status: 'COMPLETED' });
  storage.close();

  const backup = await backupDatabase(dbPath, backupPath);
  assert.equal(backup.integrityOk, true);
  assert.equal(backup.foreignKeyOk, true);
  assert.ok(backup.bytes > 0);
  // Refuses to clobber the backup without force.
  await assert.rejects(() => backupDatabase(dbPath, backupPath), /already exists/);

  // Destroy the original; restore into a fresh path and verify content.
  cleanup(dbPath);
  const restored = restoreDatabase(backupPath, restoredPath);
  assert.equal(restored.integrityOk, true);
  const check = new SqliteStorageDriver({ dbPath: restoredPath });
  try {
    const row = check.get('SELECT status FROM system_runs WHERE id = ?', [runId]);
    assert.equal(row.status, 'COMPLETED');
    assert.ok(check.get(`SELECT name FROM sqlite_master WHERE type='table' AND name='cost_accounting_events'`, []), '0039 tables present in restore');
  } finally {
    check.close();
    cleanup(dbPath, backupPath, restoredPath);
  }
});

test('backup/restore refuse missing sources, overwrite without force, and same-path operations', async () => {
  const dbPath = tmpDb('guard-src');
  const backupPath = tmpDb('guard-backup');
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  storage.close();
  try {
    await assert.rejects(() => backupDatabase(`${dbPath}.missing`, backupPath), /not found/);
    await assert.rejects(() => backupDatabase(dbPath, dbPath), /must differ/);
    await backupDatabase(dbPath, backupPath);
    assert.throws(() => restoreDatabase(backupPath, dbPath), /already exists/);
    assert.throws(() => restoreDatabase(backupPath, backupPath), /must differ/);
    assert.equal(verifyDatabaseFile(backupPath).integrityOk, true);
    // Forced restore over a stopped application target works.
    const res = restoreDatabase(backupPath, dbPath, { force: true });
    assert.equal(res.integrityOk, true);
  } finally {
    cleanup(dbPath, backupPath);
  }
});
