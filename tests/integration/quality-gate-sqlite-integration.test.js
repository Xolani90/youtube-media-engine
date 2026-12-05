import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { runQualityGate } from '../../src/quality-gate/pipeline.js';

function freshStorage() {
  const dbPath = path.join(os.tmpdir(), `quality-gate-atomicity-${crypto.randomUUID()}.db`);
  return { storage: new SqliteStorageDriver({ dbPath }), dbPath };
}

function cleanup(storage, dbPath) {
  storage.close();
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(file, { force: true });
}

function nowISO() {
  return new Date().toISOString();
}

function seedPassFixture(storage) {
  const opportunityId = crypto.randomUUID();
  const contentBriefId = crypto.randomUUID();
  const scriptId = crypto.randomUUID();
  const contentVersionId = crypto.randomUUID();
  storage.run(`INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'test', 'test', ?, 'DISCOVERED')`, [opportunityId, nowISO()]);
  storage.run(
    `INSERT INTO content_briefs
      (id, opportunity_id, working_title, core_question, target_audience, viewer_promise, hook, angle, narrative_structure, key_claims, counterpoints, original_insights, visual_ideas, monetization_opportunities, risk_assessment, created_at)
     VALUES (?, ?, 't', 'q', 'a', 'p', 'h', 'a', 'n', '[]', 'c', 'i', 'v', 'm', 'r', ?)`,
    [contentBriefId, opportunityId, nowISO()]
  );
  storage.run(`INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, 'body', '[]', ?)`, [scriptId, contentBriefId, nowISO()]);
  storage.run(`INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, 'ORIGINALITY_CHECK', ?)`, [contentVersionId, contentBriefId, scriptId, nowISO()]);
  storage.run(`INSERT INTO fact_checks (id, script_id, version, status, findings, created_at) VALUES (?, ?, 1, 'PASS', '[]', ?)`, [crypto.randomUUID(), scriptId, nowISO()]);
  storage.run(
    `INSERT INTO originality_checks
      (id, content_version_id, script_id, corpus_definition, corpus_size, algorithm, algorithm_version, max_similarity, most_similar_script_id, known_limitations, created_at)
     VALUES (?, ?, ?, 'test', 0, 'test', 'v1', NULL, NULL, 'n/a', ?)`,
    [crypto.randomUUID(), contentVersionId, scriptId, nowISO()]
  );
  return { contentBriefId, contentVersionId, scriptId };
}

function captureUpdateChanges(storage) {
  const run = storage.run.bind(storage);
  const changes = [];
  storage.run = (sql, params = []) => {
    const result = run(sql, params);
    if (sql.includes('UPDATE content_versions')) changes.push(result.changes);
    return result;
  };
  return { changes, restore: () => { storage.run = run; } };
}

function qualityGateLogs(storage, contentVersionId, scriptId) {
  return storage.all(
    `SELECT * FROM decision_log WHERE stage = 'QUALITY_GATE' AND subject_id IN (?, ?)`,
    [contentVersionId, scriptId]
  );
}

test('Int-1: aborting the QUALITY_GATE exit rolls back the first update and its log', async () => {
  const { storage, dbPath } = freshStorage();
  let primaryError;
  try {
    await storage.migrate();
    const { contentBriefId, contentVersionId, scriptId } = seedPassFixture(storage);
    storage.run(`INSERT INTO decision_log (id, subject_type, subject_id, decision, reason, created_at, stage) VALUES (?, 'content_version', ?, 'PREEXISTING', 'fixture', ?, 'QUALITY_GATE')`, [crypto.randomUUID(), contentVersionId, nowISO()]);
    storage.run(`CREATE TRIGGER test_abort_quality_gate_exit
      BEFORE UPDATE OF state ON content_versions
      WHEN OLD.state = 'QUALITY_GATE' AND NEW.state = 'PRODUCTION_READY'
      BEGIN SELECT RAISE(ABORT, 'test: quality-gate exit blocked'); END`);
    const captured = captureUpdateChanges(storage);
    assert.throws(() => runQualityGate({ storage, contentBriefId }), /test: quality-gate exit blocked/);
    captured.restore();
    assert.deepEqual(captured.changes, [1]);
    assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'ORIGINALITY_CHECK');
    const logs = qualityGateLogs(storage, contentVersionId, scriptId);
    assert.equal(logs.length, 1);
    assert.equal(logs[0].decision, 'PREEXISTING');
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      cleanup(storage, dbPath);
    } catch (cleanupError) {
      if (primaryError) {
        console.error('Integration test cleanup failed; preserving original failure:', cleanupError);
      } else {
        throw cleanupError;
      }
    }
  }
});

test('Int-2: ignoring the QUALITY_GATE exit produces changes: 0 and rolls back', async () => {
  const { storage, dbPath } = freshStorage();
  let primaryError;
  try {
    await storage.migrate();
    const { contentBriefId, contentVersionId, scriptId } = seedPassFixture(storage);
    storage.run(`CREATE TRIGGER test_ignore_quality_gate_exit
      BEFORE UPDATE OF state ON content_versions
      WHEN OLD.state = 'QUALITY_GATE' AND NEW.state = 'PRODUCTION_READY'
      BEGIN SELECT RAISE(IGNORE); END`);
    const captured = captureUpdateChanges(storage);
    assert.throws(() => runQualityGate({ storage, contentBriefId }), /exit transition affected 0 rows/);
    captured.restore();
    assert.deepEqual(captured.changes, [1, 0]);
    assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'ORIGINALITY_CHECK');
    assert.equal(qualityGateLogs(storage, contentVersionId, scriptId).length, 0);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      cleanup(storage, dbPath);
    } catch (cleanupError) {
      if (primaryError) {
        console.error('Integration test cleanup failed; preserving original failure:', cleanupError);
      } else {
        throw cleanupError;
      }
    }
  }
});

test('Int-3: a PASS run commits both updates and all six Quality-Gate logs', async () => {
  const { storage, dbPath } = freshStorage();
  let primaryError;
  try {
    await storage.migrate();
    const { contentBriefId, contentVersionId, scriptId } = seedPassFixture(storage);
    const captured = captureUpdateChanges(storage);
    const result = runQualityGate({ storage, contentBriefId });
    captured.restore();
    assert.deepEqual(captured.changes, [1, 1]);
    assert.equal(result.transitioned, true);
    assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]).state, 'PRODUCTION_READY');
    const logs = qualityGateLogs(storage, contentVersionId, scriptId);
    assert.equal(logs.length, 6);
    assert.equal(logs.filter((row) => row.decision === 'QUALITY_GATE').length, 1);
    assert.equal(logs.filter((row) => row.decision === 'PASS').length, 1);
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      cleanup(storage, dbPath);
    } catch (cleanupError) {
      if (primaryError) {
        console.error('Integration test cleanup failed; preserving original failure:', cleanupError);
      } else {
        throw cleanupError;
      }
    }
  }
});
