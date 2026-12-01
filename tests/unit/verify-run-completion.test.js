import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import Database from 'better-sqlite3';
import { verifyRunCompletion, parseIsoUtc, EXIT_OK, EXIT_FAILED, EXIT_COULD_NOT_RUN } from '../../scripts/verify-run-completion.js';
import { writeRunResultFile } from '../../src/autonomous/runResultFile.js';
import { makeRunDb } from '../helpers/system-run-fixture.js';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const SCRIPT = path.join(REPO, 'scripts', 'verify-run-completion.js');
const BOUND = () => new Date(Date.now() - 60_000).toISOString();

function tmp() { return fs.mkdtempSync(path.join(os.tmpdir(), 'verify-run-')); }

async function setup(opts = {}) {
  const dir = tmp();
  const { dbPath, runId } = await makeRunDb(dir, opts);
  const resultFile = path.join(dir, 'result.json');
  writeRunResultFile(resultFile, runId);
  return { dir, dbPath, runId, resultFile };
}

const verify = (s, extra = {}) => verifyRunCompletion({ dbPath: s.dbPath, resultFile: s.resultFile, notBefore: BOUND(), ...extra });
const cleanup = (s) => fs.rmSync(s.dir, { recursive: true, force: true });

test('valid completed SIMULATION run -> exit 0', async () => {
  const s = await setup();
  try { const r = verify(s); assert.equal(r.code, EXIT_OK, r.reasons.join('; ')); } finally { cleanup(s); }
});

test('a normally-returned FAILED run (all attempted failed) is rejected', async () => {
  const s = await setup({ status: 'FAILED' });
  try { const r = verify(s); assert.equal(r.code, EXIT_FAILED); assert.match(r.reasons.join(), /FAILED, not COMPLETED/); } finally { cleanup(s); }
});

test('a row that is still RUNNING, or was STOPPED (reclaimed), is rejected', async () => {
  for (const status of ['RUNNING', 'STOPPED']) {
    const s = await setup({ status });
    try { const r = verify(s); assert.equal(r.code, EXIT_FAILED, status); assert.match(r.reasons.join(), /not COMPLETED/); } finally { cleanup(s); }
  }
});

test('any other RUNNING row blocks the save even when this run is COMPLETED', async () => {
  const s = await setup({ extraRunning: true });
  try { const r = verify(s); assert.equal(r.code, EXIT_FAILED); assert.match(r.reasons.join(), /still RUNNING/); } finally { cleanup(s); }
});

test('mode other than SIMULATION is rejected', async () => {
  const s = await setup({ mode: 'LIVE' });
  try { const r = verify(s); assert.equal(r.code, EXIT_FAILED); assert.match(r.reasons.join(), /not SIMULATION/); } finally { cleanup(s); }
});

test('stale evidence: an old COMPLETED row started before the step bound is rejected', async () => {
  const s = await setup({ startedAt: '2020-01-01T00:00:00.000Z', finishedAt: '2020-01-01T00:10:00.000Z' });
  try { const r = verify(s); assert.equal(r.code, EXIT_FAILED); assert.match(r.reasons.join(), /stale evidence/); } finally { cleanup(s); }
});

test('invalid, missing or reversed timestamps are rejected', async () => {
  const cases = [
    { startedAt: 'yesterday' },
    { finishedAt: null },
    { finishedAt: 'not-a-date' },
    { finishedAt: '2020-01-01T00:00:00.000Z' }, // before started_at
    { finishedAt: '2099-01-01T00:00:00Z' }      // not canonical (.sss missing)
  ];
  for (const c of cases) {
    const s = await setup(c);
    try { assert.equal(verify(s).code, EXIT_FAILED, JSON.stringify(c)); } finally { cleanup(s); }
  }
});

test('unknown run id (no matching row) is rejected', async () => {
  const s = await setup();
  try {
    writeRunResultFile(s.resultFile, '22222222-2222-4222-8222-222222222222');
    const r = verify(s); assert.equal(r.code, EXIT_FAILED); assert.match(r.reasons.join(), /found 0/);
  } finally { cleanup(s); }
});

test('result file: missing, empty, malformed, wrong shape, extra keys, bad uuid, oversized -> exit 1', async () => {
  const s = await setup();
  try {
    const good = '22222222-2222-4222-8222-222222222222';
    const variants = {
      missing: null,
      empty: '',
      malformed: '{not json',
      array: '[]',
      nullJson: 'null',
      noKey: '{}',
      extraKey: JSON.stringify({ runId: s.runId, extra: 1 }),
      wrongKey: JSON.stringify({ id: s.runId }),
      numberId: JSON.stringify({ runId: 5 }),
      upperId: JSON.stringify({ runId: s.runId.toUpperCase() }),
      badUuid: JSON.stringify({ runId: 'abc' }),
      v1Uuid: JSON.stringify({ runId: good.replace('-4222-', '-1222-') }),
      oversized: JSON.stringify({ runId: s.runId, pad: 'x'.repeat(2000) })
    };
    for (const [name, body] of Object.entries(variants)) {
      fs.rmSync(s.resultFile, { force: true });
      if (body !== null) fs.writeFileSync(s.resultFile, body);
      assert.equal(verify(s).code, EXIT_FAILED, name);
    }
  } finally { cleanup(s); }
});

test('result file: a symlink (even to a good file) and a directory are rejected', async () => {
  const s = await setup();
  try {
    const target = path.join(s.dir, 'real.json');
    fs.copyFileSync(s.resultFile, target);
    fs.rmSync(s.resultFile);
    fs.symlinkSync(target, s.resultFile);
    const r = verify(s); assert.equal(r.code, EXIT_FAILED); assert.match(r.reasons.join(), /symlink/);
    fs.rmSync(s.resultFile);
    fs.mkdirSync(s.resultFile);
    assert.equal(verify(s).code, EXIT_FAILED);
  } finally { cleanup(s); }
});

test('database missing, zero-byte, garbage, or without system_runs -> exit 2 (could not run), never 0', async () => {
  const s = await setup();
  try {
    assert.equal(verify(s, { dbPath: path.join(s.dir, 'nope.db') }).code, EXIT_COULD_NOT_RUN);
    const zero = path.join(s.dir, 'zero.db'); fs.writeFileSync(zero, '');
    assert.equal(verify(s, { dbPath: zero }).code, EXIT_COULD_NOT_RUN);
    const garbage = path.join(s.dir, 'garbage.db'); fs.writeFileSync(garbage, 'this is not sqlite'.repeat(100));
    assert.equal(verify(s, { dbPath: garbage }).code, EXIT_COULD_NOT_RUN);
    const empty = path.join(s.dir, 'empty-schema.db'); new Database(empty).close();
    assert.equal(verify(s, { dbPath: empty }).code, EXIT_COULD_NOT_RUN);
  } finally { cleanup(s); }
});

test('missing inputs or an invalid --not-before -> exit 2', async () => {
  const s = await setup();
  try {
    assert.equal(verify(s, { dbPath: '' }).code, EXIT_COULD_NOT_RUN);
    assert.equal(verify(s, { resultFile: '' }).code, EXIT_COULD_NOT_RUN);
    for (const nb of [undefined, '', 'now', '2026-11-17']) assert.equal(verify(s, { notBefore: nb }).code, EXIT_COULD_NOT_RUN, String(nb));
  } finally { cleanup(s); }
});

test('verification never writes to the main database file', async () => {
  const s = await setup();
  try {
    const before = fs.readFileSync(s.dbPath);
    assert.equal(verify(s).code, EXIT_OK);
    assert.ok(before.equals(fs.readFileSync(s.dbPath)), 'main file bytes unchanged');
  } finally { cleanup(s); }
});

test('parseIsoUtc accepts only canonical ISO-8601 UTC with milliseconds', () => {
  assert.notEqual(parseIsoUtc(new Date().toISOString()), null);
  for (const bad of ['2026-11-17T10:00:00Z', '2026-11-17T10:00:00.000+00:00', '2026-02-30T10:00:00.000Z', null, 5, '']) {
    assert.equal(parseIsoUtc(bad), null, String(bad));
  }
});

test('CLI: exit codes 0 / 1 / 2 and SQLITE_PATH + AME_RUN_RESULT_FILE defaults', async () => {
  const s = await setup();
  try {
    const run = (args, env = {}) => spawnSync(process.execPath, [SCRIPT, ...args], { encoding: 'utf8', env: { PATH: process.env.PATH, ...env } });
    const ok = run(['--not-before', BOUND()], { SQLITE_PATH: s.dbPath, AME_RUN_RESULT_FILE: s.resultFile });
    assert.equal(ok.status, 0, ok.stderr);
    assert.match(ok.stdout, /VERIFIED run/);
    fs.writeFileSync(s.resultFile, '{}');
    assert.equal(run(['--db', s.dbPath, '--result-file', s.resultFile, '--not-before', BOUND()]).status, 1);
    assert.equal(run(['--db', s.dbPath, '--result-file', s.resultFile]).status, 2);
    assert.equal(run(['--bogus']).status, 2);
  } finally { cleanup(s); }
});
