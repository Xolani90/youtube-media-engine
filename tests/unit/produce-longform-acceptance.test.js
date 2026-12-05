import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  AcceptanceError,
  DEFAULT_SECONDS,
  REPO_ROOT,
  parseArgs,
  resolveLayout,
  buildNarrationText,
  estimateWords,
  assertSafeEnvironment,
  applySafeEnvironment,
  runPreflight,
  evaluateAcceptance,
  summarizeProbe,
  createLogger
} from '../../scripts/produce-longform-acceptance.mjs';
import { preserveChunkEvidence } from '../../src/media/chunkedRender.js';

function tmpDir(prefix = 'acceptance-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function fakeRepo({ authorized = [] } = {}) {
  const root = tmpDir('acceptance-repo-');
  for (const rel of [
    'src/production/pipeline.js',
    'src/media/pipeline.js',
    'src/media/videoQc.js',
    'third_party/vidlint/src/index.mjs',
    'package-lock.json'
  ]) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), '', 'utf8');
  }
  fs.mkdirSync(path.join(root, 'config'), { recursive: true });
  fs.writeFileSync(path.join(root, 'config', 'authorized_external_actions.json'), JSON.stringify(authorized), 'utf8');
  return root;
}

const okRun = (command) => ({ status: 0, stdout: `${command} version test`, stderr: '', error: null });

function goodProbe({ duration = 600, width = 1280, height = 720, video = 'h264', audio = 'aac' } = {}) {
  return {
    format: { duration: String(duration), size: '1000', bit_rate: '1000' },
    streams: [
      { codec_type: 'video', codec_name: video, width, height, r_frame_rate: '24/1' },
      { codec_type: 'audio', codec_name: audio, sample_rate: '48000', channels: 1 }
    ]
  };
}

const goodQc = { verdict: 'PASS', blocking: [], warnings: [], metrics: { audio: { truePeakDbfs: -2.7 } } };

test('parseArgs defaults to 600 seconds and no explicit paths', () => {
  const args = parseArgs([]);
  assert.equal(args.seconds, DEFAULT_SECONDS);
  assert.equal(args.evidenceDir, undefined);
  assert.equal(args.workDir, undefined);
  assert.equal(args.assetCount, 12);
  assert.equal(args.assetMode, 'video_clip');
});

test('parseArgs accepts explicit duration, evidence dir and work dir', () => {
  const args = parseArgs(['--seconds', '90', '--evidence-dir', 'C:\\tmp\\ev', '--work-dir', 'C:\\tmp\\work', '--assets', '4']);
  assert.equal(args.seconds, 90);
  assert.equal(args.evidenceDir, 'C:\\tmp\\ev');
  assert.equal(args.workDir, 'C:\\tmp\\work');
  assert.equal(args.assetCount, 4);
});

test('parseArgs supports positional seconds and evidence dir', () => {
  const args = parseArgs(['120', 'C:\\tmp\\ev']);
  assert.equal(args.seconds, 120);
  assert.equal(args.evidenceDir, 'C:\\tmp\\ev');
});

test('parseArgs accepts --key=value form', () => {
  const args = parseArgs(['--seconds=45', '--asset-mode=still']);
  assert.equal(args.seconds, 45);
  assert.equal(args.assetMode, 'still');
});

test('parseArgs rejects invalid durations', () => {
  for (const value of ['3', '3601', 'abc', '1.5', '-5']) {
    assert.throws(() => parseArgs(['--seconds', value]), /duration must be an integer/, `value ${value}`);
  }
});

test('parseArgs rejects unknown options and missing values', () => {
  assert.throws(() => parseArgs(['--nope']), AcceptanceError);
  assert.throws(() => parseArgs(['--seconds']), /requires a value/);
  assert.throws(() => parseArgs(['--asset-mode', 'animated']), /asset-mode/);
});

test('resolveLayout keeps default evidence outside the repository and derives a disposable DB', () => {
  const root = fakeRepo();
  const tmpRoot = tmpDir('acceptance-tmp-');
  const layout = resolveLayout({ seconds: 60 }, { repoRoot: root, tmpRoot });
  assert.ok(layout.evidenceDir.startsWith(path.resolve(tmpRoot)));
  assert.ok(layout.workDir.startsWith(path.resolve(tmpRoot)));
  assert.equal(layout.dbPath, path.join(layout.workDir, 'demo.sqlite'));
  assert.ok(!path.resolve(layout.dbPath).includes(path.join('data', 'media-engine.db')));
});

test('resolveLayout refuses evidence inside the repository', () => {
  const root = fakeRepo();
  assert.throws(
    () => resolveLayout({ seconds: 60, evidenceDir: path.join(root, 'evidence') }, { repoRoot: root, tmpRoot: os.tmpdir() }),
    /evidence directory must live outside the repository/
  );
});

test('resolveLayout refuses a work directory inside the repository', () => {
  const root = fakeRepo();
  const ev = tmpDir('acceptance-ev-');
  assert.throws(
    () => resolveLayout({ seconds: 60, evidenceDir: ev, workDir: path.join(root, 'work') }, { repoRoot: root, tmpRoot: os.tmpdir() }),
    /work directory must live outside the repository/
  );
});

test('buildNarrationText scales with the requested duration', () => {
  const short = estimateWords(buildNarrationText(60));
  const long = estimateWords(buildNarrationText(600));
  assert.ok(short > 100);
  assert.ok(long > short * 8);
  assert.match(buildNarrationText(600), /synthetic local release-validation recording/i);
});

test('assertSafeEnvironment accepts simulation and rejects live/autonomous/authorized actions', () => {
  assert.doesNotThrow(() => assertSafeEnvironment({ RUN_MODE: 'SIMULATION', AUTONOMOUS_ENABLED: 'false' }, []));
  assert.throws(() => assertSafeEnvironment({ RUN_MODE: 'LIVE' }, []), /RUN_MODE=LIVE/);
  assert.throws(() => assertSafeEnvironment({ AUTONOMOUS_ENABLED: 'true' }, []), /AUTONOMOUS_ENABLED/);
  assert.throws(() => assertSafeEnvironment({}, ['publish:x']), /authorized_external_actions/);
});

test('applySafeEnvironment forces simulation, no autonomy, QC enforce and espeak-ng', () => {
  const env = { RUN_MODE: 'LIVE', AUTONOMOUS_ENABLED: 'true', VIDEO_QC: 'off', NARRATION_PROVIDER: 'kokoro' };
  const result = applySafeEnvironment(env);
  assert.equal(env.RUN_MODE, 'SIMULATION');
  assert.equal(env.AUTONOMOUS_ENABLED, 'false');
  assert.equal(env.VIDEO_QC, 'enforce');
  assert.equal(env.NARRATION_PROVIDER, 'espeak-ng');
  assert.ok(result.forced.includes('RUN_MODE'));
});

test('applySafeEnvironment defaults finish to off and chunking on, preserving explicit choices', () => {
  const defaults = {};
  applySafeEnvironment(defaults);
  assert.equal(defaults.FINISH_PROFILE, 'off');
  assert.equal(defaults.RENDER_CHUNKED, 'on');

  const explicit = { FINISH_PROFILE: 'cinematic', RENDER_CHUNKED: 'off' };
  applySafeEnvironment(explicit);
  assert.equal(explicit.FINISH_PROFILE, 'cinematic');
  assert.equal(explicit.RENDER_CHUNKED, 'off');
});

test('runPreflight passes when tools, files and an empty authorization list exist', () => {
  const root = fakeRepo();
  const result = runPreflight({ repoRoot: root, run: okRun });
  assert.equal(result.ok, true, JSON.stringify(result.failed));
});

test('runPreflight fails when a required tool is missing', () => {
  const root = fakeRepo();
  const run = (command, args) => command === 'ffmpeg'
    ? { status: null, stdout: '', stderr: '', error: { code: 'ENOENT', message: 'not found' } }
    : okRun(command, args);
  const result = runPreflight({ repoRoot: root, run });
  assert.equal(result.ok, false);
  assert.ok(result.failed.some((c) => c.name === 'ffmpeg'));
});

test('runPreflight fails when external actions are authorized', () => {
  const root = fakeRepo({ authorized: ['publish:youtube:abc'] });
  const result = runPreflight({ repoRoot: root, run: okRun });
  assert.equal(result.ok, false);
  assert.ok(result.failed.some((c) => c.name === 'authorized_external_actions'));
});

test('evaluateAcceptance passes a compliant long-form artifact', () => {
  const result = evaluateAcceptance({
    targetSeconds: 600,
    probe: goodProbe(),
    decode: { ok: true, exitCode: 0, errorLines: [] },
    qc: goodQc,
    chunked: true,
    chunkEvidence: { preserved: true }
  });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test('evaluateAcceptance rejects short, wrong-codec, blocked and clipped artifacts', () => {
  const result = evaluateAcceptance({
    targetSeconds: 600,
    probe: goodProbe({ duration: 300, width: 640, height: 480, video: 'vp9', audio: 'opus' }),
    decode: { ok: false, exitCode: 1, errorLines: ['bad'] },
    qc: { verdict: 'FAIL', blocking: ['audio-clipping', 'frozen-with-audio'], warnings: [], metrics: { audio: { truePeakDbfs: 0.9 } } },
    chunked: true,
    chunkEvidence: { preserved: false, reason: 'MANIFEST_MISSING' }
  });
  assert.equal(result.ok, false);
  for (const prefix of ['duration_below_8min', 'video_codec', 'audio_codec', 'width', 'height', 'decode', 'qc_verdict', 'qc_blocking', 'true_peak_above_ceiling', 'chunk_evidence_missing']) {
    assert.ok(result.failures.some((f) => f.startsWith(prefix)), `missing ${prefix}: ${JSON.stringify(result.failures)}`);
  }
});

test('evaluateAcceptance allows WARN but not blocking findings', () => {
  const warn = { verdict: 'WARN', blocking: [], warnings: ['mostly-static'], metrics: { audio: { truePeakDbfs: -2.0 } } };
  assert.equal(evaluateAcceptance({ targetSeconds: 600, probe: goodProbe(), decode: { ok: true }, qc: warn, chunked: false, chunkEvidence: null }).ok, true);
});

test('evaluateAcceptance skips the 8-12 minute rule for short runs', () => {
  const result = evaluateAcceptance({
    targetSeconds: 30,
    probe: goodProbe({ duration: 30 }),
    decode: { ok: true },
    qc: goodQc,
    chunked: true,
    chunkEvidence: { preserved: true }
  });
  assert.equal(result.ok, true, JSON.stringify(result.failures));
});

test('summarizeProbe extracts video and audio metadata', () => {
  const summary = summarizeProbe(goodProbe());
  assert.equal(summary.durationSeconds, 600);
  assert.equal(summary.video.codec, 'h264');
  assert.equal(summary.video.width, 1280);
  assert.equal(summary.audio.sampleRate, 48000);
});

test('createLogger writes durable log lines', () => {
  const dir = tmpDir();
  const logPath = path.join(dir, 'console.log');
  const logger = createLogger(logPath);
  logger.info('hello', { a: 1 });
  const text = fs.readFileSync(logPath, 'utf8');
  assert.match(text, /INFO hello \{"a":1\}/);
});

test('REPO_ROOT points at the repository that owns the harness', () => {
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'scripts', 'produce-longform-acceptance.mjs')));
  assert.ok(fs.existsSync(path.join(REPO_ROOT, 'package-lock.json')));
});

test('preserveChunkEvidence copies the original manifest and writes an ordered chunk index', () => {
  const root = tmpDir('chunk-root-');
  const dest = tmpDir('chunk-dest-');
  const manifest = {
    schema: 'yme.render_chunks/v1',
    key: 'abc123',
    totalDurationSeconds: 60,
    chunks: [
      { index: 1, startSeconds: 57.874, durationSeconds: 2.126, file: 'chunk-001.mp4', sha256: 'b'.repeat(64), segmentCount: 1 },
      { index: 0, startSeconds: 0, durationSeconds: 57.874, file: 'chunk-000.mp4', sha256: 'a'.repeat(64), segmentCount: 14 }
    ]
  };
  const manifestPath = path.join(root, 'manifest.json');
  fs.writeFileSync(manifestPath, JSON.stringify(manifest), 'utf8');

  const r = preserveChunkEvidence({ chunkRoot: root, manifestPath, destDir: dest });
  assert.equal(r.preserved, true, r.reason);
  assert.equal(r.chunkCount, 2);
  assert.ok(fs.existsSync(path.join(dest, 'chunk-manifest.json')));
  assert.ok(fs.existsSync(manifestPath), 'the source manifest must never be removed');

  const index = JSON.parse(fs.readFileSync(path.join(dest, 'chunks.json'), 'utf8'));
  assert.equal(index.schema, 'yme.acceptance_chunk_index/v1');
  assert.equal(index.key, 'abc123');
  assert.deepEqual(index.chunks.map((c) => c.index), [0, 1]);
  assert.equal(index.chunks[0].sha256, 'a'.repeat(64));
  assert.ok(index.chunks.every((c) => c.status === 'completed'));
});

test('preserveChunkEvidence reports a missing manifest without throwing or deleting anything', () => {
  const dest = tmpDir('chunk-dest-');
  const r = preserveChunkEvidence({ chunkRoot: tmpDir('chunk-root-'), manifestPath: path.join(dest, 'nope.json'), destDir: dest });
  assert.equal(r.preserved, false);
  assert.equal(r.reason, 'MANIFEST_MISSING');
  assert.equal(r.manifestPath, null);
});
