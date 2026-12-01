// Provider-free tests for the DISCOVERY_TOP_K prerequisite of scripts/prove-fresh-autonomous-to-media.js.
//
// Part 1: the pure validator (strict raw-string equality with "1").
// Part 2: placement / execution order. The REAL script text and the REAL scripts/lib/* are copied into a hermetic
// fixture tree whose src/ modules (config, storage, entrypoint, Pixabay provider) are recording stubs, and run in a
// child process with a minimal environment and a preload that records fs.mkdtempSync and fakes the three tool
// probes. No src/ code, no repo .env, no provider, no network, no real database and no real tool is involved, so
// the child cannot do anything but write to its own fixture directory.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { validateDiscoveryTopK, discoveryTopKPrerequisiteProblem, REQUIRED_DISCOVERY_TOP_K } from '../../scripts/lib/proofPrerequisites.js';

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');

describe('validateDiscoveryTopK (raw string, fail closed)', () => {
  const rejected = [
    [undefined, 'unset'], [null, 'unset'], ['', 'empty'], [' ', 'whitespace_only'], ['\t', 'whitespace_only'], ['\n', 'whitespace_only'],
    [' 1 ', 'not_exactly_1'], ['1 ', 'not_exactly_1'], [' 1', 'not_exactly_1'], ['1\n', 'not_exactly_1'],
    ['0', 'not_exactly_1'], ['2', 'not_exactly_1'], ['-1', 'not_exactly_1'], ['+1', 'not_exactly_1'], ['01', 'not_exactly_1'],
    ['1.0', 'not_exactly_1'], ['1e0', 'not_exactly_1'], ['0x1', 'not_exactly_1'], ['abc', 'not_exactly_1'], ['true', 'not_exactly_1'],
    ['\uFF11', 'not_exactly_1'], ['NaN', 'not_exactly_1'], ['Infinity', 'not_exactly_1'],
    [1, 'not_a_string'], [true, 'not_a_string'], [[ '1' ], 'not_a_string']
  ];
  for (const [raw, reason] of rejected) {
    test(`rejects ${typeof raw === 'string' ? JSON.stringify(raw) : String(raw)} (${reason})`, () => {
      assert.deepEqual(validateDiscoveryTopK(raw), { ok: false, reason });
      assert.match(discoveryTopKPrerequisiteProblem({ DISCOVERY_TOP_K: raw }), /DISCOVERY_TOP_K must be set to exactly "1"/);
    });
  }
  test('accepts exactly "1"', () => {
    assert.equal(REQUIRED_DISCOVERY_TOP_K, '1');
    assert.deepEqual(validateDiscoveryTopK('1'), { ok: true });
    assert.equal(discoveryTopKPrerequisiteProblem({ DISCOVERY_TOP_K: '1' }), null);
  });
  test('a missing env object or missing key is rejected, never coerced', () => {
    assert.match(discoveryTopKPrerequisiteProblem({}), /unset/);
    assert.match(discoveryTopKPrerequisiteProblem(undefined), /unset/);
  });
  test('does not fall back to a default (unset is not "1")', () => {
    assert.equal(validateDiscoveryTopK(undefined).ok, false);
  });
});

// ------------------------------------------------------------------ hermetic harness
const PRELOAD = `
import fs from 'node:fs';
import cp from 'node:child_process';
import { syncBuiltinESMExports } from 'node:module';
const rec = (e) => fs.appendFileSync(process.env.FX_LOG, JSON.stringify(e) + '\\n');
const realMkdtemp = fs.mkdtempSync;
fs.mkdtempSync = (...a) => { rec({ ev: 'mkdtempSync', prefix: String(a[0]) }); return realMkdtemp(...a); };
const realSpawnSync = cp.spawnSync;
const TOOLS = new Set(['espeak-ng', 'ffmpeg', 'ffprobe']);
cp.spawnSync = (cmd, ...rest) => TOOLS.has(cmd) ? (rec({ ev: 'tool-probe', cmd }), { status: 0, stdout: 'stub 1.0\\n', stderr: '', error: undefined }) : realSpawnSync(cmd, ...rest);
syncBuiltinESMExports();
`;
const stubHead = (name) => `import fs from 'node:fs';\nconst rec = (e) => fs.appendFileSync(process.env.FX_LOG, JSON.stringify(e) + '\\n');\nrec({ ev: 'module-loaded', m: '${name}' });\n`;
const STUBS = {
  'src/config/index.js': `${stubHead('config')}export const config = { llmProviderPriority: ['gemini-free'], opportunityProviderPriority: ['rss'], runMode: 'SIMULATION' };\n`,
  'src/storage/SqliteStorageDriver.js': `${stubHead('storage')}export class SqliteStorageDriver {
  constructor() { rec({ ev: 'storage-constructed' }); }
  async migrate() { rec({ ev: 'migrate' }); }
  get(sql) { return /COUNT\\(\\*\\)/.test(sql) ? { n: 0 } : undefined; }
  all() { return []; }
  run() { rec({ ev: 'storage-write' }); }
  close() { rec({ ev: 'storage-closed' }); }
}\n`,
  'src/providers/asset/PixabayAssetSourceProvider.js': `${stubHead('pixabay')}export class PixabayAssetSourceProvider { constructor() { rec({ ev: 'pixabay-constructed' }); } }\n`,
  'src/index.js': `${stubHead('entrypoint-module')}export async function runAutonomousEntrypoint() { rec({ ev: 'entrypoint-invoked' }); return {}; }\n`
};

function runProofScriptInFixture(topK) {
  const fx = fs.mkdtempSync(path.join(os.tmpdir(), 'proof-prereq-fx-'));
  try {
    const w = (rel, text) => { const p = path.join(fx, rel); fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); return p; };
    w('package.json', '{"type":"module"}');
    w('config/authorized_external_actions.json', '[]');
    const script = w('scripts/prove-fresh-autonomous-to-media.js', fs.readFileSync(path.join(REPO, 'scripts', 'prove-fresh-autonomous-to-media.js'), 'utf8'));
    for (const f of fs.readdirSync(path.join(REPO, 'scripts', 'lib'))) {
      if (f.endsWith('.js')) w(path.join('scripts', 'lib', f), fs.readFileSync(path.join(REPO, 'scripts', 'lib', f), 'utf8'));
    }
    for (const [rel, text] of Object.entries(STUBS)) w(rel, text);
    const preload = w('preload.mjs', PRELOAD);
    const tmp = path.join(fx, 'tmp'); fs.mkdirSync(tmp);
    const home = path.join(fx, 'home'); fs.mkdirSync(home);
    const retention = path.join(fx, 'retention');
    const log = path.join(fx, 'events.log'); fs.writeFileSync(log, '');
    const env = {
      PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, TEMP: tmp, TMP: tmp, TMPDIR: tmp, HOME: home, USERPROFILE: home,
      FX_LOG: log, PROOF_RETENTION_DIR: retention,
      PIXABAY_API_KEY: 'dummy-pixabay-key', GEMINI_FREE_API_KEY: 'dummy-gemini-key', RSS_FEED_URLS: 'https://example.invalid/feed'
    };
    if (topK !== undefined) env.DISCOVERY_TOP_K = topK;
    const r = spawnSync(process.execPath, ['--import', pathToFileURL(preload).href, script], { cwd: fx, env, encoding: 'utf8', timeout: 60000 });
    const events = fs.readFileSync(log, 'utf8').split('\n').filter(Boolean).map((l) => JSON.parse(l));
    return { status: r.status, stdout: r.stdout, stderr: r.stderr, events, tmpEntries: fs.readdirSync(tmp), retentionExists: fs.existsSync(retention) };
  } finally { fs.rmSync(fx, { recursive: true, force: true }); }
}
const evs = (res, ev) => res.events.filter((e) => e.ev === ev);
const loaded = (res, m) => res.events.some((e) => e.ev === 'module-loaded' && e.m === m);

describe('proof script: DISCOVERY_TOP_K guard runs before any proof resource or pipeline operation', () => {
  // Note: on Windows an env var set to '' is removed from the child environment, so '' behaves as unset there; both are rejected.
  const invalid = [undefined, '', ' ', '0', '2', '-1', '1.0', '1e0', 'abc', ' 1 '];
  for (const topK of invalid) {
    test(`invalid ${topK === undefined ? 'undefined' : JSON.stringify(topK)} -> exit 2, nothing created or invoked`, () => {
      const res = runProofScriptInFixture(topK);
      assert.equal(res.status, 2, `stderr: ${res.stderr}`);
      assert.match(res.stderr, /PREREQUISITE MISSING: .*DISCOVERY_TOP_K must be set to exactly "1"/);
      assert.match(res.stderr, /no run made, no boundary claim/);
      assert.equal(evs(res, 'mkdtempSync').length, 0, 'no temporary proof directory is created');
      assert.deepEqual(res.tmpEntries, [], 'the temp area stays empty');
      assert.equal(loaded(res, 'storage'), false, 'the SQLite storage module is never even imported');
      assert.equal(evs(res, 'storage-constructed').length, 0, 'SQLite is not opened');
      assert.equal(evs(res, 'migrate').length, 0, 'migrations are not run');
      assert.equal(loaded(res, 'entrypoint-module'), false);
      assert.equal(evs(res, 'entrypoint-invoked').length, 0, 'the autonomous entrypoint is not invoked');
      assert.equal(loaded(res, 'pixabay'), false, 'no provider module is loaded');
      assert.equal(evs(res, 'storage-closed').length, 0, 'finalization (which closes storage) is not invoked');
      assert.equal(res.retentionExists, false, 'retention (which creates the retention root) is not invoked');
      assert.doesNotMatch(res.stdout + res.stderr, /RESULT:|Retention:|Freshness proof/, 'no lifecycle or finalization output');
    });
  }

  test('valid "1" passes the guard and the existing lifecycle proceeds (stubbed seams only)', () => {
    const res = runProofScriptInFixture('1');
    assert.doesNotMatch(res.stderr, /PREREQUISITE MISSING/);
    assert.match(res.stdout, /DISCOVERY_TOP_K=1 \(required/);
    assert.equal(evs(res, 'mkdtempSync').length, 1);
    assert.match(evs(res, 'mkdtempSync')[0].prefix, /ame-fresh-chain-$/);
    assert.equal(evs(res, 'storage-constructed').length, 1);
    assert.equal(evs(res, 'migrate').length, 1);
    assert.equal(evs(res, 'entrypoint-invoked').length, 1, 'the (stub) entrypoint is invoked exactly once');
    assert.equal(evs(res, 'storage-closed').length, 1, 'finalization ran and closed storage');
    assert.match(res.stdout, /RESULT: NOT PROVEN/, 'the stub produced no media artifact, so the existing fail-closed verdict applies');
    assert.notEqual(res.status, 2, 'not a prerequisite failure');
    assert.notEqual(res.status, 0, 'a stubbed run can never be reported as proven');
  });
});
