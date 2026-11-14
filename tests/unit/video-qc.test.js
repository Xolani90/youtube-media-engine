import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runVideoQc } from '../../src/media/videoQc.js';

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
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vqc-'));
  ff(...MOTION('640x360'), ...AUD, ...enc, p('good_land.mp4'));
  ff(...MOTION('360x640'), ...AUD, ...enc, p('good_port.mp4'));
  ff(...MOTION('640x360'), ...AUD, '-vf', "drawbox=x=0:y=0:w=iw:h=ih:color=black:t=fill:enable='between(t,2,5)'", ...enc, p('black.mp4'));
  ff('-f', 'lavfi', '-i', 'color=c=0x336699:size=640x360:rate=30:duration=8', ...AUD, ...enc, p('frozen.mp4'));
  ff(...MOTION('640x360'), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', p('noaudio.mp4'));
  // Slideshow fixtures: a gentle Ken Burns zoom (must NOT block) and the same image held still (must block).
  ff('-f', 'lavfi', '-i', 'gradients=s=1280x720:d=1:c0=0x405060:c1=0x708090:seed=3', '-frames:v', '1', p('smooth.png'));
  const IMG = ['-loop', '1', '-framerate', '24', '-t', '8', '-i', p('smooth.png')];
  const AUD8 = ['-f', 'lavfi', '-i', 'sine=frequency=330:duration=8'];
  ff(...IMG, ...AUD8, '-vf', "zoompan=z='1+0.02*on/190':x='iw/2-(iw/zoom/2)':y='ih/2-(ih/zoom/2)':d=192:s=1280x720:fps=24,format=yuv420p", ...enc, '-t', '8', p('kenburns.mp4'));
  ff(...IMG, ...AUD8, '-vf', 'format=yuv420p', ...enc, '-t', '8', p('held_still.mp4'));
  const good = fs.readFileSync(p('good_land.mp4'));
  fs.writeFileSync(p('trunc.mp4'), good.subarray(0, Math.floor(good.length * 0.6)));
});
after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

test('clean landscape passes long_form', { skip: SKIP }, async () => {
  const r = await runVideoQc(p('good_land.mp4'), { profile: 'long_form' });
  assert.equal(r.schema, 'yme.video_qc/v1');
  assert.equal(r.passed, true, JSON.stringify(r.blocking));
});
test('clean portrait passes short_form', { skip: SKIP }, async () => {
  const r = await runVideoQc(p('good_port.mp4'), { profile: 'short_form' });
  assert.equal(r.passed, true, JSON.stringify(r.blocking));
});
test('portrait fails long_form; landscape fails short_form (orientation)', { skip: SKIP }, async () => {
  assert.ok((await runVideoQc(p('good_port.mp4'), { profile: 'long_form' })).blocking.includes('wrong-orientation'));
  assert.ok((await runVideoQc(p('good_land.mp4'), { profile: 'short_form' })).blocking.includes('wrong-orientation'));
});
test('black segment fails', { skip: SKIP }, async () => {
  const r = await runVideoQc(p('black.mp4'));
  assert.equal(r.passed, false);
  assert.ok(r.blocking.includes('blank-frames'), JSON.stringify(r.blocking));
});
test('frozen picture under audio fails', { skip: SKIP }, async () => {
  const r = await runVideoQc(p('frozen.mp4'));
  assert.equal(r.passed, false);
  assert.ok(r.defects.some((d) => d.severity === 'error' && /frozen|dead-air|blank/.test(d.id)), JSON.stringify(r.defects.map((d) => d.id)));
});
test('slow Ken Burns zoom under narration is not blocked as frozen', { skip: SKIP }, async () => {
  const r = await runVideoQc(p('kenburns.mp4'), { skipDecode: true });
  assert.equal(r.passed, true, JSON.stringify(r.blocking));
  assert.ok(!r.blocking.includes('frozen-with-audio'));
});
test('same image held completely still under audio still fails', { skip: SKIP }, async () => {
  const r = await runVideoQc(p('held_still.mp4'), { skipDecode: true });
  assert.equal(r.passed, false);
  assert.ok(r.blocking.includes('frozen-with-audio'), JSON.stringify(r.blocking));
});
test('missing audio track is blocking', { skip: SKIP }, async () => {
  const r = await runVideoQc(p('noaudio.mp4'));
  assert.ok(r.blocking.includes('no-audio-track'), JSON.stringify(r.blocking));
});
test('truncated file fails closed (FAIL or ERROR, never PASS)', { skip: SKIP }, async () => {
  const r = await runVideoQc(p('trunc.mp4'));
  assert.equal(r.passed, false);
  assert.notEqual(r.verdict, 'PASS');
});
test('missing file, empty file and unknown profile fail closed', async () => {
  assert.equal((await runVideoQc('/nope/x.mp4')).verdict, 'ERROR');
  const e = path.join(os.tmpdir(), `vqc-empty-${Date.now()}.mp4`);
  fs.writeFileSync(e, '');
  try { assert.equal((await runVideoQc(e)).verdict, 'ERROR'); } finally { fs.rmSync(e, { force: true }); }
  assert.equal((await runVideoQc(e, { profile: 'bogus' })).blocking[0], 'unknown_profile');
});
