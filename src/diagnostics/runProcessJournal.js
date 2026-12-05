import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * Per-run process journal (diagnostics only).
 *
 * The single-run guard lives in SQLite (ADR-0024) and is deliberately never
 * inferred stale. This journal is a SEPARATE, append-free sidecar whose only
 * purpose is post-incident evidence: which OS process owned a run, how far it
 * got, and how it ended. It is NOT a lease, NOT a heartbeat used for
 * reclamation, and NOT consulted by the guard.
 *
 * Why a file and not a schema change: the journal has to be written on every
 * stage boundary, including from a process that may be killed at any moment.
 * A JSON file per run needs no migration, no new columns, no FK work, and a
 * half-written state is simply ignored (atomic rename, see write()).
 *
 * PRIVACY: only identity/runtime metadata is recorded (run id, pids, host,
 * node version, stage names, timestamps, termination signal). No environment
 * values, paths outside the run's own artifacts, tokens or credentials.
 */
export const RUN_JOURNAL_VERSION = 1;

function assertRunId(runId) {
  // Run ids are UUIDs. Rejecting anything else also keeps a caller-supplied
  // id from escaping the journal directory via path separators.
  if (typeof runId !== 'string' || !/^[A-Za-z0-9._-]+$/.test(runId)) {
    throw new Error('run journal requires a filesystem-safe runId');
  }
}

/** Deterministic journal path for one run. */
export function runJournalPath(dir, runId) {
  assertRunId(runId);
  return path.join(dir, `${runId}.json`);
}

/**
 * Creates (and keeps updating) the journal for one run.
 *
 * Every mutator is best-effort: diagnostics must never break or delay the
 * pipeline, so a write failure is swallowed and reported as `false`. The
 * file is never deleted -- a completed or terminated run keeps its final
 * journal as evidence.
 *
 * @param {object} o
 * @param {string} o.dir           journal directory (created on demand)
 * @param {string} o.runId
 * @param {string|null} [o.mode]
 * @param {string|null} [o.startedAt]  copied from system_runs.started_at
 * @param {string} [o.hostname]
 * @param {number} [o.pid]
 * @param {number} [o.ppid]
 * @param {() => string} [o.now]
 */
export function createRunProcessJournal({
  dir,
  runId,
  mode = null,
  startedAt = null,
  hostname = os.hostname(),
  pid = process.pid,
  ppid = process.ppid,
  now = () => new Date().toISOString()
}) {
  const file = runJournalPath(dir, runId);
  const state = {
    v: RUN_JOURNAL_VERSION,
    runId,
    mode,
    pid,
    ppid,
    host: hostname,
    node: process.version,
    startedAt,
    acquiredAt: now(),
    updatedAt: now(),
    phase: 'ACQUIRED',
    lastStage: null,
    lastStageAt: null,
    status: 'ACTIVE',
    releaseStatus: null,
    shutdown: null
  };

  function write() {
    try {
      fs.mkdirSync(dir, { recursive: true });
      state.updatedAt = now();
      const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
      fs.writeFileSync(tmp, JSON.stringify(state));
      // Same-directory rename is atomic: a reader either sees the previous
      // complete snapshot or the new one, never a torn file.
      fs.renameSync(tmp, file);
      return true;
    } catch {
      return false;
    }
  }

  write();

  return {
    file,
    snapshot: () => ({ ...state }),
    notePhase(phase) {
      state.phase = phase;
      return write();
    },
    /** Last pipeline stage whose sweep completed in this process. */
    noteStage(stage) {
      state.phase = 'RUNNER';
      state.lastStage = stage;
      state.lastStageAt = now();
      return write();
    },
    /** Normal release (the runner's own finish path). */
    noteRelease(status) {
      state.status = 'RELEASED';
      state.phase = 'RELEASED';
      state.releaseStatus = status ?? null;
      return write();
    },
    /** Termination by a handled signal (SIGTERM/SIGINT). */
    noteShutdown({ signal, reason, exitCode }) {
      state.status = 'SHUTDOWN';
      state.phase = 'SHUTDOWN';
      state.shutdown = { signal, reason, exitCode, at: now() };
      return write();
    }
  };
}

/** Reads a run's journal, or null when absent/unreadable/malformed. Never throws. */
export function readRunJournal(dir, runId) {
  try {
    const parsed = JSON.parse(fs.readFileSync(runJournalPath(dir, runId), 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : null;
  } catch {
    return null;
  }
}
