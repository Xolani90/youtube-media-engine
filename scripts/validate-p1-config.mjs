#!/usr/bin/env node
// Read-only P1 operator-configuration check (B-09).
//
//   node scripts/validate-p1-config.mjs [--require-live-ready]
//     [--credibility <path>] [--classification <path>] [--feeds <path>]
//
// Loads the three P1 operator configs through the existing validators.
// Writes nothing, makes no network request, opens no database.
//
// Exit codes:
//   0  structurally valid (and, with --require-live-ready, live-ready)
//   1  a config failed structural validation, or --require-live-ready was
//      given and the configuration is not sufficient for a COMPLETE run
//      (the shipped empty configs are the expected fail-closed example)
import { checkP1OperatorConfig } from '../src/discovery/p1/operatorConfigCheck.js';

const args = process.argv.slice(2);
const opt = (name) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : undefined;
};
const requireLive = args.includes('--require-live-ready');

const report = checkP1OperatorConfig({
  credibilityPath: opt('--credibility'),
  classificationPath: opt('--classification'),
  feedsPath: opt('--feeds'),
});

for (const c of report.checks) console.log(`${c.status}\t${c.id}\t${c.detail}`);
console.log(
  `summary\tok=${report.ok}\treadyForLiveComplete=${report.readyForLiveComplete}\t`
  + `credibilityConfigured=${report.credibilityConfigured}\t`
  + `classificationConfigured=${report.classificationConfigured}\tfeedCount=${report.feedCount}`,
);
if (!report.readyForLiveComplete) {
  console.log('note\tNOT live-ready: operator attestations (rubric/attestor/scores, OD-12 domains, feed allowlist, ToS confirmation) are required before any live P1 run. See AME_P1_OPERATOR_CONFIGURATION_GUIDE.md.');
}

if (!report.ok || (requireLive && !report.readyForLiveComplete)) process.exit(1);
