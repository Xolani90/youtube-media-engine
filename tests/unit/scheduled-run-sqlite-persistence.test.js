import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { readFileSync, mkdtempSync, writeFileSync, chmodSync, existsSync, statSync, copyFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import Database from 'better-sqlite3';
import { spawn } from 'node:child_process';
import { makeRunDb, buildEvidence } from '../helpers/system-run-fixture.js';
import { writeRunResultFile } from '../../src/autonomous/runResultFile.js';

// The scheduled workflow persists data/media-engine.db between GitHub
// Actions runs through the Actions cache. The cache is only a carrier
// between runs -- not a permanent external database -- so a miss must be
// survivable and a hit/miss must be visible in the log. These tests pin:
//   - restore happens before the autonomous entrypoint and targets the
//     configured SQLITE_PATH;
//   - a WAL checkpoint (TRUNCATE) happens before the save, and the save
//     happens after the run;
//   - NO persistence step runs under always(): checkpoint, completion gate,
//     integrity and save each require success() plus positive evidence (exit
//     0, then a verified COMPLETED run), so a failed, refused, killed,
//     timed-out or cancelled run never saves state;
//   - an incomplete checkpoint never results in a save.
// The checkpoint / entrypoint / report scripts are extracted from the
// workflow file and executed for real (POSIX shell required; skipped on
// win32, like the other shell-dependent tests in this repo).

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const yaml = readFileSync(path.join(REPO, '.github', 'workflows', 'scheduled-run.yml'), 'utf8');

const SKIP_NO_POSIX = process.platform === 'win32' ? 'requires a POSIX shell (bash)' : false;

const ENTRYPOINT = 'Run autonomous entrypoint (SIMULATION)';
const DIAGNOSTIC = 'Research source-level diagnostic';
const GATE = 'Verify run completion before save';
const RESTORE = 'Restore run-state cache (SQLite + generated media)';
const RESTORE_REPORT = 'Report SQLite cache restore result';
const CHECKPOINT = 'Checkpoint SQLite WAL before saving';
const INTEGRITY = 'Verify persisted state integrity before save';
const SAVE = 'Save run-state cache (SQLite + generated media)';
const FINAL_REPORT = 'Report application exit status';
const CACHE_VERIFY = 'Verify run-state cache entry was persisted';

function stepBlock(name) {
  const startMarker = `- name: ${name}`;
  const start = yaml.indexOf(startMarker);
  assert.notEqual(start, -1, `workflow must contain a step named "${name}"`);
  const nextStep = yaml.indexOf('\n      - name:', start + startMarker.length);
  return yaml.slice(start, nextStep === -1 ? yaml.length : nextStep);
}

// The step's `run: |` script, de-indented the way GitHub Actions hands it
// to the shell (block scalar indentation of 10 spaces for step-level run).
function runScript(name) {
  const block = stepBlock(name);
  const marker = '\n        run: |\n';
  const at = block.indexOf(marker);
  assert.notEqual(at, -1, `step "${name}" must have a multi-line run script`);
  return block
    .slice(at + marker.length)
    .split('\n')
    .map((line) => (line.startsWith('          ') ? line.slice(10) : line.trimStart()))
    .join('\n') + '\n';
}

function runBash(script, { env = {}, path: pathPrefix } = {}) {
  const mergedEnv = { ...process.env, ...env };
  if (pathPrefix) mergedEnv.PATH = `${pathPrefix}${path.delimiter}${process.env.PATH}`;
  // GitHub Actions' default shell for `run:` is `bash -e {0}` (and -o pipefail
  // when shell is unspecified). Use the same flags.
  return spawnSync('bash', ['-eo', 'pipefail', '-c', script], { cwd: REPO, env: mergedEnv, encoding: 'utf8' });
}

function tempDir() {
  return mkdtempSync(path.join(tmpdir(), 'sqlite-persist-'));
}

function outputsOf(file) {
  return existsSync(file) ? readFileSync(file, 'utf8') : '';
}

// ---------------------------------------------------------------- structure

test('steps are ordered: restore -> entrypoint -> checkpoint -> completion gate -> integrity -> save -> diagnostic -> final status', () => {
  const idx = (n) => yaml.indexOf(`- name: ${n}`);
  const order = [RESTORE, RESTORE_REPORT, ENTRYPOINT, CHECKPOINT, GATE, INTEGRITY, SAVE, DIAGNOSTIC, FINAL_REPORT].map(idx);
  order.forEach((i, n) => assert.notEqual(i, -1, `missing step #${n}`));
  for (let i = 1; i < order.length; i += 1) {
    assert.ok(order[i - 1] < order[i], `step ${i} must come after step ${i - 1}`);
  }
});

test('cache restore happens before the entrypoint and targets the configured SQLITE_PATH', () => {
  assert.match(
    yaml,
    /\n {6}SQLITE_PATH: \$\{\{ github\.workspace \}\}\/data\/media-engine\.db\n/,
    'job-level SQLITE_PATH convention must remain data/media-engine.db in the workspace'
  );
  const restore = stepBlock(RESTORE);
  assert.match(restore, /uses:\s*actions\/cache\/restore@v4/, 'restore must use the restore-only action so save can be a separate always() step');
  // The SQLite file and the generated media it points at travel in ONE cache entry, all via job-level env vars.
  assert.match(restore, /path:\s*\|\s*\n\s*\$\{\{ env\.SQLITE_PATH \}\}\n\s*\$\{\{ env\.MEDIA_ARTIFACTS_DIR \}\}\n\s*\$\{\{ env\.ASSET_DOWNLOAD_DIR \}\}/, 'restore paths must be the configured SQLITE_PATH plus the media/asset dirs, not hard-coded paths');
  assert.match(restore, /key:\s*media-engine-sqlite-\$\{\{ github\.run_id \}\}-\$\{\{ github\.run_attempt \}\}/, 'key must be unique per run/attempt (cache entries are immutable)');
  assert.match(restore, /restore-keys:\s*\|\s*\n\s*media-engine-sqlite-\s*$/m, 'restore-keys must fall back to the most recent entry with the shared prefix');
  assert.ok(yaml.indexOf(`- name: ${RESTORE}`) < yaml.indexOf(`- name: ${ENTRYPOINT}`));
});

test('cache save uses the same paths and key scheme, after the run, and only on positive evidence from every gate', () => {
  const restore = stepBlock(RESTORE);
  const save = stepBlock(SAVE);
  assert.match(save, /uses:\s*actions\/cache\/save@v4/);
  assert.match(save, /path:\s*\|\s*\n\s*\$\{\{ env\.SQLITE_PATH \}\}\n\s*\$\{\{ env\.MEDIA_ARTIFACTS_DIR \}\}\n\s*\$\{\{ env\.ASSET_DOWNLOAD_DIR \}\}/);
  const key = (b) => b.match(/\n {10}key:\s*(.+)/)?.[1].trim();
  assert.equal(key(save), key(restore), 'save must write the key scheme that restore-keys reads');
  assert.match(save, /\n {8}if:\s*success\(\)\s*&&\s*steps\.sqlite_checkpoint\.outputs\.saveable\s*==\s*'true'\s*&&\s*steps\.run_completion\.outputs\.complete\s*==\s*'true'\s*&&\s*steps\.state_integrity\.outputs\.consistent\s*==\s*'true'/, 'save requires success() and a checkpoint, a verified completed run AND a passing integrity check');
  assert.match(save, /id:\s*sqlite_cache_save/, 'the save needs an id so the final report can require it');
  assert.ok(yaml.indexOf(`- name: ${ENTRYPOINT}`) < yaml.indexOf(`- name: ${SAVE}`));
});

test('checkpoint step runs only after a clean application exit (no always()) and gates the save', () => {
  const checkpoint = stepBlock(CHECKPOINT);
  assert.match(checkpoint, /id:\s*sqlite_checkpoint/);
  assert.match(checkpoint, /\n {8}if:\s*success\(\)\s*&&\s*steps\.run_app\.outputs\.code\s*==\s*'0'\s*\n/, 'checkpoint needs success() and application exit code 0');
  assert.match(checkpoint, /wal_checkpoint\(TRUNCATE\)/, 'WAL must be folded into the main file and truncated before the file is cached');
  assert.match(checkpoint, /if ! node --input-type=module/, 'node failure must be handled explicitly, not left to bash -e');
  const script = runScript(CHECKPOINT);
  const failBranchExit = script.indexOf('exit 1', script.indexOf('\nthen\n'));
  const saveableTrue = script.indexOf('saveable=true');
  assert.ok(failBranchExit !== -1 && failBranchExit < saveableTrue, 'the failure branch must exit 1 before saveable=true is ever written');
});

test('cache hit/miss is reported in the log, using the outputs that distinguish prefix restores', () => {
  const report = stepBlock(RESTORE_REPORT);
  assert.match(report, /steps\.sqlite_cache_restore\.outputs\.cache-matched-key/, 'a restore-keys hit is only visible through cache-matched-key');
  assert.match(report, /steps\.sqlite_cache_restore\.outputs\.cache-hit/);
  assert.match(report, /SQLite cache: HIT/);
  assert.match(report, /SQLite cache: MISS/);
});

test('Step 1 is preserved: entrypoint still records (not raises) the app exit code; final step still decides job status', () => {
  const entrypoint = stepBlock(ENTRYPOINT);
  assert.match(entrypoint, /id:\s*run_app/);
  assert.match(entrypoint, /echo\s+"code=\$code"\s*>>\s*"\$GITHUB_OUTPUT"/);
  assert.doesNotMatch(entrypoint, /\n\s*exit\s+"\$code"\s*\n/);
  const finalStep = stepBlock(FINAL_REPORT);
  assert.match(finalStep, /if:\s*always\(\)/);
  assert.match(finalStep, /exit\s+"\$code"/);
  assert.equal(
    yaml.indexOf('\n      - name:', yaml.indexOf(`- name: ${FINAL_REPORT}`)),
    -1,
    'the final status step must remain the last step in the job'
  );
});

test('no persistence step uses always() or cancelled(); each gates on success() plus positive evidence', () => {
  for (const name of [CHECKPOINT, GATE, INTEGRITY, SAVE]) {
    const block = stepBlock(name);
    // Strip comment lines: only real conditions count.
    const code = block.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n');
    assert.doesNotMatch(code, /always\(\)/, `${name}: always() is forbidden`);
    assert.doesNotMatch(code, /cancelled\(\)/, `${name}: cancelled() is forbidden`);
    assert.match(code, /\n {8}if:\s*success\(\)\s*&&/, `${name}: must be gated on success() && positive evidence`);
  }
  assert.match(stepBlock(GATE), /steps\.sqlite_checkpoint\.outputs\.saveable\s*==\s*'true'/);
  assert.match(stepBlock(INTEGRITY), /steps\.run_completion\.outputs\.complete\s*==\s*'true'/);
});

test('the completion gate step names the verifier, the result file and the recorded start time', () => {
  const gate = stepBlock(GATE);
  assert.match(gate, /id:\s*run_completion/);
  assert.match(gate, /node scripts\/verify-run-completion\.js --db "\$SQLITE_PATH" --result-file "\$AME_RUN_RESULT_FILE" --not-before "\$RUN_STARTED_AT"/);
  assert.match(gate, /RUN_STARTED_AT:\s*\$\{\{ steps\.run_app\.outputs\.started_at \}\}/);
  assert.match(gate, /sha256sum/, 'main-file hash is logged before and after the verifier');
});

// ---------------------------------------------------------------- behavior

// A DB in WAL mode whose committed rows still live only in the -wal file,
// held open by this process (as if the application had not closed cleanly).
function makeDbWithUncheckpointedWal(dir) {
  const dbPath = path.join(dir, 'data', 'media-engine.db');
  rmSync(path.join(dir, 'data'), { recursive: true, force: true });
  spawnSync('mkdir', ['-p', path.dirname(dbPath)]);
  const db = new Database(dbPath);
  db.pragma('journal_mode = WAL');
  db.pragma('wal_autocheckpoint = 0');
  db.exec('CREATE TABLE t (id INTEGER PRIMARY KEY, v TEXT)');
  const ins = db.prepare('INSERT INTO t (v) VALUES (?)');
  for (let i = 0; i < 50; i += 1) ins.run(`row-${i}`);
  return { db, dbPath };
}

test('checkpoint step folds the WAL into the main file so the main file alone carries all committed rows', { skip: SKIP_NO_POSIX }, () => {
  const dir = tempDir();
  const { db, dbPath } = makeDbWithUncheckpointedWal(dir);
  try {
    assert.ok(statSync(`${dbPath}-wal`).size > 0, 'precondition: committed data is only in the WAL');

    const out = path.join(dir, 'gh-output');
    const res = runBash(runScript(CHECKPOINT), { env: { SQLITE_PATH: dbPath, GITHUB_OUTPUT: out } });
    assert.equal(res.status, 0, `checkpoint step must succeed: ${res.stderr}`);
    assert.match(res.stdout, /\[sqlite-persistence\] wal_checkpoint\(TRUNCATE\): busy=0/);
    assert.match(outputsOf(out), /^saveable=true$/m);

    const walSize = existsSync(`${dbPath}-wal`) ? statSync(`${dbPath}-wal`).size : 0;
    assert.equal(walSize, 0, 'WAL must be truncated after the checkpoint');

    // What the cache would carry: the main file only.
    const copy = path.join(dir, 'restored.db');
    copyFileSync(dbPath, copy);
    const restored = new Database(copy, { readonly: true });
    assert.equal(restored.prepare('SELECT COUNT(*) AS n FROM t').get().n, 50);
    restored.close();
  } finally {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('checkpoint step with no database reports saveable=false, warns, and does not fail', { skip: SKIP_NO_POSIX }, () => {
  const dir = tempDir();
  try {
    const out = path.join(dir, 'gh-output');
    const res = runBash(runScript(CHECKPOINT), { env: { SQLITE_PATH: path.join(dir, 'data', 'missing.db'), GITHUB_OUTPUT: out } });
    assert.equal(res.status, 0);
    assert.match(res.stdout, /::warning::No SQLite database at SQLITE_PATH=/);
    assert.match(outputsOf(out), /^saveable=false$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('an incomplete (busy) checkpoint fails the step and never marks the database saveable', { skip: SKIP_NO_POSIX }, () => {
  const dir = tempDir();
  const { db, dbPath } = makeDbWithUncheckpointedWal(dir);
  // A reader holding an older snapshot while newer frames exist blocks a
  // TRUNCATE checkpoint from completing.
  const reader = new Database(dbPath);
  const writer = new Database(dbPath);
  try {
    const it = reader.prepare('SELECT id FROM t ORDER BY id').iterate();
    it.next();
    writer.pragma('wal_autocheckpoint = 0');
    writer.prepare('INSERT INTO t (v) VALUES (?)').run('newer-than-reader');

    const out = path.join(dir, 'gh-output');
    const res = runBash(runScript(CHECKPOINT), { env: { SQLITE_PATH: dbPath, GITHUB_OUTPUT: out } });
    assert.notEqual(res.status, 0, 'busy checkpoint must fail the step');
    assert.match(res.stdout + res.stderr, /busy=1|database busy/);
    assert.doesNotMatch(outputsOf(out), /saveable=true/, 'an incomplete checkpoint must not unlock the save');
    assert.match(outputsOf(out), /^saveable=false$/m);
    it.return();
  } finally {
    writer.close();
    reader.close();
    db.close();
    rmSync(dir, { recursive: true, force: true });
  }
}, { timeout: 30000 });

test('a node/SQLite failure during checkpoint (unreadable database) fails the step and never marks the database saveable', { skip: SKIP_NO_POSIX }, () => {
  const dir = tempDir();
  try {
    const dbPath = path.join(dir, 'media-engine.db');
    writeFileSync(dbPath, 'this is not a sqlite database'.repeat(100));
    const out = path.join(dir, 'gh-output');
    const res = runBash(runScript(CHECKPOINT), { env: { SQLITE_PATH: dbPath, GITHUB_OUTPUT: out } });
    assert.notEqual(res.status, 0, 'a failing checkpoint command must fail the step under bash -e');
    assert.match(res.stdout, /::error::SQLite WAL checkpoint did not complete/);
    assert.doesNotMatch(outputsOf(out), /saveable=true/);
    assert.match(outputsOf(out), /^saveable=false$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('after a NON-ZERO application exit the entrypoint step records the code, nothing becomes saveable, and the final step fails', { skip: SKIP_NO_POSIX }, () => {
  const dir = tempDir();
  try {
    // `node` stand-in that exits 1 for the application invocation only.
    const bin = path.join(dir, 'bin');
    spawnSync('mkdir', ['-p', bin]);
    writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nexit 1\n');
    chmodSync(path.join(bin, 'node'), 0o755);

    const out = path.join(dir, 'gh-output');
    const env = { GITHUB_OUTPUT: out, AME_RUN_RESULT_FILE: path.join(dir, 'result.json') };

    const entry = runBash(runScript(ENTRYPOINT), { env, path: bin });
    assert.equal(entry.status, 0, 'the entrypoint step itself must not fail on a non-zero app exit');
    assert.match(outputsOf(out), /^code=1$/m, 'the app exit code is still captured as the step output');
    assert.match(outputsOf(out), /^started_at=\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/m, 'UTC start time recorded before the app ran');
    assert.doesNotMatch(outputsOf(out), /saveable=true|complete=true|consistent=true/, 'a failed app run unlocks nothing');
    assert.equal(existsSync(path.join(dir, 'result.json')), false);

    // The checkpoint/gate/integrity/save steps carry `if:` conditions that require code == '0',
    // so for code=1 GitHub skips them (asserted structurally above). The final step fails red.
    const finalStep = runBash(runScript(FINAL_REPORT).replace('${{ steps.run_app.outputs.code }}', '1'), { env: { SAVE_OUTCOME: 'skipped' } });
    assert.equal(finalStep.status, 1, 'the final step re-emits the real application exit code');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('entrypoint step removes a stale result file from an earlier attempt before the app starts', { skip: SKIP_NO_POSIX }, () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'bin');
    spawnSync('mkdir', ['-p', bin]);
    writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(bin, 'node'), 0o755);
    const result = path.join(dir, 'result.json');
    writeFileSync(result, '{"runId":"stale"}');
    const res = runBash(runScript(ENTRYPOINT), { env: { GITHUB_OUTPUT: path.join(dir, 'o'), AME_RUN_RESULT_FILE: result }, path: bin });
    assert.equal(res.status, 0, res.stderr);
    assert.equal(existsSync(result), false, 'the stub app wrote nothing, so no result file may exist');
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('entrypoint step without AME_RUN_RESULT_FILE fails closed (no code is recorded)', { skip: SKIP_NO_POSIX }, () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'bin');
    spawnSync('mkdir', ['-p', bin]);
    writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nexit 0\n');
    chmodSync(path.join(bin, 'node'), 0o755);
    const out = path.join(dir, 'o');
    const env = { GITHUB_OUTPUT: out };
    delete process.env.AME_RUN_RESULT_FILE;
    const res = runBash(runScript(ENTRYPOINT), { env, path: bin });
    assert.notEqual(res.status, 0);
    assert.doesNotMatch(outputsOf(out), /^code=/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('interrupted run (entrypoint killed with SIGKILL): no code is recorded, nothing becomes saveable, the final step fails', { skip: SKIP_NO_POSIX }, async () => {
  const dir = tempDir();
  try {
    const bin = path.join(dir, 'bin');
    spawnSync('mkdir', ['-p', bin]);
    writeFileSync(path.join(bin, 'node'), '#!/bin/sh\nexec sleep 30\n');
    chmodSync(path.join(bin, 'node'), 0o755);
    const out = path.join(dir, 'gh-output');
    const child = spawn('bash', ['-eo', 'pipefail', '-c', runScript(ENTRYPOINT)], {
      cwd: REPO, detached: true, stdio: 'ignore',
      env: { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, GITHUB_OUTPUT: out, AME_RUN_RESULT_FILE: path.join(dir, 'result.json') }
    });
    await new Promise((r) => setTimeout(r, 400));
    process.kill(-child.pid, 'SIGKILL');
    await new Promise((r) => child.on('exit', r));
    assert.doesNotMatch(outputsOf(out), /^code=/m, 'a killed step records no exit code');
    assert.doesNotMatch(outputsOf(out), /saveable=true|complete=true|consistent=true/);
    const finalStep = runBash(runScript(FINAL_REPORT).replace('${{ steps.run_app.outputs.code }}', ''), { env: { SAVE_OUTCOME: 'skipped' } });
    assert.equal(finalStep.status, 1, 'empty code must fail the job');
    assert.match(finalStep.stdout, /No application exit code was recorded/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
}, { timeout: 20000 });

test('final report: 0 with a successful verified save is green; refusal, other codes, empty code and a missing save are red', { skip: SKIP_NO_POSIX }, () => {
  const script = runScript(FINAL_REPORT);
  const run = (code, saveOutcome) => runBash(script.replace('${{ steps.run_app.outputs.code }}', code), { env: { SAVE_OUTCOME: saveOutcome, VERIFY_OUTCOME: 'success', VERIFY_CACHE_HIT: 'true' } });
  assert.equal(run('0', 'success').status, 0, 'the only green path');
  assert.equal(run('3', 'skipped').status, 3, 'exit 3 refusal is NOT a successful run');
  assert.match(run('3', 'skipped').stdout, /REFUSED/);
  assert.equal(run('1', 'skipped').status, 1);
  assert.equal(run('137', 'skipped').status, 137);
  assert.equal(run('', 'skipped').status, 1, 'empty code is a failure');
  assert.equal(run('0', 'skipped').status, 1, 'exit 0 without a verified save is not a successful run');
  assert.equal(run('0', 'failure').status, 1);
});

test('cache verification: save-step success alone is never green; a missing, failed, skipped or non-exact lookup is red', { skip: SKIP_NO_POSIX }, () => {
  const script = runScript(FINAL_REPORT).replace('${{ steps.run_app.outputs.code }}', '0');
  const run = (verifyOutcome, hit) => runBash(script, { env: { SAVE_OUTCOME: 'success', VERIFY_OUTCOME: verifyOutcome, VERIFY_CACHE_HIT: hit } });
  assert.equal(run('success', 'true').status, 0, 'save success + exact cache hit is the only green path');
  for (const [outcome, hit] of [['success', 'false'], ['success', ''], ['failure', ''], ['failure', 'false'], ['skipped', ''], ['', ''], ['cancelled', '']]) {
    const r = run(outcome, hit);
    assert.equal(r.status, 1, `verify outcome=${JSON.stringify(outcome)} cache-hit=${JSON.stringify(hit)} must be red`);
    assert.match(r.stdout, /could not be confirmed/);
  }
  // Absent env vars entirely (e.g. step removed from the workflow) also fail closed.
  assert.equal(runBash(script, { env: { SAVE_OUTCOME: 'success' } }).status, 1);
});

test('cache verification step: exact key and paths as the save, lookup-only, fail-on-cache-miss, no restore-keys, gated on a successful save', () => {
  const save = stepBlock(SAVE);
  const verify = stepBlock(CACHE_VERIFY);
  const field = (b, k) => b.match(new RegExp(`\\n {10}${k}:\\s*(.+)`))?.[1].trim();
  assert.match(verify, /uses:\s*actions\/cache\/restore@v4/);
  assert.match(verify, /id:\s*sqlite_cache_verify/);
  assert.equal(field(verify, 'key'), field(save, 'key'));
  assert.equal(field(verify, 'lookup-only'), 'true');
  assert.equal(field(verify, 'fail-on-cache-miss'), 'true');
  assert.doesNotMatch(verify.split('\n').filter((l) => !/^\s*#/.test(l)).join('\n'), /restore-keys/);
  const paths = (b) => b.match(/path:\s*\|\s*\n((?:\s+\$\{\{ env\.\w+ \}\}\n?)+)/)?.[1].trim().split(/\s+/).join(' ');
  assert.ok(paths(save));
  assert.equal(paths(verify), paths(save));
  assert.match(verify, /\n {8}if:\s*success\(\)\s*&&\s*steps\.sqlite_cache_save\.outcome\s*==\s*'success'\s*\n/);
  const idx = (n) => yaml.indexOf(`- name: ${n}`);
  assert.ok(idx(SAVE) < idx(CACHE_VERIFY) && idx(CACHE_VERIFY) < idx(DIAGNOSTIC), 'verify sits immediately after the save');
  assert.equal(yaml.indexOf('\n      - name:', idx(SAVE) + 10), yaml.indexOf(`\n      - name: ${CACHE_VERIFY}`));
  const fin = stepBlock(FINAL_REPORT);
  assert.match(fin, /VERIFY_OUTCOME:\s*\$\{\{ steps\.sqlite_cache_verify\.outcome \}\}/);
  assert.match(fin, /VERIFY_CACHE_HIT:\s*\$\{\{ steps\.sqlite_cache_verify\.outputs\.cache-hit \}\}/);
});

// ------------------------------------------------- run-completion gate step

async function runGate({ dir, dbPath, resultFile, startedAt = new Date(Date.now() - 60_000).toISOString() }) {
  const out = path.join(dir, 'gh-output');
  const res = runBash(runScript(GATE), { env: { SQLITE_PATH: dbPath, AME_RUN_RESULT_FILE: resultFile, RUN_STARTED_AT: startedAt, GITHUB_OUTPUT: out } });
  return { res, out: outputsOf(out) };
}

test('gate: a verified COMPLETED run -> complete=true and the step succeeds', { skip: SKIP_NO_POSIX }, async () => {
  const dir = tempDir();
  try {
    const { dbPath, runId } = await makeRunDb(dir);
    const resultFile = path.join(dir, 'result.json');
    writeRunResultFile(resultFile, runId);
    const { res, out } = await runGate({ dir, dbPath, resultFile });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(out, /^complete=true$/m);
    assert.match(res.stdout, /main-file sha256 before=([0-9a-f]{64}) after=\1/, 'hash logged and unchanged');
    assert.match(res.stdout, /VERIFIED run/);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

for (const [label, opts] of [
  ['FAILED row (normal return, all attempted failed)', { status: 'FAILED' }],
  ['abandoned RUNNING row (killed run)', { status: 'RUNNING' }],
  ['STOPPED (reclaimed) row', { status: 'STOPPED' }],
  ['another RUNNING row exists', { extraRunning: true }],
  ['LIVE mode', { mode: 'LIVE' }],
  ['stale COMPLETED row from the restored cache', { startedAt: '2020-01-01T00:00:00.000Z', finishedAt: '2020-01-01T00:05:00.000Z' }]
]) {
  test(`gate: ${label} -> complete=false, step fails, nothing saveable`, { skip: SKIP_NO_POSIX }, async () => {
    const dir = tempDir();
    try {
      const { dbPath, runId } = await makeRunDb(dir, opts);
      const resultFile = path.join(dir, 'result.json');
      writeRunResultFile(resultFile, runId);
      const { res, out } = await runGate({ dir, dbPath, resultFile });
      assert.notEqual(res.status, 0);
      assert.match(out, /^complete=false$/m);
      assert.doesNotMatch(out, /complete=true/);
      assert.match(res.stdout, /::error::Run-completion verification failed/);
    } finally { rmSync(dir, { recursive: true, force: true }); }
  });
}

test('gate: missing result file (e.g. entrypoint never reached the writer) -> complete=false', { skip: SKIP_NO_POSIX }, async () => {
  const dir = tempDir();
  try {
    const { dbPath } = await makeRunDb(dir);
    const { res, out } = await runGate({ dir, dbPath, resultFile: path.join(dir, 'absent.json') });
    assert.notEqual(res.status, 0);
    assert.match(out, /^complete=false$/m);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('gate: a non-empty -wal beside the database refuses the save even when the run verifies', { skip: SKIP_NO_POSIX }, async () => {
  const dir = tempDir();
  let writer;
  try {
    const { dbPath, runId } = await makeRunDb(dir);
    const resultFile = path.join(dir, 'result.json');
    writeRunResultFile(resultFile, runId);
    // An unrelated committed write that stays in the WAL (connection held open).
    writer = new Database(dbPath);
    writer.pragma('journal_mode = WAL');
    writer.pragma('wal_autocheckpoint = 0');
    writer.exec('CREATE TABLE sidecar_probe (v TEXT)');
    writer.prepare('INSERT INTO sidecar_probe VALUES (?)').run('x');
    assert.ok(statSync(`${dbPath}-wal`).size > 0, 'precondition: non-empty WAL');
    const { res, out } = await runGate({ dir, dbPath, resultFile });
    assert.notEqual(res.status, 0);
    assert.match(out, /^complete=false$/m);
    assert.match(res.stdout, /Non-empty .*-wal present after verification/);
  } finally {
    writer?.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

test('gate: after a real checkpoint the verifier leaves the main file unchanged and no non-empty -wal', { skip: SKIP_NO_POSIX }, async () => {
  const dir = tempDir();
  try {
    const { dbPath, runId } = await makeRunDb(dir);
    const resultFile = path.join(dir, 'result.json');
    writeRunResultFile(resultFile, runId);
    const cp = runBash(runScript(CHECKPOINT), { env: { SQLITE_PATH: dbPath, GITHUB_OUTPUT: path.join(dir, 'cp-out') } });
    assert.equal(cp.status, 0, cp.stderr);
    const { res, out } = await runGate({ dir, dbPath, resultFile });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(out, /^complete=true$/m);
    const wal = `${dbPath}-wal`;
    assert.equal(existsSync(wal) ? statSync(wal).size : 0, 0);
  } finally { rmSync(dir, { recursive: true, force: true }); }
});

test('restore report prints HIT with the matched key and file size, and MISS when nothing matched', { skip: SKIP_NO_POSIX }, () => {
  const dir = tempDir();
  try {
    const dbPath = path.join(dir, 'media-engine.db');
    writeFileSync(dbPath, 'x'.repeat(123));
    const script = runScript(RESTORE_REPORT);

    const hit = runBash(script, { env: { SQLITE_PATH: dbPath, CACHE_HIT: 'false', CACHE_MATCHED_KEY: 'media-engine-sqlite-42-1' } });
    assert.equal(hit.status, 0);
    assert.match(hit.stdout, /SQLite cache: HIT \(matched key: media-engine-sqlite-42-1; exact-key hit: false\)/);
    assert.match(hit.stdout, new RegExp(`Restored database at SQLITE_PATH=${dbPath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\(123 bytes\\)`));

    const miss = runBash(script, { env: { SQLITE_PATH: dbPath, CACHE_HIT: '', CACHE_MATCHED_KEY: '' } });
    assert.equal(miss.status, 0);
    assert.match(miss.stdout, /SQLite cache: MISS/);
    assert.doesNotMatch(miss.stdout, /HIT/);

    const ghost = runBash(script, { env: { SQLITE_PATH: path.join(dir, 'gone.db'), CACHE_HIT: 'false', CACHE_MATCHED_KEY: 'media-engine-sqlite-1-1' } });
    assert.match(ghost.stdout, /::warning::SQLite cache reported a hit but no file exists at SQLITE_PATH=/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------------- persisted-state integrity step

function makeMediaDb(dir, { artifactPath }) {
  const dbPath = path.join(dir, 'data', 'media-engine.db');
  spawnSync('mkdir', ['-p', path.dirname(dbPath)]);
  const db = new Database(dbPath);
  db.exec(`CREATE TABLE media_artifacts (id TEXT PRIMARY KEY, content_version_id TEXT, artifact_path TEXT, artifact_checksum TEXT, narration_path TEXT)`);
  db.prepare('INSERT INTO media_artifacts VALUES (?, ?, ?, ?, ?)').run('m1', 'cv1', artifactPath, null, path.join(dir, 'narration.wav'));
  db.close();
  return dbPath;
}

test('integrity step: consistent state -> consistent=true and the step succeeds (the save condition is then met)', { skip: SKIP_NO_POSIX }, () => {
  const dir = tempDir();
  try {
    const video = path.join(dir, 'video.mp4');
    writeFileSync(video, 'not-empty');
    writeFileSync(path.join(dir, 'narration.wav'), 'not-empty');
    const dbPath = makeMediaDb(dir, { artifactPath: video });
    const out = path.join(dir, 'gh-output');
    const res = runBash(runScript(INTEGRITY), { env: { SQLITE_PATH: dbPath, GITHUB_OUTPUT: out } });
    assert.equal(res.status, 0, res.stdout + res.stderr);
    assert.match(outputsOf(out), /^consistent=true$/m);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('integrity step: SQLite row whose file is missing -> consistent=false, step fails red, error annotation, nothing repaired', { skip: SKIP_NO_POSIX }, () => {
  const dir = tempDir();
  try {
    const video = path.join(dir, 'video.mp4'); // never written: the persisted row points at a missing file
    const dbPath = makeMediaDb(dir, { artifactPath: video });
    const out = path.join(dir, 'gh-output');
    const res = runBash(runScript(INTEGRITY), { env: { SQLITE_PATH: dbPath, GITHUB_OUTPUT: out } });
    assert.equal(res.status, 1);
    assert.match(outputsOf(out), /^consistent=false$/m);
    assert.doesNotMatch(outputsOf(out), /consistent=true/);
    assert.match(res.stdout, /::error::Persisted-state integrity check failed/);
    assert.match(res.stderr, /VIOLATION MEDIA_FILE_MISSING/);
    assert.equal(existsSync(video), false, 'the missing artifact must not be fabricated');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

// ------------------------------------- completion kinds: what may be saved

async function gateFor(opts) {
  const dir = tempDir();
  try {
    const { dbPath, runId } = await makeRunDb(dir, opts);
    const resultFile = path.join(dir, 'result.json');
    writeRunResultFile(resultFile, runId);
    return await runGate({ dir, dbPath, resultFile });
  } finally { rmSync(dir, { recursive: true, force: true }); }
}

test('gate: a verified PRODUCTION run -> complete=true, kind=production (the only saveable kind)', { skip: SKIP_NO_POSIX }, async () => {
  const { res, out } = await gateFor({});
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(out, /^kind=production$/m);
  assert.match(out, /^complete=true$/m);
});

test('gate: a verified NO_WORK run -> step succeeds, complete=false, kind=no_work: no cache entry may be saved', { skip: SKIP_NO_POSIX }, async () => {
  const evidence = buildEvidence({ stages: {}, eligibleAtStart: 0, mandatoryEligibleAtStart: 0, stopReason: 'no_work' });
  const { res, out } = await gateFor({ status: 'COMPLETED_NO_WORK', evidence });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(out, /^kind=no_work$/m);
  assert.match(out, /^complete=false$/m);
  assert.doesNotMatch(out, /complete=true/);
  assert.match(res.stdout, /NOT saving the run-state cache/);
});

test('gate: a verified run with only terminal verdicts (e.g. Gate 2 BLOCK) -> complete=false, kind=no_production', { skip: SKIP_NO_POSIX }, async () => {
  const evidence = buildEvidence({ stages: { production: { tier: 'mandatory', succeeded: 1 }, 'final-compliance': { tier: 'mandatory', verdicts: 1 } } });
  const { res, out } = await gateFor({ status: 'COMPLETED', evidence });
  assert.equal(res.status, 0, res.stdout + res.stderr);
  assert.match(out, /^kind=no_production$/m);
  assert.match(out, /^complete=false$/m);
});

for (const [label, opts] of [
  ['partial run (COMPLETED_WITH_FAILURES)', { status: 'COMPLETED_WITH_FAILURES', evidence: buildEvidence({ stages: { production: { tier: 'mandatory', succeeded: 1, failed: 1 }, 'final-compliance': { tier: 'mandatory', succeeded: 1 } } }) }],
  ['COMPLETED row with no completion evidence', { status: 'COMPLETED', evidence: null }],
  ['COMPLETED row with malformed completion evidence', { status: 'COMPLETED', evidence: 'garbage' }]
]) {
  test(`gate: ${label} -> complete=false, kind=rejected, step fails, nothing saveable`, { skip: SKIP_NO_POSIX }, async () => {
    const { res, out } = await gateFor(opts);
    assert.notEqual(res.status, 0);
    assert.match(out, /^complete=false$/m);
    assert.match(out, /^kind=rejected$/m);
    assert.doesNotMatch(out, /complete=true/);
  });
}

test('save step is reachable only through complete==true, so no-work and partial runs can never reach the cache save', () => {
  const save = stepBlock(SAVE);
  assert.match(save, /steps\.run_completion\.outputs\.complete == 'true'/);
});

test('final report: a verified no_work / no_production run is green but must not have saved; a save there is red; partial/rejected stays red', { skip: SKIP_NO_POSIX }, () => {
  const script = runScript(FINAL_REPORT);
  const run = (kind, saveOutcome) => runBash(script.replace('${{ steps.run_app.outputs.code }}', '0'), { env: { RUN_KIND: kind, SAVE_OUTCOME: saveOutcome, VERIFY_OUTCOME: 'skipped', VERIFY_CACHE_HIT: '' } });
  for (const kind of ['no_work', 'no_production']) {
    const ok = run(kind, 'skipped');
    assert.equal(ok.status, 0, ok.stdout + ok.stderr);
    assert.match(ok.stdout, /not a production run; no run-state cache entry was saved/);
    assert.equal(run(kind, 'success').status, 1, `${kind} with a saved cache entry is not a verified run`);
  }
  assert.equal(run('rejected', 'skipped').status, 1);
  assert.equal(run('', 'skipped').status, 1, 'no kind recorded: nothing saved means not verified');
});
