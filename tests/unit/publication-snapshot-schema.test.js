import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';

function tempDb() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-schema-'));
  return { dir, dbPath: path.join(dir, 'test.db') };
}

function cleanup(ctx) {
  fs.rmSync(ctx.dir, { recursive: true, force: true });
}

function seed0037(storage) {
  storage.db.pragma('foreign_keys = OFF');
  const now = new Date().toISOString();
  storage.run(`INSERT INTO opportunities (id, title, source, discovered_at) VALUES (?,?,?,?)`,
    ['opp1', 'title', 'source', now]);
  storage.run(`INSERT INTO content_briefs (id, opportunity_id, created_at) VALUES (?,?,?)`,
    ['cb1', 'opp1', now]);
  storage.run(`INSERT INTO content_versions (id, content_brief_id, state, created_at) VALUES (?,?,?,?)`,
    ['cv1', 'cb1', 'FINAL_COMPLIANCE', now]);
  storage.run(`INSERT INTO scripts (id, content_brief_id, body, created_at) VALUES (?,?,?,?)`,
    ['script1', 'cb1', 'body', now]);
  storage.run(`INSERT INTO productions (id, content_version_id, script_id, artifact_type, artifact_path, artifact_checksum, manifest_json, created_at) VALUES (?,?,?,?,?,?,?,?)`,
    ['prod1', 'cv1', 'script1', 'production_manifest_v1', '/tmp/manifest.json', 'checksum', '{}', now]);
  storage.run(`INSERT INTO media_artifacts (id, production_id, content_version_id, render_spec_json, render_spec_checksum, narration_path, narration_duration_seconds, artifact_path, artifact_checksum, duration_seconds, width, height, video_codec, audio_codec, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['ma1', 'prod1', 'cv1', '{}', 'a', '/tmp/a.wav', 1, '/tmp/a.mp4', 'aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa', 1, 1, 1, 'h264', 'aac', now]);
  storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    ['legacy-pending-null', 'cv1', 'ma1', 'mock', 'PENDING', '{}', 1, now, now]);
  storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, attempt_token, owner_token, execution_token, ownership_state, state_version, provider_state_json, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['legacy-pending-state', 'cv1', 'ma1', 'mock2', 'PENDING', '{}', 1, 'tok-owned', 'own-owned', 'exec-owned', 'ACTIVE', 1, '{"x":1}', now, now]);
  storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    ['legacy-ambiguous', 'cv1', 'ma1', 'mock3', 'AMBIGUOUS', '{}', 1, now, now]);
  storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, failure_reason, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ['legacy-failed', 'cv1', 'ma1', 'mock4', 'FAILED', '{}', 1, 'X', now, now]);
  storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, attempt_token, owner_token, execution_token, ownership_state, state_version, failure_reason, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
    ['owned-failed', 'cv1', 'ma1', 'mock-owned', 'FAILED', '{}', 1, 'oldtok', 'oldown', 'oldexec', 'RELEASED', 1, 'X', now, now]);
  storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, provider_item_id, provider_url, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
    ['legacy-published', 'cv1', 'ma1', 'mock5', 'PUBLISHED', '{}', 1, 'vid', 'url', now, now]);
  storage.run(`INSERT INTO analytics_snapshots (id, publication_id, provider, provider_item_id, period_start, period_end, collected_at, status, result_json, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)`,
    ['as1', 'legacy-published', 'mock5', 'vid', '2026-01-01', '2026-01-02', now, 'SUCCESS', '{}', now]);
  storage.db.pragma('foreign_keys = ON');
}

const MIGRATIONS_DIR = path.resolve(process.cwd(), 'src', 'db', 'migrations');
const FK_TOGGLE_MIGRATIONS = new Set([
  '0012_remove_legacy_claim_columns.sql',
  '0013_content_versions_state_check.sql',
  '0017_generalize_stage_retry_identity.sql',
  '0018_content_versions_final_compliance_state.sql',
  '0026_provider_scoped_publication_retry.sql',
  '0028_sources_social_media_role.sql',
  '0029_research_resumable_recovery.sql',
  '0038_publication_snapshots_and_attempt_history.sql'
]);

async function migrateThrough(storage, throughFile) {
  storage.db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (id TEXT PRIMARY KEY, applied_at TEXT NOT NULL)`);
  const files = fs.readdirSync(MIGRATIONS_DIR).filter((f) => f.endsWith('.sql') && f <= throughFile).sort();
  const applied = new Set(storage.db.prepare('SELECT id FROM schema_migrations').all().map((r) => r.id));
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const apply = storage.db.transaction(() => {
      storage.db.exec(sql);
      storage.db.prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)').run(file, new Date().toISOString());
    });
    if (FK_TOGGLE_MIGRATIONS.has(file)) {
      storage.db.pragma('foreign_keys = OFF');
      try { apply(); } finally { storage.db.pragma('foreign_keys = ON'); }
    } else {
      apply();
    }
  }
}

async function migratedStorage() {
  const ctx = tempDb();
  const storage = new SqliteStorageDriver({ dbPath: ctx.dbPath });
  await storage.migrate();
  return { ctx, storage };
}

async function seededMigratedStorage() {
  const ctx = tempDb();
  const storage = new SqliteStorageDriver({ dbPath: ctx.dbPath });
  await migrateThrough(storage, '0037_publication_attempt_ownership.sql');
  seed0037(storage);
  await storage.migrate();
  return { ctx, storage };
}

function insertUnbound(storage, id = 'p-unbound') {
  storage.db.pragma('foreign_keys = OFF');
  const now = new Date().toISOString();
  storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
    [id, 'cv1', 'ma1', 'mock-unbound', 'PENDING', '{}', 0, now, now]);
  storage.db.pragma('foreign_keys = ON');
}

test('migration 0038 upgrades a populated 0037 database', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    assert.equal(storage.get(`SELECT COUNT(*) AS n FROM publications`).n, 6);
    assert.equal(storage.get(`SELECT COUNT(*) AS n FROM schema_migrations WHERE id = '0038_publication_snapshots_and_attempt_history.sql'`).n, 1);
    assert.deepEqual(storage.all('PRAGMA foreign_key_check'), []);
    assert.equal(storage.get('PRAGMA integrity_check').integrity_check, 'ok');
    assert.equal(storage.db.pragma('foreign_keys', { simple: true }), 1);
    const owned = storage.get(`SELECT attempt_token, snapshot_id FROM publications WHERE id = 'legacy-pending-state'`);
    assert.equal(owned.attempt_token, 'tok-owned');
    assert.equal(owned.snapshot_id, null);
    assert.equal(storage.get(`SELECT COUNT(*) AS n FROM publication_attempt_snapshots`).n, 2);
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('migration 0038 is not reapplied', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    await storage.migrate();
    assert.equal(storage.get(`SELECT COUNT(*) AS n FROM schema_migrations WHERE id = '0038_publication_snapshots_and_attempt_history.sql'`).n, 1);
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('independent ownership_state initialization is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    insertUnbound(storage);
    assert.throws(() => storage.run(`UPDATE publications SET ownership_state = 'ACTIVE' WHERE id = 'p-unbound'`));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('independent ownership_state mutation is rejected', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    assert.throws(() => storage.run(`UPDATE publications SET ownership_state = 'RELEASED' WHERE id = 'legacy-pending-state'`));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('independent attempt_token mutation is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    insertUnbound(storage);
    assert.throws(() => storage.run(`UPDATE publications SET attempt_token = 'x' WHERE id = 'p-unbound'`));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('independent owner_token mutation is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    insertUnbound(storage);
    assert.throws(() => storage.run(`UPDATE publications SET owner_token = 'x' WHERE id = 'p-unbound'`));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('independent execution_token mutation is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    insertUnbound(storage);
    assert.throws(() => storage.run(`UPDATE publications SET execution_token = 'x' WHERE id = 'p-unbound'`));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('independent snapshot_id binding is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    insertUnbound(storage);
    assert.throws(() => storage.run(`UPDATE publications SET snapshot_id = 'snap-x' WHERE id = 'p-unbound'`));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('independent publication_target mutation is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    insertUnbound(storage);
    assert.throws(() => storage.run(`UPDATE publications SET publication_target = 'LONGFORM' WHERE id = 'p-unbound'`));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('independent attempt_count mutation is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    insertUnbound(storage);
    assert.throws(() => storage.run(`UPDATE publications SET attempt_count = 1 WHERE id = 'p-unbound'`));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('state_version regression is rejected', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    assert.throws(() => storage.run(`UPDATE publications SET state_version = 0 WHERE id = 'legacy-pending-state'`));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('state_version jump is rejected', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    assert.throws(() => storage.run(`UPDATE publications SET state_version = state_version + 2 WHERE id = 'legacy-pending-state'`));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('independent state_version increment is rejected', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    assert.throws(() => storage.run(`UPDATE publications SET state_version = state_version + 1 WHERE id = 'legacy-pending-state'`));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('valid initial binding is accepted', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO content_versions (id, content_brief_id, state, created_at) VALUES (?,?,?,?)`,
      ['cvx', 'cbx', 'FINAL_COMPLIANCE', now]);
    storage.run(`INSERT INTO media_artifacts (id, production_id, content_version_id, render_spec_json, render_spec_checksum, narration_path, narration_duration_seconds, artifact_path, artifact_checksum, duration_seconds, width, height, video_codec, audio_codec, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['max', 'prox', 'cvx', '{}', 'a', '/tmp/a.wav', 1, '/tmp/a.mp4', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, 1, 1, 'h264', 'aac', now]);
    storage.run(`INSERT INTO publication_snapshots (id, content_version_id, target, long_form_media_artifact_id, snapshot_sha256, snapshot_byte_length, snapshot_path, source_artifact_checksum, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ['snap-init', 'cvx', 'LONGFORM', 'max', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, '/tmp/snap-init', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', now, 1]);
    storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      ['p-init', 'cvx', 'max', 'mock-init', 'PENDING', '{}', 0, now, now]);
    storage.run(`INSERT INTO publication_attempt_snapshots (attempt_token, publication_id, content_version_id, snapshot_id, attempt_number, state_version, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?)`,
      ['att-init', 'p-init', 'cvx', 'snap-init', 1, 1, now, 1]);
    storage.db.pragma('foreign_keys = ON');
    storage.run(`UPDATE publications SET snapshot_id='snap-init', publication_target='LONGFORM', attempt_token='att-init', owner_token='own-init', execution_token='exec-init', ownership_state='ACTIVE', state_version=1, attempt_count=1, updated_at=? WHERE id='p-init'`, [now]);
    const row = storage.get(`SELECT snapshot_id, attempt_token, ownership_state, state_version, attempt_count FROM publications WHERE id='p-init'`);
    assert.equal(row.snapshot_id, 'snap-init');
    assert.equal(row.attempt_token, 'att-init');
    assert.equal(row.ownership_state, 'ACTIVE');
    assert.equal(row.state_version, 1);
    assert.equal(row.attempt_count, 1);
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('valid provider-state CAS update is accepted', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    const now = new Date().toISOString();
    storage.run(`UPDATE publications SET provider_state_json = '{"x":2}', state_version = state_version + 1, updated_at = ? WHERE id = 'legacy-pending-state'`, [now]);
    const row = storage.get(`SELECT provider_state_json, state_version FROM publications WHERE id = 'legacy-pending-state'`);
    assert.equal(row.provider_state_json, '{"x":2}');
    assert.equal(row.state_version, 2);
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('valid AMBIGUOUS transition retains ownership', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    const now = new Date().toISOString();
    storage.run(`UPDATE publications SET status = 'AMBIGUOUS', result_json = '{"a":1}', state_version = state_version + 1, updated_at = ? WHERE id = 'legacy-pending-state'`, [now]);
    const row = storage.get(`SELECT status, ownership_state, state_version FROM publications WHERE id = 'legacy-pending-state'`);
    assert.equal(row.status, 'AMBIGUOUS');
    assert.equal(row.ownership_state, 'ACTIVE');
    assert.equal(row.state_version, 2);
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('valid terminal release is accepted', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    const now = new Date().toISOString();
    storage.run(`UPDATE publications SET status = 'PUBLISHED', ownership_state = 'RELEASED', state_version = state_version + 1, updated_at = ? WHERE id = 'legacy-pending-state'`, [now]);
    const row = storage.get(`SELECT status, ownership_state, state_version FROM publications WHERE id = 'legacy-pending-state'`);
    assert.equal(row.status, 'PUBLISHED');
    assert.equal(row.ownership_state, 'RELEASED');
    assert.equal(row.state_version, 2);
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('legacy PENDING and AMBIGUOUS rows remain protected', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    const pending = storage.get(`SELECT attempt_token, ownership_state, snapshot_id FROM publications WHERE id = 'legacy-pending-null'`);
    assert.equal(pending.attempt_token, null);
    assert.equal(pending.ownership_state, null);
    assert.equal(pending.snapshot_id, null);
    const ambiguous = storage.get(`SELECT attempt_token, ownership_state, snapshot_id FROM publications WHERE id = 'legacy-ambiguous'`);
    assert.equal(ambiguous.attempt_token, null);
    assert.equal(ambiguous.ownership_state, null);
    assert.equal(ambiguous.snapshot_id, null);
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('snapshot UPDATE is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO content_versions (id, content_brief_id, state, created_at) VALUES (?,?,?,?)`, ['cvx', 'cbx', 'FINAL_COMPLIANCE', now]);
    storage.run(`INSERT INTO media_artifacts (id, production_id, content_version_id, render_spec_json, render_spec_checksum, narration_path, narration_duration_seconds, artifact_path, artifact_checksum, duration_seconds, width, height, video_codec, audio_codec, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['max', 'prox', 'cvx', '{}', 'a', '/tmp/a.wav', 1, '/tmp/a.mp4', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, 1, 1, 'h264', 'aac', now]);
    storage.run(`INSERT INTO publication_snapshots (id, content_version_id, target, long_form_media_artifact_id, snapshot_sha256, snapshot_byte_length, snapshot_path, source_artifact_checksum, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ['snap-immutable', 'cvx', 'LONGFORM', 'max', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, '/tmp/snap-immutable', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', now, 1]);
    storage.db.pragma('foreign_keys = ON');
    assert.throws(() => storage.run(`UPDATE publication_snapshots SET snapshot_sha256 = 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc' WHERE id = 'snap-immutable'`));
    const row = storage.get(`SELECT snapshot_sha256 FROM publication_snapshots WHERE id = 'snap-immutable'`);
    assert.equal(row.snapshot_sha256, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb');
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('snapshot DELETE is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO content_versions (id, content_brief_id, state, created_at) VALUES (?,?,?,?)`, ['cvx', 'cbx', 'FINAL_COMPLIANCE', now]);
    storage.run(`INSERT INTO media_artifacts (id, production_id, content_version_id, render_spec_json, render_spec_checksum, narration_path, narration_duration_seconds, artifact_path, artifact_checksum, duration_seconds, width, height, video_codec, audio_codec, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['max', 'prox', 'cvx', '{}', 'a', '/tmp/a.wav', 1, '/tmp/a.mp4', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, 1, 1, 'h264', 'aac', now]);
    storage.run(`INSERT INTO publication_snapshots (id, content_version_id, target, long_form_media_artifact_id, snapshot_sha256, snapshot_byte_length, snapshot_path, source_artifact_checksum, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ['snap-delete', 'cvx', 'LONGFORM', 'max', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, '/tmp/snap-delete', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', now, 1]);
    storage.db.pragma('foreign_keys = ON');
    assert.throws(() => storage.run(`DELETE FROM publication_snapshots WHERE id = 'snap-delete'`));
    assert.equal(storage.get(`SELECT COUNT(*) AS n FROM publication_snapshots WHERE id = 'snap-delete'`).n, 1);
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('attempt-history UPDATE is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      ['p-hist', 'cv1', 'ma1', 'mock-hist', 'PENDING', '{}', 0, now, now]);
    storage.run(`INSERT INTO publication_attempt_snapshots (attempt_token, publication_id, content_version_id, snapshot_id, attempt_number, state_version, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?)`,
      ['att-hist', 'p-hist', 'cv1', null, 1, 1, now, 1]);
    storage.db.pragma('foreign_keys = ON');
    assert.throws(() => storage.run(`UPDATE publication_attempt_snapshots SET attempt_number = 2 WHERE attempt_token = 'att-hist'`));
    assert.equal(storage.get(`SELECT attempt_number FROM publication_attempt_snapshots WHERE attempt_token = 'att-hist'`).attempt_number, 1);
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('attempt-history DELETE is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      ['p-hist-del', 'cv1', 'ma1', 'mock-hist-del', 'PENDING', '{}', 0, now, now]);
    storage.run(`INSERT INTO publication_attempt_snapshots (attempt_token, publication_id, content_version_id, snapshot_id, attempt_number, state_version, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?)`,
      ['att-hist-del', 'p-hist-del', 'cv1', null, 1, 1, now, 1]);
    storage.db.pragma('foreign_keys = ON');
    assert.throws(() => storage.run(`DELETE FROM publication_attempt_snapshots WHERE attempt_token = 'att-hist-del'`));
    assert.equal(storage.get(`SELECT COUNT(*) AS n FROM publication_attempt_snapshots WHERE attempt_token = 'att-hist-del'`).n, 1);
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('duplicate attempt-history identity is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      ['p-dup', 'cv1', 'ma1', 'mock-dup', 'PENDING', '{}', 0, now, now]);
    storage.run(`INSERT INTO publication_attempt_snapshots (attempt_token, publication_id, content_version_id, snapshot_id, attempt_number, state_version, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?)`,
      ['att-dup-a', 'p-dup', 'cv1', null, 1, 1, now, 1]);
    storage.db.pragma('foreign_keys = ON');
    assert.throws(() => storage.run(`INSERT INTO publication_attempt_snapshots (attempt_token, publication_id, content_version_id, snapshot_id, attempt_number, state_version, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?)`,
      ['att-dup-b', 'p-dup', 'cv1', null, 1, 1, now, 1]));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('invalid snapshot/content-version association is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO content_versions (id, content_brief_id, state, created_at) VALUES (?,?,?,?)`, ['cv2', 'cb1', 'FINAL_COMPLIANCE', now]);
    storage.run(`INSERT INTO publication_snapshots (id, content_version_id, target, long_form_media_artifact_id, snapshot_sha256, snapshot_byte_length, snapshot_path, source_artifact_checksum, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ['snap-cv', 'cv1', 'LONGFORM', 'ma1', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, '/tmp/snap-cv', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', now, 1]);
    storage.db.pragma('foreign_keys = ON');
    assert.throws(() => storage.run(`INSERT INTO publication_attempt_snapshots (attempt_token, publication_id, content_version_id, snapshot_id, attempt_number, state_version, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?)`,
      ['att-cv', 'legacy-pending-null', 'cv2', 'snap-cv', 1, 1, now, 1]));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('invalid snapshot/publication-target association is rejected', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO content_versions (id, content_brief_id, state, created_at) VALUES (?,?,?,?)`, ['cvx', 'cb1', 'FINAL_COMPLIANCE', now]);
    storage.run(`INSERT INTO media_artifacts (id, production_id, content_version_id, render_spec_json, render_spec_checksum, narration_path, narration_duration_seconds, artifact_path, artifact_checksum, duration_seconds, width, height, video_codec, audio_codec, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['max', 'prox', 'cvx', '{}', 'a', '/tmp/a.wav', 1, '/tmp/a.mp4', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, 1, 1, 'h264', 'aac', now]);
    storage.run(`INSERT INTO publication_snapshots (id, content_version_id, target, long_form_media_artifact_id, snapshot_sha256, snapshot_byte_length, snapshot_path, source_artifact_checksum, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ['snap-target', 'cvx', 'LONGFORM', 'max', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, '/tmp/snap-target', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', now, 1]);
    storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      ['p-target', 'cvx', 'max', 'mock-target', 'PENDING', '{}', 0, now, now]);
    storage.run(`INSERT INTO publication_attempt_snapshots (attempt_token, publication_id, content_version_id, snapshot_id, attempt_number, state_version, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?)`,
      ['att-target', 'p-target', 'cvx', 'snap-target', 1, 1, now, 1]);
    storage.db.pragma('foreign_keys = ON');
    assert.throws(() => storage.run(`UPDATE publications SET snapshot_id='snap-target', publication_target='SHORT_FORM', attempt_token='att-target', owner_token='own', execution_token='exec', ownership_state='ACTIVE', state_version=1, attempt_count=1, updated_at=? WHERE id='p-target'`, [now]));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('invalid source-artifact/content-version association is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO content_versions (id, content_brief_id, state, created_at) VALUES (?,?,?,?)`, ['cv2', 'cb1', 'FINAL_COMPLIANCE', now]);
    storage.db.pragma('foreign_keys = ON');
    assert.throws(() => storage.run(`INSERT INTO publication_snapshots (id, content_version_id, target, long_form_media_artifact_id, snapshot_sha256, snapshot_byte_length, snapshot_path, source_artifact_checksum, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ['snap-source', 'cv2', 'LONGFORM', 'ma1', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, '/tmp/snap-source', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', now, 1]));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('both source-artifact references populated is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO content_versions (id, content_brief_id, state, created_at) VALUES (?,?,?,?)`, ['cvx', 'cbx', 'FINAL_COMPLIANCE', now]);
    storage.run(`INSERT INTO media_artifacts (id, production_id, content_version_id, render_spec_json, render_spec_checksum, narration_path, narration_duration_seconds, artifact_path, artifact_checksum, duration_seconds, width, height, video_codec, audio_codec, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['max', 'prox', 'cvx', '{}', 'a', '/tmp/a.wav', 1, '/tmp/a.mp4', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, 1, 1, 'h264', 'aac', now]);
    storage.run(`INSERT INTO short_form_media_artifacts (id, media_artifact_id, content_version_id, segment_start_seconds, segment_end_seconds, render_spec_json, render_spec_checksum, artifact_path, artifact_checksum, duration_seconds, width, height, video_codec, audio_codec, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`,
      ['sfx', 'max', 'cvx', 0, 1, '{}', 'a', '/tmp/sf.mp4', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 1, 1, 1, 'h264', 'aac', now]);
    storage.db.pragma('foreign_keys = ON');
    assert.throws(() => storage.run(`INSERT INTO publication_snapshots (id, content_version_id, target, long_form_media_artifact_id, short_form_media_artifact_id, snapshot_sha256, snapshot_byte_length, snapshot_path, source_artifact_checksum, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      ['snap-both', 'cvx', 'LONGFORM', 'max', 'sfx', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, '/tmp/snap-both', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', now, 1]));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('neither source-artifact reference is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO content_versions (id, content_brief_id, state, created_at) VALUES (?,?,?,?)`, ['cvx', 'cbx', 'FINAL_COMPLIANCE', now]);
    storage.db.pragma('foreign_keys = ON');
    assert.throws(() => storage.run(`INSERT INTO publication_snapshots (id, content_version_id, target, long_form_media_artifact_id, short_form_media_artifact_id, snapshot_sha256, snapshot_byte_length, snapshot_path, source_artifact_checksum, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?,?)`,
      ['snap-none', 'cvx', 'LONGFORM', null, null, 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', 1, '/tmp/snap-none', 'bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb', now, 1]));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('FAILED reclaim creates a new history record', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO publication_snapshots (id, content_version_id, target, long_form_media_artifact_id, snapshot_sha256, snapshot_byte_length, snapshot_path, source_artifact_checksum, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ['snap-reclaim', 'cv1', 'LONGFORM', 'ma1', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 1, '/tmp/snap-reclaim', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', now, 1]);
    storage.db.pragma('foreign_keys = ON');
    const before = storage.get(`SELECT COUNT(*) AS n FROM publication_attempt_snapshots WHERE publication_id = 'legacy-failed'`).n;
    storage.run(`INSERT INTO publication_attempt_snapshots (attempt_token, publication_id, content_version_id, snapshot_id, attempt_number, state_version, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?)`,
      ['att-reclaim', 'legacy-failed', 'cv1', 'snap-reclaim', 2, 1, now, 1]);
    storage.run(`UPDATE publications SET status = 'PENDING', snapshot_id = 'snap-reclaim', publication_target = 'LONGFORM', attempt_token = 'att-reclaim', owner_token = 'own-reclaim', execution_token = 'exec-reclaim', ownership_state = 'ACTIVE', state_version = state_version + 1, attempt_count = attempt_count + 1, updated_at = ? WHERE id = 'legacy-failed' AND status = 'FAILED'`, [now]);
    const after = storage.get(`SELECT COUNT(*) AS n FROM publication_attempt_snapshots WHERE publication_id = 'legacy-failed'`).n;
    const row = storage.get(`SELECT attempt_token, snapshot_id, attempt_count, state_version FROM publications WHERE id = 'legacy-failed'`);
    assert.equal(after, before + 1);
    assert.equal(row.attempt_token, 'att-reclaim');
    assert.equal(row.snapshot_id, 'snap-reclaim');
    assert.equal(row.attempt_count, 2);
    assert.equal(row.state_version, 1);
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('previous attempt history remains unchanged after reclaim', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO publication_snapshots (id, content_version_id, target, long_form_media_artifact_id, snapshot_sha256, snapshot_byte_length, snapshot_path, source_artifact_checksum, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ['snap-owned-reclaim', 'cv1', 'LONGFORM', 'ma1', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 1, '/tmp/snap-owned-reclaim', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', now, 1]);
    storage.db.pragma('foreign_keys = ON');
    const before = storage.get(`SELECT snapshot_id, attempt_number, state_version FROM publication_attempt_snapshots WHERE attempt_token = 'oldtok'`);
    storage.run(`INSERT INTO publication_attempt_snapshots (attempt_token, publication_id, content_version_id, snapshot_id, attempt_number, state_version, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?)`,
      ['newtok', 'owned-failed', 'cv1', 'snap-owned-reclaim', 2, 2, now, 1]);
    storage.run(`UPDATE publications SET status = 'PENDING', snapshot_id = 'snap-owned-reclaim', publication_target = 'LONGFORM', attempt_token = 'newtok', owner_token = 'newown', execution_token = 'newexec', ownership_state = 'ACTIVE', state_version = state_version + 1, attempt_count = attempt_count + 1, updated_at = ? WHERE id = 'owned-failed' AND status = 'FAILED'`, [now]);
    const after = storage.get(`SELECT snapshot_id, attempt_number, state_version FROM publication_attempt_snapshots WHERE attempt_token = 'oldtok'`);
    assert.deepEqual(after, before);
    assert.equal(storage.get(`SELECT attempt_token FROM publications WHERE id = 'owned-failed'`).attempt_token, 'newtok');
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('old owner write after reclaim is rejected by CAS', async () => {
  const { ctx, storage } = await seededMigratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO publication_snapshots (id, content_version_id, target, long_form_media_artifact_id, snapshot_sha256, snapshot_byte_length, snapshot_path, source_artifact_checksum, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?,?,?)`,
      ['snap-old-owner', 'cv1', 'LONGFORM', 'ma1', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', 1, '/tmp/snap-old-owner', 'cccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccccc', now, 1]);
    storage.db.pragma('foreign_keys = ON');
    storage.run(`INSERT INTO publication_attempt_snapshots (attempt_token, publication_id, content_version_id, snapshot_id, attempt_number, state_version, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?)`,
      ['newtok', 'owned-failed', 'cv1', 'snap-old-owner', 2, 2, now, 1]);
    storage.run(`UPDATE publications SET status = 'PENDING', snapshot_id = 'snap-old-owner', publication_target = 'LONGFORM', attempt_token = 'newtok', owner_token = 'newown', execution_token = 'newexec', ownership_state = 'ACTIVE', state_version = state_version + 1, attempt_count = attempt_count + 1, updated_at = ? WHERE id = 'owned-failed' AND status = 'FAILED'`, [now]);
    const result = storage.run(`UPDATE publications SET status = 'FAILED', result_json = '{"stale":true}', state_version = state_version + 1, updated_at = ? WHERE id = 'owned-failed' AND status = 'PENDING' AND owner_token = 'oldown' AND execution_token = 'oldexec' AND attempt_token = 'oldtok' AND state_version = 1 AND ownership_state = 'ACTIVE'`, [now]);
    assert.equal(result.changes, 0);
  } finally {
    storage.close();
    cleanup(ctx);
  }
});

test('invalid composite foreign-key reference is rejected', async () => {
  const { ctx, storage } = await migratedStorage();
  try {
    storage.db.pragma('foreign_keys = OFF');
    const now = new Date().toISOString();
    storage.run(`INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?)`,
      ['p-fk', 'cv1', 'ma1', 'mock-fk', 'PENDING', '{}', 0, now, now]);
    storage.db.pragma('foreign_keys = ON');
    assert.throws(() => storage.run(`INSERT INTO publication_attempt_snapshots (attempt_token, publication_id, content_version_id, snapshot_id, attempt_number, state_version, created_at, schema_version) VALUES (?,?,?,?,?,?,?,?)`,
      ['att-fk', 'p-fk', 'cv1', 'missing-snapshot', 1, 1, now, 1]));
  } finally {
    storage.close();
    cleanup(ctx);
  }
});
