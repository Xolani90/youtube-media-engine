import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

// GitHub Actions runs each `run:` block under `bash -eo pipefail` by
// default. If the "Run autonomous entrypoint" step just did
// `node src/index.js; code=$?`, a non-zero exit from node would terminate
// the step immediately (via `set -e`) before `code=$?` ever ran, and the
// step would fail without the subsequent diagnostic step (and whatever
// SQLite checkpoint/persistence src/index.js already performed before
// exiting) ever getting a chance to run. This guards against that
// regression: the entrypoint step must disable errexit around the node
// invocation, capture the exit code immediately, restore errexit, and
// defer the real pass/fail decision to a final reporting step. Persistence is
// NOT bypassed by always(): it needs positive evidence (exit 0 and a verified
// COMPLETED run). Every non-zero exit, INCLUDING the ADR-0024 refusal (3), and
// an empty code (killed / timed-out / cancelled step) fails the job.

const workflowPath = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  '..', '..', '.github', 'workflows', 'scheduled-run.yml'
);

const yaml = readFileSync(workflowPath, 'utf8');

function stepBlock(name) {
  const startMarker = `- name: ${name}`;
  const start = yaml.indexOf(startMarker);
  assert.notEqual(start, -1, `workflow must contain a step named "${name}"`);
  const nextStep = yaml.indexOf('\n      - name:', start + startMarker.length);
  return yaml.slice(start, nextStep === -1 ? yaml.length : nextStep);
}

test('entrypoint step disables errexit before node and captures the exit code immediately', () => {
  const entrypoint = stepBlock('Run autonomous entrypoint (SIMULATION)');
  // The step's leading comment prose also mentions `set +e`/`set -e`
  // descriptively -- only the actual `run:` script (after the last
  // "run:" marker in this block) reflects real shell command order.
  const script = entrypoint.slice(entrypoint.lastIndexOf('run:'));

  const setPlusE = script.indexOf('set +e');
  const nodeCall = script.indexOf('node src/index.js');
  const captureCode = script.indexOf('code=$?');
  const setMinusE = script.indexOf('set -e', setPlusE + 'set +e'.length);

  assert.notEqual(setPlusE, -1, 'errexit must be disabled (set +e) before invoking node');
  assert.notEqual(nodeCall, -1, 'workflow must run the autonomous entrypoint');
  assert.notEqual(captureCode, -1, 'workflow must capture $? from the node invocation');
  assert.notEqual(setMinusE, -1, 'errexit must be restored (set -e) after capturing the exit code');

  assert.ok(setPlusE < nodeCall, 'set +e must come before node is invoked, or a non-zero exit could still abort the step early');
  assert.ok(nodeCall < captureCode, 'the exit code must be captured after node runs');
  assert.ok(
    captureCode < setMinusE,
    '$? must be captured immediately after node, before errexit is restored, or the captured value could be clobbered'
  );
});

test('entrypoint step exposes the captured exit code as a step output instead of failing the step', () => {
  const entrypoint = stepBlock('Run autonomous entrypoint (SIMULATION)');

  assert.match(entrypoint, /id:\s*run_app/, 'entrypoint step needs an id so later steps can read its output');
  assert.match(
    entrypoint,
    /echo\s+"code=\$code"\s*>>\s*"\$GITHUB_OUTPUT"/,
    'captured exit code must be written to GITHUB_OUTPUT'
  );

  // The old bug pattern re-exits the step with the raw application code
  // (`exit "$code"`), which fails the step and skips everything after it.
  // The fixed step must not do this any more.
  assert.doesNotMatch(
    entrypoint,
    /\n\s*exit\s+"\$code"\s*\n/,
    'entrypoint step must not exit non-zero on the application exit code -- that would skip the diagnostic/persistence steps below'
  );
});

test('exit code 3 (ADR-0024 refusal) is still recognized by the entrypoint step, but reported as an error, not as expected', () => {
  const entrypoint = stepBlock('Run autonomous entrypoint (SIMULATION)');
  assert.match(
    entrypoint,
    /\[\s*"\$code"\s*-eq\s*3\s*\]/,
    'exit code 3 (REFUSED_EXIT_CODE) must still be checked'
  );
  assert.match(entrypoint, /::error::Invocation refused/, 'a refusal is annotated as an error');
  assert.doesNotMatch(entrypoint, /Treating as expected, not a failure/, 'refusal must no longer be presented as a non-failure');
});

test('entrypoint step removes any old result file and records the UTC start time before node runs', () => {
  const script = stepBlock('Run autonomous entrypoint (SIMULATION)');
  const body = script.slice(script.lastIndexOf('run:'));
  const rm = body.indexOf('rm -f');
  const assign = body.search(/started_at="\$\(date -u\b[^)]*\)"/);
  const truncate = body.indexOf('started_at="${started_at:0:23}Z"');
  const output = body.search(/echo\s+"started_at=\$started_at"\s*>>\s*"\$GITHUB_OUTPUT"/);
  const nodeCall = body.indexOf('node src/index.js');
  assert.ok(rm !== -1, 'the stale result file is removed with rm -f');
  assert.notEqual(assign, -1, 'started_at is assigned with date -u');
  assert.notEqual(truncate, -1, 'the timestamp is truncated with ${started_at:0:23}Z');
  assert.notEqual(output, -1, 'the truncated timestamp is written to $GITHUB_OUTPUT');
  assert.notEqual(nodeCall, -1, 'node src/index.js is present');
  assert.ok(rm < assign && assign < truncate && truncate < output && output < nodeCall, 'order: rm -f, generate, truncate, write output, then node src/index.js');
  assert.match(body, /AME_RUN_RESULT_FILE:\?/, 'a missing result path fails the step instead of being ignored');
});

test('the result path is unique per run id and attempt and defined before the entrypoint step', () => {
  const prep = stepBlock('Prepare run-completion evidence path');
  assert.match(prep, /ame-run-result-\$\{GITHUB_RUN_ID\}-\$\{GITHUB_RUN_ATTEMPT\}\.json/);
  assert.match(prep, /RUNNER_TEMP/);
  assert.ok(yaml.indexOf('- name: Prepare run-completion evidence path') < yaml.indexOf('- name: Run autonomous entrypoint (SIMULATION)'));
});

test('diagnostic step runs AFTER the cache save, under !cancelled(), and its failures are not hidden', () => {
  const entrypointIndex = yaml.indexOf('- name: Run autonomous entrypoint (SIMULATION)');
  const saveIndex = yaml.indexOf('- name: Save run-state cache (SQLite + generated media)');
  const diagnosticIndex = yaml.indexOf('- name: Research source-level diagnostic');
  const reportIndex = yaml.indexOf('- name: Report application exit status');

  assert.notEqual(diagnosticIndex, -1, 'workflow must still run the research source-level diagnostic step');
  assert.ok(entrypointIndex < saveIndex && saveIndex < diagnosticIndex, 'diagnostic comes after the save sequence');
  assert.ok(diagnosticIndex < reportIndex, 'final status report must come after the diagnostic step');

  const diagnosticBlock = stepBlock('Research source-level diagnostic');
  assert.match(diagnosticBlock, /\n {8}if:\s*\$\{\{\s*!cancelled\(\)\s*\}\}/, 'runs on failed runs, not after cancellation');
  assert.doesNotMatch(diagnosticBlock, /continue-on-error/, 'diagnostic failures must stay visible');
  assert.doesNotMatch(diagnosticBlock, /always\(\)/);
});

test('final status step is the only always() step and fails on code 3, empty and every non-zero code', () => {
  const reportBlock = stepBlock('Report application exit status');

  assert.match(reportBlock, /if:\s*always\(\)/, 'final report step must run even if an earlier step failed');
  assert.match(reportBlock, /steps\.run_app\.outputs\.code/, 'final report step must read the exit code captured by the entrypoint step');
  assert.match(reportBlock, /steps\.sqlite_cache_save\.outcome/, 'a green job requires the verified save to have succeeded');

  assert.match(reportBlock, /\[ -z "\$code" \]/, 'an empty code is handled explicitly');
  assert.match(reportBlock, /exit 3/, 'a refusal exits with 3');
  assert.match(reportBlock, /exit\s+"\$code"/, 'any other non-zero code is re-emitted');
  assert.doesNotMatch(reportBlock, /-eq\s*0\s*\]\s*\|\|\s*\[[^\n]*-eq\s*3/, 'codes 0 and 3 must NOT be treated as one success branch');

  const alwaysSteps = [...yaml.matchAll(/- name: ([^\n]+)\n(?:(?: {8}#[^\n]*\n)*) {8}(?:id: [^\n]+\n(?: {8}#[^\n]*\n)*)? {0,8}if: ([^\n]+)/g)]
    .filter((m) => /always\(\)/.test(m[2])).map((m) => m[1]);
  assert.deepEqual(alwaysSteps, ['Report application exit status'], 'only the reporting step may use always()');
});
