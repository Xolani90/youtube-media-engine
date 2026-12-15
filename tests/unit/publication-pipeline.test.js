import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { runPublication as runPublicationReal } from '../../src/publication/pipeline.js';
import { runPublicationWithQc as runPublication } from '../helpers/publication-qc.js';
import { PublicationProvider } from '../../src/publication/PublicationProvider.js';
import { PUBLICATION_RESULT_STATUS } from '../../src/publication/constants.js';
import { AssetProvenanceRepository } from '../../src/state/AssetProvenance.js';
import { config } from '../../src/config/index.js';
import { passGate2, prepareGate2Evidence, runGate2, recordVerification } from '../helpers/gate2.js';
import { verifyGate2Pass } from '../../src/compliance/verify.js';
import { failingQcGate } from '../helpers/publication-qc.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';

/**
 * These tests exercise the provider-neutral core only, via a mock
 * adapter conforming to PublicationProvider -- never the real YouTube
 * adapter, and never real network/credentials. Every real caller
 * reaches D-C2 through config.runMode/config.autonomousEnabled/
 * config.authorizedExternalActionsPath, so (mirroring
 * tests/unit/side-effect-authorization.test.js's own convention) these
 * tests mutate that same config object for the duration of each test
 * and restore it afterward, rather than threading a parallel
 * test-only override through runPublication.
 */

function freshStorage() {
  const dbPath = path.join(os.tmpdir(), `pub-pipeline-${Date.now()}-${Math.random()}.db`);
  return { storage: new SqliteStorageDriver({ dbPath }), dbPath };
}

function cleanup(storage, dbPath, ...files) {
  storage.close();
  fs.rmSync(dbPath, { force: true });
  fs.rmSync(`${dbPath}-wal`, { force: true });
  fs.rmSync(`${dbPath}-shm`, { force: true });
  for (const f of files) fs.rmSync(f, { force: true });
}

function nowISO() {
  return new Date().toISOString();
}

// Test-only fixture support: mirrors SqliteStorageDriver.migrate() but stops at
// a chosen filename so a temp DB can be populated on the real 0036 schema
// before migration 0037 is applied. No production migration code is changed.
const MIGRATIONS_DIR = path.resolve(process.cwd(), 'src', 'db', 'migrations');
const MIGRATION_0036 = '0036_gate2_evaluation_records_and_dispositions.sql';
const MIGRATION_0037 = '0037_publication_attempt_ownership.sql';
const FK_TOGGLE_MIGRATIONS = new Set([
  '0012_remove_legacy_claim_columns.sql',
  '0013_content_versions_state_check.sql',
  '0017_generalize_stage_retry_identity.sql',
  '0018_content_versions_final_compliance_state.sql',
  '0026_provider_scoped_publication_retry.sql',
  '0028_sources_social_media_role.sql',
  '0029_research_resumable_recovery.sql'
]);

async function migrateThrough(storage, throughFile) {
  storage.db.exec(`
    CREATE TABLE IF NOT EXISTS schema_migrations (
      id TEXT PRIMARY KEY,
      applied_at TEXT NOT NULL
    );
  `);
  const files = fs.readdirSync(MIGRATIONS_DIR)
    .filter((file) => file.endsWith('.sql') && file <= throughFile)
    .sort();
  const applied = new Set(
    storage.db.prepare('SELECT id FROM schema_migrations').all().map((row) => row.id)
  );
  for (const file of files) {
    if (applied.has(file)) continue;
    const sql = fs.readFileSync(path.join(MIGRATIONS_DIR, file), 'utf8');
    const applyMigration = storage.db.transaction(() => {
      storage.db.exec(sql);
      storage.db
        .prepare('INSERT INTO schema_migrations (id, applied_at) VALUES (?, ?)')
        .run(file, new Date().toISOString());
    });
    if (FK_TOGGLE_MIGRATIONS.has(file)) {
      storage.db.pragma('foreign_keys = OFF');
      try { applyMigration(); } finally { storage.db.pragma('foreign_keys = ON'); }
    } else {
      applyMigration();
    }
  }
  return files;
}

// ADR-0032: by default the fixture is a content item that has already passed
// Gate 2 through the REAL final-compliance stage (PRODUCED -> FINAL_COMPLIANCE),
// which is the only state from which publication may proceed. `gate2: false`
// leaves it PRODUCED with no compliance record (the legacy / not-yet-evaluated
// shape). Gate 2 needs the artifact file to exist so its checksum can be bound.
function seedFullyEligibleContent(storage, { mediaFilePath, gate2 = true }) {
  const opportunityId = crypto.randomUUID();
  storage.run(`INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'T', 'rss', ?, 'DISCOVERED')`, [opportunityId, nowISO()]);
  const contentBriefId = crypto.randomUUID();
  storage.run(
    `INSERT INTO content_briefs
      (id, opportunity_id, working_title, core_question, target_audience, viewer_promise,
       hook, angle, narrative_structure, key_claims, counterpoints, original_insights, visual_ideas,
       monetization_opportunities, risk_assessment, created_at)
     VALUES (?, ?, 'My Video', 'Q', 'A', 'Promise', 'H', 'Angle', 'Structure', '[]', 'C', 'I', 'V', 'M', 'R', ?)`,
    [contentBriefId, opportunityId, nowISO()]
  );
  const scriptId = crypto.randomUUID();
  storage.run(`INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, 'Body.', '[]', ?)`, [scriptId, contentBriefId, nowISO()]);
  const contentVersionId = crypto.randomUUID();
  storage.run(`INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, 'PRODUCED', ?)`, [contentVersionId, contentBriefId, scriptId, nowISO()]);
  const productionId = crypto.randomUUID();
  storage.run(
    `INSERT INTO productions (id, content_version_id, script_id, artifact_type, artifact_path, artifact_checksum, manifest_json, created_at)
     VALUES (?, ?, ?, 'production_manifest_v1', '/tmp/x', 'deadbeef', '{}', ?)`,
    [productionId, contentVersionId, scriptId, nowISO()]
  );
  const mediaArtifactId = crypto.randomUUID();
  storage.run(
    `INSERT INTO media_artifacts
      (id, production_id, content_version_id, render_spec_json, render_spec_checksum,
       narration_path, narration_duration_seconds, artifact_path, artifact_checksum,
       duration_seconds, width, height, video_codec, audio_codec, created_at)
     VALUES (?, ?, ?, '{}', 'chk', '/tmp/n.wav', 5.0, ?, 'chk2', 5.0, 1280, 720, 'h264', 'aac', ?)`,
    [mediaArtifactId, productionId, contentVersionId, mediaFilePath, nowISO()]
  );
  if (gate2 && fs.existsSync(mediaFilePath)) passGate2(storage, contentVersionId);
  return { contentBriefId, contentVersionId, mediaArtifactId };
}

/** Identical helper/pattern to tests/integration/media-production-pipeline-e2e.test.js's own seedVisualAsset. */
function seedAsset(storage, contentVersionId, verificationStatus) {
  const repo = new AssetProvenanceRepository(storage);
  const assetId = repo.recordAsset({ assetType: 'image', location: '/tmp/not-read-by-publication.png', verificationStatus });
  repo.recordUsage({ assetId, contentVersionId, usageContext: 'b-roll' });
  // ADR-0032: Gate 2 GC-002 reads the append-only asset_verifications history,
  // not the cache column, so a VERIFIED/DISPUTED fixture asset also gets the
  // matching history row (mirroring what Rights Verification persists).
  if (verificationStatus === 'VERIFIED' || verificationStatus === 'DISPUTED') recordVerification(storage, assetId, verificationStatus);
  return assetId;
}

function withLiveAuthorized(actions, fn) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-auth-'));
  const filePath = path.join(dir, 'authorized.json');
  fs.writeFileSync(filePath, JSON.stringify(actions));
  const originalPath = config.authorizedExternalActionsPath;
  const originalMode = config.runMode;
  const originalAutonomous = config.autonomousEnabled;
  config.authorizedExternalActionsPath = filePath;
  config.runMode = 'LIVE';
  config.autonomousEnabled = true;
  return Promise.resolve(fn(filePath)).finally(() => {
    config.authorizedExternalActionsPath = originalPath;
    config.runMode = originalMode;
    config.autonomousEnabled = originalAutonomous;
  });
}

class MockAdapter extends PublicationProvider {
  constructor(resultOrFn) {
    super();
    this._resultOrFn = resultOrFn;
    this.calls = [];
  }
  get id() {
    return 'mock';
  }
  async publish(request, context = {}) {
    this.calls.push({ request, context });
    return typeof this._resultOrFn === 'function'
      ? this._resultOrFn(request, context)
      : this._resultOrFn;
  }
}

test('NOT_YET_RENDERED when Media Production has not rendered anything', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const opportunityId = crypto.randomUUID();
  storage.run(`INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'T', 'rss', ?, 'DISCOVERED')`, [opportunityId, nowISO()]);
  const contentBriefId = crypto.randomUUID();
  storage.run(
    `INSERT INTO content_briefs (id, opportunity_id, working_title, created_at) VALUES (?, ?, 'T', ?)`,
    [contentBriefId, opportunityId, nowISO()]
  );
  const scriptId = crypto.randomUUID();
  storage.run(`INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, 'Body.', '[]', ?)`, [scriptId, contentBriefId, nowISO()]);
  const contentVersionId = crypto.randomUUID();
  storage.run(`INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, 'PRODUCED', ?)`, [contentVersionId, contentBriefId, scriptId, nowISO()]);

  const result = await runPublication({ storage, contentBriefId, provider: 'mock', adapter: new MockAdapter({}) });
  assert.equal(result.outcome, 'NOT_YET_RENDERED');

  cleanup(storage, dbPath);
});

test('AUTHORIZATION_DENIED when D-C2 denies (SIMULATION default) -- adapter never called', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'abc', providerUrl: 'https://example.com/abc' });
  // Default config in this test process is SIMULATION / autonomousEnabled=false, so no override needed.
  const result = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });

  assert.equal(result.outcome, 'AUTHORIZATION_DENIED');
  assert.equal(adapter.calls.length, 0);
  const row = storage.get('SELECT * FROM publications WHERE content_version_id IS NOT NULL');
  assert.equal(row, undefined);

  cleanup(storage, dbPath, videoFile);
});

test('confirmed SUCCESS: persists a PUBLISHED row and transitions FINAL_COMPLIANCE -> PUBLISHED', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'vid123', providerUrl: 'https://youtu.be/vid123' });
    return runPublication({ storage, contentBriefId, provider: 'mock', adapter });
  });

  assert.equal(result.outcome, 'PUBLISHED');
  assert.equal(result.publication.status, 'PUBLISHED');
  assert.equal(result.publication.provider_item_id, 'vid123');
  assert.equal(result.publication.provider_url, 'https://youtu.be/vid123');

  const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
  assert.equal(cv.state, 'PUBLISHED');

  cleanup(storage, dbPath, videoFile);
});

// Regression (remote CI run 49348933738): an artifact placed DIRECTLY in
// os.tmpdir() (shallow layout, not <mediaArtifactsDir>/<version>/file)
// must still snapshot beside itself. The old dirname-twice derivation
// resolved to the filesystem root on POSIX (/publication_snapshots,
// EACCES) and every publication structural-failed there, while passing
// on Windows only because Temp is deep. Assert the snapshot lands in
// <tmpdir>/publication_snapshots — discriminating on every platform.
test('snapshot root for a shallow (tmpdir-root) artifact is beside the artifact, not above the temp root', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  let snapshotPath = null;
  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'vid123', providerUrl: 'https://youtu.be/vid123' });
    const r = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    snapshotPath = adapter.calls[0]?.request?.mediaFilePath ?? null;
    return r;
  });

  assert.equal(result.outcome, 'PUBLISHED');
  assert.ok(snapshotPath, 'adapter received a snapshot path');
  assert.equal(path.dirname(snapshotPath), path.join(os.tmpdir(), 'publication_snapshots'));
  assert.equal(fs.existsSync(snapshotPath), true);

  cleanup(storage, dbPath, videoFile, snapshotPath);
  try { fs.rmdirSync(path.join(os.tmpdir(), 'publication_snapshots')); } catch { /* shared dir may remain for other tests */ }
});

test('normal success: durable PENDING claim is committed and visible through an independent SQLite connection before adapter returns', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  let callbackCount = 0;
  let observedDuringPublish = null;
  let observedByIndependentConnection = null;

  const adapter = new MockAdapter(async (_request, _context) => {
    callbackCount += 1;
    observedDuringPublish = storage.get(
      'SELECT id, content_version_id, provider, status, attempt_count, provider_item_id, provider_url, result_json, failure_reason FROM publications WHERE content_version_id = ? AND provider = ?',
      [contentVersionId, 'mock']
    );

    assert.ok(observedDuringPublish, 'publication row must exist and be readable from inside adapter.publish callback');
    assert.equal(observedDuringPublish.content_version_id, contentVersionId);
    assert.equal(observedDuringPublish.provider, 'mock');
    assert.equal(observedDuringPublish.status, 'PENDING', 'durable claim must be visible as PENDING before adapter returns');
    assert.equal(typeof observedDuringPublish.id, 'string');
    assert.notEqual(observedDuringPublish.id, '');
    assert.equal(typeof observedDuringPublish.attempt_count, 'number');
    assert.ok(observedDuringPublish.attempt_count >= 1, 'newly claimed attempt must have attempt_count >= 1');
    assert.equal(observedDuringPublish.provider_item_id, null, 'provider success must not be persisted before adapter returns');
    assert.equal(observedDuringPublish.provider_url, null, 'provider success must not be persisted before adapter returns');
    assert.equal(observedDuringPublish.result_json, null, 'provider result must not be persisted before adapter returns');
    assert.equal(observedDuringPublish.failure_reason, null, 'failure reason must not be set for in-flight PENDING claim');

    // Independent read-only connection to the same temp DB file; proves committed visibility outside the driver connection.
    const independentDb = new Database(dbPath, { readonly: true, fileMustExist: true });
    let assertionError;
    try {
      const rows = independentDb.prepare(
        'SELECT id, content_version_id, provider, status, attempt_count, provider_item_id, provider_url, result_json, failure_reason FROM publications WHERE content_version_id = ? AND provider = ?'
      ).all(contentVersionId, 'mock');
      assert.equal(rows.length, 1, 'exactly one matching publication row must be committed and visible through an independent SQLite connection');
      observedByIndependentConnection = rows[0];
      assert.equal(typeof observedByIndependentConnection.id, 'string');
      assert.notEqual(observedByIndependentConnection.id, '');
      assert.equal(observedByIndependentConnection.content_version_id, contentVersionId);
      assert.equal(observedByIndependentConnection.provider, 'mock');
      assert.equal(observedByIndependentConnection.status, 'PENDING', 'independent SQLite connection must observe committed PENDING claim before adapter returns');
      assert.equal(typeof observedByIndependentConnection.attempt_count, 'number');
      assert.ok(observedByIndependentConnection.attempt_count >= 1, 'independently observed attempt_count must be >= 1');
      assert.equal(observedByIndependentConnection.provider_item_id, null);
      assert.equal(observedByIndependentConnection.provider_url, null);
      assert.equal(observedByIndependentConnection.result_json, null);
      assert.equal(observedByIndependentConnection.failure_reason, null);
      assert.equal(observedByIndependentConnection.id, observedDuringPublish.id, 'independent connection must observe the same publication row identity');
    } catch (err) {
      assertionError = err;
      throw err;
    } finally {
      try {
        independentDb.close();
      } catch (closeErr) {
        if (!assertionError) throw closeErr;
      }
    }

    return {
      status: PUBLICATION_RESULT_STATUS.SUCCESS,
      provider: 'mock',
      providerItemId: 'vid-pending-visible',
      providerUrl: 'https://youtu.be/vid-pending-visible'
    };
  });

  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () =>
    runPublication({ storage, contentBriefId, provider: 'mock', adapter })
  );

  assert.equal(callbackCount, 1, 'adapter.publish must be invoked exactly once');
  assert.ok(observedByIndependentConnection, 'independent connection observation must have occurred before adapter returned');
  assert.equal(result.outcome, 'PUBLISHED');
  assert.equal(result.publication.status, 'PUBLISHED');
  assert.equal(result.publication.id, observedDuringPublish.id, 'same publication row must transition to PUBLISHED');
  assert.equal(result.publication.provider_item_id, 'vid-pending-visible');
  assert.equal(result.publication.provider_url, 'https://youtu.be/vid-pending-visible');

  const persisted = storage.get(
    'SELECT id, content_version_id, provider, status, attempt_count, provider_item_id, provider_url FROM publications WHERE content_version_id = ? AND provider = ?',
    [contentVersionId, 'mock']
  );
  assert.equal(persisted.id, observedDuringPublish.id);
  assert.equal(persisted.content_version_id, contentVersionId);
  assert.equal(persisted.provider, 'mock');
  assert.equal(persisted.status, 'PUBLISHED');
  assert.equal(persisted.attempt_count, observedDuringPublish.attempt_count);
  assert.equal(persisted.provider_item_id, 'vid-pending-visible');
  assert.equal(persisted.provider_url, 'https://youtu.be/vid-pending-visible');

  const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
  assert.equal(cv.state, 'PUBLISHED');

  cleanup(storage, dbPath, videoFile);
});

test('Stage 2C: adapter receives the bound snapshot path, not the original artifact path', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({
      status: PUBLICATION_RESULT_STATUS.SUCCESS,
      provider: 'mock',
      providerItemId: 'snap-bound-video',
      providerUrl: 'https://example.com/snap-bound-video'
    });
    const result = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });

    assert.equal(result.outcome, 'PUBLISHED');
    assert.equal(adapter.calls.length, 1);
    const request = adapter.calls[0].request;
    assert.notEqual(request.mediaFilePath, videoFile, 'the adapter must not receive the original mutable artifact path');
    assert.match(request.mediaFilePath, /\.mp4$/, 'the adapter must receive a snapshot file');

    const publication = storage.get(
      'SELECT snapshot_id FROM publications WHERE content_version_id = ? AND provider = ?',
      [contentVersionId, 'mock']
    );
    assert.ok(publication.snapshot_id, 'the publication must be bound to a snapshot');
    const snapshot = storage.get(
      'SELECT snapshot_path, snapshot_sha256 FROM publication_snapshots WHERE id = ?',
      [publication.snapshot_id]
    );
    assert.equal(request.mediaFilePath, snapshot.snapshot_path);
    assert.equal(request.mediaChecksum, snapshot.snapshot_sha256);
  });

  cleanup(storage, dbPath, videoFile);
});

test('idempotency: a second invocation after confirmed PUBLISHED returns the existing record and never calls the adapter again', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'vid123', providerUrl: 'https://youtu.be/vid123' });
    const first = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    assert.equal(first.outcome, 'PUBLISHED');

    const adapter2 = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'SHOULD_NOT_HAPPEN', providerUrl: 'x' });
    const second = await runPublication({ storage, contentBriefId, provider: 'mock', adapter: adapter2 });
    assert.equal(second.outcome, 'ALREADY_PUBLISHED');
    assert.equal(second.publication.provider_item_id, 'vid123');
    assert.equal(adapter2.calls.length, 0, 'adapter must never be invoked once a confirmed publication exists');
  });

  cleanup(storage, dbPath, videoFile);
});

test('explicit provider failure: content_version remains FINAL_COMPLIANCE, no lifecycle transition, safe to retry later', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, provider: 'mock', errorClass: 'REJECTED_METADATA', retryable: false });
    return runPublication({ storage, contentBriefId, provider: 'mock', adapter });
  });

  assert.equal(result.outcome, 'PROVIDER_FAILURE');
  assert.equal(result.publication.status, 'FAILED');
  const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
  assert.equal(cv.state, 'FINAL_COMPLIANCE');

  cleanup(storage, dbPath, videoFile);
});

test('ambiguous provider result: no transition, never blindly retried on the next invocation', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.AMBIGUOUS, provider: 'mock', reconciliationInfo: { note: 'timeout' } });
    const first = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    console.log('FIRST OUTCOME', first.outcome);
    assert.equal(first.outcome, 'AMBIGUOUS');

    const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.equal(cv.state, 'FINAL_COMPLIANCE');

    const adapter2 = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'x', providerUrl: 'y' });
    const second = await runPublication({ storage, contentBriefId, provider: 'mock', adapter: adapter2 });
    assert.equal(second.outcome, 'AMBIGUOUS');
    assert.equal(adapter2.calls.length, 0, 'an ambiguous result must never be auto-retried');
  });

  cleanup(storage, dbPath, videoFile);
});

test('durable provider state: AMBIGUOUS retains provider state and active ownership; provider state is not an ownership credential', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`, `publish:mock2:${contentVersionId}`], async () => {
    const persistedState = {
      sessionUrl: 'https://upload.example/session/abc',
      contentLength: 15
    };
    let claimed = null;
    let versionAfterSave = null;

    const firstAdapter = new MockAdapter(async (_request, context) => {
      assert.equal(context.providerState, null);
      assert.equal(typeof context.saveProviderState, 'function');

      claimed = storage.get(
        `SELECT id, status, attempt_token, owner_token, execution_token, ownership_state, state_version
           FROM publications WHERE content_version_id = ? AND provider = ?`,
        [contentVersionId, 'mock']
      );
      assert.equal(claimed.status, 'PENDING');
      assert.equal(claimed.ownership_state, 'ACTIVE');
      assert.ok(claimed.attempt_token, 'attempt_token must be durably claimed before the adapter call');
      assert.ok(claimed.owner_token, 'owner_token must be durably claimed before the adapter call');
      assert.ok(claimed.execution_token, 'execution_token must be durably claimed before the adapter call');
      assert.equal(claimed.state_version, 1);

      context.saveProviderState(persistedState);
      versionAfterSave = storage.get('SELECT state_version FROM publications WHERE id = ?', [claimed.id]).state_version;
      assert.equal(
        versionAfterSave, claimed.state_version + 1,
        'the same owner must advance to the latest committed version after a provider-state write'
      );

      return {
        status: PUBLICATION_RESULT_STATUS.AMBIGUOUS,
        provider: 'mock',
        reconciliationInfo: { note: 'simulated_interrupted_upload' }
      };
    });

    const first = await runPublication({
      storage, contentBriefId, provider: 'mock', adapter: firstAdapter
    });
    assert.equal(first.outcome, 'AMBIGUOUS');

    const firstRow = storage.get('SELECT * FROM publications WHERE id = ?', [claimed.id]);
    assert.equal(firstRow.status, 'AMBIGUOUS');
    assert.equal(firstRow.provider_state_json, JSON.stringify(persistedState));
    assert.equal(firstRow.ownership_state, 'ACTIVE', 'AMBIGUOUS is an outcome, not an ownership release');
    assert.equal(firstRow.owner_token, claimed.owner_token);
    assert.equal(firstRow.execution_token, claimed.execution_token);
    assert.equal(firstRow.attempt_token, claimed.attempt_token);
    assert.equal(firstRow.state_version, versionAfterSave + 1);

    // An external writer may flip status back to PENDING, but that does not
    // transfer ownership: provider state cannot be used as a takeover
    // credential.
    storage.run(
      `UPDATE publications SET status = 'PENDING', result_json = NULL, failure_reason = NULL, updated_at = ?
        WHERE id = ?`,
      [nowISO(), firstRow.id]
    );
    const secondAdapter = new MockAdapter({
      status: PUBLICATION_RESULT_STATUS.SUCCESS,
      provider: 'mock',
      providerItemId: 'SHOULD_NOT_HAPPEN',
      providerUrl: 'x'
    });
    let second;
    try {
      second = await runPublication({
        storage, contentBriefId, provider: 'mock', adapter: secondAdapter
      });
    } catch (e) {
      console.log('SECOND RUN FAILED', e.message);
      throw e;
    }
    assert.equal(second.outcome, 'AMBIGUOUS');
    assert.equal(second.reason, 'active_owner_protected');
    assert.equal(secondAdapter.calls.length, 0, 'an active owner must protect an in-flight PENDING row');
    const protectedRow = storage.get('SELECT * FROM publications WHERE id = ?', [firstRow.id]);
    assert.equal(protectedRow.status, 'PENDING');
    assert.equal(protectedRow.owner_token, firstRow.owner_token);
    assert.equal(protectedRow.state_version, firstRow.state_version);
    assert.equal(protectedRow.provider_state_json, JSON.stringify(persistedState));

    // A separate legacy PENDING row for another provider is still protected:
    // provider state alone must never authorize a fresh upload or takeover.
    storage.run(
      `INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, provider_state_json, created_at, updated_at)
       VALUES (?, ?, ?, 'mock2', 'PENDING', '{}', 1, ?, ?, ?)`,
      [crypto.randomUUID(), contentVersionId, firstRow.media_artifact_id, JSON.stringify(persistedState), nowISO(), nowISO()]
    );
    const thirdAdapter = new MockAdapter({
      status: PUBLICATION_RESULT_STATUS.SUCCESS,
      provider: 'mock2',
      providerItemId: 'SHOULD_NOT_HAPPEN_EITHER',
      providerUrl: 'x'
    });
    const third = await runPublication({
      storage, contentBriefId, provider: 'mock2', adapter: thirdAdapter
    });
    assert.equal(third.outcome, 'AMBIGUOUS');
    assert.equal(third.reason, 'legacy_pending_unowned_no_reentry');
    assert.equal(thirdAdapter.calls.length, 0, 'legacy provider state must never trigger re-entry');
    const finalRow = storage.get('SELECT * FROM publications WHERE id = ?', [firstRow.id]);
    assert.equal(finalRow.status, 'PENDING');
    assert.equal(finalRow.provider_state_json, JSON.stringify(persistedState));
    assert.equal(finalRow.owner_token, firstRow.owner_token);
    assert.equal(finalRow.ownership_state, 'ACTIVE');
  });

  cleanup(storage, dbPath, videoFile);
});

test('durable provider state: persisting state for a row that is no longer PENDING throws (never a silent no-op); clearing it stays silent', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    let threw = null;
    let clearThrew = null;

    const adapter = new MockAdapter(async (_request, context) => {
      // A concurrent writer moves the claimed row out of PENDING.
      storage.run(
        `UPDATE publications SET status = 'AMBIGUOUS' WHERE content_version_id = ? AND provider = 'mock'`,
        [contentVersionId]
      );
      try { context.saveProviderState({ sessionUrl: 'https://upload.example/session/lost' }); } catch (err) { threw = err; }
      try { context.saveProviderState(null); } catch (err) { clearThrew = err; }
      return { status: PUBLICATION_RESULT_STATUS.AMBIGUOUS, provider: 'mock', reconciliationInfo: { note: 'probe' } };
    });

    const result = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });

    assert.match(String(threw?.message), /provider_state_not_persisted/);
    assert.equal(clearThrew, null, 'clearing against a row that already left PENDING is a legitimate no-op');
    assert.equal(result.outcome, 'STALE_OWNER_WRITE_REJECTED', 'the concurrent writer wins the terminal CAS');
    const row = storage.get(
      'SELECT * FROM publications WHERE content_version_id = ? AND provider = ?',
      [contentVersionId, 'mock']
    );
    assert.equal(row.provider_state_json, null, 'the lost write left nothing behind');
    assert.equal(row.status, 'AMBIGUOUS', 'the concurrent writer\'s status is not overwritten by the stale owner');
    assert.equal(row.ownership_state, 'ACTIVE');
    assert.equal(row.state_version, 1, 'the stale owner does not advance the version');
  });

  cleanup(storage, dbPath, videoFile);
});

test('crash recovery: a PENDING row left over from an interrupted attempt is treated as ambiguous, not retried', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  // Simulate a crash between claiming the attempt and getting a provider result.
  const publicationId = crypto.randomUUID();
  storage.run(
    `INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at)
     VALUES (?, ?, ?, 'mock', 'PENDING', '{}', 1, ?, ?)`,
    [publicationId, contentVersionId, mediaArtifactId, nowISO(), nowISO()]
  );

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'x', providerUrl: 'y' });
    const result = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    assert.equal(result.outcome, 'AMBIGUOUS');
    assert.equal(adapter.calls.length, 0, 'an interrupted PENDING attempt must never trigger a fresh upload automatically');
  });

  const row = storage.get('SELECT * FROM publications WHERE id = ?', [publicationId]);
  assert.equal(row.status, 'AMBIGUOUS');
  assert.equal(row.owner_token, null, 'no ownership is fabricated for a legacy row');
  assert.equal(row.execution_token, null);
  assert.equal(row.attempt_token, null);
  assert.equal(row.ownership_state, null);
  assert.equal(row.state_version, 1, 'a legacy fail-closed transition still advances the version');
  assert.match(row.result_json, /interrupted_prior_attempt/);

  cleanup(storage, dbPath, videoFile);
});

test('0037 ownership migration is additive: legacy INSERT shape stays valid and rows remain unowned', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  const columns = new Map(storage.all('PRAGMA table_info(publications)').map((column) => [column.name, column]));
  for (const name of ['attempt_token', 'owner_token', 'execution_token', 'ownership_state', 'state_version']) {
    assert.ok(columns.has(name), `${name} must be added by migration 0037`);
  }
  assert.equal(columns.get('attempt_token').notnull, 0, 'attempt_token must be nullable for legacy rows');
  assert.equal(columns.get('owner_token').notnull, 0, 'owner_token must be nullable for legacy rows');
  assert.equal(columns.get('execution_token').notnull, 0, 'execution_token must be nullable for legacy rows');
  assert.equal(columns.get('ownership_state').notnull, 0, 'ownership_state must be nullable for legacy rows');
  assert.equal(columns.get('state_version').notnull, 1, 'state_version must be non-null');
  assert.equal(columns.get('state_version').dflt_value, '0', 'state_version must default to 0 for legacy rows');

  // The pre-0037 INSERT column list must still work unchanged.
  const publicationId = crypto.randomUUID();
  storage.run(
    `INSERT INTO publications
       (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at)
     VALUES (?, ?, ?, 'mock', 'PENDING', '{}', 1, ?, ?)`,
    [publicationId, contentVersionId, mediaArtifactId, nowISO(), nowISO()]
  );
  const row = storage.get('SELECT * FROM publications WHERE id = ?', [publicationId]);
  assert.equal(row.attempt_token, null);
  assert.equal(row.owner_token, null);
  assert.equal(row.execution_token, null);
  assert.equal(row.ownership_state, null);
  assert.equal(row.state_version, 0, 'no ownership is fabricated by the migration');

  cleanup(storage, dbPath, videoFile);
});

test('migration 0037 upgrades a populated 0036 database additively and is recorded once', async () => {
  const { storage, dbPath } = freshStorage();
  const appliedThrough0036 = await migrateThrough(storage, MIGRATION_0036);
  assert.ok(appliedThrough0036.includes(MIGRATION_0036));
  assert.equal(appliedThrough0036.includes(MIGRATION_0037), false);
  assert.equal(
    storage.get('SELECT COUNT(*) AS n FROM schema_migrations WHERE id = ?', [MIGRATION_0037]).n,
    0,
    '0037 must not be applied before the fixture inserts legacy rows'
  );
  const preUpgradeColumns = new Set(storage.all('PRAGMA table_info(publications)').map((column) => column.name));
  for (const name of ['attempt_token', 'owner_token', 'execution_token', 'ownership_state', 'state_version']) {
    assert.equal(preUpgradeColumns.has(name), false, `${name} must be absent on a true 0036 schema`);
  }

  const fakeFiles = [];
  const seeds = [];
  for (let i = 0; i < 6; i += 1) {
    const fakeFile = path.join(os.tmpdir(), `pub-migration-${crypto.randomUUID()}.mp4`);
    fakeFiles.push(fakeFile);
    seeds.push(seedFullyEligibleContent(storage, { mediaFilePath: fakeFile }));
  }

  const legacyProviderState = '{"sessionUrl":"https://upload.example/session/legacy","contentLength":42}';
  const fixtures = [
    { key: 'pending-null-provider-state', seed: seeds[0], provider: 'mock', status: 'PENDING', resultJson: null, providerStateJson: null, failureReason: null, providerItemId: null, providerUrl: null },
    { key: 'pending-with-provider-state', seed: seeds[1], provider: 'youtube', status: 'PENDING', resultJson: null, providerStateJson: legacyProviderState, failureReason: null, providerItemId: null, providerUrl: null },
    { key: 'ambiguous', seed: seeds[2], provider: 'tiktok', status: 'AMBIGUOUS', resultJson: JSON.stringify({ status: 'AMBIGUOUS', note: 'legacy_unresolved' }), providerStateJson: null, failureReason: null, providerItemId: null, providerUrl: null },
    { key: 'failed', seed: seeds[3], provider: 'facebook', status: 'FAILED', resultJson: JSON.stringify({ status: 'EXPLICIT_FAILURE', errorClass: 'REJECTED_METADATA' }), providerStateJson: null, failureReason: 'REJECTED_METADATA', providerItemId: null, providerUrl: null },
    { key: 'published', seed: seeds[4], provider: 'mock', status: 'PUBLISHED', resultJson: JSON.stringify({ status: 'SUCCESS', providerItemId: 'legacy-video' }), providerStateJson: null, failureReason: null, providerItemId: 'legacy-video', providerUrl: 'https://example.com/legacy-video' }
  ];

  const ids = {};
  for (const fixture of fixtures) {
    const id = crypto.randomUUID();
    ids[fixture.key] = id;
    storage.run(
      `INSERT INTO publications
         (id, content_version_id, media_artifact_id, provider, status, request_json,
          provider_item_id, provider_url, result_json, failure_reason, provider_state_json,
          attempt_count, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, '{}', ?, ?, ?, ?, ?, 1, ?, ?)`,
      [id, fixture.seed.contentVersionId, fixture.seed.mediaArtifactId, fixture.provider, fixture.status,
        fixture.providerItemId, fixture.providerUrl, fixture.resultJson, fixture.failureReason,
        fixture.providerStateJson, nowISO(), nowISO()]
    );
  }

  const relevantColumns = `id, status, request_json, provider_item_id, provider_url, result_json,
                           failure_reason, provider_state_json, attempt_count, created_at, updated_at`;
  const before = storage.all(`SELECT ${relevantColumns} FROM publications ORDER BY id`);
  assert.equal(before.length, 5);

  await storage.migrate();

  const after = storage.all(`SELECT ${relevantColumns} FROM publications ORDER BY id`);
  assert.deepEqual(after, before, '0037 must preserve all legacy status/result/provider-state values');
  assert.equal(
    storage.get('SELECT provider_state_json FROM publications WHERE id = ?', [ids['pending-with-provider-state']]).provider_state_json,
    legacyProviderState,
    'existing provider_state_json must remain value-for-value unchanged'
  );

  const columns = new Map(storage.all('PRAGMA table_info(publications)').map((column) => [column.name, column]));
  for (const name of ['attempt_token', 'owner_token', 'execution_token', 'ownership_state', 'state_version']) {
    assert.ok(columns.has(name), `${name} must be added by migration 0037`);
  }
  const migratedRows = storage.all(
    `SELECT id, attempt_token, owner_token, execution_token, ownership_state, state_version
       FROM publications ORDER BY id`
  );
  assert.equal(migratedRows.length, 5);
  for (const row of migratedRows) {
    assert.equal(row.attempt_token, null, `${row.id} must remain unowned`);
    assert.equal(row.owner_token, null, `${row.id} must remain unowned`);
    assert.equal(row.execution_token, null, `${row.id} must remain unowned`);
    assert.equal(row.ownership_state, null, `${row.id} must remain unowned`);
    assert.equal(row.state_version, 0, `${row.id} must default to state_version 0`);
  }

  // A pre-0037 INSERT column list must remain valid after the additive migration.
  const legacyInsertId = crypto.randomUUID();
  storage.run(
    `INSERT INTO publications
       (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at)
     VALUES (?, ?, ?, 'mock', 'PENDING', '{}', 1, ?, ?)`,
    [legacyInsertId, seeds[5].contentVersionId, seeds[5].mediaArtifactId, nowISO(), nowISO()]
  );
  const legacyInsertRow = storage.get('SELECT * FROM publications WHERE id = ?', [legacyInsertId]);
  assert.equal(legacyInsertRow.attempt_token, null);
  assert.equal(legacyInsertRow.owner_token, null);
  assert.equal(legacyInsertRow.execution_token, null);
  assert.equal(legacyInsertRow.ownership_state, null);
  assert.equal(legacyInsertRow.state_version, 0);

  const appliedAt = storage.get(
    'SELECT applied_at FROM schema_migrations WHERE id = ?', [MIGRATION_0037]
  )?.applied_at;
  assert.ok(appliedAt, '0037 must be recorded in schema_migrations');

  const reopened = new SqliteStorageDriver({ dbPath });
  try {
    await reopened.migrate();
    assert.equal(
      reopened.get('SELECT COUNT(*) AS n FROM schema_migrations WHERE id = ?', [MIGRATION_0037]).n,
      1,
      '0037 must not be applied twice on a subsequent initialization'
    );
    assert.equal(
      reopened.get('SELECT applied_at FROM schema_migrations WHERE id = ?', [MIGRATION_0037]).applied_at,
      appliedAt,
      'a repeated initialize must not rewrite the 0037 applied_at record'
    );
  } finally {
    reopened.close();
  }

  cleanup(storage, dbPath, ...fakeFiles);
});

test('a fresh claim durably assigns owner/execution/attempt tokens and terminal success releases ownership through CAS', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  let claimed = null;
  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter(async () => {
      claimed = storage.get(
        `SELECT id, status, attempt_token, owner_token, execution_token, ownership_state, state_version
           FROM publications WHERE content_version_id = ? AND provider = ?`,
        [contentVersionId, 'mock']
      );
      return {
        status: PUBLICATION_RESULT_STATUS.SUCCESS,
        provider: 'mock',
        providerItemId: 'owned-video',
        providerUrl: 'https://example.com/owned-video'
      };
    });

    const result = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    assert.equal(result.outcome, 'PUBLISHED');
  });

  assert.equal(claimed.status, 'PENDING');
  assert.equal(claimed.ownership_state, 'ACTIVE');
  assert.ok(claimed.attempt_token);
  assert.ok(claimed.owner_token);
  assert.ok(claimed.execution_token);
  assert.equal(claimed.state_version, 1);

  const row = storage.get('SELECT * FROM publications WHERE id = ?', [claimed.id]);
  assert.equal(row.status, 'PUBLISHED');
  assert.equal(row.ownership_state, 'RELEASED', 'a normal terminal disposition releases ownership');
  assert.equal(row.state_version, claimed.state_version + 1);
  assert.equal(row.owner_token, claimed.owner_token, 'terminal release retains the attempt identity');
  assert.equal(row.execution_token, claimed.execution_token);
  assert.equal(row.attempt_token, claimed.attempt_token);

  const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
  assert.equal(cv.state, 'PUBLISHED');

  cleanup(storage, dbPath, videoFile);
});

test('CAS rejects a stale state_version even for the same owner: no result overwrite and no lifecycle transition', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  let claimed = null;
  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const competitor = new Database(dbPath);
    const adapter = new MockAdapter(async () => {
      claimed = storage.get(
        `SELECT id, status, attempt_token, owner_token, execution_token, ownership_state, state_version
           FROM publications WHERE content_version_id = ? AND provider = ?`,
        [contentVersionId, 'mock']
      );
      try {
        // A second independent process advances the version while this
        // attempt is in flight. The original owner's token is unchanged;
        // only the version is stale.
        competitor.prepare(
          'UPDATE publications SET state_version = state_version + 1, updated_at = ? WHERE id = ?'
        ).run(nowISO(), claimed.id);
      } finally {
        competitor.close();
      }
      return {
        status: PUBLICATION_RESULT_STATUS.SUCCESS,
        provider: 'mock',
        providerItemId: 'STALE_SHOULD_NOT_BE_PERSISTED',
        providerUrl: 'https://example.com/stale'
      };
    });

    const result = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    assert.equal(result.outcome, 'STALE_OWNER_WRITE_REJECTED');
    assert.match(result.reason, /published_write_state_version_changed/);
  });

  const row = storage.get('SELECT * FROM publications WHERE id = ?', [claimed.id]);
  assert.equal(row.status, 'PENDING', 'the stale owner must not finalize the row');
  assert.equal(row.state_version, claimed.state_version + 1);
  assert.equal(row.provider_item_id, null);
  assert.equal(row.result_json, null);
  assert.equal(row.ownership_state, 'ACTIVE');
  assert.equal(row.owner_token, claimed.owner_token);
  assert.equal(row.execution_token, claimed.execution_token);

  const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
  assert.equal(cv.state, 'FINAL_COMPLIANCE', 'no lifecycle transition may follow a rejected CAS');

  const logs = storage.all(
    `SELECT decision, reason FROM decision_log WHERE decision = 'STALE_OWNER_WRITE_REJECTED'`
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0].reason, /state_version_changed/);

  cleanup(storage, dbPath, videoFile);
});

test('CAS rejects a different owner token at the same status: provider result cannot be stolen by another process', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  const takeoverOwner = crypto.randomUUID();
  const takeoverExecution = crypto.randomUUID();
  let claimed = null;
  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const competitor = new Database(dbPath);
    const adapter = new MockAdapter(async () => {
      claimed = storage.get(
        `SELECT id, status, attempt_token, owner_token, execution_token, ownership_state, state_version
           FROM publications WHERE content_version_id = ? AND provider = ?`,
        [contentVersionId, 'mock']
      );
      assert.notEqual(claimed.owner_token, takeoverOwner);
      try {
        competitor.prepare(
          `UPDATE publications
              SET state_version = state_version + 1, updated_at = ?
            WHERE id = ?`
        ).run(nowISO(), claimed.id);
      } finally {
        competitor.close();
      }
      return {
        status: PUBLICATION_RESULT_STATUS.SUCCESS,
        provider: 'mock',
        providerItemId: 'STOLEN_SHOULD_NOT_BE_PERSISTED',
        providerUrl: 'https://example.com/stolen'
      };
    });

    const result = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    assert.equal(result.outcome, 'STALE_OWNER_WRITE_REJECTED');
    assert.match(result.reason, /published_write_state_version_changed/);
  });

  const row = storage.get('SELECT * FROM publications WHERE id = ?', [claimed.id]);
  assert.equal(row.status, 'PENDING');
  assert.equal(row.owner_token, claimed.owner_token);
  assert.equal(row.execution_token, claimed.execution_token);
  assert.equal(row.provider_item_id, null);
  assert.equal(row.result_json, null);

  const logs = storage.all(
    `SELECT decision, reason FROM decision_log WHERE decision = 'STALE_OWNER_WRITE_REJECTED'`
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0].reason, /state_version_changed/);

  cleanup(storage, dbPath, videoFile);
});

test('CAS rejects a changed execution_token only: no terminal write and no token values in diagnostics', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  const replacementExecution = crypto.randomUUID();
  const persistedState = { sessionUrl: 'https://upload.example/session/execution-only', contentLength: 15 };
  const preexistingResult = JSON.stringify({ status: PUBLICATION_RESULT_STATUS.AMBIGUOUS, note: 'preexisting_result_marker' });
  let claimed = null;

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const competitor = new Database(dbPath);
    const adapter = new MockAdapter(async (_request, context) => {
      // Establish durable provider state and a pre-existing result marker on
      // the owning connection. The competing connection below changes ONLY
      // execution_token; status, owner/attempt tokens and version stay intact.
      context.saveProviderState(persistedState);
      storage.run(
        `UPDATE publications SET result_json = ?, updated_at = ?
          WHERE content_version_id = ? AND provider = ?`,
        [preexistingResult, nowISO(), contentVersionId, 'mock']
      );
      claimed = storage.get(
        `SELECT id, status, attempt_token, owner_token, execution_token, ownership_state, state_version
           FROM publications WHERE content_version_id = ? AND provider = ?`,
        [contentVersionId, 'mock']
      );
      assert.equal(claimed.status, 'PENDING');
      assert.equal(claimed.ownership_state, 'ACTIVE');
      assert.notEqual(claimed.execution_token, replacementExecution);
      try {
        const changed = competitor.prepare(
          'UPDATE publications SET state_version = state_version + 1, updated_at = ? WHERE id = ?'
        ).run(nowISO(), claimed.id);
        assert.equal(changed.changes, 1, 'the competing connection must advance only state_version');
      } finally {
        competitor.close();
      }
      return {
        status: PUBLICATION_RESULT_STATUS.SUCCESS,
        provider: 'mock',
        providerItemId: 'EXECUTION_ONLY_STALE_SHOULD_NOT_BE_PERSISTED',
        providerUrl: 'https://example.com/execution-only-stale'
      };
    });

    const result = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    assert.equal(result.outcome, 'STALE_OWNER_WRITE_REJECTED');
    assert.match(result.reason, /published_write_state_version_changed/);
  });

  const row = storage.get('SELECT * FROM publications WHERE id = ?', [claimed.id]);
  assert.equal(row.status, 'PENDING', 'the stale state version must not finalize the row');
  assert.equal(row.provider_item_id, null, 'no provider item id from the stale owner');
  assert.equal(row.provider_url, null, 'no provider url from the stale owner');
  assert.equal(row.result_json, preexistingResult, 'existing result data is preserved');
  assert.equal(row.provider_state_json, JSON.stringify(persistedState), 'provider state is preserved');
  assert.equal(row.owner_token, claimed.owner_token);
  assert.equal(row.attempt_token, claimed.attempt_token);
  assert.equal(row.execution_token, claimed.execution_token);
  assert.equal(row.ownership_state, 'ACTIVE');
  assert.equal(row.state_version, claimed.state_version + 1, 'the competing connection advanced the version');

  const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
  assert.equal(cv.state, 'FINAL_COMPLIANCE', 'a stale execution token must not advance the lifecycle');

  const staleLogs = storage.all(
    `SELECT reason FROM decision_log WHERE decision = 'STALE_OWNER_WRITE_REJECTED'`
  );
  assert.equal(staleLogs.length, 1);
  assert.match(staleLogs[0].reason, /state_version_changed/);
  const allReasons = storage.all('SELECT reason FROM decision_log').map((entry) => entry.reason).join('|');
  for (const token of [claimed.attempt_token, claimed.owner_token, claimed.execution_token, replacementExecution]) {
    assert.equal(allReasons.includes(token), false, 'no ownership token value may appear in decision logs');
  }

  cleanup(storage, dbPath, videoFile);
});

test('legacy AMBIGUOUS rows without ownership remain protected and unmodified', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  const publicationId = crypto.randomUUID();
  const legacyResult = JSON.stringify({ status: PUBLICATION_RESULT_STATUS.AMBIGUOUS, note: 'legacy_unresolved' });
  storage.run(
    `INSERT INTO publications
       (id, content_version_id, media_artifact_id, provider, status, request_json, result_json, attempt_count, created_at, updated_at)
     VALUES (?, ?, ?, 'mock', 'AMBIGUOUS', '{}', ?, 1, ?, ?)`,
    [publicationId, contentVersionId, mediaArtifactId, legacyResult, nowISO(), nowISO()]
  );

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({
      status: PUBLICATION_RESULT_STATUS.SUCCESS,
      provider: 'mock',
      providerItemId: 'SHOULD_NOT_HAPPEN',
      providerUrl: 'x'
    });
    const result = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    assert.equal(result.outcome, 'AMBIGUOUS');
    assert.equal(result.reason, 'previously_ambiguous_not_auto_retried');
    assert.equal(adapter.calls.length, 0);
  });

  const row = storage.get('SELECT * FROM publications WHERE id = ?', [publicationId]);
  assert.equal(row.status, 'AMBIGUOUS');
  assert.equal(row.result_json, legacyResult);
  assert.equal(row.owner_token, null);
  assert.equal(row.ownership_state, null);
  assert.equal(row.state_version, 0, 'a protected legacy row is not silently upgraded');

  cleanup(storage, dbPath, videoFile);
});

test('ARTIFACT_MISSING when the rendered file no longer exists on disk', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const missingFile = path.join(os.tmpdir(), `does-not-exist-${crypto.randomUUID()}.mp4`);
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: missingFile });

  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'x', providerUrl: 'y' });
    return runPublication({ storage, contentBriefId, provider: 'mock', adapter });
  });

  assert.equal(result.outcome, 'ARTIFACT_MISSING');

  cleanup(storage, dbPath);
});

/**
 * ---------------------------------------------------------------------
 * SQLITE_BUSY_SNAPSHOT regression coverage.
 *
 * The claim transaction's `raceExisting` SELECT establishes connection
 * A's deferred-transaction read snapshot. If a second, independent
 * connection commits a conflicting write to the same database file
 * after that SELECT returns but before A's own INSERT, A's write hits
 * a real, unmocked SQLITE_BUSY_SNAPSHOT the moment SQLite tries to
 * upgrade A's now-stale snapshot -- exactly the production race
 * described in the confirmed defect. `BusySnapshotStorage` reproduces
 * this deterministically (no sleeps/timing) by wrapping the real
 * `SqliteStorageDriver` and, immediately after the real `raceExisting`
 * read returns from inside the claim transaction, opening a second raw
 * better-sqlite3 connection to the same file and committing the
 * conflicting write itself.
 * ---------------------------------------------------------------------
 */

const RACE_EXISTING_SQL = 'SELECT * FROM publications WHERE content_version_id = ? AND provider = ?';

class BusySnapshotStorage {
  constructor(inner, dbPath, { triggers = 1, conflictingWrite }) {
    this.inner = inner;
    this.dbPath = dbPath;
    this._inTransaction = false;
    this._triggersRemaining = triggers;
    this._conflictingWrite = conflictingWrite;
    this.triggerCount = 0;
  }
  run(sql, params) {
    return this.inner.run(sql, params);
  }
  all(sql, params) {
    return this.inner.all(sql, params);
  }
  get(sql, params) {
    const result = this.inner.get(sql, params);
    // Only the raceExisting re-check made from *inside* the claim
    // transaction establishes the snapshot we want to make stale --
    // the identical-looking idempotency SELECT at step 3 runs in
    // autocommit mode, outside any transaction, and must not trigger.
    if (this._inTransaction && this._triggersRemaining > 0 && sql === RACE_EXISTING_SQL) {
      this._triggersRemaining -= 1;
      this.triggerCount += 1;
      this._conflictingWrite(this.dbPath);
    }
    return result;
  }
  transaction(fn) {
    this._inTransaction = true;
    try {
      return this.inner.transaction(fn);
    } finally {
      this._inTransaction = false;
    }
  }
  close() {
    return this.inner.close();
  }
}

/** A second, independent connection commits a competing publication row. */
function conflictingPublicationInsert(status, contentVersionId, mediaArtifactId, provider) {
  return (dbPath) => {
    const raw = new Database(dbPath);
    try {
      const id = crypto.randomUUID();
      const now = nowISO();
      raw.prepare(
        `INSERT INTO publications
          (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, '{}', 1, ?, ?)`
      ).run(id, contentVersionId, mediaArtifactId, provider, status, now, now);
    } finally {
      raw.close();
    }
  };
}

/** A second, independent connection commits an unrelated write -- no competing publication row. */
function conflictingUnrelatedWrite() {
  return (dbPath) => {
    const raw = new Database(dbPath);
    try {
      raw.prepare(
        `INSERT INTO decision_log (id, run_id, subject_type, subject_id, decision, reason, created_at)
         VALUES (?, NULL, 'test', 'busy-snapshot-regression', 'TEST_WRITE', 'unrelated_writer_conflict', ?)`
      ).run(crypto.randomUUID(), nowISO());
    } finally {
      raw.close();
    }
  };
}

test('BUSY_SNAPSHOT + competing PENDING row: AMBIGUOUS/concurrent_attempt_in_progress, no provider call', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  const wrapped = new BusySnapshotStorage(storage, dbPath, {
    triggers: 1,
    conflictingWrite: conflictingPublicationInsert('PENDING', contentVersionId, mediaArtifactId, 'mock')
  });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'x', providerUrl: 'y' });
    const result = await runPublication({ storage: wrapped, contentBriefId, provider: 'mock', adapter });
    assert.equal(result.outcome, 'AMBIGUOUS');
    assert.equal(result.reason, 'concurrent_attempt_in_progress');
    assert.equal(adapter.calls.length, 0);
  });
  assert.equal(wrapped.triggerCount, 1, 'the reproduction hook must actually have fired');

  cleanup(storage, dbPath, videoFile);
});

test('BUSY_SNAPSHOT + competing PUBLISHED row: ALREADY_PUBLISHED, no provider call', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  const wrapped = new BusySnapshotStorage(storage, dbPath, {
    triggers: 1,
    conflictingWrite: conflictingPublicationInsert('PUBLISHED', contentVersionId, mediaArtifactId, 'mock')
  });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'x', providerUrl: 'y' });
    const result = await runPublication({ storage: wrapped, contentBriefId, provider: 'mock', adapter });
    assert.equal(result.outcome, 'ALREADY_PUBLISHED');
    assert.equal(adapter.calls.length, 0);
  });
  assert.equal(wrapped.triggerCount, 1);

  cleanup(storage, dbPath, videoFile);
});

test('BUSY_SNAPSHOT + competing FAILED row: current AMBIGUOUS/concurrent_attempt_in_progress semantics preserved, no provider call', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  const wrapped = new BusySnapshotStorage(storage, dbPath, {
    triggers: 1,
    conflictingWrite: conflictingPublicationInsert('FAILED', contentVersionId, mediaArtifactId, 'mock')
  });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'x', providerUrl: 'y' });
    const result = await runPublication({ storage: wrapped, contentBriefId, provider: 'mock', adapter });
    assert.equal(result.outcome, 'AMBIGUOUS');
    assert.equal(result.reason, 'concurrent_attempt_in_progress');
    assert.equal(adapter.calls.length, 0);
  });
  assert.equal(wrapped.triggerCount, 1);

  cleanup(storage, dbPath, videoFile);
});

test('BUSY_SNAPSHOT + competing AMBIGUOUS row: AMBIGUOUS/concurrent_attempt_in_progress, no provider call', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  const wrapped = new BusySnapshotStorage(storage, dbPath, {
    triggers: 1,
    conflictingWrite: conflictingPublicationInsert('AMBIGUOUS', contentVersionId, mediaArtifactId, 'mock')
  });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'x', providerUrl: 'y' });
    const result = await runPublication({ storage: wrapped, contentBriefId, provider: 'mock', adapter });
    assert.equal(result.outcome, 'AMBIGUOUS');
    assert.equal(result.reason, 'concurrent_attempt_in_progress');
    assert.equal(adapter.calls.length, 0);
  });
  assert.equal(wrapped.triggerCount, 1);

  cleanup(storage, dbPath, videoFile);
});

test('BUSY_SNAPSHOT with no competing publication row: exactly one bounded retry succeeds, provider called exactly once', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  // Only ONE trigger: the retry attempt must run against an
  // uncontested, fresh snapshot and succeed.
  const wrapped = new BusySnapshotStorage(storage, dbPath, {
    triggers: 1,
    conflictingWrite: conflictingUnrelatedWrite()
  });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'vid999', providerUrl: 'https://youtu.be/vid999' });
    const result = await runPublication({ storage: wrapped, contentBriefId, provider: 'mock', adapter });

    assert.equal(result.outcome, 'PUBLISHED');
    assert.equal(result.publication.status, 'PUBLISHED');
    assert.equal(result.publication.provider_item_id, 'vid999');
    assert.equal(adapter.calls.length, 1, 'provider must be called exactly once, not duplicated by the retry');
  });
  assert.equal(wrapped.triggerCount, 1, 'exactly one fresh retry must have been provoked');

  const rows = storage.all('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]);
  assert.equal(rows.length, 1, 'no duplicate publication row from the retry');

  const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
  assert.equal(cv.state, 'PUBLISHED');

  cleanup(storage, dbPath, videoFile);
});

test('BUSY_SNAPSHOT bounded retry: a second conflict on the retry itself is not retried again, no provider call, defined AMBIGUOUS result', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  // Two triggers: the original attempt AND the one bounded retry both
  // hit a stale-snapshot conflict from another writer.
  const wrapped = new BusySnapshotStorage(storage, dbPath, {
    triggers: 2,
    conflictingWrite: conflictingUnrelatedWrite()
  });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'x', providerUrl: 'y' });
    const result = await runPublication({ storage: wrapped, contentBriefId, provider: 'mock', adapter });

    assert.equal(result.outcome, 'AMBIGUOUS');
    assert.ok(result.reason, 'a defined diagnostic reason must be present');
    assert.equal(adapter.calls.length, 0, 'no provider call once bounded recovery is exhausted');
  });
  assert.equal(wrapped.triggerCount, 2, 'exactly the original attempt + one retry must have been provoked, no more');

  const rows = storage.all('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]);
  assert.equal(rows.length, 0, 'no publication row should have been left behind by the exhausted retry');

  cleanup(storage, dbPath, videoFile);
});

/** Delegates every call to a real storage driver except that its `transaction` throws a supplied error exactly once. */
class ThrowOnceStorage {
  constructor(inner, err) {
    this.inner = inner;
    this.err = err;
    this.thrown = false;
  }
  run(sql, params) {
    return this.inner.run(sql, params);
  }
  all(sql, params) {
    return this.inner.all(sql, params);
  }
  get(sql, params) {
    return this.inner.get(sql, params);
  }
  transaction(fn) {
    if (!this.thrown) {
      this.thrown = true;
      throw this.err;
    }
    return this.inner.transaction(fn);
  }
  close() {
    return this.inner.close();
  }
}

test('an ordinary non-SQLITE_BUSY_SNAPSHOT exception from the claim transaction propagates unchanged, never converted to AMBIGUOUS', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  // A fresh eligible content_version has no pre-existing PENDING row,
  // so the claim transaction (step 6) is the first storage.transaction
  // call runPublication makes -- the only call this wrapper intercepts.
  const simulatedErr = Object.assign(new Error('simulated ordinary SQLite busy, not a snapshot conflict'), { code: 'SQLITE_BUSY' });
  const wrapped = new ThrowOnceStorage(storage, simulatedErr);

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'x', providerUrl: 'y' });
    await assert.rejects(
      () => runPublication({ storage: wrapped, contentBriefId, provider: 'mock', adapter }),
      (thrown) => thrown === simulatedErr
    );
    assert.equal(adapter.calls.length, 0);
  });

  cleanup(storage, dbPath, videoFile);
});

/**
 * ---------------------------------------------------------------------
 * FAILED-retry regression coverage.
 *
 * FAILED is documented (0010_publication.sql, PublicationProvider.js)
 * as safe to retry -- no external side effect occurred. These tests
 * prove that a legitimate sequential runPublication() call after a
 * FAILED result reclaims the existing row (never inserting a second
 * one) rather than being misreported as a concurrent race.
 * ---------------------------------------------------------------------
 */

test('FAILED can be retried successfully: same row is reused, provider called exactly once, ends PUBLISHED', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  let failedIdentity = null;
  let reclaimedIdentity = null;
  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const failingAdapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, provider: 'mock', errorClass: 'REJECTED_METADATA', retryable: false });
    const first = await runPublication({ storage, contentBriefId, provider: 'mock', adapter: failingAdapter });
    assert.equal(first.publication.status, 'FAILED');
    const failedPublicationId = first.publication.id;

    failedIdentity = storage.get(
      `SELECT id, attempt_token, owner_token, execution_token, ownership_state, state_version, attempt_count
         FROM publications WHERE id = ?`,
      [failedPublicationId]
    );
    assert.equal(failedIdentity.ownership_state, 'RELEASED', 'a confirmed FAILED disposition releases ownership');

    const succeedingAdapter = new MockAdapter(async () => {
      reclaimedIdentity = storage.get(
        `SELECT id, attempt_token, owner_token, execution_token, ownership_state, state_version, attempt_count
           FROM publications WHERE id = ?`,
        [failedPublicationId]
      );

      // The previous owner's exact tuple must no longer be authorized to
      // write after a legitimate reclaim has rotated the identity.
      const staleWriter = new Database(dbPath);
      try {
        const rejected = staleWriter.prepare(
          `UPDATE publications SET status = 'FAILED', result_json = ?
             WHERE id = ? AND status = 'PENDING'
               AND owner_token = ? AND execution_token = ? AND attempt_token = ?
               AND state_version = ? AND ownership_state = 'ACTIVE'`
        ).run(
          JSON.stringify({ status: 'STALE_PREVIOUS_OWNER' }), failedPublicationId,
          failedIdentity.owner_token, failedIdentity.execution_token, failedIdentity.attempt_token,
          failedIdentity.state_version
        );
        assert.equal(rejected.changes, 0, 'the previous owner token tuple must not write after reclaim');
      } finally {
        staleWriter.close();
      }

      return {
        status: PUBLICATION_RESULT_STATUS.SUCCESS,
        provider: 'mock',
        providerItemId: 'vid-retry-ok',
        providerUrl: 'https://youtu.be/vid-retry-ok'
      };
    });
    const second = await runPublication({ storage, contentBriefId, provider: 'mock', adapter: succeedingAdapter });

    assert.equal(second.outcome, 'PUBLISHED');
    assert.equal(second.publication.status, 'PUBLISHED');
    assert.equal(second.publication.id, failedPublicationId, 'the retry must reuse the same publication row, not create a new one');
    assert.equal(second.publication.provider_item_id, 'vid-retry-ok');
    assert.equal(succeedingAdapter.calls.length, 1, 'the provider must be called exactly once during the retry attempt');
    assert.equal(failingAdapter.calls.length, 1, 'the first attempt still only called the provider once');
  });

  assert.ok(failedIdentity, 'the original FAILED identity must have been captured');
  assert.ok(reclaimedIdentity, 'the reclaimed identity must have been captured during the successful adapter call');
  assert.equal(reclaimedIdentity.id, failedIdentity.id, 'the same row is reused');
  assert.notEqual(reclaimedIdentity.attempt_token, failedIdentity.attempt_token, 'attempt_token rotates on reclaim');
  assert.notEqual(reclaimedIdentity.owner_token, failedIdentity.owner_token, 'owner_token rotates on reclaim');
  assert.notEqual(reclaimedIdentity.execution_token, failedIdentity.execution_token, 'execution_token rotates on reclaim');
  assert.equal(reclaimedIdentity.ownership_state, 'ACTIVE', 'a valid reclaim becomes active ownership');
  assert.equal(
    reclaimedIdentity.state_version,
    failedIdentity.state_version + 1,
    'state_version increases monotonically on reclaim'
  );
  assert.equal(reclaimedIdentity.attempt_count, failedIdentity.attempt_count + 1, 'attempt_count increases exactly once');

  const rows = storage.all('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]);
  assert.equal(rows.length, 1, 'no duplicate publication row for this (content_version, provider)');
  assert.equal(rows[0].status, 'PUBLISHED');
  assert.equal(rows[0].attempt_count, 2, 'attempt_count must reflect the second attempt');
  assert.equal(rows[0].attempt_token, reclaimedIdentity.attempt_token);
  assert.equal(rows[0].owner_token, reclaimedIdentity.owner_token);
  assert.equal(rows[0].execution_token, reclaimedIdentity.execution_token);
  assert.equal(rows[0].ownership_state, 'RELEASED', 'terminal success releases the reclaimed owner');
  assert.equal(rows[0].state_version, reclaimedIdentity.state_version + 1);

  const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
  assert.equal(cv.state, 'PUBLISHED');

  cleanup(storage, dbPath, videoFile);
});

test('FAILED retry can fail again: status remains FAILED, content_version remains FINAL_COMPLIANCE, no duplicate row', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const firstAdapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, provider: 'mock', errorClass: 'REJECTED_METADATA', retryable: false });
    const first = await runPublication({ storage, contentBriefId, provider: 'mock', adapter: firstAdapter });
    assert.equal(first.publication.status, 'FAILED');
    const firstPublicationId = first.publication.id;

    const secondAdapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, provider: 'mock', errorClass: 'REJECTED_METADATA', retryable: false });
    const second = await runPublication({ storage, contentBriefId, provider: 'mock', adapter: secondAdapter });

    assert.equal(second.outcome, 'PROVIDER_FAILURE');
    assert.equal(second.publication.status, 'FAILED');
    assert.equal(second.publication.id, firstPublicationId, 'still the same row, not a new one');
    assert.equal(secondAdapter.calls.length, 1);
  });

  const rows = storage.all('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]);
  assert.equal(rows.length, 1, 'no duplicate publication row exists');
  assert.equal(rows[0].status, 'FAILED');
  assert.equal(rows[0].attempt_count, 2);

  const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
  assert.equal(cv.state, 'FINAL_COMPLIANCE');

  cleanup(storage, dbPath, videoFile);
});

test('FAILED retry can become ambiguous: status becomes AMBIGUOUS, content_version remains FINAL_COMPLIANCE, no automatic third attempt', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const firstAdapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, provider: 'mock', errorClass: 'REJECTED_METADATA', retryable: false });
    const first = await runPublication({ storage, contentBriefId, provider: 'mock', adapter: firstAdapter });
    assert.equal(first.publication.status, 'FAILED');
    const firstPublicationId = first.publication.id;

    const ambiguousAdapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.AMBIGUOUS, provider: 'mock', reason: 'network_timeout_during_upload' });
    const second = await runPublication({ storage, contentBriefId, provider: 'mock', adapter: ambiguousAdapter });

    assert.equal(second.outcome, 'AMBIGUOUS');
    assert.equal(second.publication.status, 'AMBIGUOUS');
    assert.equal(second.publication.id, firstPublicationId);
    assert.equal(ambiguousAdapter.calls.length, 1);

    // A subsequent call must NOT auto-retry -- this exercises the
    // existing, unmodified AMBIGUOUS idempotency branch (step 3).
    const thirdAdapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'z', providerUrl: 'y' });
    const third = await runPublication({ storage, contentBriefId, provider: 'mock', adapter: thirdAdapter });
    assert.equal(third.outcome, 'AMBIGUOUS');
    assert.equal(third.reason, 'previously_ambiguous_not_auto_retried');
    assert.equal(thirdAdapter.calls.length, 0, 'no automatic further attempt occurs');
  });

  const rows = storage.all('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]);
  assert.equal(rows.length, 1, 'still just the one, reused row');
  assert.equal(rows[0].status, 'AMBIGUOUS');

  const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
  assert.equal(cv.state, 'FINAL_COMPLIANCE');

  cleanup(storage, dbPath, videoFile);
});

test('FAILED-retry change does not alter existing PUBLISHED/PENDING/AMBIGUOUS idempotency semantics', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();

  // PUBLISHED -> ALREADY_PUBLISHED, adapter never called again.
  {
    const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
    fs.writeFileSync(videoFile, 'fake mp4 bytes');
    const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });
    await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
      const okAdapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'a', providerUrl: 'b' });
      await runPublication({ storage, contentBriefId, provider: 'mock', adapter: okAdapter });
      const againAdapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'c', providerUrl: 'd' });
      const result = await runPublication({ storage, contentBriefId, provider: 'mock', adapter: againAdapter });
      assert.equal(result.outcome, 'ALREADY_PUBLISHED');
      assert.equal(againAdapter.calls.length, 0);
    });
    fs.rmSync(videoFile, { force: true });
  }

  // PENDING (interrupted attempt) -> AMBIGUOUS/interrupted_prior_attempt, unchanged.
  {
    const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
    fs.writeFileSync(videoFile, 'fake mp4 bytes');
    const { contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });
    const contentBriefId2 = storage.get('SELECT content_brief_id FROM content_versions WHERE id = ?', [contentVersionId]).content_brief_id;
    const pendingId = crypto.randomUUID();
    storage.run(
      `INSERT INTO publications
        (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at)
       VALUES (?, ?, ?, 'mock', 'PENDING', '{}', 1, ?, ?)`,
      [pendingId, contentVersionId, mediaArtifactId, nowISO(), nowISO()]
    );
    await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
      const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'e', providerUrl: 'f' });
      const result = await runPublication({ storage, contentBriefId: contentBriefId2, provider: 'mock', adapter });
      assert.equal(result.outcome, 'AMBIGUOUS');
      assert.equal(result.reason, 'interrupted_prior_attempt');
      assert.equal(adapter.calls.length, 0);
    });
    fs.rmSync(videoFile, { force: true });
  }

  // AMBIGUOUS -> AMBIGUOUS/previously_ambiguous_not_auto_retried, unchanged.
  {
    const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
    fs.writeFileSync(videoFile, 'fake mp4 bytes');
    const { contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });
    const contentBriefId3 = storage.get('SELECT content_brief_id FROM content_versions WHERE id = ?', [contentVersionId]).content_brief_id;
    const ambiguousId = crypto.randomUUID();
    storage.run(
      `INSERT INTO publications
        (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at)
       VALUES (?, ?, ?, 'mock', 'AMBIGUOUS', '{}', 1, ?, ?)`,
      [ambiguousId, contentVersionId, mediaArtifactId, nowISO(), nowISO()]
    );
    await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
      const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'g', providerUrl: 'h' });
      const result = await runPublication({ storage, contentBriefId: contentBriefId3, provider: 'mock', adapter });
      assert.equal(result.outcome, 'AMBIGUOUS');
      assert.equal(result.reason, 'previously_ambiguous_not_auto_retried');
      assert.equal(adapter.calls.length, 0);
    });
    fs.rmSync(videoFile, { force: true });
  }

  cleanup(storage, dbPath);
});

/** A second, independent connection reclaims the same FAILED row concurrently. */
function conflictingReclaim(contentVersionId, provider) {
  return (dbPath) => {
    const raw = new Database(dbPath);
    try {
      raw.pragma('foreign_keys = OFF');
      const pub = raw.prepare(
        `SELECT id, attempt_count, state_version
           FROM publications
          WHERE content_version_id = ? AND provider = ? AND status = 'FAILED'
            AND (ownership_state IS NULL OR ownership_state = 'RELEASED')`
      ).get(contentVersionId, provider);
      if (!pub) { console.log('no pub found'); return { changes: 0 }; }
      const newAttemptToken = crypto.randomUUID();
      const newSnapshotId = crypto.randomUUID();
      try {
        raw.prepare(
          `INSERT INTO publication_attempt_snapshots
             (attempt_token, publication_id, content_version_id, snapshot_id,
              attempt_number, state_version, created_at, schema_version)
           VALUES (?, ?, ?, ?, ?, ?, ?, 1)`
        ).run(newAttemptToken, pub.id, contentVersionId, newSnapshotId, pub.attempt_count + 1, pub.state_version + 1, nowISO());
      } catch (e) {
        console.log('helper history insert FAILED:', e.message);
        throw e;
      }
      return raw.prepare(
        `UPDATE publications
            SET status = 'PENDING', attempt_count = attempt_count + 1, updated_at = ?,
                attempt_token = ?, owner_token = ?, execution_token = ?,
                ownership_state = 'ACTIVE', state_version = state_version + 1,
                provider_state_json = NULL,
                snapshot_id = ?, publication_target = 'LONGFORM'
          WHERE content_version_id = ? AND provider = ? AND status = 'FAILED'
            AND (ownership_state IS NULL OR ownership_state = 'RELEASED')`
      ).run(nowISO(), newAttemptToken, crypto.randomUUID(), crypto.randomUUID(), newSnapshotId, contentVersionId, provider);
    } finally {
      raw.close();
    }
  };
}

test('concurrency safety: two simultaneous reclaim attempts on the same FAILED row cannot both invoke the provider', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  let failedIdentity = null;
  let winnerChanges = null;
  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const firstAdapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, provider: 'mock', errorClass: 'REJECTED_METADATA', retryable: false });
    const first = await runPublication({ storage, contentBriefId, provider: 'mock', adapter: firstAdapter });
    failedIdentity = storage.get(
      `SELECT id, attempt_token, owner_token, execution_token, ownership_state, state_version, attempt_count
         FROM publications WHERE id = ?`,
      [first.publication.id]
    );

    // A second, independent connection reclaims (FAILED -> PENDING) the
    // exact same row at the moment this run's own reclaim transaction
    // has already read it -- a genuine cross-connection race on the
    // reclaim itself, not merely on the initial SELECT.
    const competingReclaim = conflictingReclaim(contentVersionId, 'mock');
    const wrapped = new BusySnapshotStorage(storage, dbPath, {
      triggers: 1,
      conflictingWrite: (raceDbPath) => {
        winnerChanges = competingReclaim(raceDbPath).changes;
      }
    });
    const loserAdapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'loser', providerUrl: 'x' });
    const result = await runPublication({ storage: wrapped, contentBriefId, provider: 'mock', adapter: loserAdapter });

    assert.equal(result.outcome, 'AMBIGUOUS');
    assert.equal(result.reason, 'concurrent_attempt_in_progress');
    assert.equal(loserAdapter.calls.length, 0, 'the losing concurrent reclaim attempt must never call the provider');
    assert.equal(firstAdapter.calls.length, 1, 'the initial FAILED attempt made the only adapter call before the race');
    assert.equal(wrapped.triggerCount, 1, 'the reproduction hook must actually have fired');
  });

  assert.equal(winnerChanges, 1, 'exactly one competing reclaim claimant must succeed');
  const rows = storage.all('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]);
  assert.equal(rows.length, 1, 'still just the one row -- no duplicate from either connection');
  assert.equal(rows[0].status, 'PENDING', 'the winning connection\'s reclaim is the one that took effect');
  assert.equal(rows[0].attempt_count, 2, 'only the single winning reclaim incremented attempt_count');
  assert.notEqual(rows[0].attempt_token, failedIdentity.attempt_token, 'the winning reclaim rotates attempt_token');
  assert.notEqual(rows[0].owner_token, failedIdentity.owner_token, 'the winning reclaim rotates owner_token');
  assert.notEqual(rows[0].execution_token, failedIdentity.execution_token, 'the winning reclaim rotates execution_token');
  assert.equal(rows[0].ownership_state, 'ACTIVE', 'the winning reclaim is the only active owner');
  assert.equal(rows[0].state_version, failedIdentity.state_version + 1, 'only the winning reclaim advances state_version');

  cleanup(storage, dbPath, videoFile);
});

test('publication identity/uniqueness: retrying FAILED never creates a second row for the same (content_version, provider)', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const failingAdapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, provider: 'mock', errorClass: 'REJECTED_METADATA', retryable: false });
    await runPublication({ storage, contentBriefId, provider: 'mock', adapter: failingAdapter });

    // Attempting to INSERT a second row for the same (content_version_id,
    // provider) directly must still violate the UNIQUE index -- the fix
    // did not weaken or remove that constraint.
    assert.throws(() => {
      storage.run(
        `INSERT INTO publications
          (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at)
         VALUES (?, ?, (SELECT media_artifact_id FROM publications WHERE content_version_id = ?), 'mock', 'PENDING', '{}', 1, ?, ?)`,
        [crypto.randomUUID(), contentVersionId, contentVersionId, nowISO(), nowISO()]
      );
    }, /UNIQUE constraint failed/);

    const retryAdapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'uniq-1', providerUrl: 'uniq-url' });
    await runPublication({ storage, contentBriefId, provider: 'mock', adapter: retryAdapter });
  });

  const rows = storage.all('SELECT * FROM publications WHERE content_version_id = ? AND provider = ?', [contentVersionId, 'mock']);
  assert.equal(rows.length, 1, 'exactly one publication row for this (content_version, provider) throughout');
  assert.equal(rows[0].status, 'PUBLISHED');

  cleanup(storage, dbPath, videoFile);
});

// --- F2-G Open Decision 1 (ADR-0013 §6): publication-time rights gate ------

test('VERIFIED asset: publication proceeds through to the provider call as before', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });
  seedAsset(storage, contentVersionId, 'VERIFIED');
  // The attached asset changes the Gate 2 evidence set, so the earlier PASS is
  // stale (non-authorizing); the final-compliance stage re-evaluates it.
  assert.equal(runGate2(storage, contentVersionId).decision, 'PASS');

  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'vid-verified', providerUrl: 'https://youtu.be/vid-verified' });
    const r = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    assert.equal(adapter.calls.length, 1, 'adapter must be called once VERIFIED');
    return r;
  });

  assert.equal(result.outcome, 'PUBLISHED');
  assert.equal(result.publication.provider_item_id, 'vid-verified');

  cleanup(storage, dbPath, videoFile);
});

test('UNVERIFIED asset: ASSET_RIGHTS_BLOCKED, adapter never called, no publications row created', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });
  seedAsset(storage, contentVersionId, 'UNVERIFIED');

  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'SHOULD_NOT_HAPPEN', providerUrl: 'x' });
    const r = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    assert.equal(adapter.calls.length, 0, 'adapter must never be called for UNVERIFIED');
    return r;
  });

  assert.equal(result.outcome, 'ASSET_RIGHTS_BLOCKED');
  assert.equal(result.reason, 'UNVERIFIED');
  assert.equal(result.publication, null);
  assert.equal(storage.get('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]), undefined);

  const cv = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
  assert.equal(cv.state, 'FINAL_COMPLIANCE', 'content_version.state is left unchanged on a rights block (mirrors Media Production, not Production)');

  cleanup(storage, dbPath, videoFile);
});

test('DISPUTED asset: ASSET_RIGHTS_BLOCKED, adapter never called, no publications row created', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });
  seedAsset(storage, contentVersionId, 'DISPUTED');

  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'SHOULD_NOT_HAPPEN', providerUrl: 'x' });
    const r = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    assert.equal(adapter.calls.length, 0, 'adapter must never be called for DISPUTED');
    return r;
  });

  assert.equal(result.outcome, 'ASSET_RIGHTS_BLOCKED');
  assert.equal(result.reason, 'DISPUTED');
  assert.equal(result.publication, null);
  assert.equal(storage.get('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]), undefined);

  cleanup(storage, dbPath, videoFile);
});

test('status changes to DISPUTED after upstream verification but before Publication runs: Publication observes the current persisted status, not a stale one, and blocks', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  // Seeded VERIFIED, exactly as an earlier stage (e.g. Rights
  // Verification/Production/Media Production) would have observed it.
  const assetId = seedAsset(storage, contentVersionId, 'VERIFIED');

  // The status changes in the real, persisted assets table -- via the
  // actual persistence mechanism, never an in-memory variable -- after
  // that earlier observation but before Publication's own gate runs.
  storage.run('UPDATE assets SET verification_status = ? WHERE id = ?', ['DISPUTED', assetId]);

  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'SHOULD_NOT_HAPPEN', providerUrl: 'x' });
    const r = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    assert.equal(adapter.calls.length, 0, 'adapter must not be called once the current persisted status is DISPUTED');
    return r;
  });

  assert.equal(result.outcome, 'ASSET_RIGHTS_BLOCKED');
  assert.equal(result.reason, 'DISPUTED');

  cleanup(storage, dbPath, videoFile);
});

test('no assets attached: existing behavior is unaffected -- publication proceeds (mirrors NO_VISUAL_ASSETS being a Media Production concern, not Publication\'s)', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });
  // No assets attached at all -- identical to every pre-existing test in
  // this file, which never seeded assets before this change either.

  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], async () => {
    const adapter = new MockAdapter({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'no-assets', providerUrl: 'https://youtu.be/no-assets' });
    const r = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });
    assert.equal(adapter.calls.length, 1);
    return r;
  });

  assert.equal(result.outcome, 'PUBLISHED');

  cleanup(storage, dbPath, videoFile);
});

/**
 * ---------------------------------------------------------------------
 * ADR-0030 (Model B) -- standing YouTube PUBLIC authorization mechanism,
 * precedence, visibility propagation, audit, and VISIBILITY_MISMATCH
 * handling (Owner Open Item 4, Option 2).
 *
 * The standing entry is added ONLY to per-test temp authorization files
 * (never to config/authorized_external_actions.json). The provider is
 * 'youtube' so the standing grant can match; the adapter is always a mock
 * -- no real YouTube adapter, network, or credentials.
 * ---------------------------------------------------------------------
 */

const STANDING = 'standing:publish:youtube:public';

function yt(status, extra = {}) {
  return { status, provider: 'youtube', ...extra };
}
const successResult = (confirmedVisibility, id = 'yt-vid-1') => yt(PUBLICATION_RESULT_STATUS.SUCCESS, {
  providerItemId: id, providerUrl: `https://youtu.be/${id}`, confirmedVisibility
});

function seedYt(storage) {
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  return { videoFile, ...seedFullyEligibleContent(storage, { mediaFilePath: videoFile }) };
}

function grantLogs(storage, contentVersionId) {
  return storage.all(`SELECT * FROM decision_log WHERE subject_id = ? AND decision = 'AUTHORIZATION_GRANTED'`, [contentVersionId]);
}

function publicationRetryRows(storage, contentVersionId) {
  return storage.all(`SELECT * FROM stage_retry_state WHERE subject_id = ? AND stage = 'PUBLICATION'`, [contentVersionId]);
}

test('ADR-0030: standing grant authorizes a YouTube publish, supplies PUBLIC, provider confirms public -> normal PUBLISHED', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId, contentVersionId } = seedYt(storage);

  const adapter = new MockAdapter(successResult('public'));
  const result = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));

  assert.equal(result.outcome, 'PUBLISHED');
  assert.equal(result.publication.status, 'PUBLISHED');
  assert.equal(result.publication.provider_item_id, 'yt-vid-1');
  assert.equal(adapter.calls.length, 1);
  assert.equal(adapter.calls[0].request.requestedVisibility, 'public', 'standing grant supplies PUBLIC');
  assert.equal(JSON.parse(result.publication.request_json).requestedVisibility, 'public');
  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'PUBLISHED');

  const logs = grantLogs(storage, contentVersionId);
  assert.equal(logs.length, 1);
  assert.match(logs[0].reason, /authorization_grant_STANDING_YOUTUBE_PUBLIC_/);
  assert.match(logs[0].reason, /requested_visibility_public/);

  cleanup(storage, dbPath, videoFile);
});

test('ADR-0030: exact per-item grant keeps baseline semantics -- no requested visibility (provider default), audit says PER_ITEM', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId, contentVersionId } = seedYt(storage);

  const adapter = new MockAdapter(successResult('private'));
  const result = await withLiveAuthorized([`publish:youtube:${contentVersionId}`], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));

  // A private confirmation is NOT a mismatch when PUBLIC was never requested.
  assert.equal(result.outcome, 'PUBLISHED');
  assert.equal(adapter.calls[0].request.requestedVisibility, null);
  const logs = grantLogs(storage, contentVersionId);
  assert.equal(logs.length, 1);
  assert.match(logs[0].reason, /authorization_grant_PER_ITEM_/);
  assert.match(logs[0].reason, /requested_visibility_provider_default/);

  cleanup(storage, dbPath, videoFile);
});

test('ADR-0030: when both grants match, the exact per-item grant takes precedence (no PUBLIC requested, audit says PER_ITEM)', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId, contentVersionId } = seedYt(storage);

  const adapter = new MockAdapter(successResult('private'));
  const result = await withLiveAuthorized([STANDING, `publish:youtube:${contentVersionId}`], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));

  assert.equal(result.outcome, 'PUBLISHED');
  assert.equal(adapter.calls[0].request.requestedVisibility, null);
  assert.match(grantLogs(storage, contentVersionId)[0].reason, /authorization_grant_PER_ITEM_/);

  cleanup(storage, dbPath, videoFile);
});

test('ADR-0030: caller-supplied visibility/authorization arguments cannot select the grant or override visibility', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId, contentVersionId } = seedYt(storage);

  // Per-item grant only; caller tries to force PUBLIC and to name a grant.
  const adapter = new MockAdapter(successResult('private'));
  await withLiveAuthorized([`publish:youtube:${contentVersionId}`], () => runPublication({
    storage, contentBriefId, provider: 'youtube', adapter,
    requestedVisibility: 'public', visibility: 'public', grant: 'STANDING_YOUTUBE_PUBLIC', authorized: true
  }));
  assert.equal(adapter.calls[0].request.requestedVisibility, null, 'runPublication has no visibility parameter; extra args are ignored');
  assert.match(grantLogs(storage, contentVersionId)[0].reason, /PER_ITEM/);

  cleanup(storage, dbPath, videoFile);
});

test('ADR-0030: caller cannot self-authorize -- no entries means denied even with caller-supplied flags; adapter never called', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId } = seedYt(storage);

  const adapter = new MockAdapter(successResult('public'));
  const result = await withLiveAuthorized([], () => runPublication({
    storage, contentBriefId, provider: 'youtube', adapter, authorized: true, requestedVisibility: 'public', grant: 'STANDING_YOUTUBE_PUBLIC'
  }));
  assert.equal(result.outcome, 'AUTHORIZATION_DENIED');
  assert.equal(adapter.calls.length, 0);
  assert.equal(storage.get('SELECT * FROM publications'), undefined);

  cleanup(storage, dbPath, videoFile);
});

test('ADR-0030: standing grant does not authorize another provider -- adapter never called', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId } = seedYt(storage);

  const adapter = new MockAdapter(successResult('public'));
  const result = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'mock', adapter }));
  assert.equal(result.outcome, 'AUTHORIZATION_DENIED');
  assert.equal(adapter.calls.length, 0);

  cleanup(storage, dbPath, videoFile);
});

test('ADR-0030: SIMULATION and AUTONOMOUS_ENABLED=false still veto a standing grant; removing the entry denies at the next check', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId } = seedYt(storage);
  const adapter = new MockAdapter(yt(PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, { errorClass: 'X', retryable: false }));

  // SIMULATION veto (mode forwarded exactly as the runner does).
  const sim = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter, mode: 'SIMULATION' }));
  assert.equal(sim.outcome, 'AUTHORIZATION_DENIED');
  assert.match(sim.reason, /not LIVE/);

  // AUTONOMOUS_ENABLED=false veto.
  const off = await withLiveAuthorized([STANDING], async () => {
    config.autonomousEnabled = false;
    return runPublication({ storage, contentBriefId, provider: 'youtube', adapter });
  });
  assert.equal(off.outcome, 'AUTHORIZATION_DENIED');
  assert.match(off.reason, /AUTONOMOUS_ENABLED is false/);
  assert.equal(adapter.calls.length, 0);

  // Entry present -> a provider EXPLICIT_FAILURE is persisted (FAILED, reclaimable).
  const first = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));
  assert.equal(first.outcome, 'PROVIDER_FAILURE');
  assert.equal(adapter.calls.length, 1);
  // Entry removed -> the very next authorization check denies; no second provider call.
  const second = await withLiveAuthorized([], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));
  assert.equal(second.outcome, 'AUTHORIZATION_DENIED');
  assert.equal(adapter.calls.length, 1);

  cleanup(storage, dbPath, videoFile);
});

for (const [label, confirmed] of [['private', 'private'], ['unlisted', 'unlisted'], ['no status reported (null)', null], ['unexpected value', 'members_only']]) {
  test(`ADR-0030: requested PUBLIC + provider-confirmed ${label} -> FAILED/VISIBILITY_MISMATCH, evidence preserved, no retry budget, not AMBIGUOUS`, async () => {
    const { storage, dbPath } = freshStorage();
    await storage.migrate();
    const { videoFile, contentBriefId, contentVersionId } = seedYt(storage);

    const adapter = new MockAdapter(successResult(confirmed, 'yt-mismatch-1'));
    const result = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));

    assert.equal(result.outcome, 'VISIBILITY_MISMATCH');
    assert.notEqual(result.outcome, 'PUBLISHED');
    assert.notEqual(result.outcome, 'AMBIGUOUS');
    assert.notEqual(result.outcome, 'PROVIDER_FAILURE');
    assert.equal(result.publication.status, 'FAILED', 'existing FAILED status; no new lifecycle status');
    assert.equal(result.publication.failure_reason, 'VISIBILITY_MISMATCH');
    assert.equal(result.confirmedVisibility, confirmed);

    // Provider-confirmed status preserved verbatim as factual evidence (with the item id, for manual reconciliation).
    const stored = JSON.parse(result.publication.result_json);
    assert.equal(stored.confirmedVisibility, confirmed);
    assert.deepEqual(stored.visibilityMismatch, { requested: 'public', confirmed });
    assert.equal(stored.providerItemId, 'yt-mismatch-1');
    // provider_item_id / provider_url stay "PUBLISHED-only" columns.
    assert.equal(result.publication.provider_item_id, null);

    // No lifecycle transition, no retry budget, no quarantine, single upload.
    assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'FINAL_COMPLIANCE');
    assert.deepEqual(publicationRetryRows(storage, contentVersionId), []);
    assert.equal(adapter.calls.length, 1);

    // Auditable: decision log carries the requested/confirmed visibility.
    const mismatchLog = storage.get(`SELECT * FROM decision_log WHERE subject_id = ? AND reason LIKE '%VISIBILITY_MISMATCH%'`, [contentVersionId]);
    assert.ok(mismatchLog);
    assert.match(mismatchLog.reason, new RegExp(`requested_public_confirmed_${confirmed ?? 'none'}`));

    cleanup(storage, dbPath, videoFile);
  });
}

test('ADR-0030: VISIBILITY_MISMATCH terminal FAILED clears durable provider state (defence in depth; core must not rely on the adapter)', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId } = seedYt(storage);

  // A provider that persists resumable state and, unlike the YouTube adapter,
  // never clears it itself before returning a confirmed (mismatched) SUCCESS.
  const adapter = new MockAdapter((_request, context) => {
    context.saveProviderState({ sessionUrl: 'https://upload.example/session/mismatch' });
    return successResult('private', 'yt-mismatch-state');
  });
  const result = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));

  assert.equal(result.outcome, 'VISIBILITY_MISMATCH');
  const row = storage.get('SELECT * FROM publications WHERE id = ?', [result.publication.id]);
  assert.equal(row.status, 'FAILED');
  assert.equal(row.failure_reason, 'VISIBILITY_MISMATCH');
  assert.equal(row.provider_state_json, null);

  cleanup(storage, dbPath, videoFile);
});

test('ADR-0030: VISIBILITY_MISMATCH is terminal -- a later run (standing still present) never reclaims, re-uploads, or re-claims; row unchanged', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId, contentVersionId } = seedYt(storage);

  const adapter = new MockAdapter(successResult('private'));
  const first = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));
  assert.equal(first.outcome, 'VISIBILITY_MISMATCH');
  const before = storage.get('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]);

  for (const auth of [[STANDING], [STANDING, `publish:youtube:${contentVersionId}`], []]) {
    const again = await withLiveAuthorized(auth, () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));
    assert.equal(again.outcome, 'VISIBILITY_MISMATCH');
    assert.equal(again.reason, 'previously_visibility_mismatch_not_auto_retried');
  }
  assert.equal(adapter.calls.length, 1, 'exactly one upload ever');
  const after = storage.get('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]);
  assert.deepEqual(after, before, 'row not flipped to PENDING, attempt_count unchanged');
  assert.equal(storage.all('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]).length, 1);
  assert.deepEqual(publicationRetryRows(storage, contentVersionId), []);

  cleanup(storage, dbPath, videoFile);
});

test('ADR-0030: BUSY_SNAPSHOT + competing VISIBILITY_MISMATCH row -> VISIBILITY_MISMATCH (not AMBIGUOUS), no provider call', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId, contentVersionId, mediaArtifactId } = seedYt(storage);

  const wrapped = new BusySnapshotStorage(storage, dbPath, {
    triggers: 1,
    conflictingWrite: (p) => {
      const raw = new Database(p);
      try {
        const now = nowISO();
        raw.prepare(
          `INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, failure_reason, attempt_count, created_at, updated_at)
           VALUES (?, ?, ?, 'youtube', 'FAILED', '{}', 'VISIBILITY_MISMATCH', 1, ?, ?)`
        ).run(crypto.randomUUID(), contentVersionId, mediaArtifactId, now, now);
      } finally {
        raw.close();
      }
    }
  });
  const adapter = new MockAdapter(successResult('public'));
  const result = await withLiveAuthorized([STANDING], () => runPublication({ storage: wrapped, contentBriefId, provider: 'youtube', adapter }));
  assert.equal(result.outcome, 'VISIBILITY_MISMATCH');
  assert.equal(adapter.calls.length, 0);

  cleanup(storage, dbPath, videoFile);
});

test('ADR-0030: every OTHER FAILED reason is unchanged -- still reclaimable and still consumes the retry budget', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId, contentVersionId } = seedYt(storage);

  let n = 0;
  const adapter = new MockAdapter(() => (n++ === 0
    ? yt(PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, { errorClass: 'QUOTA', retryable: false })
    : successResult('public', 'yt-retry-ok')));
  const first = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));
  assert.equal(first.outcome, 'PROVIDER_FAILURE');
  assert.equal(first.publication.failure_reason, 'QUOTA');
  assert.equal(publicationRetryRows(storage, contentVersionId)[0].attempt_count, 1, 'ordinary failure consumes budget');

  const second = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));
  assert.equal(second.outcome, 'PUBLISHED', 'ordinary FAILED row reclaimed as before');
  assert.equal(adapter.calls.length, 2);

  cleanup(storage, dbPath, videoFile);
});

test('ADR-0030: selectEligiblePublications excludes a VISIBILITY_MISMATCH item but still selects other FAILED items', async () => {
  const { selectEligiblePublications } = await import('../../src/autonomous/workSelection.js');
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const a = seedYt(storage);
  const b = seedYt(storage);

  // b: ordinary FAILED (stays selected); a: mismatch (excluded).
  const adapterA = new MockAdapter(successResult('unlisted'));
  const adapterB = new MockAdapter(yt(PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, { errorClass: 'QUOTA', retryable: false }));
  await withLiveAuthorized([STANDING], async () => {
    await runPublication({ storage, contentBriefId: a.contentBriefId, provider: 'youtube', adapter: adapterA });
    await runPublication({ storage, contentBriefId: b.contentBriefId, provider: 'youtube', adapter: adapterB });
  });

  const selected = selectEligiblePublications(storage).map((r) => r.contentBriefId);
  assert.ok(!selected.includes(a.contentBriefId), 'mismatch item not selected for automatic re-publication');
  assert.ok(selected.includes(b.contentBriefId), 'ordinary FAILED item still selected');

  cleanup(storage, dbPath, a.videoFile, b.videoFile);
});

test('ADR-0030: standing grant leaves AMBIGUOUS semantics unchanged (AMBIGUOUS row, never auto-retried)', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId } = seedYt(storage);

  const adapter = new MockAdapter(yt(PUBLICATION_RESULT_STATUS.AMBIGUOUS, { reconciliationInfo: { note: 'timeout' } }));
  const first = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));
  assert.equal(first.outcome, 'AMBIGUOUS');
  assert.equal(first.publication.status, 'AMBIGUOUS');
  assert.equal(first.publication.failure_reason, null);
  const again = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));
  assert.equal(again.outcome, 'AMBIGUOUS');
  assert.equal(again.reason, 'previously_ambiguous_not_auto_retried');
  assert.equal(adapter.calls.length, 1);

  cleanup(storage, dbPath, videoFile);
});

test('ADR-0030: standing grant does not weaken duplicate protection -- second run after PUBLISHED never calls the adapter', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId, contentVersionId } = seedYt(storage);

  const adapter = new MockAdapter(successResult('public'));
  await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));
  const again = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));
  assert.equal(again.outcome, 'ALREADY_PUBLISHED');
  assert.equal(adapter.calls.length, 1);
  assert.equal(storage.all('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]).length, 1);

  cleanup(storage, dbPath, videoFile);
});

test('ADR-0030: standing grant does not bypass the rights block or PRODUCED eligibility', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const rights = seedYt(storage);
  seedAsset(storage, rights.contentVersionId, 'DISPUTED');
  const wrongState = seedYt(storage);
  storage.run(`UPDATE content_versions SET state = 'QUALITY_GATE' WHERE id = ?`, [wrongState.contentVersionId]);

  const adapter = new MockAdapter(successResult('public'));
  const r1 = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId: rights.contentBriefId, provider: 'youtube', adapter }));
  const r2 = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId: wrongState.contentBriefId, provider: 'youtube', adapter }));
  assert.equal(r1.outcome, 'ASSET_RIGHTS_BLOCKED');
  assert.equal(r2.outcome, 'INELIGIBLE_STATE');
  assert.equal(adapter.calls.length, 0);
  assert.equal(storage.get('SELECT * FROM publications'), undefined);

  cleanup(storage, dbPath, rights.videoFile, wrongState.videoFile);
});

test('ADR-0030: buildPublicationRequest takes visibility only from its explicit argument, never from content records', async () => {
  const { buildPublicationRequest } = await import('../../src/publication/PublicationRequest.js');
  const evil = { requestedVisibility: 'public', requested_visibility: 'public', visibility: 'public', privacyStatus: 'public' };
  const base = {
    contentVersion: { id: 'cv', ...evil },
    script: { id: 's', ...evil },
    contentBrief: { id: 'b', working_title: 'T', viewer_promise: 'P', ...evil },
    mediaArtifact: { id: 'm', artifact_path: '/x.mp4', artifact_checksum: 'c', duration_seconds: 1, ...evil }
  };
  assert.equal(buildPublicationRequest(base).requestedVisibility, null);
  assert.equal(buildPublicationRequest({ ...base, requestedVisibility: 'public' }).requestedVisibility, 'public');
});

test('ADR-0030 (real YouTubeAdapter + mocked fetch): standing PUBLIC request, YouTube confirms private -> VISIBILITY_MISMATCH; exactly one upload, no visibility-change call, no re-upload on the next run', async () => {
  const { YouTubeAdapter } = await import('../../src/publication/youtube/YouTubeAdapter.js');
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const { videoFile, contentBriefId, contentVersionId } = seedYt(storage);

  const urls = [];
  let sentPrivacy = null;
  const jsonRes = (status, body, headers = {}) => ({ ok: status < 300, status, headers: { get: (k) => headers[k] ?? null }, json: async () => body });
  const fetchImpl = async (url, init) => {
    urls.push(String(url));
    if (String(url).includes('oauth2.googleapis.com/token')) return jsonRes(200, { access_token: 'tok' });
    if (String(url).includes('uploadType=resumable')) {
      sentPrivacy = JSON.parse(init.body).status.privacyStatus;
      return jsonRes(200, {}, { location: 'https://upload.example.com/s1' });
    }
    if (String(url).includes('upload.example.com/s1')) return jsonRes(200, { id: 'REALYT1', status: { privacyStatus: 'private' } });
    throw new Error(`unexpected fetch ${url}`);
  };
  const adapter = new YouTubeAdapter({ fetchImpl: markTestTransport(fetchImpl), credentialsProvider: () => ({ clientId: 'c', clientSecret: 's', refreshToken: 'r' }) });

  const first = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));
  assert.equal(sentPrivacy, 'public');
  assert.equal(first.outcome, 'VISIBILITY_MISMATCH');
  assert.equal(first.publication.failure_reason, 'VISIBILITY_MISMATCH');
  assert.equal(JSON.parse(first.publication.result_json).confirmedVisibility, 'private');
  assert.equal(urls.length, 3, 'token + initiate + file PUT only; no visibility-update call');

  const second = await withLiveAuthorized([STANDING], () => runPublication({ storage, contentBriefId, provider: 'youtube', adapter }));
  assert.equal(second.outcome, 'VISIBILITY_MISMATCH');
  assert.equal(urls.length, 3, 'no second upload');
  assert.deepEqual(publicationRetryRows(storage, contentVersionId), []);
  // AUD-008 adds *_token column names; assert on persisted VALUES, not on
  // column names, so the UUID ownership tokens are not mistaken for a
  // leaked OAuth access token.
  const persistedValues = Object.values(first.publication).filter((value) => typeof value === 'string').join('|');
  assert.equal(persistedValues.includes('tok'), false, 'no access token value persisted');

  cleanup(storage, dbPath, videoFile);
});

// ============================================================================
// ADR-0032 Batch 5 -- B1: direct-invocation anti-bypass at the publication
// boundary, and B4: publication-success state coupling (section 16).
//
// These exercise EXISTING production behavior only; no production code was
// changed for them. They are placed here rather than in a Gate 2 test file
// because the behavior under test belongs to the publication boundary.
// ============================================================================

/** Local row-count helper, same shape as the one used by the integration suites. */
function count(storage, sql, params = []) {
  return storage.get(sql, params).n;
}

/**
 * A mock adapter that must never be reached. Any call is itself the failure.
 */
class ForbiddenAdapter extends MockAdapter {
  constructor() {
    super({ status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'MUST_NOT_HAPPEN', providerUrl: 'x' });
  }
}

test('B1a. direct runPublication on a PRODUCED item with NO publication row cannot bypass Gate 2: refused before authorization, claim and provider', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  // gate2: false -> the item stays PRODUCED with no compliance record at all.
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile, gate2: false });
  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'PRODUCED');

  const adapter = new ForbiddenAdapter();
  // Deliberately authorize the exact action under LIVE: authorization must NOT
  // be the reason for refusal. Gate 2 runs first (step 4.7, before step 5), so
  // the refusal proves the anti-bypass, not a D-C2 denial.
  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], () =>
    runPublication({ storage, contentBriefId, provider: 'mock', adapter })
  );

  assert.equal(result.outcome, 'GATE2_NOT_AUTHORIZING');
  assert.equal(result.reason, 'STATE_NOT_FINAL_COMPLIANCE');
  assert.equal(result.publication, null, 'no publication row is returned');
  assert.equal(adapter.calls.length, 0, 'the provider adapter was never invoked');
  // No durable claim was created by the blocked attempt.
  assert.equal(count(storage, 'SELECT COUNT(*) n FROM publications'), 0, 'no PENDING claim was created');
  // Nothing was transitioned, and Gate 2 wrote nothing (verification is read-only).
  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'PRODUCED');
  assert.equal(count(storage, 'SELECT COUNT(*) n FROM gate2_compliance_records'), 0);
  // The refusal was recorded, and authorization was never reached.
  const gate2Log = storage.get(`SELECT reason FROM decision_log WHERE decision = 'GATE2_NOT_AUTHORIZING'`);
  assert.ok(gate2Log, 'the Gate 2 refusal is recorded in the decision log');
  assert.match(gate2Log.reason, /STATE_NOT_FINAL_COMPLIANCE/);
  assert.equal(
    storage.get(`SELECT id FROM decision_log WHERE decision = 'AUTHORIZATION_GRANTED'`), undefined,
    'authorization was never reached: Gate 2 refused first'
  );

  cleanup(storage, dbPath, videoFile);
});

test('B1b. direct runPublication on a PRODUCED item WITH a FAILED publication row cannot bypass Gate 2: the row is not reclaimed and the provider is not reached', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile, gate2: false });

  // A legacy FAILED attempt: ordinarily reclaimable (step 6 flips it back to
  // PENDING), which is exactly why Gate 2 must refuse it first.
  const publicationId = crypto.randomUUID();
  storage.run(
    `INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, failure_reason, attempt_count, created_at, updated_at)
     VALUES (?, ?, ?, 'mock', 'FAILED', '{}', 'PROVIDER_FAILURE', 1, ?, ?)`,
    [publicationId, contentVersionId, mediaArtifactId, nowISO(), nowISO()]
  );

  const adapter = new ForbiddenAdapter();
  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], () =>
    runPublication({ storage, contentBriefId, provider: 'mock', adapter })
  );

  assert.equal(result.outcome, 'GATE2_NOT_AUTHORIZING');
  assert.equal(result.reason, 'STATE_NOT_FINAL_COMPLIANCE');
  assert.equal(adapter.calls.length, 0, 'the provider adapter was never invoked');

  // The pre-existing row is untouched: not reclaimed to PENDING, no extra
  // attempt consumed, no second row.
  const rows = storage.all('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]);
  assert.equal(rows.length, 1, 'no duplicate publication row');
  assert.equal(rows[0].id, publicationId);
  assert.equal(rows[0].status, 'FAILED', 'the FAILED row was NOT reclaimed to PENDING');
  assert.equal(rows[0].attempt_count, 1, 'no attempt was consumed by the blocked attempt');
  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'PRODUCED');

  cleanup(storage, dbPath, videoFile);
});

test('B1d. direct runPublication on a FINAL_COMPLIANCE item with a FAILED publication row and a stale Gate 2 PASS refuses before D-C2, claim, and provider', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'FINAL_COMPLIANCE');
  const preMutationVerification = verifyGate2Pass(storage, contentVersionId);
  assert.equal(preMutationVerification.authorizing, true, 'control: genuine Gate 2 PASS must be authorizing before stale mutation');

  const publicationId = crypto.randomUUID();
  const createdAt = nowISO();
  storage.run(
    `INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, failure_reason, attempt_count, created_at, updated_at)
     VALUES (?, ?, ?, 'mock', 'FAILED', '{}', 'PROVIDER_FAILURE', 1, ?, ?)`,
    [publicationId, contentVersionId, mediaArtifactId, createdAt, createdAt]
  );
  const before = storage.get('SELECT * FROM publications WHERE id = ?', [publicationId]);

  fs.writeFileSync(videoFile, 'tampered media bytes after gate2 pass');
  assert.ok(fs.existsSync(videoFile), 'mutated media file remains present for fresh Gate 2 verification');

  const adapter = new ForbiddenAdapter();
  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], () =>
    runPublication({ storage, contentBriefId, provider: 'mock', adapter })
  );

  assert.equal(result.outcome, 'GATE2_NOT_AUTHORIZING');
  assert.equal(result.reason, 'MEDIA_CHECKSUM_MISMATCH');
  assert.equal(result.publication, null, 'no publication row is returned on Gate 2 refusal');
  assert.equal(adapter.calls.length, 0, 'the provider adapter was never invoked');

  assert.equal(
    storage.get(`SELECT id FROM decision_log WHERE decision = 'AUTHORIZATION_GRANTED' AND subject_id = ?`, [contentVersionId]),
    undefined,
    'D-C2 authorization must not be granted before stale Gate 2 refusal'
  );

  const rows = storage.all('SELECT * FROM publications WHERE content_version_id = ? AND provider = ?', [contentVersionId, 'mock']);
  assert.equal(rows.length, 1, 'no duplicate/PENDING publication row created');
  assert.equal(rows[0].id, publicationId, 'FAILED row identity unchanged');
  assert.equal(rows[0].status, 'FAILED', 'FAILED row was not reclaimed to PENDING');
  assert.equal(rows[0].attempt_count, before.attempt_count, 'attempt count unchanged by blocked reclaim');
  assert.equal(rows[0].content_version_id, before.content_version_id);
  assert.equal(rows[0].media_artifact_id, before.media_artifact_id);
  assert.equal(rows[0].provider, before.provider);
  assert.equal(rows[0].provider_item_id, before.provider_item_id);
  assert.equal(rows[0].provider_url, before.provider_url);
  assert.equal(rows[0].result_json, before.result_json);
  assert.equal(rows[0].failure_reason, before.failure_reason);

  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'FINAL_COMPLIANCE');
  const gate2Log = storage.get(`SELECT reason FROM decision_log WHERE decision = 'GATE2_NOT_AUTHORIZING' AND subject_id = ?`, [contentVersionId]);
  assert.ok(gate2Log, 'Gate 2 refusal is recorded in decision log');
  assert.match(gate2Log.reason, /MEDIA_CHECKSUM_MISMATCH/);

  cleanup(storage, dbPath, videoFile);
});

test('B1e. direct runPublication on a FINAL_COMPLIANCE item with a FAILED publication row and revoked D-C2 authorization refuses before claim and provider', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });

  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'FINAL_COMPLIANCE');
  const preMutationVerification = verifyGate2Pass(storage, contentVersionId);
  assert.equal(preMutationVerification.authorizing, true, 'control: genuine Gate 2 PASS must be authorizing before D-C2 revocation');

  const publicationId = crypto.randomUUID();
  const createdAt = nowISO();
  storage.run(
    `INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, failure_reason, attempt_count, created_at, updated_at)
     VALUES (?, ?, ?, 'mock', 'FAILED', '{}', 'PROVIDER_FAILURE', 1, ?, ?)`,
    [publicationId, contentVersionId, mediaArtifactId, createdAt, createdAt]
  );
  const before = storage.get('SELECT * FROM publications WHERE id = ?', [publicationId]);

  const action = `publish:mock:${contentVersionId}`;
  await withLiveAuthorized([action], async (filePath) => {
    const beforeAuth = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.ok(Array.isArray(beforeAuth) && beforeAuth.includes(action), 'control: exact D-C2 action must be present before revocation');

    fs.writeFileSync(filePath, JSON.stringify(beforeAuth.filter((entry) => entry !== action)));

    const afterAuth = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    assert.ok(Array.isArray(afterAuth) && !afterAuth.includes(action), 'exact D-C2 action must be absent after revocation');

    const adapter = new ForbiddenAdapter();
    const result = await runPublication({ storage, contentBriefId, provider: 'mock', adapter });

    assert.equal(result.outcome, 'AUTHORIZATION_DENIED');
    assert.match(result.reason, /denied: not present in Owner-controlled/);
    assert.equal(adapter.calls.length, 0, 'provider adapter must not be invoked after D-C2 revocation');

    assert.equal(
      storage.get(`SELECT id FROM decision_log WHERE decision = 'AUTHORIZATION_GRANTED' AND subject_id = ?`, [contentVersionId]),
      undefined,
      'D-C2 authorization must not be granted when exact action was revoked'
    );
    const deniedLog = storage.get(`SELECT reason FROM decision_log WHERE decision = 'AUTHORIZATION_DENIED' AND subject_id = ?`, [contentVersionId]);
    assert.ok(deniedLog, 'AUTHORIZATION_DENIED decision is recorded');
    assert.match(deniedLog.reason, /denied: not present in Owner-controlled/);
  });

  const rows = storage.all('SELECT * FROM publications WHERE content_version_id = ? AND provider = ?', [contentVersionId, 'mock']);
  assert.equal(rows.length, 1, 'no new PENDING/publication row created');
  assert.equal(rows[0].id, publicationId, 'FAILED row identity unchanged');
  assert.equal(rows[0].status, 'FAILED', 'FAILED row was not reclaimed to PENDING');
  assert.equal(rows[0].attempt_count, before.attempt_count, 'attempt count unchanged by D-C2 refusal');
  assert.equal(rows[0].content_version_id, before.content_version_id);
  assert.equal(rows[0].media_artifact_id, before.media_artifact_id);
  assert.equal(rows[0].provider, before.provider);
  assert.equal(rows[0].provider_item_id, before.provider_item_id);
  assert.equal(rows[0].provider_url, before.provider_url);
  assert.equal(rows[0].result_json, before.result_json);
  assert.equal(rows[0].failure_reason, before.failure_reason);

  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'FINAL_COMPLIANCE');

  cleanup(storage, dbPath, videoFile);
});

test('B1c. reconciliation for a PRODUCED item with a PENDING publication row is NOT broken by Gate 2: the interrupted attempt is still resolved to AMBIGUOUS', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId, mediaArtifactId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile, gate2: false });

  // A prior run died after claiming but before a provider result was confirmed.
  const publicationId = crypto.randomUUID();
  storage.run(
    `INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, attempt_count, created_at, updated_at)
     VALUES (?, ?, ?, 'mock', 'PENDING', '{}', 1, ?, ?)`,
    [publicationId, contentVersionId, mediaArtifactId, nowISO(), nowISO()]
  );

  const adapter = new ForbiddenAdapter();
  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], () =>
    runPublication({ storage, contentBriefId, provider: 'mock', adapter })
  );

  // The step-3 short-circuit runs BEFORE Gate 2, so reconciliation is preserved
  // exactly as it was: the interrupted attempt is resolved, not Gate-2-refused.
  assert.equal(result.outcome, 'AMBIGUOUS');
  assert.equal(result.reason, 'interrupted_prior_attempt');
  assert.equal(result.publication.id, publicationId);
  assert.equal(result.publication.status, 'AMBIGUOUS', 'the interrupted PENDING row was reconciled');
  assert.equal(adapter.calls.length, 0, 'reconciliation never calls the provider');
  assert.equal(count(storage, 'SELECT COUNT(*) n FROM publications'), 1, 'no new row was created');

  cleanup(storage, dbPath, videoFile);
});

test('B4. ADR-0032 s16: a confirmed provider SUCCESS is never lost when the local transition cannot be made', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });
  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'FINAL_COMPLIANCE');

  // The adapter confirms the upload and, while it is "uploading", the
  // content_version is moved out of FINAL_COMPLIANCE out of band -- so by the
  // time the success path runs, FINAL_COMPLIANCE -> PUBLISHED is no longer the
  // transition available. This is the only way to reach that branch without
  // touching production code.
  const adapter = new MockAdapter(() => {
    storage.run(`UPDATE content_versions SET state = 'ANALYZING' WHERE id = ?`, [contentVersionId]);
    return { status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'mock', providerItemId: 'vid-confirmed', providerUrl: 'https://youtu.be/vid-confirmed' };
  });

  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], () =>
    runPublication({ storage, contentBriefId, provider: 'mock', adapter })
  );

  // The external truth is recorded: the confirmed upload is NOT lost, and the
  // row is NOT left stuck PENDING.
  assert.equal(adapter.calls.length, 1, 'the provider was called exactly once');
  assert.equal(result.outcome, 'PUBLISHED');
  const row = storage.get('SELECT * FROM publications WHERE content_version_id = ?', [contentVersionId]);
  assert.equal(row.status, 'PUBLISHED', 'the confirmed publication is durably persisted');
  assert.equal(row.provider_item_id, 'vid-confirmed', 'the provider item id is preserved');
  assert.equal(row.provider_url, 'https://youtu.be/vid-confirmed');
  assert.notEqual(row.status, 'PENDING');

  // The local state is left exactly as it was found -- not forced, not failed.
  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'ANALYZING');

  // Exactly one attempt, one row, and no retry budget consumed.
  assert.equal(count(storage, 'SELECT COUNT(*) n FROM publications'), 1);
  assert.deepEqual(publicationRetryRows(storage, contentVersionId), []);

  cleanup(storage, dbPath, videoFile);
});

test('AUD-007. fresh QC refusal blocks publication before D-C2, PENDING claim, provider, lifecycle transition and retry budget', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  const videoFile = path.join(os.tmpdir(), `pub-video-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(videoFile, 'fake mp4 bytes');
  const { contentBriefId, contentVersionId } = seedFullyEligibleContent(storage, { mediaFilePath: videoFile });
  assert.equal(verifyGate2Pass(storage, contentVersionId).authorizing, true, 'control: Gate 2 PASS is authorizing');

  // D-C2 is deliberately GRANTED, so the only possible refusal is the
  // fresh publication QC check inserted after Gate 2 and before D-C2.
  const adapter = new ForbiddenAdapter();
  const result = await withLiveAuthorized([`publish:mock:${contentVersionId}`], () =>
    runPublication({
      storage, contentBriefId, provider: 'mock', adapter,
      videoQcOptions: { runQc: failingQcGate() }
    })
  );

  assert.equal(result.outcome, 'VIDEO_QC_NOT_AUTHORIZING');
  assert.match(result.reason, /VIDEO_QC_FAILED/);
  assert.equal(result.publication, null);
  assert.equal(adapter.calls.length, 0, 'provider adapter must never be invoked');
  assert.equal(count(storage, 'SELECT COUNT(*) n FROM publications'), 0, 'no PENDING claim was created');
  assert.equal(
    storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state,
    'FINAL_COMPLIANCE',
    'lifecycle state was not transitioned'
  );
  assert.equal(
    storage.get(`SELECT id FROM decision_log WHERE decision = 'AUTHORIZATION_GRANTED' AND subject_id = ?`, [contentVersionId]),
    undefined,
    'D-C2 authorization was never reached'
  );
  assert.ok(
    storage.get(`SELECT id FROM decision_log WHERE decision = 'VIDEO_QC_NOT_AUTHORIZING' AND subject_id = ?`, [contentVersionId]),
    'the QC refusal is durably recorded'
  );
  assert.deepEqual(publicationRetryRows(storage, contentVersionId), [], 'no retry budget was consumed');

  cleanup(storage, dbPath, videoFile);
});
