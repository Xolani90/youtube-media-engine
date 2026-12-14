import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { renderSilentVideo, writeSrtFile } from './render.js';
import { runFfmpeg } from './ffmpegFailure.js';
import { sha256File } from './artifactStore.js';
import { traceEvent } from '../diagnostics/trace.js';

// Chunked, resumable silent-video rendering for long-form productions.
//
// Why: the target host is a 2-core Celeron with ~3.8 GB RAM. A single
// 8-12 minute concat encode takes longer than the execution windows observed
// on this machine, and an interrupted encode leaves nothing reusable. This
// module renders the same visual timeline in bounded, independently encoded
// chunks, validates each completed chunk against a checksum-bound manifest,
// and only then concatenates the chunks with stream copy. A resumed run reuses
// chunks whose bytes, duration, resolution and frame rate still match; it
// never mixes chunks from a different render spec or encoder configuration.
//
// The final video content is unchanged: the same segments, durations,
// captions, resolution, fps and encoder are used. Whole-video validation and
// video QC still run on the assembled file in pipeline.js.

export const CHUNKED_RENDER_SCHEMA = 'yme.render_chunks/v1';
export const DEFAULT_CHUNK_SECONDS = 60;
export const MIN_CHUNK_SECONDS = 10;
export const MAX_CHUNK_SECONDS = 300;
export const CHUNK_DURATION_TOLERANCE_SECONDS = 0.35;

export class ChunkedRenderError extends Error {
  constructor(reason, detail = '') {
    super(`chunked_render_${reason}${detail ? `: ${detail}` : ''}`);
    this.name = 'ChunkedRenderError';
    this.reason = reason;
  }
}

/** RENDER_CHUNKED=on (default) | off. Unknown values keep chunking on rather than silently losing resumability. */
export function resolveChunkedRenderEnabled(env = process.env) {
  const v = (env.RENDER_CHUNKED ?? 'on').trim().toLowerCase();
  return !(v === 'off' || v === '0' || v === 'false' || v === 'none');
}

/** RENDER_CHUNK_SECONDS: bounded target chunk length. Invalid values are a configuration error, not a silent fallback. */
export function resolveChunkSeconds(env = process.env) {
  const raw = (env.RENDER_CHUNK_SECONDS ?? '').trim();
  if (raw === '') return DEFAULT_CHUNK_SECONDS;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < MIN_CHUNK_SECONDS || n > MAX_CHUNK_SECONDS) {
    throw new ChunkedRenderError('CONFIG_INVALID', `RENDER_CHUNK_SECONDS must be ${MIN_CHUNK_SECONDS}-${MAX_CHUNK_SECONDS} (got "${raw}")`);
  }
  return n;
}

const round3 = (n) => Math.round(n * 1000) / 1000;

/**
 * Groups consecutive timeline segments into chunks without ever splitting a
 * segment. A segment longer than the target becomes its own chunk. Pure.
 */
export function planRenderChunks(visualTiming, { targetChunkSeconds = DEFAULT_CHUNK_SECONDS } = {}) {
  if (!Array.isArray(visualTiming) || visualTiming.length === 0) {
    throw new ChunkedRenderError('EMPTY_TIMELINE');
  }
  if (!Number.isFinite(targetChunkSeconds) || targetChunkSeconds <= 0) {
    throw new ChunkedRenderError('TARGET_INVALID', String(targetChunkSeconds));
  }
  const chunks = [];
  let current = null;
  let cursor = 0;
  for (const seg of visualTiming) {
    const duration = Number(seg.duration_seconds);
    if (!Number.isFinite(duration) || duration <= 0) {
      throw new ChunkedRenderError('SEGMENT_DURATION_INVALID', String(seg.duration_seconds));
    }
    if (current && current.durationSeconds + duration > targetChunkSeconds) {
      chunks.push(current);
      current = null;
    }
    if (!current) {
      current = { index: chunks.length, startSeconds: round3(cursor), durationSeconds: 0, segments: [] };
    }
    current.segments.push(seg);
    current.durationSeconds = round3(current.durationSeconds + duration);
    cursor += duration;
  }
  if (current) chunks.push(current);
  return chunks;
}

/** Stable directory/key for one render spec. Different specs never share a chunk directory. */
export function renderChunkKey({ renderSpecChecksum, width, height, fps, videoEncoder, targetChunkSeconds = DEFAULT_CHUNK_SECONDS }) {
  const material = [CHUNKED_RENDER_SCHEMA, renderSpecChecksum, width, height, fps, videoEncoder, targetChunkSeconds].join('|');
  return crypto.createHash('sha256').update(material).digest('hex').slice(0, 20);
}

export function chunkDirFor(dir, key) {
  return path.join(dir, `.render-chunks-${key}`);
}

/**
 * Maps global caption timing onto one chunk's local timeline. Captions that
 * cross a chunk boundary are clipped to the chunk; captions outside it are
 * dropped. Pure.
 */
export function buildChunkCaptions(captionTiming, chunk) {
  const out = [];
  const start = chunk.startSeconds;
  const end = chunk.startSeconds + chunk.durationSeconds;
  for (const c of captionTiming ?? []) {
    const cStart = Number(c.start_seconds);
    const cEnd = cStart + Number(c.duration_seconds);
    if (!Number.isFinite(cStart) || !Number.isFinite(cEnd) || cEnd <= start || cStart >= end) continue;
    const localStart = Math.max(0, cStart - start);
    const localEnd = Math.min(chunk.durationSeconds, cEnd - start);
    if (localEnd - localStart <= 0.001) continue;
    out.push({ text: c.text, start_seconds: round3(localStart), duration_seconds: round3(localEnd - localStart) });
  }
  return out;
}

/**
 * Copies the accepted run's original chunk manifest (and a normalised chunk
 * index) into an evidence directory BEFORE the ordinary cleanup runs. This is
 * an explicit acceptance/evidence mechanism: it never deletes anything and
 * never changes the render. Best effort by design, so evidence collection can
 * never turn a successful render into a failure; callers that require the
 * evidence (the acceptance harness) verify the returned status themselves.
 */
export function preserveChunkEvidence({ chunkRoot, manifestPath, destDir }) {
  const out = { preserved: false, destDir, manifestPath: null, chunksPath: null, chunkCount: null, reason: null };
  if (!destDir) { out.reason = 'NO_DEST'; return out; }
  fs.mkdirSync(destDir, { recursive: true });
  if (!manifestPath || !fs.existsSync(manifestPath)) { out.reason = 'MANIFEST_MISSING'; return out; }

  const copiedManifest = path.join(destDir, 'chunk-manifest.json');
  fs.copyFileSync(manifestPath, copiedManifest);
  out.manifestPath = copiedManifest;

  let manifest;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); }
  catch { out.reason = 'MANIFEST_UNREADABLE'; return out; }

  const chunks = Array.isArray(manifest.chunks)
    ? [...manifest.chunks].sort((a, b) => Number(a.index) - Number(b.index))
    : [];
  const index = {
    schema: 'yme.acceptance_chunk_index/v1',
    generatedAt: new Date().toISOString(),
    chunkRoot,
    key: manifest.key ?? null,
    totalDurationSeconds: manifest.totalDurationSeconds ?? null,
    chunkCount: chunks.length,
    chunks: chunks.map((c) => ({
      index: c.index,
      file: c.file,
      sha256: c.sha256,
      startSeconds: c.startSeconds,
      durationSeconds: c.durationSeconds,
      segmentCount: c.segmentCount ?? null,
      status: 'completed'
    }))
  };
  out.chunksPath = path.join(destDir, 'chunks.json');
  fs.writeFileSync(out.chunksPath, JSON.stringify(index, null, 2), 'utf8');
  out.chunkCount = chunks.length;
  out.preserved = true;
  return out;
}

// The concat demuxer takes each file's declared duration from the MP4 edit
// list, which ffmpeg rounds to the 1/1000 movie timescale. For a 24 fps chunk
// whose exact length is, say, 56.833333 s, that rounding can shorten the file
// by a few 1/12288 track ticks. The demuxer then offsets the next file by the
// short value, producing a non-uniform packet interval at the boundary. An
// explicit `duration` directive carries the exact frame-derived length, so the
// demuxer offsets by whole frames and the concatenated timeline stays CFR.
function formatConcatDuration(seconds) {
  const value = Number(seconds);
  if (!Number.isFinite(value) || value <= 0) {
    throw new ChunkedRenderError('ASSEMBLY_DURATION_INVALID', String(seconds));
  }
  // The concat demuxer parses durations as microseconds; round to that grid so
  // the directive cannot introduce a sub-microsecond bias of its own.
  return (Math.round(value * 1e6) / 1e6).toFixed(6);
}

/** Pure: deterministic concat-demuxer list for already-encoded chunks. */
export function buildAssemblyList(chunkPaths, chunkDurations = null) {
  if (!Array.isArray(chunkPaths) || chunkPaths.length === 0) {
    throw new ChunkedRenderError('EMPTY_ASSEMBLY');
  }
  if (chunkDurations != null && (!Array.isArray(chunkDurations) || chunkDurations.length !== chunkPaths.length)) {
    throw new ChunkedRenderError('ASSEMBLY_DURATIONS_INVALID', `${chunkDurations?.length} != ${chunkPaths.length}`);
  }
  const escape = (p) => p.replace(/'/g, "'\\''");
  const lines = [];
  chunkPaths.forEach((p, i) => {
    lines.push(`file '${escape(path.resolve(p))}'`);
    const duration = chunkDurations?.[i];
    if (duration != null) lines.push(`duration ${formatConcatDuration(duration)}`);
  });
  return lines.join('\n') + '\n';
}

/** Stream-copy concatenation in the given order. No re-encode; the caller owns cleanup. */
export function assembleChunks({ chunkPaths, chunkDurations = null, outputPath, listPath }) {
  fs.writeFileSync(listPath, buildAssemblyList(chunkPaths, chunkDurations), 'utf8');
  try {
    runFfmpeg('concat_chunks', [
      '-y', '-f', 'concat', '-safe', '0', '-i', listPath,
      '-c', 'copy', '-map_metadata', '-1', '-fflags', '+bitexact', '-movflags', '+faststart', outputPath
    ], { stdio: ['ignore', 'pipe', 'pipe'] });
  } finally {
    fs.rmSync(listPath, { force: true });
  }
}

/** Pure: true only when a manifest describes exactly the requested render. */
export function isChunkManifestCompatible(manifest, expected) {
  if (!manifest || typeof manifest !== 'object') return false;
  if (manifest.schema !== CHUNKED_RENDER_SCHEMA) return false;
  if (manifest.key !== expected.key) return false;
  if (manifest.width !== expected.width || manifest.height !== expected.height) return false;
  if (Number(manifest.fps) !== Number(expected.fps)) return false;
  if (manifest.videoEncoder !== expected.videoEncoder) return false;
  if (!Array.isArray(manifest.chunks)) return false;
  // A partial manifest is a legitimate interrupted run: completed chunks are
  // reusable. Entries outside the current plan, duplicate indices, or invalid
  // checksums mean the directory cannot be trusted.
  const seen = new Set();
  for (const c of manifest.chunks) {
    if (!c || !Number.isInteger(c.index) || c.index < 0 || c.index >= expected.chunkCount) return false;
    if (seen.has(c.index)) return false;
    seen.add(c.index);
    if (!Number.isFinite(Number(c.durationSeconds)) || !Number.isFinite(Number(c.startSeconds))) return false;
    if (!/^[a-f0-9]{64}$/.test(String(c.sha256))) return false;
  }
  return true;
}

function probeVideo(file) {
  let info;
  try {
    info = JSON.parse(execFileSync('ffprobe', [
      '-v', 'error', '-print_format', 'json',
      '-show_entries', 'format=duration,size:stream=codec_name,width,height,r_frame_rate,nb_frames',
      '-select_streams', 'v:0', file
    ], { stdio: ['ignore', 'pipe', 'pipe'] }).toString());
  } catch (err) {
    throw new ChunkedRenderError('PROBE_FAILED', String(err.message).split('\n')[0]);
  }
  const v = (info.streams ?? [])[0];
  const duration = Number(info.format?.duration);
  if (!v || !(v.width > 0) || !(v.height > 0) || !Number.isFinite(duration)) {
    throw new ChunkedRenderError('PROBE_INVALID', file);
  }
  const [num, den] = String(v.r_frame_rate ?? '0/1').split('/').map(Number);
  const nbFrames = Number(v.nb_frames);
  // The container's `format.duration` (and ffprobe's stream duration) reflect
  // the edit list, which is quantised to the movie timescale. Derive the exact
  // encoded length from the frame count and the rational frame rate instead.
  const exactDurationSeconds = Number.isInteger(nbFrames) && nbFrames > 0 && num > 0 && den > 0
    ? (nbFrames * den) / num
    : null;
  return {
    codec: v.codec_name,
    width: v.width,
    height: v.height,
    fps: den ? num / den : 0,
    durationSeconds: duration,
    exactDurationSeconds,
    nbFrames: Number.isInteger(nbFrames) && nbFrames > 0 ? nbFrames : null,
    sizeBytes: Number(info.format?.size ?? 0)
  };
}

function frameRateMatches(actual, expected) {
  return Math.abs(Number(actual) - Number(expected)) < 0.01;
}

function durationMatches(actual, expected, fps) {
  const tolerance = Math.max(CHUNK_DURATION_TOLERANCE_SECONDS, 2 / Number(fps));
  return Math.abs(Number(actual) - Number(expected)) <= tolerance;
}

/** Validates one manifest entry against the bytes on disk. Never trusts the manifest alone. */
export function validateChunkEntry({ chunkRoot, entry, expected, probe = probeVideo }) {
  const file = path.join(chunkRoot, entry.file);
  if (!fs.existsSync(file) || fs.statSync(file).size <= 0) return { valid: false, reason: 'MISSING' };
  if (sha256File(file) !== entry.sha256) return { valid: false, reason: 'CHECKSUM_MISMATCH' };
  let p;
  try { p = probe(file); } catch (err) { return { valid: false, reason: `PROBE_FAILED:${String(err.message).split('\n')[0]}` }; }
  if (p.codec !== expected.videoCodecName) return { valid: false, reason: `CODEC:${p.codec}` };
  if (p.width !== expected.width || p.height !== expected.height) return { valid: false, reason: `SIZE:${p.width}x${p.height}` };
  if (!frameRateMatches(p.fps, expected.fps)) return { valid: false, reason: `FPS:${p.fps}` };
  if (!durationMatches(p.durationSeconds, entry.durationSeconds, expected.fps)) return { valid: false, reason: `DURATION:${p.durationSeconds}` };
  return { valid: true, probe: p };
}

function writeManifestAtomic(manifestPath, manifest) {
  const tmp = `${manifestPath}.tmp-${process.pid}-${Date.now()}`;
  try {
    fs.writeFileSync(tmp, JSON.stringify(manifest, null, 2), 'utf8');
    fs.renameSync(tmp, manifestPath);
  } finally {
    fs.rmSync(tmp, { force: true });
  }
}

function loadManifest(manifestPath) {
  if (!fs.existsSync(manifestPath)) return null;
  try { return JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { return null; }
}

/**
 * Renders the timeline in resumable chunks and assembles the silent video.
 * Completed chunks are kept on failure; only a successful assembly triggers
 * cleanup (the caller owns that decision via the returned cleanup()).
 */
export function renderSilentVideoChunked({
  visualTiming,
  captionTiming = [],
  width,
  height,
  fps,
  videoEncoder,
  dir,
  key,
  targetChunkSeconds = DEFAULT_CHUNK_SECONDS,
  outputPath,
  videoCodecName = 'h264',
  onEvent = null
}) {
  if (typeof key !== 'string' || !/^[a-f0-9]{20}$/.test(key)) {
    throw new ChunkedRenderError('KEY_INVALID', String(key));
  }
  const chunks = planRenderChunks(visualTiming, { targetChunkSeconds });
  const totalDurationSeconds = round3(chunks.reduce((a, c) => a + c.durationSeconds, 0));
  const chunkRoot = chunkDirFor(dir, key);
  fs.mkdirSync(chunkRoot, { recursive: true });
  const manifestPath = path.join(chunkRoot, 'manifest.json');

  const expected = {
    key, width, height, fps, videoEncoder, videoCodecName,
    chunkCount: chunks.length
  };
  let manifest = loadManifest(manifestPath);
  if (manifest && !isChunkManifestCompatible(manifest, expected)) {
    // A stale/corrupt manifest must never be mixed with new chunks. Discard
    // only this task-owned directory and start clean.
    onEvent?.({ event: 'chunks_discarded', reason: 'INCOMPATIBLE_MANIFEST' });
    traceEvent('render.chunks.discarded', { reason: 'INCOMPATIBLE_MANIFEST' });
    fs.rmSync(chunkRoot, { recursive: true, force: true });
    fs.mkdirSync(chunkRoot, { recursive: true });
    manifest = null;
  }
  if (!manifest) {
    manifest = {
      schema: CHUNKED_RENDER_SCHEMA,
      key,
      width,
      height,
      fps,
      videoEncoder,
      videoCodecName,
      totalDurationSeconds,
      chunks: []
    };
  }
  manifest.totalDurationSeconds = totalDurationSeconds;

  let rendered = 0;
  let reused = 0;
  const exactDurations = new Map();
  for (const chunk of chunks) {
    const file = `chunk-${String(chunk.index).padStart(3, '0')}.mp4`;
    const existing = manifest.chunks.find((c) => c.index === chunk.index);
    if (existing && existing.file === file
      && Number(existing.startSeconds) === chunk.startSeconds
      && Number(existing.durationSeconds) === chunk.durationSeconds) {
      const check = validateChunkEntry({ chunkRoot, entry: existing, expected });
      if (check.valid) {
        reused++;
        exactDurations.set(chunk.index, check.probe?.exactDurationSeconds ?? null);
        onEvent?.({ event: 'chunk_reused', index: chunk.index, durationSeconds: chunk.durationSeconds });
        traceEvent('render.chunk.reused', { index: chunk.index, durationSeconds: chunk.durationSeconds });
        continue;
      }
      onEvent?.({ event: 'chunk_invalid', index: chunk.index, reason: check.reason });
      traceEvent('render.chunk.invalid', { index: chunk.index });
      fs.rmSync(path.join(chunkRoot, file), { force: true });
    }

    const finalPath = path.join(chunkRoot, file);
    const tmpPath = path.join(chunkRoot, `chunk-${String(chunk.index).padStart(3, '0')}.tmp-${process.pid}-${Date.now()}.mp4`);
    const srtPath = path.join(chunkRoot, `chunk-${String(chunk.index).padStart(3, '0')}.srt`);
    const listPath = path.join(chunkRoot, `chunk-${String(chunk.index).padStart(3, '0')}.concat.txt`);
    const captions = buildChunkCaptions(captionTiming, chunk);
    if (captions.length > 0) writeSrtFile(captions, srtPath);
    try {
      renderSilentVideo({
        visualTiming: chunk.segments,
        width, height, fps, videoEncoder,
        listPath,
        outputPath: tmpPath,
        subtitlesPath: captions.length > 0 ? srtPath : null,
        durationSeconds: chunk.durationSeconds
      });
      const probe = probeVideo(tmpPath);
      if (probe.codec !== videoCodecName) throw new ChunkedRenderError('CHUNK_CODEC_INVALID', `${probe.codec} != ${videoCodecName}`);
      if (probe.width !== width || probe.height !== height) throw new ChunkedRenderError('CHUNK_SIZE_INVALID', `${probe.width}x${probe.height}`);
      if (!frameRateMatches(probe.fps, fps)) throw new ChunkedRenderError('CHUNK_FPS_INVALID', String(probe.fps));
      if (!durationMatches(probe.durationSeconds, chunk.durationSeconds, fps)) {
        throw new ChunkedRenderError('CHUNK_DURATION_INVALID', `${probe.durationSeconds} != ${chunk.durationSeconds}`);
      }
      fs.renameSync(tmpPath, finalPath);
      exactDurations.set(chunk.index, probe.exactDurationSeconds ?? null);
    } catch (err) {
      fs.rmSync(tmpPath, { force: true });
      fs.rmSync(srtPath, { force: true });
      throw err;
    }

    const entry = {
      index: chunk.index,
      startSeconds: chunk.startSeconds,
      durationSeconds: chunk.durationSeconds,
      segmentCount: chunk.segments.length,
      file,
      sha256: sha256File(finalPath)
    };
    manifest.chunks = manifest.chunks.filter((c) => c.index !== chunk.index).concat(entry).sort((a, b) => a.index - b.index);
    writeManifestAtomic(manifestPath, manifest);
    rendered++;
    onEvent?.({ event: 'chunk_rendered', index: chunk.index, durationSeconds: chunk.durationSeconds });
    traceEvent('render.chunk.rendered', { index: chunk.index, durationSeconds: chunk.durationSeconds, segmentCount: chunk.segments.length });
  }

  // Assemble strictly in index order. A missing/duplicate entry is a hard error.
  const ordered = chunks.map((c) => {
    const entry = manifest.chunks.find((x) => x.index === c.index);
    if (!entry) throw new ChunkedRenderError('ASSEMBLY_CHUNK_MISSING', String(c.index));
    return path.join(chunkRoot, entry.file);
  });
  const assemblyList = path.join(chunkRoot, 'assembly.txt');
  const chunkDurations = chunks.map((c) => exactDurations.get(c.index) ?? null);
  assembleChunks({ chunkPaths: ordered, chunkDurations, outputPath, listPath: assemblyList });
  traceEvent('render.chunks.assembled', { chunks: ordered.length, totalDurationSeconds });
  if (!fs.existsSync(outputPath) || fs.statSync(outputPath).size <= 0) {
    throw new ChunkedRenderError('ASSEMBLY_MISSING', outputPath);
  }
  const assembled = probeVideo(outputPath);
  // Each chunk can overshoot its `-t` bound by up to one frame, so the
  // assembled total may legitimately be a few frames longer than the sum of
  // the declared durations. Scale the tolerance with the chunk count instead
  // of using the per-chunk tolerance for the whole programme.
  const assemblyTolerance = Math.max(CHUNK_DURATION_TOLERANCE_SECONDS, chunks.length / Number(fps) + 0.1);
  if (Math.abs(assembled.durationSeconds - totalDurationSeconds) > assemblyTolerance) {
    throw new ChunkedRenderError('ASSEMBLY_DURATION_INVALID', `${assembled.durationSeconds} != ${totalDurationSeconds} (tol ${assemblyTolerance})`);
  }

  return {
    outputPath,
    chunkRoot,
    manifestPath,
    chunks: manifest.chunks,
    totalDurationSeconds,
    rendered,
    reused,
    cleanup: () => fs.rmSync(chunkRoot, { recursive: true, force: true })
  };
}
