import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { verifyDatabaseFile, backupDatabase } from '../../src/state/databaseBackup.js';

// Controlled failure-mode tests for Gate G residuals. "Disk full" is simulated
// with SQLite's own page ceiling (`PRAGMA max_page_count`), which makes SQLite
// raise SQLITE_FULL ("database or disk is full") exactly as it does on a full
// volume. This is a deterministic, non-destructive simulation -- it never fills
// the real disk and never touches a production database.

function tmpDb(label) {
  return path.join(os.tmpdir(), `ame-failure-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}
function cleanup(...paths) {
  for (const p of paths) for (const q of [p, `${p}-wal`, `${p}-shm`]) fs.rmSync(q, { force: true });
}

test('SQLITE_FULL: a write that needs a new page fails, rolls back atomically, and leaves a valid database', async () => {
  const dbPath = tmpDb('full');
  const storage = new SqliteStorageDriver({ dbPath });
  try {
    await storage.migrate();
    storage.run(
      'INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)',
      ['baseline-row', '2026-01-01T00:00:00Z'],
    );
    const pages = storage.db.pragma('page_count', { simple: true });
    storage.db.pragma(`max_page_count = ${pages}`);

    // Same transaction: the first (small) row must also disappear when the
    // second (too-large) row hits SQLITE_FULL.
    let thrown = null;
    try {
      storage.transactionImmediate(() => {
        storage.run(
          'INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)',
          ['should-roll-back', '2026-01-01T00:00:00Z'],
        );
        storage.run(
          'INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)',
          [`x${'y'.repeat(512 * 1024)}`, '2026-01-01T00:00:00Z'],
        );
      });
    } catch (e) {
      thrown = e;
    }
    assert.ok(thrown, 'the oversized write must fail');
    assert.match(`${thrown.code ?? ''} ${thrown.message}`, /SQLITE_FULL|disk is full/i);
    assert.equal(
      storage.get('SELECT COUNT(*) AS n FROM schema_migrations WHERE id = ?', ['should-roll-back'])?.n ?? 0,
      0,
      'the whole transaction rolled back; no partial row survives',
    );
    assert.equal(
      storage.get('SELECT COUNT(*) AS n FROM schema_migrations WHERE id = ?', ['baseline-row'])?.n ?? 0,
      1,
      'pre-existing committed data is untouched',
    );
  } finally {
    storage.close();
  }
  try {
    const check = verifyDatabaseFile(dbPath);
    assert.equal(check.integrityOk, true);
    assert.equal(check.foreignKeyOk, true);
  } finally {
    cleanup(dbPath);
  }
});

test('an unwritable backup destination is surfaced, never a silent success', async () => {
  const dbPath = tmpDb('backup-src');
  const blocker = tmpDb('backup-blocker');
  const storage = new SqliteStorageDriver({ dbPath });
  try {
    await storage.migrate();
    storage.run(
      'INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)',
      ['seed', '2026-01-01T00:00:00Z'],
    );
    // Point the backup destination under a path whose parent is a *file*:
    // portable and permission-independent, without filling the volume.
    fs.writeFileSync(blocker, 'not a directory');
    const unwritable = path.join(blocker, 'nested', 'backup.db');
    await assert.rejects(() => backupDatabase(dbPath, unwritable), (e) => {
      assert.ok(e && (e.code || e.message), 'an error is raised, not swallowed');
      return true;
    });
    assert.equal(fs.existsSync(unwritable), false, 'no backup artifact is left behind');
  } finally {
    storage.close();
    cleanup(dbPath);
    fs.rmSync(blocker, { force: true });
  }
});

test('corrupt database: open/migrate fails fast; verification and backup refuse it', async () => {
  const dbPath = tmpDb('corrupt');
  fs.writeFileSync(dbPath, 'this is definitely not a sqlite database');
  try {
    assert.throws(
      () => new SqliteStorageDriver({ dbPath }),
      (e) => `${e.code ?? ''} ${e.message}`.includes('SQLITE_NOTADB') || /not a database/i.test(e.message ?? ''),
      'a corrupt file cannot be opened as the state store',
    );
    assert.throws(
      () => verifyDatabaseFile(dbPath),
      (e) => `${e.code ?? ''} ${e.message}`.includes('SQLITE_NOTADB') || /not a database/i.test(e.message ?? ''),
      'integrity verification refuses a corrupt file',
    );
    const out = tmpDb('corrupt-backup');
    await assert.rejects(() => backupDatabase(dbPath, out));
    assert.equal(fs.existsSync(out), false, 'no backup artifact is left behind for a corrupt source');
  } finally {
    // The failed constructor already closed its handle, so this is safe on Windows.
    cleanup(dbPath);
  }
});
