#!/usr/bin/env node
/**
 * Operator-only publication reconciliation (B7).
 *
 * This CLI is deliberately NOT part of the autonomous run. It never calls a
 * provider, never uses credentials, never retries an AMBIGUOUS attempt and
 * never authorizes or performs a publication. It only reads persisted evidence
 * and, when an operator supplies EXPLICIT provider-confirmed evidence, records
 * that evidence consistently in the donor-derived upload ledger and the
 * existing publications row. content_versions.state is never transitioned.
 *
 * Usage:
 *   node scripts/reconcile-publication.js --list [--db <path>] [--content-version <id>] [--provider <id>] [--json]
 *   node scripts/reconcile-publication.js --publication-id <id> --operator <name> \
 *        --reason <why> --confirmed-status SUCCESS|EXPLICIT_FAILURE|AMBIGUOUS \
 *        --evidence-source <source> --confirmed-at <ISO-8601 UTC> \
 *        [--provider-item-id <id>] [--provider-url <url>] [--detail <text>] \
 *        [--db <path>] [--json]
 *
 * Exit codes: 0 = listed/applied, 1 = refused or failed, 2 = usage error.
 */
import { pathToFileURL } from 'node:url';
import { createStorage } from '../src/storage/index.js';
import { buildReconciliationReport, recordOperatorReconciliation } from '../src/publication/reconciliation.js';
import { UPLOAD_LEDGER_STATUS } from '../src/publication/uploadLedger.js';

export const USAGE = `Usage:
  node scripts/reconcile-publication.js --list [--db <path>] [--content-version <id>] [--provider <id>] [--json]
  node scripts/reconcile-publication.js --publication-id <id> --operator <name> --reason <why>
    --confirmed-status SUCCESS|EXPLICIT_FAILURE|AMBIGUOUS --evidence-source <source>
    --confirmed-at <ISO-8601 UTC> [--provider-item-id <id>] [--provider-url <url>] [--detail <text>]
    [--db <path>] [--json]`;

const VALUE_FLAGS = Object.freeze({
  '--db': 'dbPath',
  '--content-version': 'contentVersionId',
  '--provider': 'provider',
  '--publication-id': 'publicationId',
  '--operator': 'operator',
  '--reason': 'reason',
  '--confirmed-status': 'confirmedStatus',
  '--evidence-source': 'evidenceSource',
  '--confirmed-at': 'confirmedAt',
  '--provider-item-id': 'providerItemId',
  '--provider-url': 'providerUrl',
  '--detail': 'detail'
});

const CONFIRMED_STATUSES = new Set([
  UPLOAD_LEDGER_STATUS.SUCCESS,
  UPLOAD_LEDGER_STATUS.EXPLICIT_FAILURE,
  UPLOAD_LEDGER_STATUS.AMBIGUOUS
]);

export function parseArgs(argv) {
  const args = { list: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const flag = argv[i];
    if (flag === '--list') { args.list = true; continue; }
    if (flag === '--json') { args.json = true; continue; }
    const key = VALUE_FLAGS[flag];
    if (!key) throw new Error(`unknown argument: ${flag}`);
    const value = argv[++i];
    if (value === undefined || value.startsWith('--')) throw new Error(`${flag} requires a value`);
    args[key] = value;
  }

  if (!args.list && !args.publicationId) {
    throw new Error('choose --list or supply --publication-id');
  }
  if (args.list && (args.publicationId || args.operator || args.reason || args.confirmedStatus || args.evidenceSource || args.confirmedAt)) {
    throw new Error('--list is read-only; do not supply evidence flags');
  }
  if (!args.list) {
    for (const [flag, key] of [
      ['--publication-id', 'publicationId'], ['--operator', 'operator'], ['--reason', 'reason'],
      ['--confirmed-status', 'confirmedStatus'], ['--evidence-source', 'evidenceSource'], ['--confirmed-at', 'confirmedAt']
    ]) {
      if (!args[key]) throw new Error(`${flag} is required`);
    }
    if (!CONFIRMED_STATUSES.has(args.confirmedStatus)) {
      throw new Error('--confirmed-status must be SUCCESS, EXPLICIT_FAILURE or AMBIGUOUS');
    }
  }
  return args;
}

function printList(report, json, stdout) {
  if (json) { stdout(JSON.stringify(report, null, 2)); return; }
  if (report.length === 0) { stdout('No publications require reconciliation.'); return; }
  for (const r of report) {
    stdout([
      r.publicationId,
      r.status,
      r.provider,
      `artifact=${r.artifactSha256 ?? r.artifactIdentityProblem ?? 'unavailable'}`,
      `ledger=${r.ledgerStatus ?? 'none'}`,
      `confirmedItem=${r.confirmedLedgerItemId ?? 'none'}`,
      `resumable=${r.resumableSession ? r.resumableSession.sessionUri : 'none'}`,
      'autoRetryAllowed=false',
      'requiresOperatorEvidence=true'
    ].join('\t'));
  }
}

export async function runCli(argv, {
  stdout = console.log,
  stderr = console.error,
  storageFactory = createStorage,
  nowISO = () => new Date().toISOString(),
  videoQcOptions = {}
} = {}) {
  let args;
  try {
    args = parseArgs(argv);
  } catch (err) {
    stderr(`usage error: ${err.message}`);
    stderr(USAGE);
    return 2;
  }

  const storage = args.dbPath
    ? storageFactory({ storageDriver: 'sqlite', sqlitePath: args.dbPath })
    : storageFactory();
  try {
    await storage.migrate();

    if (args.list) {
      printList(buildReconciliationReport({
        storage,
        contentVersionId: args.contentVersionId ?? null,
        provider: args.provider ?? null
      }), args.json, stdout);
      return 0;
    }

    const evidence = { source: args.evidenceSource, confirmedAt: args.confirmedAt };
    if (args.providerItemId) evidence.providerItemId = args.providerItemId;
    if (args.providerUrl) evidence.providerUrl = args.providerUrl;
    if (args.detail) evidence.detail = args.detail;

    const result = recordOperatorReconciliation({
      storage,
      publicationId: args.publicationId,
      operator: args.operator,
      reason: args.reason,
      confirmedStatus: args.confirmedStatus,
      evidence,
      nowISO,
      videoQcOptions
    });

    if (result.outcome !== 'RECONCILED') {
      const reason = result.reason ?? result.outcome;
      if (args.json) stdout(JSON.stringify(result, null, 2));
      else stderr(`Reconciliation refused: ${reason}`);
      return 1;
    }

    if (args.json) stdout(JSON.stringify(result, null, 2));
    else stdout(`Reconciled ${result.publication.id}: ${args.confirmedStatus} recorded; publication=${result.publication.status}; lifecycle state unchanged.`);
    return 0;
  } catch (err) {
    stderr(`Failed: ${err.message}`);
    return 1;
  } finally {
    storage.close();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  runCli(process.argv.slice(2)).then((code) => { process.exitCode = code; });
}
