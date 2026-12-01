import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  resolveVideoQcMode, VIDEO_QC_MODE, runVideoQcGate, runVideoQcSync, summarizeVideoQc,
  writeVideoQcReport, writeFailedVideoQcReport, verifyVideoQcAnalysedBytes, VIDEO_QC_REPORT_TYPE
} from '../../src/media/videoQcGate.js';

const have = (c, a) => { const r = spawnSync(c, a, { stdio: 'ignore' }); return !r.error && r.status === 0; };
const SKIP = !have('ffmpeg', ['-version']) ? 'requires ffmpeg' : false;
let dir;
const ff = (...a) => { const r = spawnSync('ffmpeg', ['-y', '-v', 'error', ...a]); assert.equal(r.status, 0, String(r.stderr)); };
const AUD = ['-f', 'lavfi', '-i', 'sine=frequency=330:duration=8'];
const MOTION = (s) => ['-f', 'lavfi', '-i', `testsrc2=size=${s}:rate=30:duration=8`];
const enc = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest'];
const p = (n) => path.join(dir, n);

before(() => {
  if (SKIP) return;
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vqcgate-'));
  ff(...MOTION('640x360'), ...AUD, ...enc, p('good_land.mp4'));
  ff(...MOTION('360x640'), ...AUD, ...enc, p('good_port.mp4'));
  ff(...MOTION('640x360'), ...AUD, '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='between(t,2,5)'", ...enc, p('black.mp4'));
  ff('-f', 'lavfi', '-i', 'color=c=0x336699:size=640x360:rate=30:duration=8', ...AUD, ...enc, p('frozen.mp4'));
});
after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

test('resolveVideoQcMode: enforce by default; only explicit off disables; garbage never disables', () => {
  assert.equal(resolveVideoQcMode({}), VIDEO_QC_MODE.ENFORCE);
  assert.equal(resolveVideoQcMode({ VIDEO_QC: 'enforce' }), VIDEO_QC_MODE.ENFORCE);
  assert.equal(resolveVideoQcMode({ VIDEO_QC: ' OFF ' }), VIDEO_QC_MODE.OFF);
  assert.equal(resolveVideoQcMode({ VIDEO_QC: '0' }), VIDEO_QC_MODE.OFF);
  assert.equal(resolveVideoQcMode({ VIDEO_QC: 'false' }), VIDEO_QC_MODE.OFF);
  assert.equal(resolveVideoQcMode({ VIDEO_QC: 'none' }), VIDEO_QC_MODE.OFF);
  assert.equal(resolveVideoQcMode({ VIDEO_QC: 'warn-only-maybe' }), VIDEO_QC_MODE.ENFORCE);
});

test('verifyVideoQcAnalysedBytes fails closed on substituted, missing or unhashed bytes', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'vqc-recheck-'));
  try {
    const file = path.join(d, 'artifact.mp4');
    fs.writeFileSync(file, 'analysed-bytes');
    const hash = crypto.createHash('sha256').update('analysed-bytes').digest('hex');
    assert.equal(verifyVideoQcAnalysedBytes(file, hash), true);

    fs.writeFileSync(file, 'substituted-bytes');
    assert.equal(verifyVideoQcAnalysedBytes(file, hash), false);

    fs.rmSync(file, { force: true });
    assert.equal(verifyVideoQcAnalysedBytes(file, hash), false);
    assert.equal(verifyVideoQcAnalysedBytes(file, null), false);
    assert.equal(verifyVideoQcAnalysedBytes(file, 'not-a-sha256'), false);
  } finally { fs.rmSync(d, { recursive: true, force: true }); }
});

test('gate returns explicit disabled result (no QC run) when VIDEO_QC=off', () => {
  const g = runVideoQcGate('/nonexistent.mp4', 'long_form', { env: { VIDEO_QC: 'off' } });
  assert.deepEqual(g, { disabled: true, blocked: false, analysedSha256: null, result: null });
});

test('clean landscape is not blocked for long_form and carries the analysed checksum', { skip: SKIP }, () => {
  const g = runVideoQcGate(p('good_land.mp4'), 'long_form', { env: {} });
  assert.equal(g.blocked, false, JSON.stringify(g.result.blocking));
  assert.equal(g.result.passed, true);
  assert.match(g.analysedSha256, /^[0-9a-f]{64}$/);
});

test('clean portrait is not blocked for short_form', { skip: SKIP }, () => {
  assert.equal(runVideoQcGate(p('good_port.mp4'), 'short_form', { env: {} }).blocked, false);
});

test('wrong orientation for the stage blocks', { skip: SKIP }, () => {
  const g = runVideoQcGate(p('good_port.mp4'), 'long_form', { env: {} });
  assert.equal(g.blocked, true);
  assert.ok(g.result.blocking.includes('wrong-orientation'));
});

test('black segment and frozen picture under audio both block', { skip: SKIP }, () => {
  assert.equal(runVideoQcGate(p('black.mp4'), 'long_form', { env: {} }).blocked, true);
  assert.equal(runVideoQcGate(p('frozen.mp4'), 'long_form', { env: {} }).blocked, true);
});

test('unknown stage fails closed', () => {
  const g = runVideoQcGate('/x.mp4', 'medium_form', { env: {} });
  assert.equal(g.blocked, true);
  assert.equal(g.result.verdict, 'ERROR');
});

test('missing file fails closed with ERROR', () => {
  const g = runVideoQcGate(path.join(os.tmpdir(), 'definitely-not-here.mp4'), 'long_form', { env: {} });
  assert.equal(g.blocked, true);
  assert.equal(g.result.passed, false);
});

test('a crashing QC child fails closed', () => {
  const crash = path.join(os.tmpdir(), `vqc-crash-${process.pid}.mjs`);
  fs.writeFileSync(crash, 'throw new Error("boom");\n');
  try {
    const r = runVideoQcSync('/x.mp4', { profile: 'long_form', cliPath: crash });
    assert.equal(r.passed, false);
    assert.equal(r.verdict, 'ERROR');
    assert.deepEqual(r.blocking, ['qc_report_missing']);
  } finally { fs.rmSync(crash, { force: true }); }
});

test('a child that exits 0 with a garbled report is NOT a pass', () => {
  const liar = path.join(os.tmpdir(), `vqc-liar-${process.pid}.mjs`);
  fs.writeFileSync(liar, `import fs from 'node:fs';\nconst i = process.argv.indexOf('--json');\nfs.writeFileSync(process.argv[i + 1], '{"passed":true}');\n`);
  try {
    const r = runVideoQcSync('/x.mp4', { profile: 'long_form', cliPath: liar });
    assert.equal(r.passed, false);
    assert.deepEqual(r.blocking, ['qc_report_malformed']);
  } finally { fs.rmSync(liar, { force: true }); }
});

test('a report claiming passed but with a nonzero exit is NOT a pass', () => {
  const liar = path.join(os.tmpdir(), `vqc-liar2-${process.pid}.mjs`);
  fs.writeFileSync(liar, `import fs from 'node:fs';\nconst i = process.argv.indexOf('--json');\nfs.writeFileSync(process.argv[i + 1], JSON.stringify({schema:'yme.video_qc/v1',verdict:'PASS',passed:true,profile:'long_form',blocking:[],warnings:[],defects:[]}));\nprocess.exit(1);\n`);
  try {
    assert.equal(runVideoQcSync('/x.mp4', { profile: 'long_form', cliPath: liar }).passed, false);
  } finally { fs.rmSync(liar, { force: true }); }
});

test('a QC child that hangs is killed on timeout and fails closed', () => {
  const hang = path.join(os.tmpdir(), `vqc-hang-${process.pid}.mjs`);
  fs.writeFileSync(hang, 'setInterval(() => {}, 1000);\n');
  try {
    const r = runVideoQcSync('/x.mp4', { profile: 'long_form', cliPath: hang, timeoutMs: 500 });
    assert.equal(r.passed, false);
    assert.deepEqual(r.blocking, ['qc_timeout']);
  } finally { fs.rmSync(hang, { force: true }); }
});

test('summarizeVideoQc is a bounded one-liner', () => {
  const s = summarizeVideoQc({ profile: 'long_form', verdict: 'FAIL', blocking: ['a', 'b'], warnings: [] });
  assert.equal(s, 'profile_long_form_verdict_FAIL_blocking_a,b_warnings_none');
  assert.ok(summarizeVideoQc({ profile: 'x', verdict: 'FAIL', blocking: ['z'.repeat(2000)], warnings: [] }).length <= 500);
});

test('report is bound to the analysed bytes and refused if the file changed', { skip: SKIP }, () => {
  const g = runVideoQcGate(p('good_land.mp4'), 'long_form', { env: {} });
  const w = writeVideoQcReport({ dir, result: g.result, analysedSha256: g.analysedSha256, artifactPath: p('good_land.mp4') });
  assert.equal(w.written, true);
  const parsed = JSON.parse(fs.readFileSync(w.path, 'utf8'));
  assert.equal(parsed.artifact_type, VIDEO_QC_REPORT_TYPE);
  assert.equal(parsed.file.sha256, g.analysedSha256);
  const refused = writeVideoQcReport({ dir, filename: 'other.json', result: g.result, analysedSha256: 'f'.repeat(64), artifactPath: p('good_land.mp4') });
  assert.deepEqual(refused, { written: false, reason: 'ARTIFACT_CHECKSUM_MISMATCH' });
  assert.equal(fs.existsSync(path.join(dir, 'other.json')), false);
});

test('failed-report writer never throws, even into a missing directory', () => {
  assert.equal(writeFailedVideoQcReport({ dir: path.join(os.tmpdir(), 'no-such-dir-xyz'), result: {} }), false);
});
