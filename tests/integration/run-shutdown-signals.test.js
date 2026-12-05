// Graceful termination + abrupt-kill recovery, end to end.
//
// Platform note: Windows does not deliver catchable SIGTERM/SIGINT to a child
// process -- child.kill() maps to TerminateProcess, so an installed handler
// never runs (verified empirically). The real-signal tests are therefore
// POSIX-only; the handler's behaviour itself is covered deterministically by
// tests/unit/run-shutdown.test.js, and the Windows-relevant scenario (abrupt
// termination leaving RUNNING evidence) is covered here on every platform.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { runAutonomousEntrypoint } from '../../src/index.js';
import { createRunShutdownSupervisor } from '../../src/state/runShutdown.js';
import { assessRunLiveness, LIVENESS } from '../../src/state/runLiveness.js';
import { readRunJournal } from '../../src/diagnostics/runProcessJournal.js';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, '..', '..');
const CHILD = path.join(HERE, 'helpers', 'shutdown-child.js');
const WINDOWS_SIGNAL_SKIP = process.platform === 'win32'
  ? 'Windows cannot deliver catchable SIGTERM/SIGINT to a child (TerminateProcess)'
  : false;

function tempRoot() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'shutdown-int-'));
}

function launch(root) {
  const dbPath = path.join(root, 'data', 'media-engine.db');
  const journalDir = path.join(root, 'journals');
  const child = spawn(process.execPath, [CHILD], {
    cwd: REPO,
    env: {
      ...process.env,
      SQLITE_PATH: dbPath,
      RUN_DIAGNOSTICS_DIR: journalDir,
      RUN_MODE: 'SIMULATION',
      AUTONOMOUS_ENABLED: 'false'
    },
    stdio: ['ignore', 'pipe', 'pipe']
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (d) => { stdout += d.toString(); });
  child.stderr.on('data', (d) => { stderr += d.toString(); });
  return { child, dbPath, journalDir, out: () => stdout, err: () => stderr };
}

async function waitForAcquired({ child, out, err }) {
  const deadline = Date.now() + 20000;
  while (Date.now() < deadline) {
    const m = /\[shutdown\] run acquired ([0-9a-f-]{36})/.exec(out());
    if (m) return m[1];
    if (child.exitCode !== null) break;
    await new Promise((r) => setTimeout(r, 25));
  }
  throw new Error(`child did not acquire a run.\nstdout:\n${out()}\nstderr:\n${err()}`);
}

function waitForExit(child) {
  return new Promise((resolve) => child.once('exit', (code, signal) => resolve({ code, signal })));
}

function open(dbPath) {
  return new SqliteStorageDriver({ dbPath });
}

function firstDecisionRow(storage, runId, decision) {
  return storage.get('SELECT decision, reason FROM decision_log WHERE run_id = ? AND decision = ? ORDER BY created_at LIMIT 1', [runId, decision]);
}

test('SIGTERM during an active run: released STOPPED with 143 (POSIX)', { skip: WINDOWS_SIGNAL_SKIP }, async () => {
  const root = tempRoot();
  const h = launch(root);
  try {
    const runId = await waitForAcquired(h);
    const before = open(h.dbPath);
    const startedAt = before.get('SELECT started_at, status FROM system_runs WHERE id = ?', [runId]);
    before.close();
    assert.equal(startedAt.status, 'RUNNING');

    h.child.kill('SIGTERM');
    const exit = await waitForExit(h.child);
    assert.equal(exit.code, 143, `expected exit 143, got ${JSON.stringify(exit)}\n${h.err()}`);

    const storage = open(h.dbPath);
    try {
      const row = storage.get('SELECT status, stop_reason, started_at, finished_at FROM system_runs WHERE id = ?', [runId]);
      assert.equal(row.status, 'STOPPED');
      assert.equal(row.stop_reason, 'EXTERNAL_TERMINATION:SIGTERM');
      assert.equal(row.started_at, startedAt.started_at, 'original started_at must be preserved');
      assert.ok(row.finished_at);
      const decision = firstDecisionRow(storage, runId, 'RUN_EXTERNAL_TERMINATION');
      assert.ok(decision);
      assert.match(decision.reason, /signal=SIGTERM/);
    } finally {
      storage.close();
    }
  } finally {
    if (h.child.exitCode === null) h.child.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('SIGINT during an active run: released STOPPED with 130 (POSIX)', { skip: WINDOWS_SIGNAL_SKIP }, async () => {
  const root = tempRoot();
  const h = launch(root);
  try {
    const runId = await waitForAcquired(h);
    h.child.kill('SIGINT');
    const exit = await waitForExit(h.child);
    assert.equal(exit.code, 130, `expected exit 130, got ${JSON.stringify(exit)}\n${h.err()}`);

    const storage = open(h.dbPath);
    try {
      const row = storage.get('SELECT status, stop_reason FROM system_runs WHERE id = ?', [runId]);
      assert.equal(row.status, 'STOPPED');
      assert.equal(row.stop_reason, 'EXTERNAL_TERMINATION:SIGINT');
    } finally {
      storage.close();
    }
  } finally {
    if (h.child.exitCode === null) h.child.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('abrupt kill (SIGKILL / TerminateProcess) leaves RUNNING evidence and a journal for the Owner', async () => {
  const root = tempRoot();
  const h = launch(root);
  try {
    const runId = await waitForAcquired(h);
    const before = open(h.dbPath);
    const original = before.get('SELECT status, started_at, stop_reason, finished_at FROM system_runs WHERE id = ?', [runId]);
    before.close();
    assert.equal(original.status, 'RUNNING');

    h.child.kill('SIGKILL');
    await waitForExit(h.child);

    const storage = open(h.dbPath);
    try {
      // Fail closed: no automatic transition, all original evidence intact.
      const row = storage.get('SELECT status, started_at, stop_reason, finished_at FROM system_runs WHERE id = ?', [runId]);
      assert.deepEqual(row, original);
      assert.equal(storage.get("SELECT COUNT(1) n FROM decision_log WHERE run_id = ? AND decision = 'RUN_EXTERNAL_TERMINATION'", [runId]).n, 0);

      // The journal survives the kill and identifies the dead owner process.
      const journal = readRunJournal(h.journalDir, runId);
      assert.ok(journal, 'journal must survive abrupt termination');
      assert.equal(journal.pid, h.child.pid);
      assert.equal(journal.status, 'ACTIVE');

      const assessment = assessRunLiveness({
        run: { ...row, id: runId, mode: 'SIMULATION' },
        journal,
        pidAlive: () => false // deterministic: the test asserts the dead-PID verdict
      });
      assert.equal(assessment.verdict, LIVENESS.SUSPECTED_STALE);
      assert.equal(assessment.reason, 'PROCESS_NOT_ALIVE');

      // Diagnostics never reclaim: the guard still refuses a new run.
      const { SystemRunRecorder } = await import('../../src/state/SystemRun.js');
      assert.equal(new SystemRunRecorder(storage).acquireExclusive({ mode: 'SIMULATION' }).acquired, false);
    } finally {
      storage.close();
    }
  } finally {
    if (h.child.exitCode === null) h.child.kill('SIGKILL');
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('an error raised after a shutdown request cannot relabel the STOPPED row FAILED', async () => {
  const root = tempRoot();
  const dbPath = path.join(root, 'data', 'media-engine.db');
  const journalDir = path.join(root, 'journals');
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();

  const shutdown = createRunShutdownSupervisor({ journalDir, exit: () => {} });
  const source = {
    id: 'error-after-shutdown',
    async fetchCandidates() {
      shutdown.handle('SIGTERM');
      throw new Error('discovery exploded after termination');
    },
    normalize: (raw) => raw
  };

  try {
    await assert.rejects(
      () => runAutonomousEntrypoint({
        storage,
        shutdown,
        llmRouter: { async complete() { throw new Error('no LLM expected'); } },
        discovery: { opportunitySource: source, rawFeatures: () => { throw new Error('no features expected'); } },
        research: { sourceProvider: { id: 'none', async discoverCandidates() { return { candidates: [], failures: [] }; } } }
      }),
      /discovery exploded after termination/
    );

    const row = storage.get("SELECT id, status, stop_reason FROM system_runs WHERE status != 'COMPLETED' ORDER BY started_at DESC LIMIT 1");
    assert.equal(row.status, 'STOPPED');
    assert.equal(row.stop_reason, 'EXTERNAL_TERMINATION:SIGTERM');
    const decisions = storage.all('SELECT decision FROM decision_log WHERE run_id = ?', [row.id]).map((r) => r.decision);
    assert.equal(decisions.includes('RUN_FAILED'), false, 'terminal evidence must not be duplicated');
  } finally {
    storage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('a normal release arriving after a shutdown request cannot overwrite the STOPPED row', async () => {
  const root = tempRoot();
  const dbPath = path.join(root, 'data', 'media-engine.db');
  const journalDir = path.join(root, 'journals');
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();

  let exits = 0;
  let startedAtAtShutdown = null;
  const shutdown = createRunShutdownSupervisor({ journalDir, exit: () => { exits++; } });
  const source = {
    id: 'race-feed',
    async fetchCandidates() {
      startedAtAtShutdown = storage.get("SELECT started_at FROM system_runs WHERE status = 'RUNNING'")?.started_at ?? null;
      shutdown.handle('SIGTERM'); // graceful stop requested mid-Discovery
      return { candidates: [], failures: [] };
    },
    normalize: (raw) => raw
  };

  try {
    const result = await runAutonomousEntrypoint({
      storage,
      shutdown,
      llmRouter: { async complete() { throw new Error('race test: no LLM expected'); } },
      discovery: {
        opportunitySource: source,
        rawFeatures: () => { throw new Error('race test: no features expected'); },
        now: () => new Date('2026-03-01T00:00:00.000Z')
      },
      research: { sourceProvider: { id: 'none', async discoverCandidates() { return { candidates: [], failures: [] }; } } }
    });

    assert.equal(exits, 1, 'shutdown ran exactly once');
    const runId = result.runner.runId;
    const row = storage.get('SELECT status, stop_reason, started_at FROM system_runs WHERE id = ?', [runId]);
    assert.equal(row.status, 'STOPPED');
    assert.equal(row.stop_reason, 'EXTERNAL_TERMINATION:SIGTERM');
    assert.equal(row.started_at, startedAtAtShutdown, 'started_at preserved');

    const decisions = storage.all('SELECT decision FROM decision_log WHERE run_id = ?', [runId]).map((r) => r.decision);
    assert.equal(decisions.filter((d) => d === 'RUN_EXTERNAL_TERMINATION').length, 1);
    assert.equal(decisions.filter((d) => d === 'RUN_COMPLETION_EVIDENCE').length, 0, 'late release must not add completion evidence');

    // The journal records the shutdown and keeps the run identity for post-mortem.
    const journal = readRunJournal(journalDir, runId);
    assert.ok(journal);
    assert.equal(journal.status, 'SHUTDOWN');
    assert.equal(journal.shutdown.signal, 'SIGTERM');
  } finally {
    storage.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});
