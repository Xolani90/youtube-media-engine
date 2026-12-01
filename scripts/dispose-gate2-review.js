#!/usr/bin/env node
// Rejects or blocks a Gate 2 NEEDS_REVIEW content_version (ADR-0032 amendment A3).
//
//   node scripts/dispose-gate2-review.js --content-version <id> --disposition REJECTED|BLOCKED --by <who> --reason "<why>"
//
// A thin wrapper over disposeGate2Review() (src/compliance/disposition.js),
// which owns every rule: only an open Gate 2 review can be disposed of, at
// most once, and the item becomes terminal. Uses config.sqlitePath
// (SQLITE_PATH or data/media-engine.db) and never creates a database. Never
// publishes, never calls a provider.
//
// Exit codes: 0 disposed; 1 operational refusal (not a Gate 2 review, not in
// NEEDS_REVIEW, already disposed, unknown content version); 2 usage error,
// missing database or migration 0036 not applied.
import fs from 'node:fs';
import { createStorage } from '../src/storage/index.js';
import { config } from '../src/config/index.js';
import { disposeGate2Review, DISPOSITION, DISPOSITION_OUTCOME } from '../src/compliance/disposition.js';

const REQUIRED_MIGRATION = '0036_gate2_evaluation_records_and_dispositions.sql';
const USAGE = 'usage: node scripts/dispose-gate2-review.js --content-version <id> --disposition REJECTED|BLOCKED --by <who> --reason "<why>"';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

function main() {
  const contentVersionId = arg('content-version');
  const disposition = arg('disposition');
  const initiatedBy = arg('by');
  const reason = arg('reason');
  if (!contentVersionId || !disposition || !initiatedBy || !reason) {
    console.error(USAGE);
    return 2;
  }
  if (!Object.values(DISPOSITION).includes(disposition)) {
    console.error(`invalid --disposition "${disposition}": must be one of ${Object.values(DISPOSITION).join(', ')}`);
    console.error(USAGE);
    return 2;
  }
  if (!fs.existsSync(config.sqlitePath)) {
    console.error(`database ${config.sqlitePath} does not exist`);
    return 2;
  }

  const storage = createStorage(config);
  try {
    const hasLedger = storage.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations'")
      && storage.get('SELECT id FROM schema_migrations WHERE id = ?', [REQUIRED_MIGRATION]);
    if (!hasLedger) {
      console.error(`database ${config.sqlitePath} does not have migration ${REQUIRED_MIGRATION}: run "npm run migrate" first`);
      return 2;
    }
    const out = disposeGate2Review({ storage, contentVersionId, disposition, initiatedBy, reason });
    console.log(`database: ${config.sqlitePath}`);
    console.log(`outcome: ${out.outcome}${out.reason ? ` (${out.reason})` : ''}`);
    if (out.outcome === DISPOSITION_OUTCOME.DISPOSED) {
      console.log(`  state: NEEDS_REVIEW -> ${out.resultingState}`);
      console.log(`  disposition: ${out.dispositionId} (answers Gate 2 record ${out.priorRecordId})`);
      return 0;
    }
    return out.outcome === DISPOSITION_OUTCOME.INVALID_REQUEST ? 2 : 1;
  } finally {
    storage.close();
  }
}

process.exitCode = main();
