// Test helper (NOT a test: not matched by the `tests/*/*.test.js` glob).
// Runs the REAL autonomous entrypoint with the graceful-shutdown supervisor in
// a separate OS process, acquires the single-run guard, then waits forever in
// Discovery so the parent can deliver a signal.
//
// env: SQLITE_PATH (temp DB), RUN_DIAGNOSTICS_DIR (temp journal dir),
//      RUN_MODE=SIMULATION, AUTONOMOUS_ENABLED=false
//
// Prints `[shutdown] run acquired <id>` (from the supervisor) before
// `IN_DISCOVERY`, so the parent can order the signal deterministically.
import { createStorage } from '../../../src/storage/index.js';
import { config } from '../../../src/config/index.js';
import { runAutonomousEntrypoint } from '../../../src/index.js';
import { createRunShutdownSupervisor } from '../../../src/state/runShutdown.js';

const storage = createStorage();
const shutdown = createRunShutdownSupervisor({ journalDir: config.runDiagnosticsDir });
shutdown.install();

const never = new Promise(() => {});
// Keep the event loop alive while Discovery waits: a bare pending
// promise holds no libuv handle, so Node would drain the loop and exit
// (unsettled top-level await, exit 13) before any signal could arrive —
// first reproduced on POSIX/WSL 2026-12-08 (sigprobe). The supervisor's
// handler exits the process directly, so this interval never delays it.
const keepAlive = setInterval(() => {}, 1000);

const source = {
  id: 'shutdown-child-feed',
  async fetchCandidates() {
    console.log('IN_DISCOVERY');
    await never; // ended only by a signal delivered to this process
    return { candidates: [], failures: [] };
  },
  normalize: (raw) => raw
};

try {
  await runAutonomousEntrypoint({
    storage,
    shutdown,
    llmRouter: { async complete() { throw new Error('child helper: no LLM expected'); } },
    discovery: { opportunitySource: source, rawFeatures: () => { throw new Error('child helper: no features expected'); } },
    research: { sourceProvider: { id: 'none', async discoverCandidates() { return { candidates: [], failures: [] }; } } }
  });
  console.log('CHILD_RETURNED');
} catch (err) {
  console.log('CHILD_ERROR ' + String(err?.message ?? err));
  process.exitCode = 1;
} finally {
  clearInterval(keepAlive);
  shutdown.dispose();
  storage.close();
}
