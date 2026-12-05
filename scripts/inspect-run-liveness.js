#!/usr/bin/env node
/**
 * READ-ONLY liveness diagnostics for RUNNING autonomous runs.
 *
 * ADR-0024 is unchanged: this script NEVER reclaims, NEVER infers staleness
 * from age, and NEVER changes a row. It reports what the per-run process
 * journal (data/run_diagnostics/<runId>.json) says about each RUNNING row:
 *
 *   ALIVE            the recorded owner process still exists
 *   SUSPECTED_STALE  the recorded process is gone (or recorded its own
 *                    shutdown); a candidate for explicit Owner reclamation
 *   UNKNOWN          no journal / another host / inconsistent evidence
 *
 *   node scripts/inspect-run-liveness.js
 *   node scripts/inspect-run-liveness.js --json
 *   node scripts/inspect-run-liveness.js --run-id <id>
 *
 * A run that predates the journal (e.g. 2026-12-02's bb9ef82e-...) reports
 * UNKNOWN: process identity simply is not available, so the Owner must verify
 * manually before reclaiming. This script never does that for them.
 */
import { createStorage } from '../src/storage/index.js';
import { config } from '../src/config/index.js';
import { assessRunLiveness, assessRunningRows, formatLivenessLine } from '../src/state/runLiveness.js';
import { readRunJournal } from '../src/diagnostics/runProcessJournal.js';

function parseArgs(argv) {
  const out = { json: false, list: false, runId: null };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--list') out.list = true;
    else if (a === '--json') out.json = true;
    else if (a === '--run-id') out.runId = argv[++i];
    else { console.error(`unknown argument: ${a}`); process.exitCode = 2; return null; }
  }
  return out;
}

const args = parseArgs(process.argv.slice(2));
if (args) {
  const storage = createStorage();
  try {
    const assessments = args.runId
      ? (() => {
          const run = storage.get('SELECT id, mode, status, started_at FROM system_runs WHERE id = ?', [args.runId]);
          if (!run) return [];
          return [assessRunLiveness({ run, journal: readRunJournal(config.runDiagnosticsDir, run.id) })];
        })()
      : assessRunningRows({ storage, journalDir: config.runDiagnosticsDir });

    if (args.json) {
      console.log(JSON.stringify({ journalDir: config.runDiagnosticsDir, assessments }, null, 2));
    } else if (assessments.length === 0) {
      console.log(args.runId ? `No system_runs row with id ${args.runId}.` : 'No RUNNING autonomous runs.');
    } else {
      console.log(`journal dir: ${config.runDiagnosticsDir}`);
      for (const a of assessments) console.log(formatLivenessLine(a));
      console.log('\nThis report is advisory only. Reclamation remains an explicit Owner action:');
      console.log('  node scripts/reclaim-autonomous-run.js --run-id <id> --actor OWNER --reason "<why>"');
      console.log('Confirm the recorded process is gone BEFORE reclaiming a live-looking row.');
    }
  } catch (err) {
    console.error(`Failed: ${err?.message ?? err}`);
    process.exitCode = 1;
  } finally {
    storage.close();
  }
}
