// AUD-008 regression: a required audio analysis that does not complete must
// never be mistaken for a clean result. Covers the vendored vidlint ffmpeg
// plumbing and the QC adapter that consumes it.
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { runCapture, runAudioFilter } from '../../third_party/vidlint/src/ffmpeg.mjs';
import { analyzeAudio } from '../../third_party/vidlint/src/checks/audio.mjs';
import { lint } from '../../third_party/vidlint/src/lint.mjs';
import { VidlintError } from '../../third_party/vidlint/src/errors.mjs';
import { runVideoQc } from '../../src/media/videoQc.js';

const have = (c, a) => { const r = spawnSync(c, a, { stdio: 'ignore' }); return !r.error && r.status === 0; };
let SKIP = have('ffmpeg', ['-version']) ? false : 'requires ffmpeg';

let dir = null;
let fixture = null;
if (!SKIP) {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'vidlint-audio-'));
  fixture = path.join(dir, 'av.mp4');
  const r = spawnSync('ffmpeg', [
    '-y', '-v', 'error',
    '-f', 'lavfi', '-i', 'testsrc2=size=320x240:rate=24:duration=4',
    '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4',
    '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-shortest', fixture
  ]);
  if (r.error || r.status !== 0) {
    SKIP = `could not build fixture: ${String(r.stderr || r.error).slice(0, 200)}`;
    fs.rmSync(dir, { recursive: true, force: true });
    dir = null;
  }
}
after(() => { if (dir) fs.rmSync(dir, { recursive: true, force: true }); });

const CONFIG = {
  audioSilenceThresholdDb: -50,
  audioSilenceMinSeconds: 0.5,
  loudnessMinLufs: -30,
  loudnessMaxLufs: -9,
  loudnessTargetLufs: -14,
  peakCeilingDbfs: -1
};
const META = { duration: 8, audio: { codec: 'aac', sampleRate: 44100, channels: 2 } };
const GOOD = 'Summary:\n    I:         -16.0 LUFS\n    LRA:         0.0 LU\n  True peak:\n    Peak:       -1.5 dBFS\n';
const SILENT = 'silence_start: 0\nsilence_end: 8 | silence_duration: 8\n'
  + 'Summary:\n    I:         -70.0 LUFS\n    LRA:         0.0 LU\n  True peak:\n    Peak:       -inf dBFS\n';

const runnerReturning = (result) => async () => result;
const isCode = (code) => (err) => err instanceof VidlintError && err.code === code;

// ---- runAudioFilter: process outcome --------------------------------------

test('runAudioFilter: a clean exit returns the diagnostics', async () => {
  const stderr = await runAudioFilter('in.mp4', 'chain', {
    runner: runnerReturning({ code: 0, signal: null, stderr: GOOD })
  });
  assert.equal(stderr, GOOD);
});

test('runAudioFilter: non-zero exit rejects FFMPEG_FAILED', async () => {
  await assert.rejects(
    runAudioFilter('in.mp4', 'chain', {
      runner: runnerReturning({ code: 1, signal: null, stderr: 'decode exploded' })
    }),
    isCode('FFMPEG_FAILED')
  );
});

test('runAudioFilter: signal termination rejects even when code is reported as 0', async () => {
  await assert.rejects(
    runAudioFilter('in.mp4', 'chain', {
      runner: runnerReturning({ code: 0, signal: 'SIGKILL', stderr: '' })
    }),
    (err) => isCode('FFMPEG_FAILED')(err) && /SIGKILL/.test(err.message)
  );
});

test('runAudioFilter: spawn failure propagates as a fail-closed error', async () => {
  await assert.rejects(
    runAudioFilter('in.mp4', 'chain', {
      runner: async () => { throw new VidlintError('ffmpeg missing', 'FFMPEG_MISSING'); }
    }),
    isCode('FFMPEG_MISSING')
  );
});

test('runCapture: a hung child is killed and rejected with FFMPEG_TIMEOUT', async () => {
  await assert.rejects(
    runCapture(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 200 }),
    isCode('FFMPEG_TIMEOUT')
  );
});

test('runAudioFilter: a runner timeout propagates', async () => {
  await assert.rejects(
    runAudioFilter('in.mp4', 'chain', {
      runner: () => runCapture(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { timeoutMs: 200 })
    }),
    isCode('FFMPEG_TIMEOUT')
  );
});

// ---- analyzeAudio: required output ---------------------------------------

test('analyzeAudio: a valid summary is analysed normally', async () => {
  const r = await analyzeAudio({
    input: 'in.mp4', config: CONFIG, meta: META,
    runner: runnerReturning({ code: 0, signal: null, stderr: GOOD })
  });
  assert.equal(r.metrics.hasAudio, true);
  assert.equal(r.metrics.integratedLufs, -16);
  assert.equal(r.metrics.truePeakDbfs, -1.5);
});

test('analyzeAudio: missing summary rejects FFMPEG_FAILED', async () => {
  await assert.rejects(
    analyzeAudio({
      input: 'in.mp4', config: CONFIG, meta: META,
      runner: runnerReturning({ code: 0, signal: null, stderr: 'some unrelated log line\n' })
    }),
    (err) => isCode('FFMPEG_FAILED')(err) && /summary/i.test(err.message)
  );
});

test('analyzeAudio: empty required output rejects FFMPEG_FAILED', async () => {
  await assert.rejects(
    analyzeAudio({
      input: 'in.mp4', config: CONFIG, meta: META,
      runner: runnerReturning({ code: 0, signal: null, stderr: '' })
    }),
    isCode('FFMPEG_FAILED')
  );
});

test('analyzeAudio: malformed summary values reject FFMPEG_FAILED', async () => {
  await assert.rejects(
    analyzeAudio({
      input: 'in.mp4', config: CONFIG, meta: META,
      runner: runnerReturning({
        code: 0, signal: null,
        stderr: 'Summary:\n    I:         not-a-number LUFS\n  True peak:\n    Peak:       also-bad dBFS\n'
      })
    }),
    isCode('FFMPEG_FAILED')
  );
});

test('analyzeAudio: a truncated summary cannot pass using earlier progress-line values', async () => {
  await assert.rejects(
    analyzeAudio({
      input: 'in.mp4', config: CONFIG, meta: META,
      runner: runnerReturning({
        code: 0, signal: null,
        stderr: '  I:         -16.0 LUFS\n  TPK:        -1.5 dBFS\nSummary:\n'
      })
    }),
    (err) => isCode('FFMPEG_FAILED')(err) && /summary/i.test(err.message)
  );
});

test('analyzeAudio: a genuinely silent track is analysed, not misread as a failure', async () => {
  const r = await analyzeAudio({
    input: 'in.mp4', config: CONFIG, meta: META,
    runner: runnerReturning({ code: 0, signal: null, stderr: SILENT })
  });
  assert.ok(r.defects.some((d) => d.id === 'silent-audio-track'), JSON.stringify(r.defects));
});

// ---- lint / adapter: fail closed end to end -------------------------------

test('lint: a required audio failure is an error defect and summary.passed=false', { skip: SKIP }, async () => {
  const report = await lint(fixture, {
    spatialFps: 0,
    audioRunner: async () => { throw new VidlintError('simulated audio failure', 'FFMPEG_FAILED'); }
  });
  assert.equal(report.summary.passed, false);
  assert.equal(report.metrics.audio.error, 'simulated audio failure');
  assert.ok(report.defects.some((d) => d.id === 'audio-analysis-failed' && d.severity === 'error'));
});

test('lint: an audio timeout is also an error defect, not a pass', { skip: SKIP }, async () => {
  const report = await lint(fixture, {
    spatialFps: 0,
    audioRunner: async () => { throw new VidlintError('simulated audio timeout', 'FFMPEG_TIMEOUT'); }
  });
  assert.equal(report.summary.passed, false);
  assert.ok(report.defects.some((d) => d.id === 'audio-analysis-failed' && d.severity === 'error'));
});

test('runVideoQc: an audio-analysis failure is blocking', { skip: SKIP }, async () => {
  const r = await runVideoQc(fixture, {
    skipDecode: true,
    lintOptions: { audioRunner: async () => { throw new VidlintError('simulated audio failure', 'FFMPEG_FAILED'); } }
  });
  assert.equal(r.passed, false);
  assert.equal(r.verdict, 'FAIL');
  assert.ok(r.blocking.includes('audio-analysis-failed'), JSON.stringify(r.blocking));
});

test('runVideoQc: an audio spawn failure fails closed with ERROR', { skip: SKIP }, async () => {
  const r = await runVideoQc(fixture, {
    skipDecode: true,
    lintOptions: { audioRunner: async () => { throw new VidlintError('ffmpeg missing', 'FFMPEG_SPAWN_FAILED'); } }
  });
  assert.equal(r.passed, false);
  assert.equal(r.verdict, 'ERROR');
  assert.ok(r.blocking.includes('analysis_failed'), JSON.stringify(r.blocking));
});
