import { test } from 'node:test';
import assert from 'node:assert/strict';

import { runQualityGate } from '../../src/quality-gate/pipeline.js';
import { TARGET_STATE, CHECK_RESULT } from '../../src/quality-gate/constants.js';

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

test.skip('RC5: persisted decision-log rollback requires real SQLite integration');
test.skip('RC6: first-update rollback after failed second update requires real SQLite integration');
test.skip('RC7: no partial persisted state requires real SQLite integration');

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
