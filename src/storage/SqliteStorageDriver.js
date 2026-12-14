import Database from 'better-sqlite3';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { StorageDriver, SQLITE_IMMEDIATE_BRAND } from './StorageDriver.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export class SqliteStorageDriver extends StorageDriver {
  constructor({ dbPath }) {
    super();
    Object.defineProperty(this, SQLITE_IMMEDIATE_BRAND, { value: true, enumerable: false });
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new Database(dbPath);
    try {
      this.db.pragma('journal_mode = WAL');
      this.db.pragma('foreign_keys = ON');
      this.db.pragma('busy_timeout = 5000');
    } catch (e) {
      // A failed constructor never yields an object the caller can close(); without this the handle stays
      // open until GC (e.g. "file is not a database"), which blocks deleting the file on Windows (EBUSY).
      try { this.db.close(); } catch { /* keep the original error */ }
      throw e;
    }
  }

  async migrate() {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS schema_migrations (
        id TEXT PRIMARY KEY,
        applied_at TEXT NOT NULL
      );
    `);
    const migrationsDir = path.resolve(__dirname, '..', 'db', 'migrations');
    const files = fs.existsSync(migrationsDir)
      ? fs.readdirSync(migrationsDir).filter((f) => f.endsWith('.sql')).sort()
      : [];

    const applied = new Set(
      this.db.prepare('SELECT id FROM schema_migrations').all().map((r) => r.id)
    );

    // RG-03 (docs/DECISIONS/RESEARCH-GOVERNANCE-BASELINE.md): this migration
    // rebuilds `claims` (DROP + rename-into-place) while `claim_sources` and
    // `claim_relations` still hold FK references to it. With FK enforcement ON,
    // SQLite's DROP TABLE step would fail those foreign keys mid-rebuild even
    // though the rename restores a schema-compatible table immediately after.
    // FK enforcement cannot be toggled inside an already-open transaction, so it
    // is toggled here, at the connection level, strictly around this filename's
    // transaction — not embedded in the migration SQL itself.
    //
    // F-DB-01 (Owner-authorized disposition: RETAIN OPEN -> schema hardening):
    // 0013 rebuilds `content_versions` the same way, to add a CHECK constraint
    // on `state`, while six dependent tables (risk_assessments,
    // originality_checks, asset_usages, productions, media_artifacts,
    // publications) still hold FK references to it. The identical FK-toggle
    // need applies, so the same mechanism is reused here rather than
    // introducing a new one. Both filenames below get the same toggle/restore
    // lifecycle; 0012's own behavior is unchanged.
    const FK_TOGGLE_MIGRATIONS = new Set([
      '0012_remove_legacy_claim_columns.sql',
      '0013_content_versions_state_check.sql',
      // A4 Slice 1: rebuilds both retry tables (drops the content_versions FK,
      // renames content_version_id -> subject_id, widens the stage CHECK).
      '0017_generalize_stage_retry_identity.sql',
      // ADR-0032 (Gate 2): 0018 rebuilds `content_versions` to widen the state
      // CHECK with FINAL_COMPLIANCE -- the identical rebuild/FK-toggle
      // convention as 0013. (0019 only creates a new table and needs no toggle.)
      '0018_content_versions_final_compliance_state.sql',
      // Provider-scoped PUBLICATION retry/quarantine fix: rebuilds both
      // stage_retry_state and stage_retry_cycle_history (drops+recreates,
      // adds `provider`), the same rebuild/FK-toggle convention as 0017.
      '0026_provider_scoped_publication_retry.sql',
      // Pass 46.2: 0028 rebuilds `sources` to widen the role CHECK with
      // 'social_media' (same rebuild/FK-toggle convention as 0013/0018).
      '0028_sources_social_media_role.sql',
      // ADR-0039 (B4): 0029 rebuilds both retry tables to widen the stage CHECK
      // with 'RESEARCH' (same rebuild/FK-toggle convention as 0017/0026).
      '0029_research_resumable_recovery.sql',
      '0038_publication_snapshots_and_attempt_history.sql',
    ]);

    const appliedNow = [];
    for (const file of files) {
      if (applied.has(file)) continue;
      const sql = fs.readFileSync(path.join(migrationsDir, file), 'utf8');
      // BEGIN IMMEDIATE (OpenWorkflow donor pattern): take the writer lock
      // up front so concurrent migrators serialise instead of racing the
      // applied-version read.
      const applyMigration = this.db.transaction(() => {
        this.db.exec(sql);
        // Rebuild migrations run with FK enforcement toggled OFF (above);
        // verify referential integrity inside the same transaction so a
        // violating rebuild rolls back instead of persisting silently.
        const violations = this.db.prepare('PRAGMA foreign_key_check').all();
        if (violations.length > 0) {
          throw new Error(`foreign_key_check failed after migration ${file}: ${JSON.stringify(violations.slice(0, 5))}`);
        }
        this.db
          .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
          .run(file, new Date().toISOString());
      }).immediate;

      if (FK_TOGGLE_MIGRATIONS.has(file)) {
        this.db.pragma('foreign_keys = OFF');
        try {
          applyMigration();
        } finally {
          this.db.pragma('foreign_keys = ON');
        }
      } else {
        applyMigration();
      }
      appliedNow.push(file);
    }
    return appliedNow;
  }

  run(sql, params = []) {
    const stmt = this.db.prepare(sql);
    return stmt.run(...params);
  }

  all(sql, params = []) {
    const stmt = this.db.prepare(sql);
    return stmt.all(...params);
  }

  get(sql, params = []) {
    const stmt = this.db.prepare(sql);
    return stmt.get(...params);
  }

  transaction(fn) {
    const wrapped = this.db.transaction(fn);
    return wrapped();
  }

  // F-03: BEGIN IMMEDIATE acquires SQLite's RESERVED write lock up front
  // (contenders wait up to busy_timeout, then see the committed state),
  // so a read-check-then-write sequence stays atomic across independent
  // processes sharing this database file. Nested calls degrade to a
  // SAVEPOINT via better-sqlite3, preserving outer-transaction atomicity.
  transactionImmediate(fn) {
    return this.db.transaction(fn).immediate();
  }

  close() {
    this.db.close();
  }
}

export default SqliteStorageDriver;
