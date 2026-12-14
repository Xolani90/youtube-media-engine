import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { analyzeMediaQa, defaultRunner, parseAnalysisOutput, silentSecondsWithinAudio, eventSecondsWithinVideo, writeQaReportArtifact, verifyQaReportBinding, resolveMediaQaEnabled, QA_STATUS, QA_SEVERITY, QA_THRESHOLDS, singleColourRatio, checkBitratePlausibility, parseDecimalRational, durationToTicks, windowIndexExact, verifySingleColourEvidence, validateDurationTsValue } from '../../src/media/qaWorker.js';
import { renderMotionClip, planMotion } from '../../src/media/motion.js';

// Real FFmpeg/FFprobe, real worker. Synthetic media is deterministic; every generated file is removed.

const WORK = fs.mkdtempSync(path.join(os.tmpdir(), 'media-qa-'));
after(() => fs.rmSync(WORK, { recursive: true, force: true }));

const W = 320; const H = 240;
const ff = (args) => execFileSync('ffmpeg', ['-v', 'error', '-y', ...args], { stdio: ['ignore', 'pipe', 'pipe'] });
const out = (name) => path.join(WORK, name);
const enc = ['-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', '-ar', '48000'];
const moving = (d) => ['-f', 'lavfi', '-i', `testsrc2=s=${W}x${H}:r=24:d=${d}`];
const speechLike = (d, vol = 2) => ['-f', 'lavfi', '-i', `sine=frequency=220:duration=${d}:sample_rate=48000,volume=${vol}`];
const checks = (r) => r.findings.map((f) => f.check);
const sev = (r, check) => r.findings.find((f) => f.check === check)?.severity;

function make(name, inputs, extra = []) { const f = out(name); ff([...inputs, ...enc, ...extra, f]); return f; }

test('legitimate moving video with sane audio: COMPLETE, no FAIL_CANDIDATE, nothing enforced', () => {
  const f = make('good.mp4', [...moving(6), ...speechLike(6)]);
  const r = analyzeMediaQa(f);
  assert.equal(r.status, QA_STATUS.COMPLETE, JSON.stringify(r.unavailable));
  assert.equal(r.decode.ok, true);
  assert.equal(r.black.black_seconds, 0);
  assert.equal(r.freeze.frozen_seconds, 0);
  assert.ok(r.findings.every((x) => x.severity === QA_SEVERITY.WARN), JSON.stringify(r.findings));
  assert.ok(r.findings.every((x) => x.enforced === false));
  assert.equal(r.mode, 'DIAGNOSTIC');
  assert.match(r.tools.ffmpeg.version, /^\d/);
  assert.match(r.file.sha256, /^[0-9a-f]{64}$/);
});

test('completely black video is a WARN diagnostic (black_video)', () => {
  const f = make('black.mp4', [...['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=24:d=6`], ...speechLike(6)]);
  const r = analyzeMediaQa(f);
  assert.equal(r.status, QA_STATUS.COMPLETE);
  assert.equal(sev(r, 'black_video'), QA_SEVERITY.WARN);
  assert.ok(r.black.ratio >= 0.9);
});

test('fully frozen video is detected (WARN-only by calibration) and the EOF-running freeze is reported as unterminated, not dropped', () => {
  const f = make('frozen.mp4', [...['-f', 'lavfi', '-i', `color=c=0x336699:s=${W}x${H}:r=24:d=6`], ...speechLike(6)]);
  const r = analyzeMediaQa(f);
  assert.equal(sev(r, 'frozen_video'), QA_SEVERITY.WARN);
  assert.ok(r.freeze.ratio >= 0.9);
  assert.ok(r.freeze.segments.some((x) => x.unterminated), 'FFmpeg 6.1 emits only freeze_start for a freeze to EOF');
});

test('freeze that continues to EOF after legitimate motion is still measured (parser: start with no end)', () => {
  // 3 s of motion then 5 s frozen to end of file.
  const f = out('freeze-eof.mp4');
  ff([...moving(3), ...speechLike(8), '-filter_complex', '[0:v]trim=0:3,setpts=PTS-STARTPTS[a];[a]tpad=stop_mode=clone:stop_duration=5[v]', '-map', '[v]', '-map', '1:a', ...enc, f]);
  const r = analyzeMediaQa(f);
  const seg = r.freeze.segments.at(-1);
  assert.ok(seg, 'a freeze segment must be reported');
  assert.ok(seg.duration >= 4, `freeze to EOF duration ${seg.duration}`);
  assert.ok(seg.start >= 2.5 && seg.start <= 3.5, `freeze starts after the motion (${seg.start})`);
  assert.ok(['frozen_segment', 'frozen_video'].some((c) => checks(r).includes(c)));
  // Version-independent parser contract: a start event with no terminator must be closed against the stream duration.
  const p = parseAnalysisOutput('[freezedetect @ 0x1] lavfi.freezedetect.freeze_start: 3\n', { videoDuration: 8, audioDuration: 8 });
  assert.deepEqual(p.freeze, [{ start: 3, end: 8, duration: 5, unterminated: true }]);
  // ...and a terminated event (newer builds) is parsed as terminated.
  const p2 = parseAnalysisOutput('lavfi.freezedetect.freeze_start: 3\nlavfi.freezedetect.freeze_duration: 2\nlavfi.freezedetect.freeze_end: 5\n', { videoDuration: 8, audioDuration: 8 });
  assert.deepEqual(p2.freeze, [{ start: 3, duration: 2, end: 5, unterminated: false }]);
});

test('silent audio track is a WARN diagnostic (effectively_silent_audio)', () => {
  const f = make('silent.mp4', [...moving(6), '-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=mono:d=6']);
  const r = analyzeMediaQa(f);
  assert.equal(r.status, QA_STATUS.COMPLETE, JSON.stringify(r.unavailable));
  assert.equal(sev(r, 'effectively_silent_audio'), QA_SEVERITY.WARN);
  // The ratio is a fraction of the audio duration, so it can never leave 0..1 (FFmpeg may close an EOF silence slightly late).
  assert.ok(r.silence.ratio >= 0 && r.silence.ratio <= 1, `silent ratio ${r.silence.ratio}`);
  assert.ok(r.silence.silent_seconds <= r.streams.audio.duration_seconds, `silent ${r.silence.silent_seconds}s of ${r.streams.audio.duration_seconds}s`);
});

test('silent seconds are clamped to the audio duration (an EOF silence closed past the end cannot push the ratio above 1); shorter silences are untouched', () => {
  assert.equal(silentSecondsWithinAudio(10.005, 10), 10);
  assert.equal(silentSecondsWithinAudio(4, 10), 4);
  assert.equal(silentSecondsWithinAudio(0, 10), 0);
  assert.equal(silentSecondsWithinAudio(3.2, null), 3.2, 'unknown audio duration: nothing to clamp against');
});

// Black / freeze ratios go through the real worker; only FFmpeg's detector log (and, for the invalid-duration case, the probe
// JSON) is substituted, so the report is built by the production code path.
const detectorRunner = (analysisStderr, probeEdit = (p) => p) => (cmd, args, o) => {
  if (args.includes('-vf')) return { status: 0, signal: null, stdout: '', stderr: analysisStderr, error: null };
  const r = defaultRunner(cmd, args, o);
  return args.includes('-print_format') ? { ...r, stdout: JSON.stringify(probeEdit(JSON.parse(r.stdout))) } : r;
};
const durationProbeRunner = (durationOutput, countCalls = []) =>
  (cmd, args, options) => {
    if (
      args.includes('-show_entries') &&
      args.includes('stream=duration_ts')
    ) {
      return {
        status: 0,
        signal: null,
        stdout: durationOutput,
        stderr: '',
        error: null
      };
    }

    if (args.includes('-count_frames')) {
      countCalls.push(args);
    }

    return defaultRunner(cmd, args, options);
  };
const blackLog = (d) => `[blackdetect @ 0x1] black_start:0 black_end:${d} black_duration:${d}\n`;
const freezeLog = (d) => `lavfi.freezedetect.freeze_start: 0\nlavfi.freezedetect.freeze_duration: ${d}\nlavfi.freezedetect.freeze_end: ${d}\n`;

test('duration_ts validator preserves large integer strings exactly', () => {
  const result = validateDurationTsValue('9007199254740993');

  assert.equal(result.valid, true);
  assert.equal(result.bigInt, 9007199254740993n);
});

test('duration_ts validator rejects malformed, missing and unsafe values', () => {
  const invalid = [
    null, undefined, '', 'N/A', ' 123 ', '0', '-1',
    '12.5', '1e6', 'abc',
    0, -1, 1.5,
    Number.MAX_SAFE_INTEGER + 1,
    NaN, Infinity, {}
  ];

  for (const value of invalid) {
    assert.equal(
      validateDurationTsValue(value).valid,
      false,
      `Unexpectedly accepted ${String(value)}`
    );
  }
});

test('duration_ts validator accepts positive integer strings', () => {
  for (const value of ['1', '25600', '9007199254740993']) {
    assert.equal(validateDurationTsValue(value).valid, true, value);
  }
});

test('missing duration_ts prevents decoded-frame counting', () => {
  const f = make('duration-missing.mp4', [...moving(4), ...speechLike(4)]);
  const countCalls = [];
  const r = analyzeMediaQa(f, {
    runner: durationProbeRunner('', countCalls)
  });

  assert.equal(countCalls.length, 0);
  assert.ok(r.unavailable.some(
    (item) => item.check === 'single_colour' &&
      item.reason === 'DURATION_UNKNOWN'
  ));
  assert.equal(r.single_colour.ran, false);
});

test('invalid duration_ts prevents decoded-frame counting', () => {
  const f = make('duration-invalid.mp4', [...moving(4), ...speechLike(4)]);
  const countCalls = [];
  const r = analyzeMediaQa(f, {
    runner: durationProbeRunner('12.5\n', countCalls)
  });

  assert.equal(countCalls.length, 0);
  assert.ok(r.unavailable.some(
    (item) => item.check === 'single_colour' &&
      item.reason === 'INVALID_DURATION_TS'
  ));
  assert.equal(r.single_colour.ran, false);
});
test('failed duration_ts probe prevents decoded-frame counting', () => {
  const f = make('duration-probe-failed.mp4', [...moving(4), ...speechLike(4)]);
  const countCalls = [];

  const runner = (cmd, args, options) => {
    if (
      args.includes('-show_entries') &&
      args.includes('stream=duration_ts')
    ) {
      return {
        status: 1,
        signal: null,
        stdout: '',
        stderr: 'synthetic duration probe failure',
        error: null
      };
    }

    if (args.includes('-count_frames')) {
      countCalls.push(args);
    }

    return defaultRunner(cmd, args, options);
  };

  const r = analyzeMediaQa(f, { runner });

  assert.equal(countCalls.length, 0);
  assert.ok(r.unavailable.some(
    (item) => item.check === 'single_colour' &&
      item.reason === 'DURATION_TS_PROBE_FAILED'
  ));
  assert.equal(r.single_colour.ran, false);
});
test('24 fps / 511 frames: exact 511/24 duration completes without a terminating decimal', () => {
  // 511 frames at 24 fps is 511/24 s. The denominator retains a factor of 3,
  // so the duration is not a terminating decimal. The exact duration_ts and
  // time base must still drive the measurement, while the FFmpeg expression
  // uses an exact rational constant rather than failing the check.
  const f = make('sc-24fps-511.mp4', [...moving(30), ...speechLike(22)], ['-frames:v', '511', '-shortest']);
  const r = analyzeMediaQa(f);

  assert.equal(r.status, QA_STATUS.COMPLETE, JSON.stringify(r.unavailable));
  assert.equal(r.single_colour.ran, true, JSON.stringify(r.unavailable));
  assert.equal(r.single_colour.binding_verified, true);
  assert.equal(r.single_colour.expected_frame_count, 511);
  assert.deepEqual(r.single_colour.window_labels, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
  assert.ok(
    !r.unavailable.some(
      (item) => item.check === 'single_colour' && item.reason === 'NON_TERMINATING_DECIMAL'
    ),
    JSON.stringify(r.unavailable)
  );
});
test('black and frozen ratios: in-range results are unchanged', () => {
  const f = make('ratio-normal.mp4', [...moving(4), ...speechLike(4)]);
  const base = analyzeMediaQa(f, { runner: detectorRunner('') });
  const vd = base.streams.video.duration_seconds;
  const r = analyzeMediaQa(f, { runner: detectorRunner(blackLog(1) + freezeLog(2)) });
  assert.equal(r.black.black_seconds, 1);
  assert.equal(r.black.ratio, Math.round((1 / vd) * 1e4) / 1e4);
  assert.equal(r.freeze.frozen_seconds, 2);
  assert.equal(r.freeze.ratio, Math.round((2 / vd) * 1e4) / 1e4);
  assert.equal(analyzeMediaQa(f, { runner: detectorRunner('') }).black.ratio, 0);
});

test('black and frozen ratios are capped at 1 when a detector closes past the end of the video', () => {
  const f = make('ratio-over.mp4', [...moving(4), ...speechLike(4)]);
  const vd = analyzeMediaQa(f, { runner: detectorRunner('') }).streams.video.duration_seconds;
  const r = analyzeMediaQa(f, { runner: detectorRunner(blackLog(vd + 0.5) + freezeLog(vd + 0.5)) });
  assert.equal(r.black.ratio, 1);
  assert.equal(r.freeze.ratio, 1);
  assert.ok(r.black.black_seconds <= vd && r.freeze.frozen_seconds <= vd, `${r.black.black_seconds} / ${r.freeze.frozen_seconds} of ${vd}s`);
  // The warn / fail-candidate decisions are unchanged: a full-length black or frozen video is still reported as before.
  assert.equal(sev(r, 'black_video'), QA_SEVERITY.WARN);
  assert.equal(sev(r, 'frozen_video'), QA_SEVERITY.WARN);
});

test('black and frozen ratios: unknown video duration keeps the null ratio and never produces NaN or Infinity', () => {
  const f = make('ratio-nodur.mp4', [...moving(4), ...speechLike(4)]);
  const dropDuration = (p) => { for (const st of p.streams) if (st.codec_type === 'video') st.duration = 'N/A'; delete p.format.duration; return p; };
  const r = analyzeMediaQa(f, { runner: detectorRunner(blackLog(2) + freezeLog(2), dropDuration) });
  assert.equal(r.black.ratio, null);
  assert.equal(r.freeze.ratio, null);
  const nums = [r.black.black_seconds, r.freeze.frozen_seconds];
  assert.ok(nums.every((n) => Number.isFinite(n)), JSON.stringify(nums));
  assert.ok(!JSON.stringify(r).includes('NaN') && !JSON.stringify(r).includes('Infinity'));
});

test('event seconds are clamped to the video duration; in-range and unknown-duration values are untouched', () => {
  assert.equal(eventSecondsWithinVideo(6.005, 6), 6);
  assert.equal(eventSecondsWithinVideo(2.5, 6), 2.5);
  assert.equal(eventSecondsWithinVideo(0, 6), 0);
  assert.equal(eventSecondsWithinVideo(3.2, null), 3.2);
  assert.equal(eventSecondsWithinVideo(3.2, 0), 3.2);
});

test('near-silent audio is a WARN diagnostic', () => {
  const f = make('near-silent.mp4', [...moving(6), ...speechLike(6, 0.0005)]);
  const r = analyzeMediaQa(f);
  assert.equal(sev(r, 'effectively_silent_audio'), QA_SEVERITY.WARN, JSON.stringify(r.loudness));
});

test('excessively loud audio is flagged (loudness deviation WARN + true-peak WARN)', () => {
  const f = make('loud.mp4', [...moving(6), ...speechLike(6, 8)], ['-af', 'alimiter=limit=1:level=disabled']);
  const r = analyzeMediaQa(f);
  assert.equal(sev(r, 'loudness_deviation'), QA_SEVERITY.WARN, JSON.stringify(r.loudness));
  assert.ok(r.loudness.deviation_lu > QA_THRESHOLDS.loudness.fail_candidate_abs_deviation_lu);
  assert.equal(sev(r, 'true_peak_overshoot'), QA_SEVERITY.WARN, JSON.stringify(r.loudness)); // a real overshoot (+1.4 dBFS in calibration) is still flagged, warn-only
});

test('audio/video duration mismatch is flagged', () => {
  const f = out('mismatch.mp4');
  ff([...moving(10), ...speechLike(4), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', '-c:a', 'aac', f]);
  const r = analyzeMediaQa(f);
  assert.ok(r.av_duration_discrepancy_seconds > 5, `discrepancy ${r.av_duration_discrepancy_seconds}`);
  assert.equal(sev(r, 'av_duration_mismatch'), QA_SEVERITY.WARN);
});

test('truncated media is flagged via the decode pass, never reported clean', () => {
  const good = make('to-truncate.mp4', [...moving(10), ...speechLike(10)], ['-movflags', '+faststart']);
  const bytes = fs.readFileSync(good);
  const f = out('truncated.mp4');
  fs.writeFileSync(f, bytes.subarray(0, Math.floor(bytes.length * 0.45)));
  const r = analyzeMediaQa(f);
  assert.equal(r.clean, false);
  assert.ok(r.decode.error_line_count > 0 || r.unavailable.length > 0 || r.probe.ok === false, JSON.stringify({ d: r.decode, u: r.unavailable }));
  assert.ok(r.findings.some((x) => x.check === 'decode_errors' && x.severity === QA_SEVERITY.WARN) || r.unavailable.length > 0);
});

test('corrupted media is flagged via the decode pass, never reported clean', () => {
  const good = make('to-corrupt.mp4', [...moving(10), ...speechLike(10)], ['-movflags', '+faststart']);
  const bytes = Buffer.from(fs.readFileSync(good));
  for (let i = Math.floor(bytes.length * 0.4); i < Math.floor(bytes.length * 0.6); i += 7) bytes[i] ^= 0xff;
  const f = out('corrupt.mp4');
  fs.writeFileSync(f, bytes);
  const r = analyzeMediaQa(f);
  assert.equal(r.clean, false);
  assert.ok(r.findings.some((x) => x.check === 'decode_errors') || r.unavailable.length > 0, JSON.stringify({ d: r.decode, u: r.unavailable }));
});

const DARK_STILLS = {
  // Textured dark stills: realistic low-key photos/graphics.
  'dark-textured': ['-f', 'lavfi', '-i', 'testsrc2=s=1280x720:r=1:d=1', '-vf', 'eq=brightness=-0.45'],
  'dark-gradient-noise': ['-f', 'lavfi', '-i', 'gradients=s=1280x720:d=1:n=2:seed=7', '-vf', 'eq=brightness=-0.35,noise=alls=12:allf=t']
};

test('legitimate textured dark-still Ken Burns clips from the REAL renderMotionClip: no freeze or black finding across every motion plan', () => {
  let clips = 0;
  for (const [name, args] of Object.entries(DARK_STILLS)) {
    const still = out(`${name}.png`);
    ff([...args, '-frames:v', '1', still]);
    for (let i = 0; i < 6; i++) {
      const motion = planMotion({ assetId: `asset-${i}`, segmentIndex: i });
      const clip = out(`kb-${name}-${i}.mp4`);
      renderMotionClip({ imagePath: still, outputPath: clip, motion, width: 640, height: 360, fps: 24, durationSeconds: 8 });
      const f = out(`kb-${name}-${i}-av.mp4`);
      ff(['-i', clip, ...speechLike(8), '-c:v', 'copy', '-c:a', 'aac', '-shortest', f]);
      const r = analyzeMediaQa(f, { context: { kenBurnsMotion: true } });
      assert.equal(r.status, QA_STATUS.COMPLETE, JSON.stringify(r.unavailable));
      assert.deepEqual(checks(r).filter((c) => /frozen|black/.test(c)), [], `${name} plan ${i} (${motion.mode}): ${JSON.stringify(r.freeze)}`);
      clips++;
    }
  }
  assert.equal(clips, 12);
});

test('DOCUMENTED LIMITATION: near-uniform dark still + real motion is indistinguishable from a freeze, so it is WARN-only and never black/FAIL_CANDIDATE', () => {
  const still = out('uniform-dark.png');
  ff(['-f', 'lavfi', '-i', 'color=c=0x0a0a14:s=1280x720:d=1', '-vf', 'noise=alls=3:allf=t', '-frames:v', '1', still]);
  const clip = out('kb-uniform.mp4');
  renderMotionClip({ imagePath: still, outputPath: clip, motion: planMotion({ assetId: 'asset-0', segmentIndex: 0 }), width: 640, height: 360, fps: 24, durationSeconds: 8 });
  const f = out('kb-uniform-av.mp4');
  ff(['-i', clip, ...speechLike(8), '-c:v', 'copy', '-c:a', 'aac', '-shortest', f]);
  const r = analyzeMediaQa(f, { context: { kenBurnsMotion: true } });
  // WP1: single-colour detection is a new diagnostic (WARN) and correctly flags this uniform frame;
  // the test's original intent (freeze is WARN-only, never black_video/FAIL_CANDIDATE from freeze) is preserved.
  assert.ok(!checks(r).some((c) => c === 'black_video'), 'pix_th 0.03 must not call a legitimate near-black still black');
  assert.ok(!checks(r).some((c) => c === 'frozen_video' && r.findings.find((f) => f.check === 'frozen_video')?.severity === QA_SEVERITY.FAIL_CANDIDATE), 'freeze must remain WARN, not FAIL_CANDIDATE');
});

test('a truly static video is still detected at the calibrated freeze noise level (-70dB)', () => {
  assert.equal(QA_THRESHOLDS.freeze.noise_db, -70);
  const f = make('static.mp4', [...['-f', 'lavfi', '-i', `color=c=0x203040:s=${W}x${H}:r=24:d=8`], ...speechLike(8)]);
  assert.equal(sev(analyzeMediaQa(f), 'frozen_video'), QA_SEVERITY.WARN);
});

test('stillness is downgraded to WARN (not FAIL_CANDIDATE) when the caller says Ken Burns motion was disabled', () => {
  const f = make('static-ctx.mp4', [...['-f', 'lavfi', '-i', `color=c=0x203040:s=${W}x${H}:r=24:d=8`], ...speechLike(8)]);
  const r = analyzeMediaQa(f, { context: { kenBurnsMotion: false } });
  assert.equal(sev(r, 'frozen_video'), QA_SEVERITY.WARN);
});

// ---- tool / subprocess failure handling: never a clean report when analysis did not run ----

test('missing FFmpeg/FFprobe executables: explicit unavailable, FAILED/INCOMPLETE, never clean', () => {
  const f = make('for-missing.mp4', [...moving(2), ...speechLike(2)]);
  const r = analyzeMediaQa(f, { ffmpegPath: path.join(WORK, 'no-such-ffmpeg'), ffprobePath: path.join(WORK, 'no-such-ffprobe') });
  assert.equal(r.clean, false);
  assert.equal(r.status, QA_STATUS.INCOMPLETE);
  assert.ok(r.unavailable.some((u) => u.check === 'ffmpeg' && u.reason === 'EXECUTABLE_NOT_FOUND'));
  assert.ok(r.unavailable.some((u) => u.check === 'ffprobe' && u.reason === 'EXECUTABLE_NOT_FOUND'));
});

test('real subprocess timeout is recorded (1 ms budget against real ffmpeg), never clean', () => {
  const f = make('for-timeout.mp4', [...moving(2), ...speechLike(2)]);
  const r = analyzeMediaQa(f, { timeoutMs: { version: 1 } });
  assert.equal(r.clean, false);
  assert.ok(r.unavailable.some((u) => /TIMEOUT/.test(u.reason)), JSON.stringify(r.unavailable));
});

test('failed analysis subprocess (non-zero exit, no diagnostics) -> detector checks unavailable, status INCOMPLETE, never clean', () => {
  const f = make('for-fail.mp4', [...moving(2), ...speechLike(2)]);
  const runner = (cmd, args, o) => (args.includes('-vf') || args.includes('-af')
    ? { status: 1, signal: null, stdout: '', stderr: '', error: null }
    : defaultRunner(cmd, args, o));
  const r = analyzeMediaQa(f, { runner });
  assert.equal(r.status, QA_STATUS.INCOMPLETE);
  assert.equal(r.clean, false);
  for (const c of ['black', 'freeze', 'loudness', 'silence']) assert.ok(r.unavailable.some((u) => u.check === c), `${c} must be unavailable`);
});

test('malformed ffprobe JSON and missing ebur128 summary are explicit, never clean', () => {
  const f = make('for-malformed.mp4', [...moving(2), ...speechLike(2)]);
  const badProbe = analyzeMediaQa(f, { runner: (cmd, args, o) => (args.includes('-print_format') ? { status: 0, signal: null, stdout: '{not json', stderr: '', error: null } : defaultRunner(cmd, args, o)) });
  assert.ok(badProbe.unavailable.some((u) => u.reason === 'PROBE_OUTPUT_MALFORMED'));
  assert.equal(badProbe.clean, false);

  const noSummary = analyzeMediaQa(f, { runner: (cmd, args, o) => (args.includes('-af') ? { status: 0, signal: null, stdout: '', stderr: 'garbage with no detector output', error: null } : defaultRunner(cmd, args, o)) });
  assert.ok(noSummary.unavailable.some((u) => u.check === 'loudness' && u.reason === 'EBUR128_SUMMARY_MISSING_OR_UNPARSEABLE'));
  assert.equal(noSummary.status, QA_STATUS.INCOMPLETE);
  assert.equal(noSummary.clean, false);
});

test('missing file, empty file and a file with no audio stream are explicit', () => {
  assert.ok(analyzeMediaQa(out('nope.mp4')).unavailable.some((u) => u.reason === 'FILE_MISSING'));
  fs.writeFileSync(out('empty.mp4'), '');
  assert.ok(analyzeMediaQa(out('empty.mp4')).unavailable.some((u) => u.reason === 'FILE_EMPTY'));
  const f = out('video-only.mp4');
  ff([...moving(2), '-c:v', 'libx264', '-pix_fmt', 'yuv420p', f]);
  const r = analyzeMediaQa(f);
  assert.ok(r.unavailable.some((u) => u.check === 'audio_checks' && u.reason === 'NO_AUDIO_STREAM'));
  assert.equal(r.clean, false);
});

// ---- report <-> artifact checksum binding ----

test('report is bound to the exact artifact checksum; attaching it to a different file is detected', () => {
  const a = make('bind-a.mp4', [...moving(3), ...speechLike(3)]);
  const b = make('bind-b.mp4', [...moving(4), ...speechLike(4)]);
  const report = analyzeMediaQa(a);
  const w = writeQaReportArtifact({ dir: WORK, filename: 'bind-report.json', report, artifactPath: a });
  assert.equal(w.written, true);
  assert.deepEqual(verifyQaReportBinding({ reportPath: w.path, artifactPath: a, expectedReportChecksum: w.checksum }).bound, true);
  assert.equal(verifyQaReportBinding({ reportPath: w.path, artifactPath: b }).reason, 'ARTIFACT_CHECKSUM_MISMATCH');
  // refuses to write a report for bytes it did not analyse
  assert.equal(writeQaReportArtifact({ dir: WORK, filename: 'x.json', report, artifactPath: b }).written, false);
  // tampered report is detected by the recorded report checksum
  fs.writeFileSync(w.path, fs.readFileSync(w.path, 'utf8').replace('DIAGNOSTIC', 'ENFORCED'));
  assert.equal(verifyQaReportBinding({ reportPath: w.path, artifactPath: a, expectedReportChecksum: w.checksum }).reason, 'REPORT_CHECKSUM_MISMATCH');
});

test('MEDIA_QA switch: on by default, off only for an explicit off value, unknown values never silently disable', () => {
  assert.equal(resolveMediaQaEnabled({}), true);
  assert.equal(resolveMediaQaEnabled({ MEDIA_QA: 'off' }), false);
  assert.equal(resolveMediaQaEnabled({ MEDIA_QA: 'banana' }), true);
});

test('ebur128 parser records LRA for the evidence-only no-music warning', () => {
  const parsed = parseAnalysisOutput(`[Parsed_ebur128_0 @ x] Summary:\n  Integrated loudness:\n    I:         -14.0 LUFS\n  Loudness range:\n    LRA:         2.0 LU\n  True peak:\n    Peak:        -2.0 dBFS`, { videoDuration: 1, audioDuration: 1 });
  assert.equal(parsed.loudnessRange, 2);
});

test('singleColourRatio: uniform frame yields ratio 1', () => {
  const buf = Buffer.alloc(160*90*3);
  for (let i = 0; i < buf.length; i += 3) { buf[i]=10; buf[i+1]=20; buf[i+2]=30; }
  assert.equal(singleColourRatio(buf, 160, 90), 1);
});

test('singleColourRatio: mixed colours yields low ratio', () => {
  const buf = Buffer.alloc(160*90*3);
  for (let i = 0; i < buf.length; i += 3) { buf[i]= (i*7)%256; buf[i+1]=(i*13)%256; buf[i+2]=(i*19)%256; }
  assert.ok(singleColourRatio(buf, 160, 90) < 0.05);
});

test('singleColourRatio: invalid input yields 0', () => {
  assert.equal(singleColourRatio(null, 160, 90), 0);
  assert.equal(singleColourRatio(Buffer.alloc(10), 160, 90), 0);
  assert.equal(singleColourRatio(Buffer.alloc(100), 0, 90), 0);
});

test('checkBitratePlausibility: plausible bitrate not flagged', () => {
  const r = checkBitratePlausibility(5*1024*1024, 60, { minKbps: 200, maxKbps: 12000 });
  assert.equal(r.flagged, false);
  assert.ok(r.kbps > 200 && r.kbps < 12000);
  assert.equal(r.reason, null);
});

test('checkBitratePlausibility: too low flagged', () => {
  const r = checkBitratePlausibility(1000, 60, { minKbps: 200, maxKbps: 12000 });
  assert.equal(r.flagged, true);
  assert.equal(r.reason, 'bitrate_too_low');
});

test('checkBitratePlausibility: too high flagged', () => {
  const r = checkBitratePlausibility(100*1024*1024, 10, { minKbps: 200, maxKbps: 12000 });
  assert.equal(r.flagged, true);
  assert.equal(r.reason, 'bitrate_too_high');
});

test('checkBitratePlausibility: zero duration returns duration_unknown', () => {
  const r = checkBitratePlausibility(1000, 0, { minKbps: 200, maxKbps: 12000 });
  assert.equal(r.kbps, null);
  assert.equal(r.reason, 'duration_unknown');
  assert.equal(r.flagged, false);
});

test('checkBitratePlausibility: missing duration returns duration_unknown', () => {
  const r = checkBitratePlausibility(1000, null, { minKbps: 200, maxKbps: 12000 });
  assert.equal(r.kbps, null);
  assert.equal(r.reason, 'duration_unknown');
});

test('analyzeMediaQa exposes single_colour and bitrate fields', () => {
  const f = path.join(WORK, 'qa-fields.mp4');
  // reuse a generated file if exists; otherwise skip body by creating minimal media
  try {
    execFileSync('ffmpeg', ['-v','error','-y','-f','lavfi','-i',`testsrc2=s=${W}x${H}:r=24:d=2`, '-f','lavfi','-i','sine=frequency=220:duration=2', ...['-c:v','libx264','-pix_fmt','yuv420p','-c:a','aac','-ar','48000'], f], { stdio: ['ignore','pipe','pipe'] });
  } catch (e) { /* ignore */ }
  const r = analyzeMediaQa(f);
  assert.ok('single_colour' in r);
  assert.ok('bitrate' in r);
  assert.equal(r.single_colour.enforced, undefined); // field not on sub-object; enforced lives on findings
  assert.ok(r.findings.every((x) => x.enforced === false));
  assert.equal(r.mode, 'DIAGNOSTIC');
});

test('diagnostic findings never reject media (single-colour/bitrate enforced=false)', () => {
  // Plausibility: any findings added carry enforced:false by construction (add() sets it).
  const r = analyzeMediaQa(path.join(WORK, 'qa-fields.mp4'));
  for (const f of r.findings) assert.equal(f.enforced, false);
});

// ---- WP1 exact sampling / SHA-256 binding regression coverage ----

const rat = (num, den = 1) => ({ num: BigInt(num), den: BigInt(den) });
const SC_WIDTH = 2; const SC_HEIGHT = 1; const SC_BYTES = SC_WIDTH * SC_HEIGHT * 3;

function makeSingleColourEvidence() {
  const scanPts = Array.from({ length: 20 }, (_, i) => i);
  const selectedPts = Array.from({ length: 10 }, (_, i) => i * 2 + 1);
  const rawFrames = Buffer.concat(Array.from({ length: 10 }, (_, i) =>
    Buffer.from(Array.from({ length: SC_BYTES }, (_, j) => (i * 17 + j) % 256))));
  const hashes = Array.from({ length: 10 }, (_, i) =>
    crypto.createHash('sha256').update(rawFrames.subarray(i * SC_BYTES, (i + 1) * SC_BYTES)).digest('hex'));
  const stderr = [
    ...scanPts.map((p, i) => `[Parsed_showinfo_1 @ x] n: ${i} pts: ${p} pts_time:${p / 20} duration:1 fmt:yuv420p s:2x1`),
    ...selectedPts.map((p, i) => `[Parsed_showinfo_5 @ x] n: ${i} pts: ${p} pts_time:${p / 20} checksum:ABCD fmt:rgb24 s:2x1`),
    '[Parsed_showinfo_1 @ x] config in time_base: 1/1, frame_rate: 20/1',
    '[Parsed_showinfo_1 @ x]   side data - H.26[45] User Data Unregistered SEI message: UUID=dc45e9bd-e6d9-48b7-962c-d820d923eeef',
    '[Parsed_showinfo_1 @ x] User Data=78323634202d20636f726520313635207233323233',
    '[Parsed_showinfo_1 @ x] ',
    '[Parsed_showinfo_1 @ x] color_range:unknown color_space:unknown color_primaries:unknown color_trc:unknown'
  ].join('\n');
  const framehash = [
    '#format: frame checksums', '#hash: SHA256', '#tb 0: 1/1', '#dimensions 0: 2x1',
    ...selectedPts.map((p, i) => `0, 0, ${p}, 1, ${SC_BYTES}, ${hashes[i]}`)
  ].join('\n');
  const progress = 'frame=10\nout_time_ms=20000000\nprogress=end\n';
  return { stderr, framehash, rawFrames, hashes, scanPts, selectedPts, progress };
}

const verifySynthetic = (evidence, overrides = {}) => verifySingleColourEvidence({
  stderr: evidence.stderr, framehash: evidence.framehash, rawFrames: evidence.rawFrames,
  progress: evidence.progress, totalTicks: rat(20), timeBase: rat(1), sampleFrames: 10,
  width: SC_WIDTH, height: SC_HEIGHT, shift: 4, expectedFrameCount: 20, ...overrides
});

test('exact rational conversion: divisibility, non-divisibility and 1/1e9 epsilon boundaries', () => {
  const exact = durationToTicks('5.375', '1/12288');
  assert.deepEqual(exact, { num: 66048n, den: 1n });
  const nonDivisible = durationToTicks('5.376', '1/12288');
  assert.equal(nonDivisible.num, 8257536n);
  assert.equal(nonDivisible.den, 125n);
  assert.deepEqual(parseDecimalRational('6.000000'), { num: 6n, den: 1n });
  // A +1-tick epsilon would yield label 0 here; the approved 1e-9 quotient epsilon yields label 1.
  assert.equal(windowIndexExact(1999999999n, rat(40000000000)), 1n);
  // Just below the approved epsilon stays in the previous window.
  assert.equal(windowIndexExact(249999999n, rat(5000000000)), 0n);
});

test('WP1 verification binds SHA-256 to every raw frame and proves ten exact windows', () => {
  const ev = makeSingleColourEvidence();
  const v = verifySynthetic(ev);
  assert.equal(v.ok, true, v.reason);
  assert.deepEqual(v.selectedPts, ['1', '3', '5', '7', '9', '11', '13', '15', '17', '19']);
  assert.deepEqual(v.labels, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
  assert.equal(v.scanFrameCount, 20);
  assert.equal(v.framehashCount, 10);
  assert.equal(v.frameBytes, 6);

  // Identical uniform frames legitimately share a digest; distinct PTS records must still verify.
  const uniform = makeSingleColourEvidence();
  const sameFrame = Buffer.from(Array.from({ length: SC_BYTES }, (_, j) => j % 256));
  uniform.rawFrames = Buffer.concat(Array.from({ length: 10 }, () => sameFrame));
  const sameDigest = crypto.createHash('sha256').update(sameFrame).digest('hex');
  uniform.framehash = [
    '#format: frame checksums', '#hash: SHA256', '#tb 0: 1/1', '#dimensions 0: 2x1',
    ...uniform.selectedPts.map((p) => `0, 0, ${p}, 1, ${SC_BYTES}, ${sameDigest}`)
  ].join('\n');
  const uv = verifySynthetic(uniform);
  assert.equal(uv.ok, true, uv.reason);
});

test('WP1 verification rejects malformed, duplicate, reordered, unbound and truncated evidence', () => {
  const badFormat = makeSingleColourEvidence();
  badFormat.framehash = badFormat.framehash.replace(badFormat.hashes[0], badFormat.hashes[0].slice(0, 63));
  assert.equal(verifySynthetic(badFormat).reason, 'FD3_HASH_FORMAT_INVALID');

  const wrongDigest = makeSingleColourEvidence();
  wrongDigest.framehash = wrongDigest.framehash.replace(wrongDigest.hashes[1], wrongDigest.hashes[0]);
  assert.equal(verifySynthetic(wrongDigest).reason, 'SHA256_BINDING_MISMATCH_1');

  const duplicateRecord = makeSingleColourEvidence();
  const dupLines = duplicateRecord.framehash.split('\n');
  dupLines[5] = dupLines[4]; // duplicate the first data record at the second selected index
  duplicateRecord.framehash = dupLines.join('\n');
  assert.equal(verifySynthetic(duplicateRecord).reason, 'FRAMEHASH_PTS_MISMATCH_1');

  const reordered = makeSingleColourEvidence();
  const lines = reordered.framehash.split('\n');
  [lines[4], lines[5]] = [lines[5], lines[4]];
  reordered.framehash = lines.join('\n');
  assert.equal(verifySynthetic(reordered).reason, 'FRAMEHASH_PTS_MISMATCH_0');

  const wrongHash = makeSingleColourEvidence();
  wrongHash.rawFrames = Buffer.concat([wrongHash.rawFrames.subarray(6, 12), wrongHash.rawFrames.subarray(0, 6), wrongHash.rawFrames.subarray(12)]);
  assert.equal(verifySynthetic(wrongHash).reason, 'SHA256_BINDING_MISMATCH_0');

  const shortRaw = makeSingleColourEvidence();
  shortRaw.rawFrames = shortRaw.rawFrames.subarray(0, -1);
  assert.equal(verifySynthetic(shortRaw).reason, 'RAW_OUTPUT_LENGTH_MISMATCH_59_vs_60');

  const vfr = makeSingleColourEvidence();
  vfr.stderr = vfr.stderr.split('\n').map((l) => {
    const m = /n:\s*(\d+)\s+pts:\s*(\d+)/.exec(l);
    return m && !/checksum:/.test(l) && Number(m[1]) >= 10
      ? l.replace(`pts: ${m[2]}`, `pts: ${Number(m[2]) + 1}`) : l;
  }).join('\n');
  assert.equal(verifySynthetic(vfr).reason, 'VFR_OR_INCONSISTENT_TIMELINE');

  const truncated = makeSingleColourEvidence();
  truncated.stderr = truncated.stderr.split('\n')
    .filter((l) => !(/n:\s*(18|19)\s+pts:/.test(l) && !/checksum:/.test(l))).join('\n');
  assert.equal(verifySynthetic(truncated).reason, 'SCAN_FRAME_COUNT_MISMATCH_18_vs_20');

  // A single missing final frame must fail against the independently measured decoded-frame count.
  const truncatedOne = makeSingleColourEvidence();
  truncatedOne.stderr = truncatedOne.stderr.split('\n')
    .filter((l) => !(/n:\s*19\s+pts:/.test(l) && !/checksum:/.test(l))).join('\n');
  assert.equal(verifySynthetic(truncatedOne).reason, 'SCAN_FRAME_COUNT_MISMATCH_19_vs_20');

  const missingSelected = makeSingleColourEvidence();
  missingSelected.stderr = missingSelected.stderr.split('\n')
    .filter((l) => !(/checksum:/.test(l) && /n:\s*0\s+pts:/.test(l))).join('\n');
  assert.equal(verifySynthetic(missingSelected).reason, 'SELECTED_FRAME_COUNT_MISMATCH_9_vs_10');

  const duplicateSelected = makeSingleColourEvidence();
  duplicateSelected.stderr = duplicateSelected.stderr.split('\n').map((l) =>
    (/checksum:/.test(l) && /n:\s*1\s+pts:\s*3/.test(l)) ? l.replace('pts: 3', 'pts: 1') : l).join('\n');
  assert.equal(verifySynthetic(duplicateSelected).reason, 'SELECTED_FRAME_DUPLICATE_1');

  const malformedShowinfo = makeSingleColourEvidence();
  malformedShowinfo.stderr += '\n[Parsed_showinfo_1 @ x] n: 20 pts: xx pts_time:1';
  assert.equal(verifySynthetic(malformedShowinfo).reason, 'SHOWINFO_FRAME_MALFORMED');

  const missingHash = makeSingleColourEvidence();
  missingHash.framehash = missingHash.framehash.split('\n').slice(0, -1).join('\n');
  assert.equal(verifySynthetic(missingHash).reason, 'FD3_HASH_COUNT_MISMATCH_9_vs_10');

  const weaker = makeSingleColourEvidence();
  weaker.framehash = weaker.framehash.replace('#hash: SHA256', '#hash: MD5');
  assert.equal(verifySynthetic(weaker).reason, 'FRAMEHASH_ALGORITHM_UNVERIFIED');
});

test('WP1 verification rejects skipped, malformed, missing, extra and interrupted showinfo records', () => {
  const missingN = makeSingleColourEvidence();
  missingN.stderr = missingN.stderr.split('\n').map((l, i) =>
    i === 10 ? l.replace(/\s+n:\s*\d+/, '') : l).join('\n');
  assert.equal(verifySynthetic(missingN).reason, 'SHOWINFO_FRAME_MALFORMED');

  const badPts = makeSingleColourEvidence();
  badPts.stderr = badPts.stderr.split('\n').map((l, i) =>
    i === 10 ? l.replace('pts: 10', 'pts: xx') : l).join('\n');
  assert.equal(verifySynthetic(badPts).reason, 'SHOWINFO_FRAME_MALFORMED');

  const missing = makeSingleColourEvidence();
  missing.stderr = missing.stderr.split('\n').filter((_, i) => i !== 10).join('\n');
  assert.equal(verifySynthetic(missing).reason, 'SCAN_FRAME_COUNT_MISMATCH_19_vs_20');

  const extra = makeSingleColourEvidence();
  const extraLines = extra.stderr.split('\n');
  extraLines.splice(20, 0, '[Parsed_showinfo_1 @ x] n: 20 pts: 20 pts_time:1 duration:1 fmt:yuv420p s:2x1');
  extra.stderr = extraLines.join('\n');
  assert.equal(verifySynthetic(extra).reason, 'SCAN_FRAME_COUNT_MISMATCH_21_vs_20');

  const interrupted = makeSingleColourEvidence();
  const interruptedLines = interrupted.stderr.split('\n');
  interruptedLines.splice(10, 0, '[Parsed_showinfo_1 @ x] pts: 10 pts_time:0.5 duration:1 fmt:yuv420p s:2x1');
  interrupted.stderr = interruptedLines.join('\n');
  assert.equal(verifySynthetic(interrupted).reason, 'SHOWINFO_FRAME_MALFORMED');
  assert.ok(interruptedLines.length > 20, 'later valid records must remain present after the malformed record');
});

test('WP1 verification requires terminal progress and an independently measured frame count', () => {
  const ev = makeSingleColourEvidence();
  assert.equal(verifySynthetic(ev, { progress: '' }).reason, 'DECODE_PROGRESS_END_MISSING');
  assert.equal(verifySynthetic(ev, { expectedFrameCount: null }).reason, 'FRAME_COUNT_UNAVAILABLE');
  // Container nb_frames is not authoritative and is ignored by the verifier.
  const ignoredNb = verifySynthetic(ev, { declaredFrameCount: 999 });
  assert.equal(ignoredNb.ok, true, ignoredNb.reason);
});

test('WP1 real pass: ten windows, SHA-256 framehash binding and exact raw-frame bytes', () => {
  const f = make('sc-real.mp4', [...moving(6), ...speechLike(6)]);
  const r = analyzeMediaQa(f);
  assert.equal(r.single_colour.ran, true, JSON.stringify(r.unavailable));
  assert.equal(r.single_colour.frames_sampled, 10);
  assert.equal(r.single_colour.binding_verified, true);
  assert.equal(r.single_colour.expected_frame_count, r.single_colour.scan_frame_count);
  assert.deepEqual(r.single_colour.window_labels, ['1', '2', '3', '4', '5', '6', '7', '8', '9', '10']);
  assert.equal(r.single_colour.frame_bytes, 160 * 90 * 3);
  assert.equal(r.methods.single_colour.framehash, 'SHA256');
  assert.match(r.methods.single_colour.frame_count_source, /count_frames/);
  assert.match(r.methods.single_colour.terminal_evidence, /progress=end/);
  assert.equal(r.status, QA_STATUS.COMPLETE, JSON.stringify(r.unavailable));
});

test('WP1 decoded-frame count uses the analysis budget, not the 30s probe budget', () => {
  const f = make('sc-budget.mp4', [...moving(6), ...speechLike(6)]);
  const countBudgets = [];
  const runner = (cmd, args, o = {}) => {
    // The whole-stream decode that counts decoded frames is the only ffprobe
    // call with -count_frames; it must get the same budget as the analysis pass.
    if (args.includes('-count_frames')) countBudgets.push(o.timeoutMs);
    return defaultRunner(cmd, args, o);
  };
  const r = analyzeMediaQa(f, { runner });
  assert.equal(r.single_colour.ran, true, JSON.stringify(r.unavailable));
  assert.equal(countBudgets.length, 1, 'exactly one decoded-frame count pass');
  assert.equal(countBudgets[0], 15 * 60_000, 'long-form frame counting must not use the 30s probe budget');
  assert.equal(r.status, QA_STATUS.COMPLETE, JSON.stringify(r.unavailable));
});

test('WP1 reads fd3 from output4; moving it to output[3] makes the measurement unavailable', () => {
  const f = make('sc-descriptor.mp4', [...moving(2), ...speechLike(2)]);
  const runner = (cmd, args, o) => {
    const r = defaultRunner(cmd, args, o);
    return args.includes('tee') ? { ...r, output: r.output4, output4: null } : r;
  };
  const r = analyzeMediaQa(f, { runner });
  assert.equal(r.single_colour.ran, false);
  assert.ok(r.unavailable.some((u) => u.check === 'single_colour' && /FRAMEHASH_ALGORITHM_UNVERIFIED/.test(u.reason)), JSON.stringify(r.unavailable));
  assert.equal(r.status, QA_STATUS.INCOMPLETE);
  assert.equal(r.clean, false);
});

test('WP1 process failures: timeout, ENOBUFS, signal and nonzero exit are unavailable, never accepted', () => {
  const f = make('sc-fail.mp4', [...moving(2), ...speechLike(2)]);
  const cases = [
    [{ status: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), output4: Buffer.alloc(0), error: { code: 'ETIMEDOUT' } }, 'TIMEOUT'],
    [{ status: null, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), output4: Buffer.alloc(0), error: { code: 'ENOBUFS' } }, 'OUTPUT_TOO_LARGE'],
    [{ status: null, signal: 'SIGKILL', stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), output4: Buffer.alloc(0), error: null }, 'KILLED_SIGKILL'],
    [{ status: 1, signal: null, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0), output4: Buffer.alloc(0), error: null }, 'EXIT_1']
  ];
  for (const [failed, reason] of cases) {
    const runner = (cmd, args, o) => (args.includes('tee') ? failed : defaultRunner(cmd, args, o));
    const r = analyzeMediaQa(f, { runner });
    assert.equal(r.single_colour.ran, false);
    assert.ok(r.unavailable.some((u) => u.check === 'single_colour' && u.reason === reason), JSON.stringify(r.unavailable));
    assert.equal(r.status, QA_STATUS.INCOMPLETE);
    assert.equal(r.clean, false);
  }
});

test('unexpected exceptions during measurement are INCOMPLETE, unavailable, clean:false, never blocking', () => {
  const f = make('exceptions.mp4', [...moving(2), ...speechLike(2)]);
  const cases = [
    ['metadata', (cmd, args, o) => {
      if (args.includes('-print_format')) throw new Error('metadata boom');
      return defaultRunner(cmd, args, o);
    }],
    ['decode', (cmd, args, o) => {
      const i = args.indexOf('-f');
      if (i >= 0 && args[i + 1] === 'null') throw new Error('decode boom');
      return defaultRunner(cmd, args, o);
    }],
    ['single_colour', (cmd, args, o) => {
      if (args.includes('tee')) throw new Error('single colour boom');
      return defaultRunner(cmd, args, o);
    }]
  ];
  for (const [stage, runner] of cases) {
    const r = analyzeMediaQa(f, { runner });
    assert.equal(r.status, QA_STATUS.INCOMPLETE, stage);
    assert.equal(r.clean, false, stage);
    assert.ok(r.unavailable.some((u) => u.check === 'analysis' && /UNEXPECTED_/.test(u.reason)),
      `${stage}: ${JSON.stringify(r.unavailable)}`);
    assert.ok(r.findings.every((x) => x.severity === QA_SEVERITY.WARN), stage);
    assert.ok(r.findings.every((x) => x.enforced === false), stage);
  }
});

test('unexpected exception after findings accumulate keeps WARN evidence and INCOMPLETE status', () => {
  const f = make('exception-partial.mp4',
    [...['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=24:d=3`], ...speechLike(3)]);
  const context = new Proxy({}, {
    get(target, prop) {
      if (prop === 'kenBurnsMotion') throw new Error('late context failure');
      return target[prop];
    }
  });
  const r = analyzeMediaQa(f, { context });
  assert.ok(r.findings.length > 0, JSON.stringify(r.findings));
  assert.ok(r.findings.every((x) => x.severity === QA_SEVERITY.WARN), JSON.stringify(r.findings));
  assert.ok(r.findings.every((x) => x.enforced === false), JSON.stringify(r.findings));
  assert.equal(r.status, QA_STATUS.INCOMPLETE);
  assert.equal(r.clean, false);
  assert.ok(r.unavailable.some((u) => /late context failure/.test(u.reason)), JSON.stringify(r.unavailable));
});

test('WARN-only diagnostic contract: every emitted finding is WARN, enforced:false', () => {
  const f = make('warn-only.mp4', [...['-f', 'lavfi', '-i', `color=c=black:s=${W}x${H}:r=24:d=4`], ...speechLike(4, 0.0001)]);
  const r = analyzeMediaQa(f);
  assert.ok(r.findings.length > 0, JSON.stringify(r.findings));
  assert.ok(r.findings.every((x) => x.severity === QA_SEVERITY.WARN), JSON.stringify(r.findings));
  assert.ok(r.findings.every((x) => x.enforced === false));
});

test('unmeasurable media is explicitly INCOMPLETE and clean:false', () => {
  const r = analyzeMediaQa(path.join(WORK, 'definitely-missing.mp4'));
  assert.equal(r.status, QA_STATUS.INCOMPLETE);
  assert.equal(r.clean, false);
});
