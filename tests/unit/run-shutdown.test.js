// Graceful shutdown supervisor (src/state/runShutdown.js): deterministic
// handler semantics. These tests never rely on OS signal delivery, so they
// run identically on Windows and POSIX (see the integration suite for the
// platform-specific delivery caveat).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createRunShutdownSupervisor,
  RUN_SHUTDOWN_DECISION,
  SHUTDOWN_EXIT_CODES
} from '../../src/state/runShutdown.js';
import { readRunJournal } from '../../src/diagnostics/runProcessJournal.js';

const RUN = 'run-00000000-0000-4000-8000-000000000001';

function makeRecorder({ finishThrows = false } = {}) {
  const calls = { decisions: [], finishes: [], ifRunning: [] };
  return {
    calls,
    logDecision(runId, entry) { calls.decisions.push({ runId, ...entry }); return 'decision-id'; },
    finish(runId, opts) { calls.finishes.push({ runId, ...opts }); return 1; },
    finishIfRunning(runId, opts) {
      calls.ifRunning.push({ runId, ...opts });
      if (finishThrows) throw new Error('database went away');
      return 1;
    }
  };
}

function makeStorage(startedAt = '2026-03-01T00:00:00.000Z') {
  return { get: (sql, params) => (sql.includes('system_runs') ? { id: params[0], started_at: startedAt } : undefined) };
}

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'run-shutdown-'));
}

function acquired(supervisor, recorder = makeRecorder(), { runId = RUN } = {}) {
  supervisor.onRunAcquired({ runId, mode: 'SIMULATION', recorder, storage: makeStorage() });
  return recorder;
}

test('SIGTERM while a run is active: one decision, STOPPED release, exit 143', () => {
  const dir = tempDir();
  const exits = [];
  const supervisor = createRunShutdownSupervisor({ journalDir: dir, exit: (c) => exits.push(c) });
  const recorder = acquired(supervisor);

  const result = supervisor.handle('SIGTERM');

  assert.deepEqual(exits, [SHUTDOWN_EXIT_CODES.SIGTERM]);
  assert.equal(result.action, 'stopped');
  assert.equal(recorder.calls.decisions.length, 1);
  assert.equal(recorder.calls.decisions[0].decision, RUN_SHUTDOWN_DECISION);
  assert.match(recorder.calls.decisions[0].reason, /signal=SIGTERM/);
  assert.equal(recorder.calls.ifRunning.length, 1);
  assert.deepEqual(recorder.calls.ifRunning[0], {
    runId: RUN,
    status: 'STOPPED',
    stopReason: 'EXTERNAL_TERMINATION:SIGTERM'
  });
  // No plain finish(): the shutdown path is explicitly RUNNING-conditional.
  assert.equal(recorder.calls.finishes.length, 0);

  const journal = readRunJournal(dir, RUN);
  assert.equal(journal.status, 'SHUTDOWN');
  assert.equal(journal.shutdown.signal, 'SIGTERM');
  assert.equal(journal.shutdown.exitCode, 143);
  assert.equal(journal.pid, process.pid);

  supervisor.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('SIGINT while a run is active: exit 130 and the signal is recorded', () => {
  const dir = tempDir();
  const exits = [];
  const supervisor = createRunShutdownSupervisor({ journalDir: dir, exit: (c) => exits.push(c) });
  const recorder = acquired(supervisor);

  supervisor.handle('SIGINT');

  assert.deepEqual(exits, [SHUTDOWN_EXIT_CODES.SIGINT]);
  assert.equal(recorder.calls.ifRunning[0].stopReason, 'EXTERNAL_TERMINATION:SIGINT');
  assert.match(recorder.calls.decisions[0].reason, /signal=SIGINT/);
  supervisor.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('duplicate termination signals are idempotent (one transition, one exit)', () => {
  const dir = tempDir();
  const exits = [];
  const supervisor = createRunShutdownSupervisor({ journalDir: dir, exit: (c) => exits.push(c) });
  const recorder = acquired(supervisor);

  supervisor.handle('SIGTERM');
  const second = supervisor.handle('SIGTERM');
  const third = supervisor.handle('SIGINT');

  assert.equal(exits.length, 1, 'exit must be attempted once');
  assert.equal(recorder.calls.decisions.length, 1, 'one evidence row only');
  assert.equal(recorder.calls.ifRunning.length, 1, 'one terminal transition only');
  assert.equal(second.action, 'duplicate');
  assert.equal(third.action, 'duplicate');
  supervisor.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('normal completion first: a later signal exits but never rewrites the run', () => {
  const dir = tempDir();
  const exits = [];
  const supervisor = createRunShutdownSupervisor({ journalDir: dir, exit: (c) => exits.push(c) });
  const recorder = acquired(supervisor);

  supervisor.onRunReleased({ runId: RUN, status: 'COMPLETED_NO_WORK' });
  const result = supervisor.handle('SIGTERM');

  assert.equal(result.action, 'exit_after_release');
  assert.deepEqual(exits, [143]);
  assert.equal(recorder.calls.decisions.length, 0, 'released run must not get a shutdown decision');
  assert.equal(recorder.calls.ifRunning.length, 0, 'released run must not be re-released');
  assert.equal(supervisor.isFinalised(RUN), false);

  const journal = readRunJournal(dir, RUN);
  assert.equal(journal.status, 'RELEASED');
  assert.equal(journal.releaseStatus, 'COMPLETED_NO_WORK');
  supervisor.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('a signal before any run is acquired never invents a terminal transition', () => {
  const exits = [];
  const supervisor = createRunShutdownSupervisor({ journalDir: null, exit: (c) => exits.push(c) });

  const result = supervisor.handle('SIGTERM');

  assert.equal(result.action, 'exit_no_active_run');
  assert.deepEqual(exits, [143]);
  supervisor.dispose();
});

test('skip-if-not-RUNNING: a failed release still exits and leaves the row to the Owner', () => {
  const dir = tempDir();
  const exits = [];
  const supervisor = createRunShutdownSupervisor({ journalDir: dir, exit: (c) => exits.push(c) });
  const recorder = acquired(supervisor, makeRecorder({ finishThrows: true }));

  // Must not throw even though the release write failed.
  assert.doesNotThrow(() => supervisor.handle('SIGTERM'));
  assert.deepEqual(exits, [143]);
  assert.equal(recorder.calls.decisions.length, 1, 'evidence attempted before release');
  assert.equal(supervisor.isFinalised(RUN), true);
  supervisor.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});

test('stage progress is journalled for post-mortem without a heartbeat timer', () => {
  const dir = tempDir();
  const supervisor = createRunShutdownSupervisor({ journalDir: dir, exit: () => {} });
  acquired(supervisor);

  supervisor.notePhase('RUNNER');
  supervisor.noteStage('rights-verification');
  const journal = readRunJournal(dir, RUN);

  assert.equal(journal.phase, 'RUNNER');
  assert.equal(journal.lastStage, 'rights-verification');
  assert.equal(journal.status, 'ACTIVE');
  assert.ok(typeof journal.lastStageAt === 'string' && journal.lastStageAt.length > 0);
  supervisor.dispose();
  fs.rmSync(dir, { recursive: true, force: true });
});
