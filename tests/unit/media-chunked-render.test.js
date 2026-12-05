import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  CHUNKED_RENDER_SCHEMA, ChunkedRenderError, assembleChunks, buildAssemblyList,
  buildChunkCaptions, chunkDirFor, isChunkManifestCompatible, planRenderChunks,
  renderChunkKey, renderSilentVideoChunked, resolveChunkSeconds, resolveChunkedRenderEnabled
} from '../../src/media/chunkedRender.js';

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0;
const SKIP = !hasFfmpeg ? 'requires ffmpeg' : false;
const ff = (...args) => {
  const r = spawnSync('ffmpeg', ['-y', '-v', 'error', ...args], { encoding: 'utf8' });
  assert.equal(r.status, 0, String(r.stderr));
};
const probe = (file) => JSON.parse(spawnSync('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file], { encoding: 'utf8' }).stdout);
const sha = (file) => crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const seg = (i, duration = 1) => ({
  asset_id: `a${i}`, asset_type: 'image', location: `/assets/${i}.png`, start_seconds: i * duration, duration_seconds: duration
});

test('planRenderChunks groups whole segments, never splits one, and preserves the total duration', () => {
  const timeline = [seg(0, 1), seg(1, 1), seg(2, 1), seg(3, 1), seg(4, 1)];
  const chunks = planRenderChunks(timeline, { targetChunkSeconds: 2 });
  assert.equal(chunks.length, 3);
  assert.deepEqual(chunks.map((c) => c.segments.length), [2, 2, 1]);
  assert.deepEqual(chunks.map((c) => c.startSeconds), [0, 2, 4]);
  assert.deepEqual(chunks.map((c) => c.durationSeconds), [2, 2, 1]);
  assert.equal(chunks.reduce((a, c) => a + c.durationSeconds, 0), 5);
  // A single segment longer than the target is its own chunk.
  const long = planRenderChunks([seg(0, 7), seg(1, 1)], { targetChunkSeconds: 2 });
  assert.deepEqual(long.map((c) => c.durationSeconds), [7, 1]);
  assert.throws(() => planRenderChunks([], {}), (e) => e instanceof ChunkedRenderError && e.reason === 'EMPTY_TIMELINE');
  assert.throws(() => planRenderChunks([{ duration_seconds: 0 }]), ChunkedRenderError);
});

test('buildChunkCaptions shifts to local time, clips boundary-crossing captions, and drops non-overlapping ones', () => {
  const chunk = { startSeconds: 10, durationSeconds: 5 };
  const captions = [
    { text: 'before', start_seconds: 8, duration_seconds: 1 },
    { text: 'cross-in', start_seconds: 9.5, duration_seconds: 1 },
    { text: 'inside', start_seconds: 11, duration_seconds: 2 },
    { text: 'cross-out', start_seconds: 14, duration_seconds: 2 },
    { text: 'after', start_seconds: 16, duration_seconds: 1 }
  ];
  assert.deepEqual(buildChunkCaptions(captions, chunk), [
    { text: 'cross-in', start_seconds: 0, duration_seconds: 0.5 },
    { text: 'inside', start_seconds: 1, duration_seconds: 2 },
    { text: 'cross-out', start_seconds: 4, duration_seconds: 1 }
  ]);
});

test('assembly list is ordered, absolute, and escapes single quotes', () => {
  const a = path.resolve("/tmp/a's.mp4");
  const b = path.resolve('/tmp/b.mp4');
  const list = buildAssemblyList(["/tmp/a's.mp4", '/tmp/b.mp4']);
  assert.equal(list, `file '${a.replace(/'/g, "'\\''")}'\nfile '${b}'\n`);
  assert.ok(list.split('\n')[0].startsWith("file '"));
  assert.throws(() => buildAssemblyList([]), ChunkedRenderError);
});

test('manifest compatibility accepts a partial resume but rejects a different spec or a duplicate index', () => {
  const expected = { key: 'a'.repeat(20), width: 320, height: 180, fps: 12, videoEncoder: 'libx264', videoCodecName: 'h264', chunkCount: 3 };
  const base = {
    schema: CHUNKED_RENDER_SCHEMA, key: expected.key, width: 320, height: 180, fps: 12, videoEncoder: 'libx264',
    chunks: [{ index: 0, startSeconds: 0, durationSeconds: 2, sha256: 'b'.repeat(64) }]
  };
  assert.equal(isChunkManifestCompatible(base, expected), true);
  assert.equal(isChunkManifestCompatible({ ...base, key: 'c'.repeat(20) }, expected), false);
  assert.equal(isChunkManifestCompatible({ ...base, width: 640 }, expected), false);
  assert.equal(isChunkManifestCompatible({ ...base, chunks: [...base.chunks, { ...base.chunks[0] }] }, expected), false);
  assert.equal(isChunkManifestCompatible({ ...base, chunks: [{ ...base.chunks[0], index: 3 }] }, expected), false);
  assert.equal(isChunkManifestCompatible({ ...base, schema: 'other' }, expected), false);
});

test('chunk configuration resolvers are explicit and bounded', () => {
  assert.equal(resolveChunkedRenderEnabled({}), true);
  assert.equal(resolveChunkedRenderEnabled({ RENDER_CHUNKED: 'off' }), false);
  assert.equal(resolveChunkedRenderEnabled({ RENDER_CHUNKED: 'garbage' }), true);
  assert.equal(resolveChunkSeconds({}), 60);
  assert.equal(resolveChunkSeconds({ RENDER_CHUNK_SECONDS: '45' }), 45);
  assert.throws(() => resolveChunkSeconds({ RENDER_CHUNK_SECONDS: '1' }), ChunkedRenderError);
  assert.throws(() => resolveChunkSeconds({ RENDER_CHUNK_SECONDS: '9999' }), ChunkedRenderError);
});

function fixture() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chunked-render-'));
  const images = [];
  for (let i = 0; i < 4; i++) {
    const p = path.join(dir, `still-${i}.png`);
    ff('-f', 'lavfi', '-i', `color=c=${['red', 'green', 'blue', 'orange'][i]}:s=320x180:d=1`, '-frames:v', '1', p);
    images.push(p);
  }
  const timeline = images.map((location, i) => ({
    asset_id: `asset-${i}`, asset_type: 'image', location, start_seconds: i, duration_seconds: 1
  }));
  const captions = [
    { text: 'one', start_seconds: 0.2, duration_seconds: 1.2 },
    { text: 'two', start_seconds: 1.5, duration_seconds: 1.2 },
    { text: 'three', start_seconds: 2.6, duration_seconds: 1.2 }
  ];
  const key = renderChunkKey({ renderSpecChecksum: 'd'.repeat(64), width: 320, height: 180, fps: 12, videoEncoder: 'libx264', targetChunkSeconds: 2 });
  const opts = {
    visualTiming: timeline, captionTiming: captions, width: 320, height: 180, fps: 12,
    videoEncoder: 'libx264', dir, key, targetChunkSeconds: 2, videoCodecName: 'h264'
  };
  return { dir, opts, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

test('real chunked render: two chunks, correct duration, resume reuses valid chunks, corrupt chunk is rejected and re-rendered', { skip: SKIP }, () => {
  const f = fixture();
  try {
    const out1 = path.join(f.dir, 'assembled-1.mp4');
    const r1 = renderSilentVideoChunked({ ...f.opts, outputPath: out1 });
    assert.equal(r1.chunks.length, 2);
    assert.equal(r1.rendered, 2);
    assert.equal(r1.reused, 0);
    assert.ok(Math.abs(Number(probe(out1).format.duration) - 4) < 0.2);
    const chunkRoot = chunkDirFor(f.dir, f.opts.key);
    const chunk0 = path.join(chunkRoot, 'chunk-000.mp4');
    const chunk1 = path.join(chunkRoot, 'chunk-001.mp4');
    const before = { c0: fs.statSync(chunk0).mtimeMs, c1: fs.statSync(chunk1).mtimeMs };

    // Resume: both chunks are valid, so nothing is re-encoded.
    const out2 = path.join(f.dir, 'assembled-2.mp4');
    const r2 = renderSilentVideoChunked({ ...f.opts, outputPath: out2 });
    assert.equal(r2.reused, 2);
    assert.equal(r2.rendered, 0);
    assert.equal(fs.statSync(chunk0).mtimeMs, before.c0);
    assert.equal(fs.statSync(chunk1).mtimeMs, before.c1);
    assert.ok(Math.abs(Number(probe(out2).format.duration) - 4) < 0.2);

    // Corrupt the second chunk: checksum/size validation rejects it and only it.
    fs.truncateSync(chunk1, 64);
    const out3 = path.join(f.dir, 'assembled-3.mp4');
    const r3 = renderSilentVideoChunked({ ...f.opts, outputPath: out3 });
    assert.equal(r3.reused, 1);
    assert.equal(r3.rendered, 1);
    assert.ok(Math.abs(Number(probe(out3).format.duration) - 4) < 0.2);
  } finally { f.cleanup(); }
});

test('an incompatible manifest is discarded rather than mixed with new chunks', { skip: SKIP }, () => {
  const f = fixture();
  try {
    const out = path.join(f.dir, 'first.mp4');
    renderSilentVideoChunked({ ...f.opts, outputPath: out });
    const chunkRoot = chunkDirFor(f.dir, f.opts.key);
    const manifestPath = path.join(chunkRoot, 'manifest.json');
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    manifest.width = 640; // same directory, wrong render spec
    fs.writeFileSync(manifestPath, JSON.stringify(manifest));
    const events = [];
    const out2 = path.join(f.dir, 'second.mp4');
    const r = renderSilentVideoChunked({ ...f.opts, outputPath: out2, onEvent: (e) => events.push(e) });
    assert.equal(r.rendered, 2);
    assert.equal(r.reused, 0);
    assert.ok(events.some((e) => e.event === 'chunks_discarded' && e.reason === 'INCOMPATIBLE_MANIFEST'));
  } finally { f.cleanup(); }
});

test('a failed chunk keeps completed chunks and the next run resumes from the manifest', { skip: SKIP }, () => {
  const f = fixture();
  try {
    // Chunk 0 (segments 0-1) is valid; chunk 1 (segment 2) points at a
    // missing file, so the render must fail after checkpointing chunk 0.
    const timeline = [
      { asset_id: 'a0', asset_type: 'image', location: path.join(f.dir, 'still-0.png'), start_seconds: 0, duration_seconds: 1 },
      { asset_id: 'a1', asset_type: 'image', location: path.join(f.dir, 'still-1.png'), start_seconds: 1, duration_seconds: 1 },
      { asset_id: 'a2', asset_type: 'image', location: path.join(f.dir, 'does-not-exist.png'), start_seconds: 2, duration_seconds: 1 }
    ];
    const out1 = path.join(f.dir, 'failed.mp4');
    assert.throws(() => renderSilentVideoChunked({ ...f.opts, visualTiming: timeline, outputPath: out1 }));
    const chunkRoot = chunkDirFor(f.dir, f.opts.key);
    assert.ok(fs.existsSync(path.join(chunkRoot, 'chunk-000.mp4')), 'completed chunk 0 must be preserved');
    assert.ok(!fs.existsSync(path.join(chunkRoot, 'chunk-001.mp4')));
    const manifest = JSON.parse(fs.readFileSync(path.join(chunkRoot, 'manifest.json'), 'utf8'));
    assert.deepEqual(manifest.chunks.map((c) => c.index), [0]);

    // Repair the timeline and resume: chunk 0 is reused, only chunk 1 renders.
    timeline[2].location = path.join(f.dir, 'still-2.png');
    const out2 = path.join(f.dir, 'resumed.mp4');
    const r = renderSilentVideoChunked({ ...f.opts, visualTiming: timeline, outputPath: out2 });
    assert.equal(r.reused, 1);
    assert.equal(r.rendered, 1);
    assert.ok(Math.abs(Number(probe(out2).format.duration) - 3) < 0.2);
  } finally { f.cleanup(); }
});

test('cleanup() removes only the chunk directory after a successful assembly', { skip: SKIP }, () => {
  const f = fixture();
  try {
    const out = path.join(f.dir, 'done.mp4');
    const r = renderSilentVideoChunked({ ...f.opts, outputPath: out });
    const chunkRoot = chunkDirFor(f.dir, f.opts.key);
    assert.ok(fs.existsSync(chunkRoot));
    assert.ok(fs.existsSync(out));
    r.cleanup();
    assert.ok(!fs.existsSync(chunkRoot));
    assert.ok(fs.existsSync(out), 'the assembled output is not task-owned temp state');
  } finally { f.cleanup(); }
});

test('assembling the same chunks twice is byte-identical (deterministic final assembly)', { skip: SKIP }, () => {
  const f = fixture();
  try {
    const out = path.join(f.dir, 'first.mp4');
    const r = renderSilentVideoChunked({ ...f.opts, outputPath: out });
    const chunkRoot = chunkDirFor(f.dir, f.opts.key);
    const chunkPaths = r.chunks.map((c) => path.join(chunkRoot, c.file));
    const a = path.join(f.dir, 'assembly-a.mp4');
    const b = path.join(f.dir, 'assembly-b.mp4');
    assembleChunks({ chunkPaths, outputPath: a, listPath: path.join(f.dir, 'a.txt') });
    assembleChunks({ chunkPaths, outputPath: b, listPath: path.join(f.dir, 'b.txt') });
    assert.equal(sha(a), sha(b));
  } finally { f.cleanup(); }
});

test('chunked moving picture plus narration is not blocked as frozen', { skip: SKIP }, async () => {
  const f = fixture();
  try {
    // Replace stills with real moving clips so the whole-video QC sees motion.
    const clips = [];
    for (let i = 0; i < 4; i++) {
      const p = path.join(f.dir, `clip-${i}.mp4`);
      ff('-f', 'lavfi', '-i', `testsrc2=s=320x180:r=12:d=1,hue=h=${i * 70}`, '-c:v', 'libx264', '-pix_fmt', 'yuv420p', p);
      clips.push(p);
    }
    const timeline = clips.map((location, i) => ({ asset_id: `clip-${i}`, asset_type: 'video_clip', location, start_seconds: i, duration_seconds: 1 }));
    const out = path.join(f.dir, 'moving.mp4');
    renderSilentVideoChunked({ ...f.opts, visualTiming: timeline, captionTiming: [], outputPath: out });
    const withAudio = path.join(f.dir, 'moving-audio.mp4');
    ff('-i', out, '-f', 'lavfi', '-i', 'sine=frequency=330:duration=4', '-c:v', 'copy', '-c:a', 'aac', '-shortest', withAudio);
    const { runVideoQc } = await import('../../src/media/videoQc.js');
    const qc = await runVideoQc(withAudio, { profile: 'long_form' });
    assert.ok(!qc.blocking.includes('frozen-with-audio'), JSON.stringify(qc.blocking));
  } finally { f.cleanup(); }
});
