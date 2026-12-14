import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { runQualityGate } from '../../src/quality-gate/pipeline.js';
import { TARGET_STATE, CHECK_RESULT } from '../../src/quality-gate/constants.js';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';

function contractStorage({ initialState = 'ORIGINALITY_CHECK', firstChanges = 1, secondChanges = 1 } = {}) {
  let versionReads = 0;
  let updateCount = 0;
  const runs = [];
  return {
    runs,
    get(sql, params = []) {
      if (sql.includes('SELECT id FROM content_versions')) return { id: 'cv-1' };
      if (sql.includes('stage_retry_state')) return undefined;
      if (sql.includes('FROM content_versions WHERE content_brief_id = ?')) {
        versionReads += 1;
        return { id: 'cv-1', content_brief_id: params[0], script_id: 'script-1', state: initialState };
      }
      if (sql.includes('FROM scripts')) return { id: 'script-1', content_brief_id: 'brief-1' };
      if (sql.includes('FROM content_briefs')) return { id: 'brief-1' };
      if (sql.includes('FROM fact_checks')) return { status: 'PASS' };
      if (sql.includes('FROM originality_checks')) return { script_id: 'script-1' };
      throw new Error(`unexpected get: ${sql}`);
    },
    all(sql) {
      if (sql.includes('FROM assets') && sql.includes('JOIN asset_usages')) return [];
      throw new Error(`unexpected all: ${sql}`);
    },
    run(sql, params = []) {
      runs.push({ sql, params });
      if (sql.includes('UPDATE content_versions')) {
        updateCount += 1;
        return { changes: updateCount === 1 ? firstChanges : secondChanges };
      }
      if (sql.includes('INSERT INTO decision_log')) return { changes: 1 };
      throw new Error(`unexpected run: ${sql}`);
    },
    transaction(callback) { return callback(); }
  };
}

test('RC1: first UPDATE must affect exactly one expected row', () => {
  assert.throws(() => runQualityGate({ storage: contractStorage({ firstChanges: 0 }), contentBriefId: 'brief-1' }), /entry transition affected 0 rows/);
});

test('RC2: second UPDATE must affect exactly one expected row', () => {
  assert.throws(() => runQualityGate({ storage: contractStorage({ secondChanges: 0 }), contentBriefId: 'brief-1' }), /exit transition affected 0 rows/);
});

test('RC3: every affected-row mismatch throws inside the transaction callback', () => {
  assert.throws(() => runQualityGate({ storage: contractStorage({ firstChanges: 2 }), contentBriefId: 'brief-1' }), /entry transition affected 2 rows/);
  assert.throws(() => runQualityGate({ storage: contractStorage({ secondChanges: 2 }), contentBriefId: 'brief-1' }), /exit transition affected 2 rows/);
});

test('RC4: a thrown UPDATE exception cannot return a successful result', () => {
  const storage = contractStorage();
  const run = storage.run;
  storage.run = (sql, params) => {
    if (sql.includes('UPDATE content_versions')) throw new Error('update failed');
    return run(sql, params);
  };
  assert.throws(() => runQualityGate({ storage, contentBriefId: 'brief-1' }), /update failed/);
});

// RC5–RC7: real-SQLite rollback integration (previously deferred skips).
// The fake-storage tests above can prove call contracts only; these seed a
// disposable migrated DB and abort inside the real transaction via SQLite
// triggers, then assert persisted state directly.
function freshRealStorage() {
  const dbPath = path.join(os.tmpdir(), `quality-gate-contract-${crypto.randomUUID()}.db`);
  return { storage: new SqliteStorageDriver({ dbPath }), dbPath };
}

function cleanupReal(storage, dbPath) {
  try { storage.close(); } catch { /* ignore */ }
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(f, { force: true });
}

function seedRealPassFixture(storage) {
  const now = new Date().toISOString();
  const opportunityId = crypto.randomUUID();
  const contentBriefId = crypto.randomUUID();
  const scriptId = crypto.randomUUID();
  const contentVersionId = crypto.randomUUID();
  storage.run(`INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'test', 'test', ?, 'DISCOVERED')`, [opportunityId, now]);
  storage.run(
    `INSERT INTO content_briefs
      (id, opportunity_id, working_title, core_question, target_audience, viewer_promise, hook, angle, narrative_structure, key_claims, counterpoints, original_insights, visual_ideas, monetization_opportunities, risk_assessment, created_at)
     VALUES (?, ?, 't', 'q', 'a', 'p', 'h', 'a', 'n', '[]', 'c', 'i', 'v', 'm', 'r', ?)`,
    [contentBriefId, opportunityId, now],
  );
  storage.run(`INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, 'body', '[]', ?)`, [scriptId, contentBriefId, now]);
  storage.run(`INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, 'ORIGINALITY_CHECK', ?)`, [contentVersionId, contentBriefId, scriptId, now]);
  storage.run(`INSERT INTO fact_checks (id, script_id, version, status, findings, created_at) VALUES (?, ?, 1, 'PASS', '[]', ?)`, [crypto.randomUUID(), scriptId, now]);
  storage.run(
    `INSERT INTO originality_checks
      (id, content_version_id, script_id, corpus_definition, corpus_size, algorithm, algorithm_version, max_similarity, most_similar_script_id, known_limitations, created_at)
     VALUES (?, ?, ?, 'test', 0, 'test', 'v1', NULL, NULL, 'n/a', ?)`,
    [crypto.randomUUID(), contentVersionId, scriptId, now],
  );
  return { contentBriefId, contentVersionId, scriptId };
}

const realState = (storage, id) => storage.get('SELECT state FROM content_versions WHERE id = ?', [id]).state;
const realGateLogs = (storage, cvId, scriptId) => storage.all(
  `SELECT decision FROM decision_log WHERE stage = 'QUALITY_GATE' AND subject_id IN (?, ?) ORDER BY rowid`,
  [cvId, scriptId],
).map((r) => r.decision);

test('RC5: a failed decision-log insert rolls back both updates and every earlier log in the transaction', async () => {
  const { storage, dbPath } = freshRealStorage();
  try {
    await storage.migrate();
    const { contentBriefId, contentVersionId, scriptId } = seedRealPassFixture(storage);
    // Abort the aggregate (last) log insert: entry update, exit update and
    // five earlier logs are already written inside this transaction.
    storage.run(`CREATE TRIGGER test_abort_qg_aggregate_log
      BEFORE INSERT ON decision_log
      WHEN NEW.stage = 'QUALITY_GATE' AND NEW.decision = 'PASS'
      BEGIN SELECT RAISE(ABORT, 'test: aggregate log blocked'); END`);
    assert.throws(() => runQualityGate({ storage, contentBriefId }), /test: aggregate log blocked/);
    assert.equal(realState(storage, contentVersionId), 'ORIGINALITY_CHECK');
    assert.deepEqual(realGateLogs(storage, contentVersionId, scriptId), []);
  } finally { cleanupReal(storage, dbPath); }
});

test('RC6: first-update rollback after failed second update requires real SQLite integration', async () => {
  const { storage, dbPath } = freshRealStorage();
  try {
    await storage.migrate();
    const { contentBriefId, contentVersionId, scriptId } = seedRealPassFixture(storage);
    storage.run(`CREATE TRIGGER test_abort_qg_exit
      BEFORE UPDATE OF state ON content_versions
      WHEN OLD.state = 'QUALITY_GATE' AND NEW.state = 'PRODUCTION_READY'
      BEGIN SELECT RAISE(ABORT, 'test: quality-gate exit blocked'); END`);
    assert.throws(() => runQualityGate({ storage, contentBriefId }), /test: quality-gate exit blocked/);
    assert.equal(realState(storage, contentVersionId), 'ORIGINALITY_CHECK', 'entry update must be rolled back with the failed exit');
    assert.deepEqual(realGateLogs(storage, contentVersionId, scriptId), [], 'the QUALITY_GATE_ENTERED log must be rolled back too');
  } finally { cleanupReal(storage, dbPath); }
});

test('RC7: no partial persisted state remains after rollback — a clean retry commits exactly six logs', async () => {
  const { storage, dbPath } = freshRealStorage();
  try {
    await storage.migrate();
    const { contentBriefId, contentVersionId, scriptId } = seedRealPassFixture(storage);
    storage.run(`CREATE TRIGGER test_abort_qg_exit_retry
      BEFORE UPDATE OF state ON content_versions
      WHEN OLD.state = 'QUALITY_GATE' AND NEW.state = 'PRODUCTION_READY'
      BEGIN SELECT RAISE(ABORT, 'test: quality-gate exit blocked'); END`);
    assert.throws(() => runQualityGate({ storage, contentBriefId }), /test: quality-gate exit blocked/);
    storage.run(`DROP TRIGGER test_abort_qg_exit_retry`);
    const result = runQualityGate({ storage, contentBriefId });
    assert.equal(result.transitioned, true);
    assert.equal(realState(storage, contentVersionId), 'PRODUCTION_READY');
    const decisions = realGateLogs(storage, contentVersionId, scriptId);
    assert.equal(decisions.length, 6, 'exactly one entered + four check + one aggregate log; no partial residue');
    assert.equal(decisions.filter((d) => d === 'QUALITY_GATE').length, 1);
    assert.equal(decisions.filter((d) => d === 'PASS').length, 1);
  } finally { cleanupReal(storage, dbPath); }
});

test('RC8: outcome-to-target mappings remain explicit', () => {
  assert.deepEqual(TARGET_STATE, {
    [CHECK_RESULT.PASS]: 'PRODUCTION_READY',
    [CHECK_RESULT.REVIEW]: 'NEEDS_REVIEW',
    [CHECK_RESULT.BLOCK]: 'BLOCKED'
  });
});

test('RC9: wrong initial state performs neither transition nor Quality-Gate logging', () => {
  const storage = contractStorage({ initialState: 'PRODUCTION_READY' });
  const result = runQualityGate({ storage, contentBriefId: 'brief-1' });
  assert.deepEqual({ transitioned: result.transitioned, reason: result.reason }, { transitioned: false, reason: 'wrong_initial_state' });
  assert.equal(storage.runs.length, 0);
});
