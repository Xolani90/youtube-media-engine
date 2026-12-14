import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runQualityGate } from '../../src/quality-gate/pipeline.js';

// This fake exercises call/result contracts only; rollback needs SQLite.
function fakeStorage({ initialState = 'ORIGINALITY_CHECK', transactionState = initialState, transactionScriptId = 'script-1', firstChanges = 1, secondChanges = 1, firstError, secondError, logError, factCheckStatus = 'PASS', quarantined = false } = {}) {
  const calls = [];
  let versionReads = 0;
  let updateCount = 0;
  return {
    calls,
    get(sql, params = []) {
      if (sql.includes('SELECT id FROM content_versions')) return { id: 'cv-1' };
      if (sql.includes('stage_retry_state')) return quarantined ? { quarantined_at: '2026-01-01T00:00:00.000Z' } : undefined;
      if (sql.includes('FROM content_versions WHERE content_brief_id = ?')) {
        versionReads += 1;
        return { id: 'cv-1', content_brief_id: params[0], script_id: versionReads === 1 ? 'script-1' : transactionScriptId, state: versionReads === 1 ? initialState : transactionState };
      }
      if (sql.includes('FROM scripts WHERE id = ?')) return { id: params[0], content_brief_id: 'brief-1' };
      if (sql.includes('FROM content_briefs WHERE id = ?')) return { id: 'brief-1' };
      if (sql.includes('FROM fact_checks')) return { script_id: 'script-1', status: factCheckStatus };
      if (sql.includes('FROM originality_checks')) return { script_id: 'script-1' };
      throw new Error(`unexpected get: ${sql}`);
    },
    all(sql) {
      if (sql.includes('FROM assets') && sql.includes('JOIN asset_usages')) return [];
      throw new Error(`unexpected all: ${sql}`);
    },
    run(sql, params = []) {
      calls.push({ sql, params });
      if (sql.includes('UPDATE content_versions')) {
        updateCount += 1;
        if (updateCount === 1 && firstError) throw firstError;
        if (updateCount === 2 && secondError) throw secondError;
        return { changes: updateCount === 1 ? firstChanges : secondChanges };
      }
      if (sql.includes('INSERT INTO decision_log')) {
        if (logError) throw logError;
        return { changes: 1 };
      }
      throw new Error(`unexpected run: ${sql}`);
    },
    transaction(callback) { return callback(); }
  };
}

const updates = (storage) => storage.calls.filter(({ sql }) => sql.includes('UPDATE content_versions'));
const logs = (storage) => storage.calls.filter(({ sql }) => sql.includes('INSERT INTO decision_log'));

test('C1: successful PASS uses conditional updates and records six logs', () => {
  const storage = fakeStorage();
  const result = runQualityGate({ storage, contentBriefId: 'brief-1' });
  assert.equal(result.transitioned, true);
  assert.equal(result.targetState, 'PRODUCTION_READY');
  assert.match(updates(storage)[0].sql, /script_id = \? AND state = 'ORIGINALITY_CHECK'/);
  assert.match(updates(storage)[1].sql, /script_id = \? AND state = 'QUALITY_GATE'/);
  assert.equal(logs(storage).length, 6);
});

test('C2: first UPDATE changes: 0 throws', () => {
  const storage = fakeStorage({ firstChanges: 0 });
  assert.throws(() => runQualityGate({ storage, contentBriefId: 'brief-1' }), /entry transition affected 0 rows/);
  assert.equal(updates(storage).length, 1);
  assert.equal(logs(storage).length, 0);
});

test('C3: second UPDATE changes: 0 throws', () => {
  const storage = fakeStorage({ secondChanges: 0 });
  assert.throws(() => runQualityGate({ storage, contentBriefId: 'brief-1' }), /exit transition affected 0 rows/);
  assert.equal(updates(storage).length, 2);
  assert.equal(logs(storage).length, 1);
});

test('C4/C5: BLOCK and REVIEW transition to their target states', () => {
  const block = runQualityGate({ storage: fakeStorage({ factCheckStatus: 'REJECT' }), contentBriefId: 'brief-1' });
  const review = runQualityGate({ storage: fakeStorage({ factCheckStatus: 'REVIEW' }), contentBriefId: 'brief-1' });
  assert.deepEqual([block.aggregate, block.targetState, block.transitioned], ['BLOCK', 'BLOCKED', true]);
  assert.deepEqual([review.aggregate, review.targetState, review.transitioned], ['REVIEW', 'NEEDS_REVIEW', true]);
});

test('C6/C10: wrong initial state is an unlogged non-transition', () => {
  const storage = fakeStorage({ initialState: 'PRODUCTION_READY', transactionState: 'PRODUCTION_READY' });
  const result = runQualityGate({ storage, contentBriefId: 'brief-1' });
  assert.deepEqual({ transitioned: result.transitioned, reason: result.reason }, { transitioned: false, reason: 'wrong_initial_state' });
  assert.equal(updates(storage).length, 0);
  assert.equal(logs(storage).length, 0);
});

test('C7: quarantined content version is refused with a QUARANTINE_REFUSED log and no transition', () => {
  const storage = fakeStorage({ quarantined: true });
  const result = runQualityGate({ storage, contentBriefId: 'brief-1' });
  assert.deepEqual(
    { outcome: result.outcome, reason: result.reason, transitioned: result.transitioned },
    { outcome: 'QUARANTINED', reason: 'QUALITY_GATE_QUARANTINED', transitioned: false },
  );
  assert.equal(updates(storage).length, 0, 'no lifecycle update may be attempted for a quarantined version');
  assert.equal(logs(storage).length, 1);
  assert.equal(logs(storage)[0].params[4], 'QUARANTINE_REFUSED');
});

test('C8/C9: missing or changed transaction identity throws', () => {
  const missing = fakeStorage();
  const get = missing.get.bind(missing);
  let reads = 0;
  missing.get = (sql, params) => {
    if (!sql.includes('SELECT id FROM content_versions') && sql.includes('FROM content_versions WHERE content_brief_id = ?') && ++reads === 2) return undefined;
    return get(sql, params);
  };
  assert.throws(() => runQualityGate({ storage: missing, contentBriefId: 'brief-1' }), /no longer points at script/);
  assert.throws(() => runQualityGate({ storage: fakeStorage({ transactionScriptId: 'script-2' }), contentBriefId: 'brief-1' }), /no longer points at script/);
});

test('C11/C12/C13: update and decision-log exceptions propagate', () => {
  assert.throws(() => runQualityGate({ storage: fakeStorage({ firstError: new Error('first update failed') }), contentBriefId: 'brief-1' }), /first update failed/);
  assert.throws(() => runQualityGate({ storage: fakeStorage({ secondError: new Error('second update failed') }), contentBriefId: 'brief-1' }), /second update failed/);
  assert.throws(() => runQualityGate({ storage: fakeStorage({ logError: new Error('log failed') }), contentBriefId: 'brief-1' }), /log failed/);
});

test('C14–C19: individual check behaviour remains covered by quality-gate-checks.test.js', { skip: 'covered by tests/unit/quality-gate-checks.test.js (checkFactCheck/checkOriginalityEvidence/checkAssetRights); not duplicated here' });

test('C20: entry record precedes the aggregate record', () => {
  const storage = fakeStorage();
  runQualityGate({ storage, contentBriefId: 'brief-1' });
  assert.equal(logs(storage)[0].params[4], 'QUALITY_GATE');
  assert.equal(logs(storage).at(-1).params[4], 'PASS');
});
