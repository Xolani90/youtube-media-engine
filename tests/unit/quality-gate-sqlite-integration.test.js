import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { runQualityGate } from '../../src/quality-gate/pipeline.js';

// Real-SQLite integration coverage for runQualityGate()'s transaction.
//
// Unlike the fake-storage characterization/contract suites, these tests drive
// the real `better-sqlite3` driver over the real migrations in a disposable
// temporary database. Faults are injected only through test-local wrapper
// functions around `storage.run`; no production code, migration, or schema is
// modified.

function freshDbPath(name = 'qg-sql') {
  return path.join(os.tmpdir(), `${name}-${crypto.randomUUID()}.db`);
}

function nowISO() {
  return new Date().toISOString();
}

/**
 * Closes every supplied handle and removes only the files owned by this test.
 * Errors are surfaced rather than swallowed; callers decide whether a cleanup
 * failure should replace the primary test failure.
 */
function cleanupResources(handles, dbPath) {
  let firstError;
  for (const handle of handles) {
    if (!handle) continue;
    try {
      handle.close();
    } catch (error) {
      if (!firstError) firstError = error;
    }
  }
  for (const file of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) {
    try {
      fs.rmSync(file, { force: true });
    } catch (error) {
      if (!firstError) firstError = error;
    }
  }
  if (firstError) throw firstError;
}

/**
 * Seeds the minimum complete structural package Quality Gate requires:
 * opportunity -> content_brief -> script -> content_versions, plus a PASS
 * fact-check and an originality-check row. No assets are attached, so the
 * asset-rights check resolves PASS ("no_assets_attached"). This is the
 * established fixture shape used by
 * tests/integration/quality-gate-sqlite-integration.test.js.
 */
function seedPassFixture(storage) {
  const opportunityId = crypto.randomUUID();
  const contentBriefId = crypto.randomUUID();
  const scriptId = crypto.randomUUID();
  const contentVersionId = crypto.randomUUID();

  storage.run(
    `INSERT INTO opportunities (id, title, source, discovered_at, status)
     VALUES (?, 'test', 'test', ?, 'DISCOVERED')`,
    [opportunityId, nowISO()]
  );
  storage.run(
    `INSERT INTO content_briefs
      (id, opportunity_id, working_title, core_question, target_audience, viewer_promise, hook, angle, narrative_structure, key_claims, counterpoints, original_insights, visual_ideas, monetization_opportunities, risk_assessment, created_at)
     VALUES (?, ?, 't', 'q', 'a', 'p', 'h', 'a', 'n', '[]', 'c', 'i', 'v', 'm', 'r', ?)`,
    [contentBriefId, opportunityId, nowISO()]
  );
  storage.run(
    `INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at)
     VALUES (?, ?, 1, 'body', '[]', ?)`,
    [scriptId, contentBriefId, nowISO()]
  );
  storage.run(
    `INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at)
     VALUES (?, ?, ?, 'ORIGINALITY_CHECK', ?)`,
    [contentVersionId, contentBriefId, scriptId, nowISO()]
  );
  storage.run(
    `INSERT INTO fact_checks (id, script_id, version, status, findings, created_at)
     VALUES (?, ?, 1, 'PASS', '[]', ?)`,
    [crypto.randomUUID(), scriptId, nowISO()]
  );
  storage.run(
    `INSERT INTO originality_checks
      (id, content_version_id, script_id, corpus_definition, corpus_size, algorithm, algorithm_version, max_similarity, most_similar_script_id, known_limitations, created_at)
     VALUES (?, ?, ?, 'test', 0, 'test', 'v1', NULL, NULL, 'n/a', ?)`,
    [crypto.randomUUID(), contentVersionId, scriptId, nowISO()]
  );

  return { contentBriefId, contentVersionId, scriptId };
}

// Both UPDATEs emitted by src/quality-gate/pipeline.js. The WHERE-clause state
// literal is the distinguishing feature (the first targets ORIGINALITY_CHECK,
// the second targets QUALITY_GATE).
function isFirstUpdate(sql) {
  return typeof sql === 'string'
    && sql.includes('UPDATE content_versions')
    && sql.includes("state = 'ORIGINALITY_CHECK'");
}

function isSecondUpdate(sql) {
  return typeof sql === 'string'
    && sql.includes('UPDATE content_versions')
    && sql.includes("state = 'QUALITY_GATE'");
}

function isDecisionInsert(sql) {
  return typeof sql === 'string' && sql.includes('INSERT INTO decision_log');
}

// ===============================================================
// QG-SQL-01: Successful transaction
// ===============================================================
// Proves: both UPDATEs commit, the final content_versions state is
// PRODUCTION_READY, exactly six Quality-Gate decision_log rows persist with
// valid ids/subject relationships, and the committed data survives closing and
// reopening the database (a real reopen, not a same-connection read).

test('QG-SQL-01: successful transaction — both UPDATEs commit, six logs persist, reopen confirms', async () => {
  const dbPath = freshDbPath('qg-sql-01');
  let storage = new SqliteStorageDriver({ dbPath });
  let reopened = null;
  let primaryError;

  try {
    await storage.migrate();
    const { contentBriefId, contentVersionId, scriptId } = seedPassFixture(storage);

    const before = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.ok(before, 'seeded content_versions row must exist');
    assert.strictEqual(before.state, 'ORIGINALITY_CHECK', 'must start in ORIGINALITY_CHECK');

    const result = runQualityGate({ storage, contentBriefId });
    assert.strictEqual(result.transitioned, true);
    assert.strictEqual(result.outcome, 'PASS');
    assert.strictEqual(result.aggregate, 'PASS');
    assert.strictEqual(result.targetState, 'PRODUCTION_READY');

    const after = storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.strictEqual(after.state, 'PRODUCTION_READY', 'content_versions state must be PRODUCTION_READY');

    // Scope the count to this test's unique subject identifiers so unrelated
    // rows (none expected in a fresh DB) can never inflate the assertion.
    const rows = storage.all(
      `SELECT id, subject_type, subject_id, decision, reason, resulting_state
         FROM decision_log
        WHERE stage = 'QUALITY_GATE' AND subject_id IN (?, ?)`,
      [contentVersionId, scriptId]
    );
    assert.strictEqual(rows.length, 6, 'must have exactly 6 Quality-Gate decision_log rows');

    // 1: entry record — decision 'QUALITY_GATE' (DECISION_LOG_DECISION.QUALITY_GATE_ENTERED)
    const entered = rows.find((r) => r.decision === 'QUALITY_GATE');
    assert.ok(entered, 'must have the QUALITY_GATE entry record');
    assert.strictEqual(entered.subject_type, 'content_version');
    assert.strictEqual(entered.subject_id, contentVersionId);
    assert.strictEqual(entered.resulting_state, 'QUALITY_GATE');

    // 2-5: four per-check records, all scoped to the script
    const perCheck = rows.filter((r) => r.subject_type === 'script' && r.subject_id === scriptId);
    assert.strictEqual(perCheck.length, 4, 'must have 4 per-check rows');
    for (const row of perCheck) {
      assert.ok(row.decision.endsWith('_PASS'), `per-check decision ${row.decision} must be a PASS outcome`);
      assert.strictEqual(row.resulting_state, null, 'per-check rows carry no resulting_state');
    }

    // 6: aggregate record — decision is the aggregate ('PASS'); the
    // 'quality_gate_evaluated_aggregate_' prefix lives in `reason`.
    const aggregateRow = rows.find((r) => r.reason === 'quality_gate_evaluated_aggregate_PASS');
    assert.ok(aggregateRow, 'must have the aggregate decision_log row');
    assert.strictEqual(aggregateRow.decision, 'PASS');
    assert.strictEqual(aggregateRow.subject_type, 'content_version');
    assert.strictEqual(aggregateRow.subject_id, contentVersionId);
    assert.strictEqual(aggregateRow.resulting_state, 'PRODUCTION_READY');
    assert.strictEqual(aggregateRow.resulting_state, result.targetState);

    for (const row of rows) {
      assert.ok(row.id, `decision_log row ${row.decision} must have a non-null id`);
    }

    // Real reopen: close the writer, open the same file again, and read it back.
    storage.close();
    storage = null;
    reopened = new SqliteStorageDriver({ dbPath });

    const persistedCv = reopened.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.strictEqual(persistedCv.state, 'PRODUCTION_READY', 'reopened DB must show PRODUCTION_READY');

    const persistedRows = reopened.all(
      `SELECT id, decision, reason, resulting_state
         FROM decision_log
        WHERE stage = 'QUALITY_GATE' AND subject_id IN (?, ?)`,
      [contentVersionId, scriptId]
    );
    assert.strictEqual(persistedRows.length, 6, 'reopened DB must still contain 6 Quality-Gate rows');
    assert.ok(
      persistedRows.some((r) => r.reason === 'quality_gate_evaluated_aggregate_PASS' && r.resulting_state === 'PRODUCTION_READY'),
      'reopened DB must contain the committed aggregate row'
    );
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      cleanupResources([storage, reopened], dbPath);
    } catch (cleanupError) {
      if (primaryError) {
        console.error('QG-SQL-01 cleanup failed; preserving original failure:', cleanupError);
      } else {
        throw cleanupError;
      }
    }
  }
});

// ===============================================================
// QG-SQL-02: Injected database error on the second UPDATE
// ===============================================================
// Proves: the first UPDATE executes against SQLite and affects 1 row, the
// QUALITY_GATE_ENTERED decision_log INSERT executes, then the second UPDATE is
// reached and an injected database error is raised. The exception escapes the
// real better-sqlite3 transaction callback, so the first UPDATE and the earlier
// INSERT roll back.

test('QG-SQL-02: second UPDATE throws — first UPDATE and entry log roll back', async () => {
  const dbPath = freshDbPath('qg-sql-02');
  let storage = new SqliteStorageDriver({ dbPath });
  let primaryError;

  try {
    await storage.migrate();
    const { contentBriefId, contentVersionId, scriptId } = seedPassFixture(storage);

    const before = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.ok(before, 'seeded content_versions row must exist');
    assert.strictEqual(before.state, 'ORIGINALITY_CHECK');

    const realRun = storage.run.bind(storage);
    let firstUpdateChanges = null;
    let insertsBeforeFailure = 0;
    let secondUpdateReached = false;
    let injectedError = null;

    storage.run = (sql, params = []) => {
      if (isFirstUpdate(sql)) {
        const result = realRun(sql, params);
        firstUpdateChanges = result.changes;
        return result;
      }
      if (isDecisionInsert(sql)) {
        insertsBeforeFailure += 1;
        return realRun(sql, params);
      }
      if (isSecondUpdate(sql)) {
        secondUpdateReached = true;
        injectedError = new Error('INJECTED_SECOND_UPDATE_DB_FAILURE');
        throw injectedError;
      }
      return realRun(sql, params);
    };

    let result;
    let caught = null;
    try {
      result = runQualityGate({ storage, contentBriefId });
    } catch (error) {
      caught = error;
    } finally {
      storage.run = realRun;
    }

    assert.strictEqual(result, undefined, 'pipeline must not return a successful result');
    assert.ok(caught, 'runQualityGate must throw');
    assert.strictEqual(caught, injectedError, 'the injected error must escape the transaction callback');
    assert.strictEqual(caught.message, 'INJECTED_SECOND_UPDATE_DB_FAILURE');

    assert.strictEqual(firstUpdateChanges, 1, 'first UPDATE must have executed and affected exactly 1 row');
    assert.strictEqual(secondUpdateReached, true, 'second UPDATE must have been reached');
    assert.strictEqual(insertsBeforeFailure, 1, 'exactly the QUALITY_GATE_ENTERED INSERT must have executed before the failure');

    const afterState = storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.strictEqual(afterState.state, 'ORIGINALITY_CHECK', 'first UPDATE must roll back to ORIGINALITY_CHECK');

    const persisted = storage.get('SELECT script_id, content_brief_id FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.strictEqual(persisted.script_id, scriptId, 'script_id must be unchanged');
    assert.strictEqual(persisted.content_brief_id, contentBriefId, 'content_brief_id must be unchanged');

    const logs = storage.all(
      `SELECT id FROM decision_log WHERE stage = 'QUALITY_GATE' AND subject_id IN (?, ?)`,
      [contentVersionId, scriptId]
    );
    assert.strictEqual(logs.length, 0, 'no decision_log rows may persist after rollback');
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      cleanupResources([storage], dbPath);
    } catch (cleanupError) {
      if (primaryError) {
        console.error('QG-SQL-02 cleanup failed; preserving original failure:', cleanupError);
      } else {
        throw cleanupError;
      }
    }
  }
});

// ===============================================================
// QG-SQL-03: Second UPDATE executes and affects zero rows
// ===============================================================
// Proves a genuine SQLite zero-row UPDATE (not a fabricated { changes: 0 }):
// the first UPDATE affects 1 row; immediately before the second UPDATE runs,
// the same transaction/connection changes the row's state so the ORIGINAL
// second UPDATE SQL (passed through unchanged) matches zero rows; SQLite
// returns changes === 0; production code detects changes !== 1, throws its own
// error, and the real transaction rolls everything back.

test('QG-SQL-03: second UPDATE affects zero rows — pipeline detects changes !== 1 and rolls back', async () => {
  const dbPath = freshDbPath('qg-sql-03');
  let storage = new SqliteStorageDriver({ dbPath });
  let primaryError;

  try {
    await storage.migrate();
    const { contentBriefId, contentVersionId, scriptId } = seedPassFixture(storage);

    const before = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.ok(before, 'seeded content_versions row must exist');
    assert.strictEqual(before.state, 'ORIGINALITY_CHECK');

    const realRun = storage.run.bind(storage);
    let firstUpdateChanges = null;
    let sideChannelChanges = null;
    let secondUpdateExecuted = false;
    let secondUpdateChanges = null;

    storage.run = (sql, params = []) => {
      if (isFirstUpdate(sql)) {
        const result = realRun(sql, params);
        firstUpdateChanges = result.changes;
        return result;
      }
      if (isSecondUpdate(sql)) {
        // Alter the row inside the same transaction so the second UPDATE's
        // WHERE (... AND state = 'QUALITY_GATE') matches nothing. The original
        // SQL string and params below are executed unchanged against SQLite.
        const side = realRun(
          'UPDATE content_versions SET state = ? WHERE id = ?',
          ['NEEDS_REVIEW', contentVersionId]
        );
        sideChannelChanges = side.changes;
        secondUpdateExecuted = true;
        const result = realRun(sql, params);
        secondUpdateChanges = result.changes;
        return result;
      }
      return realRun(sql, params);
    };

    let result;
    let caught = null;
    try {
      result = runQualityGate({ storage, contentBriefId });
    } catch (error) {
      caught = error;
    } finally {
      storage.run = realRun;
    }

    assert.strictEqual(result, undefined, 'pipeline must not return a successful result');
    assert.ok(caught, 'runQualityGate must throw');
    assert.match(caught.message, /exit transition affected 0 rows/);

    assert.strictEqual(firstUpdateChanges, 1, 'first UPDATE must have executed and affected exactly 1 row');
    assert.strictEqual(sideChannelChanges, 1, 'test-only side change must have affected exactly 1 row');
    assert.strictEqual(secondUpdateExecuted, true, 'second UPDATE must have executed against SQLite');
    assert.strictEqual(secondUpdateChanges, 0, 'SQLite itself must report zero affected rows for the second UPDATE');

    const afterState = storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.strictEqual(afterState.state, 'ORIGINALITY_CHECK', 'first UPDATE and side change must roll back to ORIGINALITY_CHECK');

    const persisted = storage.get('SELECT script_id, content_brief_id FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.strictEqual(persisted.script_id, scriptId, 'script_id must be unchanged');
    assert.strictEqual(persisted.content_brief_id, contentBriefId, 'content_brief_id must be unchanged');

    const logs = storage.all(
      `SELECT id FROM decision_log WHERE stage = 'QUALITY_GATE' AND subject_id IN (?, ?)`,
      [contentVersionId, scriptId]
    );
    assert.strictEqual(logs.length, 0, 'no decision_log rows may persist after rollback');
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      cleanupResources([storage], dbPath);
    } catch (cleanupError) {
      if (primaryError) {
        console.error('QG-SQL-03 cleanup failed; preserving original failure:', cleanupError);
      } else {
        throw cleanupError;
      }
    }
  }
});

// ===============================================================
// QG-SQL-04: Decision-log insertion failure after both UPDATEs
// ===============================================================
// Proves: both UPDATEs execute, the five earlier decision_log INSERTs execute,
// then the sixth (aggregate) INSERT is intercepted and throws. The error
// escapes the real transaction callback, rolling back both UPDATEs and every
// earlier INSERT. The aggregate INSERT is identified by its reason parameter
// (logDecision binds [id, runId, subjectType, subjectId, decision, reason,
// resultingState, createdAt, stage], so params[5] is `reason`).

test('QG-SQL-04: aggregate decision_log INSERT fails — both UPDATEs and earlier inserts roll back', async () => {
  const dbPath = freshDbPath('qg-sql-04');
  let storage = new SqliteStorageDriver({ dbPath });
  let primaryError;

  try {
    await storage.migrate();
    const { contentBriefId, contentVersionId, scriptId } = seedPassFixture(storage);

    const before = storage.get('SELECT * FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.ok(before, 'seeded content_versions row must exist');
    assert.strictEqual(before.state, 'ORIGINALITY_CHECK');

    const realRun = storage.run.bind(storage);
    let executedInserts = 0;
    let injected = false;
    let injectedError = null;

    storage.run = (sql, params = []) => {
      if (isDecisionInsert(sql)) {
        if (params[5] === 'quality_gate_evaluated_aggregate_PASS') {
          injected = true;
          injectedError = new Error('INJECTED_DECISION_LOG_PERSIST_FAILURE');
          throw injectedError;
        }
        executedInserts += 1;
        return realRun(sql, params);
      }
      return realRun(sql, params);
    };

    let result;
    let caught = null;
    try {
      result = runQualityGate({ storage, contentBriefId });
    } catch (error) {
      caught = error;
    } finally {
      storage.run = realRun;
    }

    assert.strictEqual(result, undefined, 'pipeline must not return a successful result');
    assert.ok(caught, 'runQualityGate must throw');
    assert.strictEqual(caught, injectedError, 'the injected error must escape the transaction callback');
    assert.strictEqual(caught.message, 'INJECTED_DECISION_LOG_PERSIST_FAILURE');

    assert.strictEqual(injected, true, 'the aggregate INSERT must have been reached');
    assert.strictEqual(executedInserts, 5, 'the five earlier decision_log INSERTs must have executed before the failure');

    const afterState = storage.get('SELECT state FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.strictEqual(afterState.state, 'ORIGINALITY_CHECK', 'both UPDATEs must roll back to ORIGINALITY_CHECK');

    const persisted = storage.get('SELECT script_id, content_brief_id FROM content_versions WHERE id = ?', [contentVersionId]);
    assert.strictEqual(persisted.script_id, scriptId, 'script_id must be unchanged');
    assert.strictEqual(persisted.content_brief_id, contentBriefId, 'content_brief_id must be unchanged');

    const logs = storage.all(
      `SELECT id FROM decision_log WHERE stage = 'QUALITY_GATE' AND subject_id IN (?, ?)`,
      [contentVersionId, scriptId]
    );
    assert.strictEqual(logs.length, 0, 'every earlier decision_log INSERT must roll back');
  } catch (error) {
    primaryError = error;
    throw error;
  } finally {
    try {
      cleanupResources([storage], dbPath);
    } catch (cleanupError) {
      if (primaryError) {
        console.error('QG-SQL-04 cleanup failed; preserving original failure:', cleanupError);
      } else {
        throw cleanupError;
      }
    }
  }
});
