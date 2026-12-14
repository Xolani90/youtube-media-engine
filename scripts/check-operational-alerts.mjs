#!/usr/bin/env node
// Local operational alert check (B-17). Dormant by default.
//
//   node scripts/check-operational-alerts.mjs [--db <path>] [--backup <path>]
//     [--send] [--dry-run]
//
// Reads the database READ-ONLY (never through the migrating storage
// driver), prints a local report, and exits 1 when any critical alert
// fires. External delivery happens ONLY with --send AND the
// operator-supplied AME_ALERT_WEBHOOK_URL environment variable; without
// both, nothing leaves the machine. No account or destination is created.
import {
  buildAlertSnapshot, evaluateOperationalAlerts, formatAlertReport, deliverAlerts,
} from '../src/diagnostics/operationalAlerts.js';
import { config } from '../src/config/index.js';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : undefined;
};

const dbPath = opt('--db') ?? config.sqlitePath;
const backupPath = opt('--backup') ?? null;
const snapshot = buildAlertSnapshot(dbPath, {
  limits: config.costLimits,
  backupPath,
});
if (backupPath) snapshot.backupPathRequested = true;
const alerts = evaluateOperationalAlerts(snapshot);
console.log(formatAlertReport(alerts, snapshot));

if (args.includes('--send')) {
  const result = await deliverAlerts(alerts, {
    webhookUrl: process.env.AME_ALERT_WEBHOOK_URL || null,
  });
  console.log(`delivery\t${JSON.stringify(result)}`);
} else {
  console.log('delivery\tdormant (pass --send with AME_ALERT_WEBHOOK_URL set by the operator to enable)');
}

process.exit(alerts.some((a) => a.severity === 'critical') ? 1 : 0);
