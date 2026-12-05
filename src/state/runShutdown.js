import { createRunProcessJournal } from '../diagnostics/runProcessJournal.js';

/**
 * Graceful termination for the autonomous entrypoint (SIGTERM / SIGINT).
 *
 * WHAT THIS DOES
 *   When a handled signal arrives while this process owns a RUNNING run, the
 *   supervisor writes ONE decision_log row and releases that run as STOPPED
 *   with an explicit stop_reason, then exits. That turns the common
 *   "killed politely by a restart/supervisor" case from an unexplained
 *   RUNNING orphan into recorded evidence.
 *
 * WHAT THIS DOES NOT DO
 *   - It cannot help on SIGKILL, a hard host reset, power loss or a crash:
 *     nothing in the process gets to run. Those still leave a RUNNING row
 *     (fail closed) and still require explicit Owner reclamation.
 *   - It never reclaims a row it does not own. It only ever releases the one
 *     run id handed to it by the entrypoint that acquired the guard.
 *   - It is not a lease, heartbeat or stale detector: it performs no work
 *     unless a signal is actually delivered.
 *   - It cannot interrupt synchronous work (e.g. execFileSync(espeak-ng)):
 *     Node runs the handler at the next event-loop turn, so a signal that
 *     arrives mid-synthesis is recorded once that call returns.
 *
 * RACE SAFETY
 *   The handler is synchronous from the terminal write through process.exit():
 *   once the row is STOPPED the runner cannot resume and overwrite it. The
 *   entrypoint also refuses to release a run after the supervisor marked it
 *   finalised (defence in depth for in-process callers/tests where `exit` is
 *   injected). A normal release that already happened makes a later signal a
 *   no-op for the database: the supervisor only exits.
 */
export const RUN_SHUTDOWN_DECISION = 'RUN_EXTERNAL_TERMINATION';

export const SHUTDOWN_EXIT_CODES = Object.freeze({ SIGTERM: 143, SIGINT: 130 });

export function createRunShutdownSupervisor({
  journalDir,
  exit = (code) => process.exit(code),
  logger = console,
  signals = ['SIGTERM', 'SIGINT'],
  journalFactory = createRunProcessJournal,
  now = () => new Date().toISOString()
} = {}) {
  let active = null;              // { runId, mode, recorder, storage, startedAt }
  let journal = null;
  let released = false;           // normal release already happened
  let finalisedByShutdown = null; // runId whose terminal state the handler wrote
  let handledSignal = null;       // idempotency latch
  let installed = null;           // { signal, listener }[]

  const safeLog = (level, ...args) => {
    try { logger?.[level]?.(...args); } catch { /* diagnostics only */ }
  };

  function handle(signal) {
    // Duplicate delivery (or a second handled signal): one transition only.
    if (handledSignal) return { action: 'duplicate', signal, firstSignal: handledSignal };
    handledSignal = signal;
    const exitCode = SHUTDOWN_EXIT_CODES[signal] ?? 1;

    // Nothing acquired yet (migration/refusal/after release): never invent a
    // run row. Preserve default signal semantics by exiting.
    if (!active || released) {
      const action = !active ? 'exit_no_active_run' : 'exit_after_release';
      safeLog('log', `[shutdown] ${signal} received (${action}); no RUNNING run owned by this process`);
      exit(exitCode);
      return { action, signal, exitCode };
    }

    const { runId, recorder } = active;
    const stopReason = `EXTERNAL_TERMINATION:${signal}`;
    let changes = 0;

    // 1. Evidence first, so it survives even if the release write fails.
    try {
      const snap = journal?.snapshot?.() ?? {};
      recorder.logDecision(runId, {
        subjectType: 'system_run',
        subjectId: runId,
        decision: RUN_SHUTDOWN_DECISION,
        reason: [
          `signal=${signal}`,
          `pid=${process.pid}`,
          `ppid=${process.ppid}`,
          `phase=${snap.phase ?? 'UNKNOWN'}`,
          `lastStage=${snap.lastStage ?? 'none'}`
        ].join('; ')
      });
    } catch (err) {
      safeLog('error', '[shutdown] could not persist termination decision:', err?.message ?? err);
    }

    // 2. Terminal transition, atomically conditioned on the row still being
    //    RUNNING: never overwrite an Owner-reclaimed or already-released row.
    try {
      changes = recorder.finishIfRunning(runId, { status: 'STOPPED', stopReason });
    } catch (err) {
      // Fail closed: the RUNNING row stays for Owner reclamation.
      safeLog('error', '[shutdown] could not release run; leaving RUNNING for Owner reclamation:', err?.message ?? err);
    }

    finalisedByShutdown = runId;
    try { journal?.noteShutdown({ signal, reason: stopReason, exitCode }); } catch { /* diagnostics only */ }
    safeLog('log', `[shutdown] ${signal}: run ${runId} ${changes === 1 ? 'released STOPPED' : 'was not RUNNING; left unchanged'}`);

    // 3. Stop the process now. Synchronous from step 2 to here: no pending
    //    continuation can run and overwrite the terminal state.
    exit(exitCode);
    return { action: 'stopped', signal, exitCode, runId, changes };
  }

  function onRunAcquired({ runId, mode = null, recorder, storage } = {}) {
    let startedAt = null;
    try { startedAt = storage?.get?.('SELECT started_at FROM system_runs WHERE id = ?', [runId])?.started_at ?? null; } catch { /* diagnostics only */ }
    active = { runId, mode, recorder, storage, startedAt };
    released = false;
    finalisedByShutdown = null;
    handledSignal = null;
    if (journalDir) {
      try { journal = journalFactory({ dir: journalDir, runId, mode, startedAt, now }); } catch { journal = null; }
    }
    safeLog('log', `[shutdown] run acquired ${runId} (pid ${process.pid}, ppid ${process.ppid})`);
  }

  function onRunReleased({ runId, status = null } = {}) {
    if (!active || active.runId !== runId) return;
    released = true;
    try { journal?.noteRelease(status); } catch { /* diagnostics only */ }
  }

  function dispose() {
    for (const { signal, listener } of installed ?? []) {
      try { process.removeListener(signal, listener); } catch { /* ignore */ }
    }
    installed = null;
  }

  function install() {
    if (installed) return dispose;
    installed = signals.map((signal) => {
      const listener = () => { handle(signal); };
      process.on(signal, listener);
      return { signal, listener };
    });
    return dispose;
  }

  return {
    handle,
    install,
    dispose,
    onRunAcquired,
    onRunReleased,
    notePhase: (phase) => { try { journal?.notePhase(phase); } catch { /* diagnostics only */ } },
    noteStage: (stage) => { try { journal?.noteStage(stage); } catch { /* diagnostics only */ } },
    isFinalised: (runId) => finalisedByShutdown === runId,
    snapshot: () => ({
      activeRunId: active?.runId ?? null,
      released,
      finalisedByShutdown,
      handledSignal,
      journal: journal?.snapshot?.() ?? null
    })
  };
}
