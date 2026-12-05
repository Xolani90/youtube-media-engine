// Stale-run DIAGNOSTICS (src/state/runLiveness.js). ADR-0024 remains in force:
// nothing here reclaims, changes status, trusts age, or clears the guard.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { assessRunLiveness, assessRunningRows, LIVENESS } from '../../src/state/runLiveness.js';
import { createRunProcessJournal } from '../../src/diagnostics/runProcessJournal.js';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { makeRunDb } from '../helpers/system-run-fixture.js';

const RUN = 'run-11111111-1111-4111-8111-111111111111';
const HOST = os.hostname();

const runningRow = (overrides = {}) => ({ id: RUN, mode: 'SIMULATION', status: 'RUNNING', started_at: '2026-03-01T00:00:00.000Z', ...overrides });
const journal = (overrides = {}) => ({
  v: 1, runId: RUN, pid: 4242, ppid: 1, host: HOST,
  status: 'ACTIVE', phase: 'RUNNER', lastStage: 'rights-verification', updatedAt: '2026-03-01T00:10:00.000Z',
  ...overrides
});

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'run-liveness-'));
}

test('no journal: UNKNOWN, not stale (process identity is unavailable)', () => {
  const a = assessRunLiveness({ run: runningRow(), journal: null, hostname: HOST, pidAlive: () => false });
  assert.equal(a.verdict, LIVENESS.UNKNOWN);
  assert.equal(a.reason, 'NO_PROCESS_JOURNAL');
  assert.match(a.evidence.note, /manually/);
});

test('journal from another host: UNKNOWN (a local PID check would be meaningless)', () => {
  const a = assessRunLiveness({ run: runningRow(), journal: journal({ host: 'some-other-host' }), hostname: HOST, pidAlive: () => false });
  assert.equal(a.verdict, LIVENESS.UNKNOWN);
  assert.equal(a.reason, 'DIFFERENT_HOST');
});

test('recorded process alive: ALIVE even though the journal is ancient (age is never the verdict)', () => {
  const a = assessRunLiveness({
    run: runningRow(),
    journal: journal({ updatedAt: '2020-01-01T00:00:00.000Z' }),
    hostname: HOST,
    pidAlive: () => true
  });
  assert.equal(a.verdict, LIVENESS.ALIVE);
  assert.equal(a.reason, 'PROCESS_ALIVE');
});

test('recorded process gone: SUSPECTED_STALE with the PID as evidence', () => {
  const a = assessRunLiveness({ run: runningRow(), journal: journal(), hostname: HOST, pidAlive: () => false });
  assert.equal(a.verdict, LIVENESS.SUSPECTED_STALE);
  assert.equal(a.reason, 'PROCESS_NOT_ALIVE');
  assert.equal(a.evidence.pid, 4242);
  assert.equal(a.evidence.lastStage, 'rights-verification');
});

test('owner recorded its own shutdown but the row is still RUNNING: SUSPECTED_STALE', () => {
  const a = assessRunLiveness({
    run: runningRow(),
    journal: journal({ status: 'SHUTDOWN', shutdown: { signal: 'SIGTERM', exitCode: 143 } }),
    hostname: HOST,
    pidAlive: () => true
  });
  assert.equal(a.verdict, LIVENESS.SUSPECTED_STALE);
  assert.equal(a.reason, 'JOURNAL_SHUTDOWN_RECORDED');
});

test('released journal with a still-RUNNING row: UNKNOWN inconsistency, never "stale"', () => {
  const a = assessRunLiveness({
    run: runningRow(),
    journal: journal({ status: 'RELEASED', releaseStatus: 'COMPLETED_NO_WORK' }),
    hostname: HOST,
    pidAlive: () => false
  });
  assert.equal(a.verdict, LIVENESS.UNKNOWN);
  assert.equal(a.reason, 'JOURNAL_RELEASED_BUT_ROW_RUNNING');
});

test('journal for a different run id is rejected', () => {
  const a = assessRunLiveness({ run: runningRow(), journal: journal({ runId: 'other' }), hostname: HOST, pidAlive: () => false });
  assert.equal(a.verdict, LIVENESS.UNKNOWN);
  assert.equal(a.reason, 'JOURNAL_MISMATCH');
});

test('assessRunningRows is read-only: it reports and leaves every row RUNNING', async () => {
  const dir = tempDir();
  const journalDir = path.join(dir, 'journals');
  const { dbPath, runId } = await makeRunDb(dir, { status: 'RUNNING' });
  createRunProcessJournal({ dir: journalDir, runId, mode: 'SIMULATION', pid: 424242, hostname: HOST });

  const storage = new SqliteStorageDriver({ dbPath });
  try {
    const assessments = assessRunningRows({ storage, journalDir, hostname: HOST, pidAlive: () => false });
    assert.equal(assessments.length, 1);
    assert.equal(assessments[0].verdict, LIVENESS.SUSPECTED_STALE);

    // Evidence preservation: no status/stop_reason/finished_at change.
    const row = storage.get('SELECT status, stop_reason, finished_at FROM system_runs WHERE id = ?', [runId]);
    assert.deepEqual(row, { status: 'RUNNING', stop_reason: null, finished_at: null });

    // The guard is untouched: a second acquisition still refuses.
    const rec = new SqliteStorageDriver({ dbPath });
    try {
      const { SystemRunRecorder } = await import('../../src/state/SystemRun.js');
      const attempt = new SystemRunRecorder(rec).acquireExclusive({ mode: 'SIMULATION' });
      assert.equal(attempt.acquired, false);
    } finally {
      rec.close();
    }
  } finally {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('assessRunningRows reports UNKNOWN for a RUNNING row whose journal is missing', async () => {
  const dir = tempDir();
  const { dbPath, runId } = await makeRunDb(dir, { status: 'RUNNING' });
  const storage = new SqliteStorageDriver({ dbPath });
  try {
    const assessments = assessRunningRows({ storage, journalDir: path.join(dir, 'no-journals'), hostname: HOST, pidAlive: () => false });
    assert.equal(assessments.length, 1);
    assert.equal(assessments[0].runId, runId);
    assert.equal(assessments[0].verdict, LIVENESS.UNKNOWN);
    assert.equal(storage.get('SELECT status FROM system_runs WHERE id = ?', [runId]).status, 'RUNNING');
  } finally {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
