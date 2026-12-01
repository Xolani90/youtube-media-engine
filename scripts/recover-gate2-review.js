#!/usr/bin/env node
// Recovers a Gate 2 NEEDS_REVIEW content_version (ADR-0032 amendment A2).
//
//   node scripts/recover-gate2-review.js --content-version <id> --by <who> --reason "<why>"
//
// Re-runs all five Gate 2 rules. Moves the item back to FINAL_COMPLIANCE only if
// every rule passes and the new PASS verifies; otherwise nothing changes except
// one UNRESOLVED row in gate2_review_recoveries. Uses config.sqlitePath
// (SQLITE_PATH or data/media-engine.db). Never publishes, never calls a provider.
import fs from 'node:fs';
import { createStorage } from '../src/storage/index.js';
import { config } from '../src/config/index.js';
import { recoverGate2Review, RECOVERY_OUTCOME } from '../src/compliance/recovery.js';

function arg(name) {
  const i = process.argv.indexOf(`--${name}`);
  return i >= 0 ? process.argv[i + 1] : undefined;
}

const contentVersionId = arg('content-version');
const initiatedBy = arg('by');
const reason = arg('reason');
if (!contentVersionId || !initiatedBy || !reason) {
  console.error('usage: node scripts/recover-gate2-review.js --content-version <id> --by <who> --reason "<why>"');
  process.exit(2);
}

// Opening a missing path would silently create an empty database there (and
// the advice below would then migrate it). Refuse instead.
if (!fs.existsSync(config.sqlitePath)) {
  console.error(`database ${config.sqlitePath} does not exist`);
  process.exit(2);
}

const storage = createStorage(config);
try {
  const has = storage.get("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'gate2_review_recoveries'");
  if (!has) {
    console.error(`database ${config.sqlitePath} has no gate2_review_recoveries table: run "npm run migrate" first`);
    process.exit(2);
  }
  const out = recoverGate2Review({ storage, contentVersionId, initiatedBy, reason });
  console.log(`database: ${config.sqlitePath}`);
  console.log(`outcome: ${out.outcome}${out.reason ? ` (${out.reason})` : ''}${out.detail ? ` (${out.detail})` : ''}`);
  for (const r of out.ruleResults ?? []) console.log(`  ${r.rule_id}: ${r.result} -- ${r.reason}`);
  process.exitCode = out.outcome === RECOVERY_OUTCOME.RECOVERED ? 0 : 1;
} finally {
  storage.close();
}
