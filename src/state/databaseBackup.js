import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';

/**
 * SQLite backup/restore (§9.4/Gate G), local-first and dependency-free
 * (better-sqlite3's online backup API produces a transactionally
 * consistent snapshot even while the source DB is in WAL mode).
 *
 * backupDatabase(): snapshot `dbPath` to `backupPath` via the SQLite
 * online backup API, then verify the copy (integrity_check +
 * foreign_key_check). Refuses to overwrite an existing backup unless
 * { force: true } — backups are evidence, never silently clobbered.
 *
 * restoreDatabase(backupPath, targetPath): verifies the backup first,
 * then copies it to the target. Refuses to overwrite an existing target
 * unless { force: true }. The caller owns stopping the application
 * before a forced restore (restoring under a live writer is unsafe).
 */
export async function backupDatabase(dbPath, backupPath, { force = false } = {}) {
  if (!fs.existsSync(dbPath)) throw new Error(`backupDatabase: source database not found: ${dbPath}`);
  if (path.resolve(dbPath) === path.resolve(backupPath)) {
    throw new Error('backupDatabase: backup path must differ from source path');
  }
  if (!force && fs.existsSync(backupPath)) {
    throw new Error(`backupDatabase: backup already exists (pass {force:true} to overwrite): ${backupPath}`);
  }
  fs.mkdirSync(path.dirname(path.resolve(backupPath)), { recursive: true });
  const src = new Database(dbPath, { readonly: true });
  try {
    await src.backup(backupPath);
  } finally {
    src.close();
  }
  const verification = verifyDatabaseFile(backupPath);
  if (!verification.integrityOk || !verification.foreignKeyOk) {
    throw new Error(`backupDatabase: backup verification failed for ${backupPath}: ${JSON.stringify(verification)}`);
  }
  return { backupPath, bytes: fs.statSync(backupPath).size, ...verification };
}

export function verifyDatabaseFile(dbPath) {
  if (!fs.existsSync(dbPath)) throw new Error(`verifyDatabaseFile: database not found: ${dbPath}`);
  const db = new Database(dbPath, { readonly: true });
  try {
    const integrity = db.pragma('integrity_check', { simple: true });
    const fkViolations = db.prepare('PRAGMA foreign_key_check').all().length;
    const tables = db.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE type = 'table'").get().n;
    return {
      integrityOk: integrity === 'ok',
      integrity,
      foreignKeyOk: fkViolations === 0,
      foreignKeyViolations: fkViolations,
      tableCount: tables,
    };
  } finally {
    db.close();
  }
}

export function restoreDatabase(backupPath, targetPath, { force = false } = {}) {
  if (path.resolve(backupPath) === path.resolve(targetPath)) {
    throw new Error('restoreDatabase: target must differ from backup path');
  }
  const verification = verifyDatabaseFile(backupPath);
  if (!verification.integrityOk || !verification.foreignKeyOk) {
    throw new Error(`restoreDatabase: backup failed verification, refusing to restore: ${JSON.stringify(verification)}`);
  }
  if (!force && fs.existsSync(targetPath)) {
    throw new Error(`restoreDatabase: target already exists (pass {force:true} to overwrite; stop the application first): ${targetPath}`);
  }
  fs.mkdirSync(path.dirname(path.resolve(targetPath)), { recursive: true });
  fs.copyFileSync(backupPath, targetPath);
  // WAL sidecars from any previous incarnation must not shadow the restore.
  for (const suffix of ['-wal', '-shm']) fs.rmSync(`${targetPath}${suffix}`, { force: true });
  const after = verifyDatabaseFile(targetPath);
  if (!after.integrityOk || !after.foreignKeyOk) {
    throw new Error(`restoreDatabase: restored file failed verification: ${JSON.stringify(after)}`);
  }
  return { targetPath, bytes: fs.statSync(targetPath).size, ...after };
}
