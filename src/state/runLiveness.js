import os from 'node:os';
import { readRunJournal } from '../diagnostics/runProcessJournal.js';

/**
 * Read-only liveness assessment for RUNNING system_runs rows.
 *
 * ADR-0024 is unchanged: a RUNNING row is NEVER inferred stale from its age,
 * is NEVER reclaimed automatically, and the single-run guard is NEVER cleared
 * by this module. This only REPORTS evidence to a human:
 *
 *   ALIVE            the recorded owner process still exists
 *   SUSPECTED_STALE  the recorded owner process is gone (or the owner recorded
 *                    its own shutdown) -- a candidate for Owner reclamation
 *   UNKNOWN          no journal / different host / terminal journal without a
 *                    matching terminal row: cannot be judged from evidence
 *
 * There is deliberately no "old enough to be stale" rule. A timestamp is
 * reported as context, never used as the verdict. The only positive staleness
 * signal is process evidence (no such PID), and even that is advisory: the
 * Owner still decides. PID reuse can only make a dead run look ALIVE, which
 * errs on the safe side (no warning), never the reverse.
 */
export const LIVENESS = Object.freeze({
  ALIVE: 'ALIVE',
  SUSPECTED_STALE: 'SUSPECTED_STALE',
  UNKNOWN: 'UNKNOWN'
});

/** True when `pid` exists. EPERM means "exists but not ours" -> alive. */
export function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

/**
 * Assesses ONE RUNNING row from its process journal. Pure: no writes.
 *
 * @param {object} o
 * @param {{id: string, status: string, started_at?: string, mode?: string}} o.run
 * @param {object|null} o.journal     parsed journal (readRunJournal) or null
 * @param {string} [o.hostname]
 * @param {(pid: number) => boolean} [o.pidAlive]
 */
export function assessRunLiveness({ run, journal = null, hostname = os.hostname(), pidAlive = isProcessAlive } = {}) {
  const base = {
    runId: run?.id ?? null,
    mode: run?.mode ?? null,
    status: run?.status ?? null,
    startedAt: run?.started_at ?? null,
    verdict: LIVENESS.UNKNOWN,
    reason: 'NO_PROCESS_JOURNAL',
    evidence: {}
  };

  if (!run || run.status !== 'RUNNING') {
    return { ...base, reason: 'NOT_RUNNING' };
  }
  if (!journal) {
    // A run that predates this diagnostic (e.g. the 2026-12-02 orphan) or
    // whose journal was removed cannot be judged. Say so; do not guess.
    return {
      ...base,
      reason: 'NO_PROCESS_JOURNAL',
      evidence: { note: 'process identity unavailable; Owner must verify manually before reclamation' }
    };
  }
  if (journal.runId && journal.runId !== run.id) {
    return { ...base, reason: 'JOURNAL_MISMATCH', evidence: { journalRunId: journal.runId } };
  }
  if (journal.host && journal.host !== hostname) {
    return { ...base, reason: 'DIFFERENT_HOST', evidence: { journalHost: journal.host, hostname } };
  }

  const evidence = {
    pid: journal.pid ?? null,
    ppid: journal.ppid ?? null,
    phase: journal.phase ?? null,
    lastStage: journal.lastStage ?? null,
    lastStageAt: journal.lastStageAt ?? null,
    journalUpdatedAt: journal.updatedAt ?? null,
    journalStatus: journal.status ?? null
  };

  // The owner itself recorded a handled-signal shutdown. The process is gone
  // even if the terminal write did not reach the row (fail-closed ordering).
  if (journal.status === 'SHUTDOWN') {
    return { ...base, verdict: LIVENESS.SUSPECTED_STALE, reason: 'JOURNAL_SHUTDOWN_RECORDED', evidence };
  }
  // Journal says the run was released, but the row is still RUNNING: an
  // inconsistency, not proof of a live process. Do not call it stale.
  if (journal.status === 'RELEASED') {
    return { ...base, reason: 'JOURNAL_RELEASED_BUT_ROW_RUNNING', evidence };
  }

  const alive = Boolean(journal.pid) && pidAlive(journal.pid);
  return {
    ...base,
    verdict: alive ? LIVENESS.ALIVE : LIVENESS.SUSPECTED_STALE,
    reason: alive ? 'PROCESS_ALIVE' : 'PROCESS_NOT_ALIVE',
    evidence
  };
}

/**
 * Assesses every RUNNING row. Read-only: issues SELECTs only.
 * @returns {Array<object>} one assessment per row, in the guard's own order
 */
export function assessRunningRows({ storage, journalDir, hostname = os.hostname(), pidAlive = isProcessAlive } = {}) {
  const rows = storage.all(
    "SELECT id, mode, status, started_at FROM system_runs WHERE status = 'RUNNING' ORDER BY started_at, id"
  );
  return rows.map((run) => assessRunLiveness({
    run,
    journal: journalDir ? readRunJournal(journalDir, run.id) : null,
    hostname,
    pidAlive
  }));
}

/** One stable, human-readable line per assessment (no raw JSON unless asked). */
export function formatLivenessLine(a) {
  const hint = a.verdict === LIVENESS.SUSPECTED_STALE
    ? 'candidate for Owner reclamation after manual confirmation'
    : a.verdict === LIVENESS.UNKNOWN
      ? 'cannot verify from evidence; do not reclaim without checking'
      : 'process still exists; do not reclaim';
  const pid = a.evidence?.pid == null ? 'pid=?' : `pid=${a.evidence.pid}`;
  return `${a.verdict}\t${a.runId}\t${a.mode ?? '?'}\tstarted ${a.startedAt ?? '?'}\t${a.reason}\t${pid}\tlastStage=${a.evidence?.lastStage ?? 'none'} (${hint})`;
}
