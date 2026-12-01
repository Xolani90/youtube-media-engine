import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  writeRunResultFile, writeRunResultFileIfConfigured, RUN_RESULT_FILE_ENV, RUN_ID_PATTERN
} from '../../src/autonomous/runResultFile.js';

const REPO = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const ID = '3f1c9a52-7b1e-4c1d-9a55-0e2b6c8d4f10';

function tmp() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'run-result-'));
}

test('writes exactly {"runId":...} and leaves no temp file', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'result.json');
    writeRunResultFile(f, ID);
    assert.equal(fs.readFileSync(f, 'utf8'), JSON.stringify({ runId: ID }));
    assert.deepEqual(fs.readdirSync(dir), ['result.json']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('replaces an existing file with the new id', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'result.json');
    fs.writeFileSync(f, '{"runId":"old"}');
    writeRunResultFile(f, ID);
    assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).runId, ID);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('rejects a missing, non-string, uppercase or non-v4 run id without writing', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'result.json');
    for (const bad of [undefined, null, 123, '', 'not-a-uuid', ID.toUpperCase(), '3f1c9a52-7b1e-1c1d-9a55-0e2b6c8d4f10']) {
      assert.throws(() => writeRunResultFile(f, bad), /UUID v4/);
    }
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('RUN_ID_PATTERN accepts crypto.randomUUID output', () => {
  for (let i = 0; i < 50; i += 1) assert.match(globalThis.crypto.randomUUID(), RUN_ID_PATTERN);
});

test('writer failure (unwritable directory) throws', () => {
  const dir = tmp();
  try {
    assert.throws(() => writeRunResultFile(path.join(dir, 'no-such-dir', 'result.json'), ID));
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('atomic: a failure before the rename leaves the previous final file intact and no temp file', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'result.json');
    fs.writeFileSync(f, JSON.stringify({ runId: '00000000-0000-4000-8000-000000000000' }));
    const failing = { ...fs, renameSync() { throw new Error('boom: killed before rename'); } };
    assert.throws(() => writeRunResultFile(f, ID, failing), /boom/);
    assert.equal(JSON.parse(fs.readFileSync(f, 'utf8')).runId, '00000000-0000-4000-8000-000000000000');
    assert.deepEqual(fs.readdirSync(dir), ['result.json']);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('atomic: a failure mid-write never creates the final path', () => {
  const dir = tmp();
  try {
    const f = path.join(dir, 'result.json');
    const failing = { ...fs, writeSync() { throw new Error('boom: disk full'); } };
    assert.throws(() => writeRunResultFile(f, ID, failing), /boom/);
    assert.equal(fs.existsSync(f), false, 'no partial final file');
    assert.deepEqual(fs.readdirSync(dir), [], 'temp file cleaned up');
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('writeRunResultFileIfConfigured is a no-op when the env var is unset or empty', () => {
  assert.equal(writeRunResultFileIfConfigured(ID, {}), false);
  assert.equal(writeRunResultFileIfConfigured(ID, { [RUN_RESULT_FILE_ENV]: '' }), false);
});

test('writeRunResultFileIfConfigured fails closed when configured but the run id is missing or the write fails', () => {
  const dir = tmp();
  try {
    const env = { [RUN_RESULT_FILE_ENV]: path.join(dir, 'result.json') };
    assert.throws(() => writeRunResultFileIfConfigured(undefined, env), /UUID v4/);
    assert.throws(() => writeRunResultFileIfConfigured(ID, { [RUN_RESULT_FILE_ENV]: path.join(dir, 'nope', 'r.json') }));
    assert.equal(writeRunResultFileIfConfigured(ID, env), true);
  } finally { fs.rmSync(dir, { recursive: true, force: true }); }
});

test('entrypoint hook: written after the refusal return and before the post-finish diagnostics', () => {
  const src = fs.readFileSync(path.join(REPO, 'src', 'index.js'), 'utf8');
  const main = src.slice(src.indexOf('async function main()'));
  const refusal = main.indexOf('process.exitCode = REFUSED_EXIT_CODE;');
  const hook = main.indexOf('writeRunResultFileIfConfigured(result.runner?.runId)');
  const complete = main.indexOf('Autonomous entrypoint complete');
  const diagnostics = main.indexOf('formatRunDiagnostics()');
  assert.ok(refusal !== -1 && hook !== -1 && complete !== -1 && diagnostics !== -1, 'all landmarks present');
  assert.ok(refusal < hook, 'never written for a refused invocation');
  assert.ok(hook < complete && hook < diagnostics, 'written before anything that can throw afterwards');
  assert.equal(main.split('writeRunResultFileIfConfigured(').length - 1, 1, 'exactly one call site');
});
