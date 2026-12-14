import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { canonicalStringify } from '../production/manifest.js';
import { LOUDNORM_TARGETS } from './render.js';
import { FINISH_AUDIO_TARGETS } from './finish.js';

// Automated final-video QA (FFmpeg/FFprobe only, no new dependency).
//
// WP1: two diagnostic concepts ported (not copied) from the MIT-licensed
// JEMA-Software-Ltd/faceless-video-pipeline (qc.py: check_single_colour, check_filesize).
// Copyright (c) 2026 JEMA Software Ltd. MIT License. See THIRD_PARTY_NOTICES.md.
//
// EVIDENCE-FIRST: this worker MEASURES and REPORTS. Every check it emits is
// `enforced: false`. Nothing here rejects a render, changes a retry, or
// authorizes anything -- a QA report is NOT proof of factual accuracy, rights
// clearance, originality or publication authorization. It also never throws:
// a missing tool, a timeout, malformed output or an incomplete analysis is
// recorded as an explicit `unavailable` measurement and a non-COMPLETE
// status, and a report is only `clean: true` when the required analysis ran
// successfully AND found nothing.
//
// The thresholds below are PROPOSED candidates pending Owner review of
// calibration evidence (scripts/prove-media-qa.js). WP1 findings are WARN-only
// and are reported as evidence only; none is enforced anywhere.

export const QA_REPORT_TYPE = 'media_qa_report_v1';
export const QA_MODE = 'DIAGNOSTIC';
export const QA_STATUS = Object.freeze({ COMPLETE: 'COMPLETE', INCOMPLETE: 'INCOMPLETE', FAILED: 'FAILED' });
export const QA_SEVERITY = Object.freeze({ FAIL_CANDIDATE: 'FAIL_CANDIDATE', WARN: 'WARN' });

/** Proposed, NOT activated. `class` records whether a breach would be file corruption or subjective tuning. */
export const QA_THRESHOLDS = Object.freeze({
  decode_errors: Object.freeze({ class: 'CORRUPTION', fail_candidate_min_error_lines: 1 }),
  silence: Object.freeze({
    class: 'CORRUPTION_OR_PIPELINE_FAULT',
    noise_floor_db: -50, min_segment_seconds: 1,
    integrated_loudness_fail_candidate_below_lufs: -50, silent_ratio_fail_candidate_min: 0.9
  }),
  av_duration_mismatch: Object.freeze({ class: 'CORRUPTION_OR_PIPELINE_FAULT', warn_seconds: 0.25, fail_candidate_seconds: 1.0 }),
  black: Object.freeze({
    // pix_th 0.03, not FFmpeg's 0.10: at 0.10 a legitimate near-black still (rgb 10,10,20) counts as 100% black.
    class: 'PIPELINE_FAULT', pic_th: 0.98, pix_th: 0.03, min_segment_seconds: 2,
    warn_min_segment_seconds: 2, fail_candidate_ratio_min: 0.9
  }),
  freeze: Object.freeze({
    // WARN-ONLY by evidence: pan/zoom over a near-uniform dark still yields visually identical frames, which no
    // freezedetect noise level (-60..-80dB) can tell apart from a real freeze. Never a hard-fail candidate.
    class: 'WARN_ONLY_INDISTINGUISHABLE_FROM_UNIFORM_STILLS', noise_db: -70, min_segment_seconds: 2,
    warn_min_segment_seconds: 2
  }),
  loudness: Object.freeze({
    class: 'SUBJECTIVE_TUNING', target_lufs: LOUDNORM_TARGETS.I,
    warn_abs_deviation_lu: 2, fail_candidate_abs_deviation_lu: 6
  }),
  true_peak: Object.freeze({ class: 'SUBJECTIVE_TUNING_WARN_ONLY', target_dbtp: LOUDNORM_TARGETS.TP, warn_above_dbtp: -0.5 }),
  // Ported from JEMA (MIT, JEMA Software Ltd) check_single_colour: a frame is "single-colour" when one
  // quantised colour occupies more than `threshold` of the (downscaled) frame. Diagnostic only.
  single_colour: Object.freeze({
    class: 'PIPELINE_FAULT', sample_frames: 10, frame_width: 160, frame_height: 90,
    quantise_shift: 4, threshold: 0.95
  }),
  // Ported from JEMA check_filesize: average bitrate (kbps) must fall within [min_kbps, max_kbps].
  // Diagnostic only; thresholds are AME-proposed candidates (donor defaults 200/12000).
  bitrate: Object.freeze({ class: 'CORRUPTION_OR_PIPELINE_FAULT', min_kbps: 200, max_kbps: 12000 })
});

const DEFAULT_TIMEOUTS_MS = Object.freeze({ version: 15_000, probe: 30_000, analysis: 15 * 60_000 });
const MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const MAX_ERROR_LINES_RECORDED = 20;

/** Bounded, shell-free subprocess. Never throws; returns a plain result object. */
export function defaultRunner(command, args, { timeoutMs, encoding = 'utf8' }) {
  const r = spawnSync(command, args, {
    shell: false, encoding, timeout: timeoutMs, killSignal: 'SIGKILL',
    maxBuffer: MAX_BUFFER_BYTES, stdio: ['ignore', 'pipe', 'pipe', 'pipe', 'pipe'], windowsHide: true
  });
  return { status: r.status, signal: r.signal ?? null, stdout: r.stdout ?? (encoding === null ? Buffer.alloc(0) : ''), stderr: r.stderr ?? '', output4: r.output?.[3] ?? null, output5: r.output?.[4] ?? null, error: r.error ? { code: r.error.code ?? null, message: String(r.error.message) } : null };
}

function sha256OfFile(file) {
  const h = crypto.createHash('sha256');
  const fd = fs.openSync(file, 'r');
  try {
    const buf = Buffer.allocUnsafe(1024 * 1024);
    let n;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) h.update(buf.subarray(0, n));
  } finally { fs.closeSync(fd); }
  return h.digest('hex');
}

function runFailure(r) {
  if (r.error) return r.error.code === 'ENOENT' ? 'EXECUTABLE_NOT_FOUND' : (r.error.code === 'ETIMEDOUT' ? 'TIMEOUT' : (r.error.code === 'ENOBUFS' ? 'OUTPUT_TOO_LARGE' : `SPAWN_ERROR_${r.error.code ?? 'UNKNOWN'}`));
  if (r.signal) return `KILLED_${r.signal}`;
  if (r.status !== 0) return `EXIT_${r.status}`;
  return null;
}

function readVersion(runner, command, timeoutMs) {
  const r = runner(command, ['-version'], { timeoutMs });
  const failure = runFailure(r);
  if (failure) return { version: null, failure };
  const m = /version\s+(\S+)/.exec(String(r.stdout).split('\n')[0] ?? '');
  return m ? { version: m[1], failure: null } : { version: null, failure: 'VERSION_UNPARSEABLE' };
}

/**
 * Independently measure decoded video frames. `-count_frames` makes ffprobe actually decode the
 * stream and report `nb_read_frames`; it does not trust container `nb_frames` or duration metadata.
 */
function countDecodedFrames(runner, ffprobePath, filePath, timeoutMs) {
  const args = ['-v', 'error', '-select_streams', 'v:0', '-count_frames',
    '-show_entries', 'stream=nb_read_frames', '-of', 'default=nw=1:nk=1', filePath];
  const r = runner(ffprobePath, args, { timeoutMs });
  const failure = runFailure(r);
  if (failure) return { count: null, failure };
  const text = String(r.stdout ?? '').trim();
  const m = /^(\d+)$/.exec(text);
  if (!m) return { count: null, failure: 'DECODED_FRAME_COUNT_UNPARSEABLE' };
  const count = Number(m[1]);
  if (!Number.isSafeInteger(count) || count <= 0) return { count: null, failure: 'DECODED_FRAME_COUNT_INVALID' };
  return { count, failure: null };
}

/** FFmpeg `-progress` terminal marker: evidence that the command reached end-of-input. */
function progressEndSeen(progress) {
  const text = Buffer.isBuffer(progress) ? progress.toString('utf8') : String(progress ?? '');
  return /(^|[\r\n])\s*progress=end\s*(?:[\r\n]|$)/.test(text);
}

const num = (v) => { const n = typeof v === 'string' ? Number.parseFloat(v) : v; return Number.isFinite(n) ? n : null; };
const round = (n, d = 3) => (n === null ? null : Math.round(n * 10 ** d) / 10 ** d);

// --- exact rational arithmetic for authoritative single-colour sampling ---
const BIG_ONE = 1n;
const EPS_Q_DEN = 1_000_000_000n; // EPS_Q = 1/1e9; never a floating-point constant in authoritative checks.

function bigAbs(a) { return a < 0n ? -a : a; }
function bigGcd(a, b) { a = bigAbs(a); b = bigAbs(b); while (b) { const t = a % b; a = b; b = t; } return a; }
function bigPow10(exp) { let n = 1n; for (let i = 0; i < Number(exp); i++) n *= 10n; return n; }
function bigFloorDiv(a, b) {
  if (b <= 0n) throw new RangeError('non-positive rational denominator');
  const q = a / b;
  return a < 0n && a % b !== 0n ? q - 1n : q;
}

/** Exact rational from a signed decimal string (and, defensively, a finite Number). */
export function parseDecimalRational(value) {
  if (typeof value === 'bigint') return { num: value, den: BIG_ONE };
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) return null;
    return parseDecimalRational(String(value));
  }
  const s = String(value ?? '').trim();
  const m = /^([+-]?)(?:(\d+)(?:\.(\d*))?|\.(\d+))(?:[eE]([+-]?\d+))?$/.exec(s);
  if (!m) return null;
  const sign = m[1] === '-' ? -1n : 1n;
  const whole = m[2] ?? '0';
  const frac = m[3] ?? m[4] ?? '';
  const exp = m[5] ? Number.parseInt(m[5], 10) : 0;
  if (!Number.isSafeInteger(exp) || Math.abs(exp) > 1000) return null;
  let num = sign * BigInt(`${whole}${frac}` || '0');
  let den = bigPow10(BigInt(frac.length));
  if (exp > 0) num *= bigPow10(BigInt(exp));
  else if (exp < 0) den *= bigPow10(BigInt(-exp));
  return rational(num, den);
}

/** Exact rational from `num/den`, `num`, or a decimal string. */
export function parseRational(value) {
  if (value && typeof value === 'object' && 'num' in value && 'den' in value) {
    const num = BigInt(value.num); const den = BigInt(value.den);
    return den === 0n ? null : rational(num, den);
  }
  const s = String(value ?? '').trim();
  const slash = /^([+-]?\d+)\s*\/\s*([+-]?\d+)$/.exec(s);
  if (slash) {
    const den = BigInt(slash[2]);
    return den === 0n ? null : rational(BigInt(slash[1]), den);
  }
  return parseDecimalRational(s);
}

function rational(num, den) {
  if (den === 0n) return null;
  if (den < 0n) { num = -num; den = -den; }
  const g = bigGcd(num, den) || BIG_ONE;
  return { num: num / g, den: den / g };
}

const ratCmp = (a, b) => {
  const lhs = a.num * b.den; const rhs = b.num * a.den;
  return lhs < rhs ? -1 : lhs > rhs ? 1 : 0;
};
const ratAdd = (a, b) => rational(a.num * b.den + b.num * a.den, a.den * b.den);
const ratMul = (a, b) => rational(a.num * b.num, a.den * b.den);
const ratDiv = (a, b) => (b.num === 0n ? null : rational(a.num * b.den, a.den * b.num));
const ratInt = (n) => ({ num: BigInt(n), den: BIG_ONE });

/** Validate and convert duration_ts without losing integer precision. */
export function validateDurationTsValue(v) {
  if (typeof v === 'number') {
    if (!Number.isSafeInteger(v) || v <= 0) {
      return { valid: false, bigInt: null };
    }
    return { valid: true, bigInt: BigInt(v) };
  }

  if (typeof v !== 'string' || !/^\d+$/.test(v)) {
    return { valid: false, bigInt: null };
  }

  try {
    const parsed = BigInt(v);
    if (parsed <= 0n) return { valid: false, bigInt: null };
    return { valid: true, bigInt: parsed };
  } catch {
    return { valid: false, bigInt: null };
  }
}
/** Exact duration-to-tick conversion: durationSeconds / (tbNum/tbDen). */
export function durationToTicks(durationValue, timeBaseValue) {
  const duration = parseRational(durationValue);
  const tb = parseRational(timeBaseValue);
  if (!duration || duration.num <= 0n || !tb || tb.num <= 0n) return null;
  return ratMul(duration, rational(tb.den, tb.num));
}

/** Terminating-decimal rendering for FFmpeg expression constants. No rounding is performed. */
function terminatingDecimal(a) {
  if (!a || a.den <= 0n) return null;
  let twos = 0; let fives = 0; let d = a.den;
  while (d % 2n === 0n) { d /= 2n; twos++; }
  while (d % 5n === 0n) { d /= 5n; fives++; }
  if (d !== BIG_ONE) return null;
  const places = Math.max(twos, fives);
  const scale = bigPow10(BigInt(places));
  const scaled = a.num * scale / a.den;
  const neg = scaled < 0n;
  const digits = bigAbs(scaled).toString().padStart(places + 1, '0');
  if (places === 0) return `${neg ? '-' : ''}${digits}`;
  const i = digits.length - places;
  return `${neg ? '-' : ''}${digits.slice(0, i)}.${digits.slice(i)}`;
}

/**
 * FFmpeg expression constant for an exact rational.
 *
 * A terminating rational is rendered exactly as a decimal. A non-terminating
 * rational (for example 511/24, where the denominator retains a factor of 3)
 * is rendered as an exact rational expression instead of being rounded away.
 * FFmpeg evaluates the expression in double precision at runtime; the
 * authoritative duration/endpoint checks remain exact rational arithmetic.
 */
function expressionConstant(a) {
  if (!a || a.den <= 0n) return null;
  const decimal = terminatingDecimal(a);
  return decimal !== null ? decimal : `(${a.num}/${a.den})`;
}

/**
 * Exact midpoint window index for PTS tick `p` and total duration `totalTicks`.
 * floor((20*p + T) / (2*T) + EPS_Q), with EPS_Q exactly 1/1e9.
 */
export function windowIndexExact(p, totalTicks) {
  const pts = BigInt(p);
  if (!totalTicks || totalTicks.num <= 0n || pts < 0n) return null;
  const numerator = EPS_Q_DEN * (20n * pts * totalTicks.den + totalTicks.num) + 2n * totalTicks.num;
  const denominator = 2n * totalTicks.num * EPS_Q_DEN;
  return bigFloorDiv(numerator, denominator);
}

function streamDuration(stream, formatDuration) {
  const own = num(stream?.duration);
  if (own !== null && own > 0) return { seconds: own, source: 'stream' };
  const fmt = num(formatDuration);
  return fmt !== null && fmt > 0 ? { seconds: fmt, source: 'format_fallback' } : { seconds: null, source: null };
}

/** Parses the info-level lines FFmpeg's detector filters print. Tolerant of version differences; never assumes an event is terminated. */
export function parseAnalysisOutput(stderr, { videoDuration, audioDuration }) {
  const lines = String(stderr).split(/\r?\n/);
  const out = { black: [], freeze: [], silence: [], loudness: null, loudnessRange: null, truePeak: null, summaryFound: false };

  let openFreezeStart = null;
  let openSilenceStart = null;
  let inSummary = false;
  let section = null;
  for (const line of lines) {
    let m;
    if ((m = /black_start:([\d.]+)\s+black_end:([\d.]+)\s+black_duration:([\d.]+)/.exec(line))) {
      out.black.push({ start: Number(m[1]), end: Number(m[2]), duration: Number(m[3]), unterminated: false });
      continue;
    }
    if ((m = /freeze_start:\s*([\d.]+)/.exec(line))) { openFreezeStart = Number(m[1]); continue; }
    if ((m = /freeze_duration:\s*([\d.]+)/.exec(line)) && openFreezeStart !== null) {
      out.freeze.push({ start: openFreezeStart, duration: Number(m[1]), end: openFreezeStart + Number(m[1]), unterminated: false });
      openFreezeStart = null; continue;
    }
    if (/freeze_end:\s*[\d.]+/.test(line)) continue; // end is derived from freeze_duration; an end without a start is ignored
    if ((m = /silence_start:\s*(-?[\d.]+)/.exec(line))) { openSilenceStart = Math.max(0, Number(m[1])); continue; }
    if ((m = /silence_end:\s*([\d.]+)\s*\|\s*silence_duration:\s*([\d.]+)/.exec(line)) && openSilenceStart !== null) {
      out.silence.push({ start: openSilenceStart, end: Number(m[1]), duration: Number(m[2]), unterminated: false });
      openSilenceStart = null; continue;
    }
    if (/Summary:/.test(line) && /ebur128/.test(line)) { inSummary = true; out.summaryFound = true; section = null; continue; }
    if (inSummary) {
      if (/Integrated loudness:/.test(line)) { section = 'I'; continue; }
      if (/True peak:/.test(line)) { section = 'TP'; continue; }
      if (/Loudness range:/.test(line)) { section = 'LRA'; continue; }
      if (/Sample peak:/.test(line)) { section = null; continue; }
      if (section === 'I' && (m = /^\s*I:\s*(-?[\d.]+|-inf)\s*LUFS/.exec(line))) { out.loudness = m[1] === '-inf' ? -Infinity : Number(m[1]); continue; }
      if (section === 'LRA' && (m = /^\s*LRA:\s*(-?[\d.]+|-inf)\s*LU/.exec(line))) { out.loudnessRange = m[1] === '-inf' ? -Infinity : Number(m[1]); continue; }
      if (section === 'TP' && (m = /^\s*Peak:\s*(-?[\d.]+|-inf)\s*dBFS/.exec(line))) { out.truePeak = m[1] === '-inf' ? -Infinity : Number(m[1]); continue; }
    }
  }
  // Events FFmpeg never closed (freeze/silence running to end-of-file) are closed against the measured stream
  // duration and flagged `unterminated`, so a freeze or silence to EOF is never silently dropped.
  if (openFreezeStart !== null) {
    const end = videoDuration ?? null;
    out.freeze.push({ start: openFreezeStart, end, duration: end === null ? null : Math.max(0, end - openFreezeStart), unterminated: true });
  }
  if (openSilenceStart !== null) {
    const end = audioDuration ?? null;
    out.silence.push({ start: openSilenceStart, end, duration: end === null ? null : Math.max(0, end - openSilenceStart), unterminated: true });
  }
  return out;
}

// A silent interval cannot be longer than the audio itself. FFmpeg can close an end-of-file silence a few
// milliseconds past the measured audio duration, which made the ratio exceed 1; clamp to the valid 0..duration range.
export function silentSecondsWithinAudio(silentSeconds, audioSeconds) {
  return audioSeconds > 0 ? Math.min(silentSeconds, audioSeconds) : silentSeconds;
}
// Same defence for black and frozen video: an event closed against the stream cannot exceed the video itself, so the
// ratio stays within 0..1. A missing or non-positive duration is left alone (the ratio is then null, as before).
export function eventSecondsWithinVideo(eventSeconds, videoSeconds) {
  return videoSeconds > 0 ? Math.min(eventSeconds, videoSeconds) : eventSeconds;
}
function sumDurations(segs) { return segs.reduce((a, s) => a + (s.duration ?? 0), 0); }
function maxDuration(segs) { return segs.reduce((a, s) => Math.max(a, s.duration ?? 0), 0); }

/**
 * Pure, testable: given a raw RGB24 buffer for a WxH frame, quantise each pixel's channels by
 * `shift` bits and return the share (0..1) of the most common quantised colour.
 * Ported from JEMA check_single_colour (downscale + coarse quantisation + most-common colour).
 */
export function singleColourRatio(rgbBuffer, width, height, shift = 4) {
  if (!rgbBuffer || width <= 0 || height <= 0) return 0;
  const pixels = width * height;
  if (rgbBuffer.length < pixels * 3) return 0;
  const counts = new Map();
  let total = 0;
  for (let i = 0; i < pixels * 3; i += 3) {
    const key = ((rgbBuffer[i] >> shift) << 12) | ((rgbBuffer[i + 1] >> shift) << 6) | (rgbBuffer[i + 2] >> shift);
    counts.set(key, (counts.get(key) ?? 0) + 1);
    total++;
  }
  if (total === 0) return 0;
  let max = 0;
  for (const c of counts.values()) if (c > max) max = c;
  return max / total;
}

/**
 * Pure, testable bitrate plausibility check (ported from JEMA check_filesize).
 * Returns { kbps, flagged, reason }. flagged is true when kbps < minKbps or kbps > maxKbps.
 * reason is null when not flagged; 'duration_unknown'/'missing_duration' when duration invalid.
 */
export function checkBitratePlausibility(sizeBytes, durationSeconds, { minKbps = 200, maxKbps = 12000 } = {}) {
  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) {
    return { kbps: null, flagged: false, reason: 'duration_unknown' };
  }
  if (!Number.isFinite(sizeBytes) || sizeBytes < 0) {
    return { kbps: null, flagged: false, reason: 'size_unknown' };
  }
  const kbps = (sizeBytes * 8 / 1000.0) / durationSeconds;
  if (kbps < minKbps) return { kbps, flagged: true, reason: 'bitrate_too_low' };
  if (kbps > maxKbps) return { kbps, flagged: true, reason: 'bitrate_too_high' };
  return { kbps, flagged: false, reason: null };
}

const SHOWINFO_FRAME_RE = /showinfo[^\n]*?\bn:\s*(\d+)\s+pts:\s*(-?\d+)\s+pts_time:\s*(-?[0-9.]+)/;
const FRAMEHASH_LINE_RE = /^\s*(\d+)\s*,\s*(-?\d+)\s*,\s*(-?\d+)\s*,\s*(\d+)\s*,\s*(\d+)\s*,\s*([0-9a-fA-F]{64})\s*$/;

/**
 * Pure verification of one single-colour FFmpeg pass. The FFmpeg `select` expression is only a
 * proposal: acceptance is decided here from exact rational ticks, exact PTS membership and an
 * exact SHA-256 digest of every raw frame. Any malformed, missing or inconsistent record is
 * returned as an explicit reason; nothing is accepted partially.
 */
export function verifySingleColourEvidence({
  stderr, framehash, rawFrames, progress, totalTicks, timeBase, sampleFrames = 10,
  width, height, shift = 4, expectedFrameCount = null
}) {
  const fail = (reason) => ({ ok: false, reason });
  const n = Number(sampleFrames);
  const frameBytes = Number(width) * Number(height) * 3;
  if (!Number.isInteger(n) || n <= 0 || !Number.isInteger(frameBytes) || frameBytes <= 0) return fail('INVALID_SAMPLING_CONFIG');
  const T = parseRational(totalTicks);
  const videoTb = parseRational(timeBase);
  if (!T || T.num <= 0n) return fail('TOTAL_TICKS_INVALID');
  if (!videoTb || videoTb.num <= 0n) return fail('TIMEBASE_INVALID');
  const expectedFrames = Number(expectedFrameCount);
  if (!Number.isSafeInteger(expectedFrames) || expectedFrames <= 0) return fail('FRAME_COUNT_UNAVAILABLE');
  if (!progressEndSeen(progress)) return fail('DECODE_PROGRESS_END_MISSING');

  // --- parse showinfo frame records strictly; no frame record may be silently skipped ---
  // showinfo also prints explicit non-frame diagnostics (filter configuration and attached side
  // data). Only those documented shapes are tolerated; any other line carrying the filter name
  // must be a fully parseable frame record, otherwise the measurement is invalid.
  const NON_FRAME_CHATTER_RE = /\bconfig\s+(?:in|out)\s+time_base:|\bside data -|\bUser Data=|\bcolor_(?:range|space|primaries|trc):/;
  const FRAME_FIELD_RE = /\b(?:n|pts|pts_time|duration|duration_time|fmt|s|checksum|plane_checksum|mean|stdev):/;
  const SHOWINFO_PREFIX_ONLY_RE = /^\[Parsed_showinfo_\d+\s+@\s+[^\]]+\]\s*$/;
  const showinfo = [];
  for (const line of String(stderr ?? '').split(/\r?\n/)) {
    if (!/showinfo/.test(line)) continue;
    if (SHOWINFO_PREFIX_ONLY_RE.test(line)) continue; // empty continuation line emits no record
    if (NON_FRAME_CHATTER_RE.test(line) && !FRAME_FIELD_RE.test(line)) continue;
    const m = SHOWINFO_FRAME_RE.exec(line);
    if (!m) return fail('SHOWINFO_FRAME_MALFORMED');
    showinfo.push({
      index: Number(m[1]), pts: BigInt(m[2]), time: Number(m[3]),
      selected: /\bchecksum:\s*[0-9A-Fa-f]+\b/.test(line)
    });
  }
  const scan = showinfo.filter((f) => !f.selected);
  const sel = showinfo.filter((f) => f.selected);

  // --- full decoded-frame scan: independently counted frames, sequential indices, zero start, uniform CFR ticks, exact endpoint ---
  if (scan.length !== expectedFrames) return fail(`SCAN_FRAME_COUNT_MISMATCH_${scan.length}_vs_${expectedFrames}`);
  if (scan[0].pts !== 0n) return fail('SCAN_PTS_NOT_ZERO');
  if (scan.some((f, i) => f.index !== i)) return fail('SCAN_FRAME_INDEX_MISMATCH');
  for (let i = 1; i < scan.length; i++) {
    if (scan[i].pts <= scan[i - 1].pts) return fail('SCAN_FRAMES_REORDERED');
  }
  const deltas = scan.slice(1).map((f, i) => f.pts - scan[i].pts);
  if (new Set(deltas.map(String)).size !== 1 || deltas[0] <= 0n) return fail('VFR_OR_INCONSISTENT_TIMELINE');
  const delta = deltas[0];
  const endpoint = ratAdd(ratInt(scan[scan.length - 1].pts), ratInt(delta));
  // Exact half-open containment: the declared duration must lie in [last PTS + one frame,
  // last PTS + two frames). A missing final frame (endpoint one frame short) or an extra
  // frame past the declared duration is therefore rejected, not rounded into acceptance.
  if (ratCmp(endpoint, T) > 0 || ratCmp(T, ratAdd(endpoint, ratInt(delta))) >= 0) return fail('DURATION_MISMATCH');

  // --- ten distinct selected windows, exact labels, real membership in the decoded scan ---
  if (sel.length !== n) return fail(`SELECTED_FRAME_COUNT_MISMATCH_${sel.length}_vs_${n}`);
  if (sel.some((f, i) => f.index !== i)) return fail('SELECTED_FRAME_INDEX_MISMATCH');
  const scanPts = new Set(scan.map((f) => f.pts.toString()));
  const selectedPts = new Set();
  for (let i = 0; i < sel.length; i++) {
    if (!scanPts.has(sel[i].pts.toString())) return fail(`SELECTED_FRAME_NOT_IN_SCAN_${i}`);
    if (selectedPts.has(sel[i].pts.toString())) return fail(`SELECTED_FRAME_DUPLICATE_${i}`);
    selectedPts.add(sel[i].pts.toString());
    if (i > 0 && sel[i].pts <= sel[i - 1].pts) return fail('SELECTED_FRAMES_REORDERED');
  }
  const labels = sel.map((f) => windowIndexExact(f.pts, T));
  if (labels.some((label, i) => label !== BigInt(i + 1))) return fail(`WINDOW_LABEL_MISMATCH_${labels.join(',')}`);

  // --- framehash: SHA-256 only, exact CSV layout, digest tied to the exact raw frame and PTS ---
  const fhText = Buffer.isBuffer(framehash) ? framehash.toString('utf8') : String(framehash ?? '');
  const fhLines = fhText.split(/\r?\n/);
  const hashHeaders = fhLines.map((l) => l.trim()).filter((l) => /^#hash:/i.test(l));
  if (!hashHeaders.some((l) => /^#hash:\s*SHA256\s*$/i.test(l))) return fail('FRAMEHASH_ALGORITHM_UNVERIFIED');
  if (hashHeaders.some((l) => !/^#hash:\s*SHA256\s*$/i.test(l))) return fail('WEAKER_HASH_FALLBACK');
  const trimmedFh = fhLines.map((l) => l.trim());
  const dim = /^#dimensions\s+0:\s*(\d+)x(\d+)\s*$/.exec(trimmedFh.find((l) => l.startsWith('#dimensions')) ?? '');
  if (!dim) return fail('FRAMEHASH_DIMENSION_MISSING');
  if (Number(dim[1]) !== Number(width) || Number(dim[2]) !== Number(height)) return fail('FRAMEHASH_DIMENSION_MISMATCH');
  const fhTbMatch = /^#tb\s+0:\s*(\d+)\/(\d+)\s*$/.exec(trimmedFh.find((l) => l.startsWith('#tb')) ?? '');
  if (!fhTbMatch) return fail('FRAMEHASH_TIMEBASE_MISSING');
  const fhTb = rational(BigInt(fhTbMatch[1]), BigInt(fhTbMatch[2]));
  if (!fhTb || fhTb.num <= 0n) return fail('FRAMEHASH_TIMEBASE_INVALID');
  const dataLines = fhLines.map((l) => l.trim()).filter((l) => l && !l.startsWith('#'));
  if (dataLines.length !== n) return fail(`FD3_HASH_COUNT_MISMATCH_${dataLines.length}_vs_${n}`);
  const records = dataLines.map((l) => FRAMEHASH_LINE_RE.exec(l));
  if (records.some((r) => r === null)) return fail('FD3_HASH_FORMAT_INVALID');
  const fhPts = new Set();
  for (let i = 0; i < records.length; i++) {
    const r = records[i];
    if (Number(r[1]) !== 0) return fail(`FRAMEHASH_STREAM_MISMATCH_${i}`);
    // showinfo PTS is in the source timebase; framehash PTS is in the output timebase.
    // Convert exactly; a non-integral conversion is an unverifiable binding, not a rounding exercise.
    const expectedFhPts = ratMul(ratInt(sel[i].pts), ratDiv(videoTb, fhTb));
    if (!expectedFhPts || expectedFhPts.den !== BIG_ONE || BigInt(r[3]) !== expectedFhPts.num) return fail(`FRAMEHASH_PTS_MISMATCH_${i}`);
    if (fhPts.has(expectedFhPts.num.toString())) return fail(`FRAMEHASH_PTS_DUPLICATE_${i}`);
    fhPts.add(expectedFhPts.num.toString());
    if (Number(r[5]) !== frameBytes) return fail(`FRAMEHASH_SIZE_MISMATCH_${i}`);
    // Identical digests at distinct PTS are valid (e.g. a uniform/black frame). Duplicate
    // *records* are rejected by the exact PTS checks above and by the SHA binding below.
    records[i] = { digest: r[6].toLowerCase() };
  }

  const raw = Buffer.isBuffer(rawFrames) ? rawFrames : (rawFrames == null ? Buffer.alloc(0) : Buffer.from(rawFrames));
  const expectedBytes = n * frameBytes;
  if (raw.length !== expectedBytes) return fail(`RAW_OUTPUT_LENGTH_MISMATCH_${raw.length}_vs_${expectedBytes}`);

  let worst = 0; let worstTime = sel[0].time;
  for (let i = 0; i < n; i++) {
    const buf = raw.subarray(i * frameBytes, (i + 1) * frameBytes);
    const digest = crypto.createHash('sha256').update(buf).digest('hex');
    if (digest !== records[i].digest) return fail(`SHA256_BINDING_MISMATCH_${i}`);
    const ratio = singleColourRatio(buf, Number(width), Number(height), Number(shift));
    if (ratio > worst) { worst = ratio; worstTime = sel[i].time; }
  }
  return {
    ok: true, scanFrameCount: scan.length, expectedFrameCount: expectedFrames, selectedPts: sel.map((f) => f.pts.toString()),
    labels: labels.map(String), frameBytes, framehashCount: n,
    worstRatio: worst, worstTimeSeconds: worstTime
  };
}

/**
 * Analyses one media file. Never throws. `context` is caller-supplied, recorded verbatim
 * (e.g. { kenBurnsMotion: true }) so a report can state whether stillness was expected.
 */
/**
 * Thresholds for one analysis. A file that went through the cinematic finish pass is normalised to
 * FINISH_AUDIO_TARGETS (-14 LUFS / -2 dBTP), so it is judged against that; an unfinished render is judged
 * against the render-stage LOUDNORM_TARGETS. Only the target values change, never the tolerances.
 */
export function resolveQaThresholds(context = {}) {
  if (context?.finished_audio_target !== true) return QA_THRESHOLDS;
  return Object.freeze({
    ...QA_THRESHOLDS,
    loudness: Object.freeze({ ...QA_THRESHOLDS.loudness, target_lufs: FINISH_AUDIO_TARGETS.I }),
    true_peak: Object.freeze({ ...QA_THRESHOLDS.true_peak, target_dbtp: FINISH_AUDIO_TARGETS.TP })
  });
}

export function analyzeMediaQa(filePath, {
  runner = defaultRunner, ffmpegPath = 'ffmpeg', ffprobePath = 'ffprobe',
  timeoutMs = {}, context = {}, now = () => Date.now()
} = {}) {
  const t0 = now();
  const timeouts = { ...DEFAULT_TIMEOUTS_MS, ...timeoutMs };
  const unavailable = [];
  const findings = [];
  const noteUnavailable = (check, reason) => unavailable.push({ check, reason });

  const report = {
    artifact_type: QA_REPORT_TYPE, mode: QA_MODE, status: QA_STATUS.INCOMPLETE, clean: false,
    file: { name: path.basename(String(filePath ?? '')), size_bytes: null, sha256: null },
    tools: { ffmpeg: { path: ffmpegPath, version: null }, ffprobe: { path: ffprobePath, version: null } },
    context,
    analysis_duration_ms: null,
    probe: { ok: false, failure: null },
    streams: { video: null, audio: null },
    av_duration_discrepancy_seconds: null,
    decode: { ran: false, ok: null, error_line_count: null, error_lines: [], failure: null },
    black: { ran: false, segments: [], black_seconds: null, ratio: null },
    freeze: { ran: false, segments: [], frozen_seconds: null, ratio: null },
    silence: { ran: false, segments: [], silent_seconds: null, ratio: null },
    single_colour: { ran: false, frames_sampled: 0, worst_ratio: null, worst_time_seconds: null, threshold: null, flagged: false },
    bitrate: { ran: false, kbps: null, min_kbps: null, max_kbps: null, flagged: false },
    loudness: { ran: false, integrated_lufs: null, loudness_range_lu: null, true_peak_dbfs: null, target_lufs: resolveQaThresholds(context).loudness.target_lufs, deviation_lu: null },
    thresholds: resolveQaThresholds(context),
    methods: {},
    findings, unavailable
  };
  const finish = () => {
    report.analysis_duration_ms = now() - t0;
    const complete = report.status === QA_STATUS.COMPLETE;
    report.clean = complete && findings.length === 0 && unavailable.length === 0;
    return report;
  };

  try {
    // --- file identity ---
    let st;
    try { st = fs.statSync(filePath); } catch { st = null; }
    if (!st || !st.isFile()) { noteUnavailable('file', 'FILE_MISSING'); return finish(); }
    if (st.size <= 0) { noteUnavailable('file', 'FILE_EMPTY'); return finish(); }
    report.file.size_bytes = st.size;
    report.file.sha256 = sha256OfFile(filePath);

    // --- tool availability ---
    const fv = readVersion(runner, ffmpegPath, timeouts.version);
    const pv = readVersion(runner, ffprobePath, timeouts.version);
    report.tools.ffmpeg.version = fv.version; report.tools.ffprobe.version = pv.version;
    if (fv.failure) noteUnavailable('ffmpeg', fv.failure);
    if (pv.failure) noteUnavailable('ffprobe', pv.failure);
    if (fv.failure || pv.failure) return finish();

    // --- probe ---
    const probeArgs = ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath];
    report.methods.probe = `${path.basename(ffprobePath)} ${probeArgs.slice(0, -1).join(' ')} <file>`;
    const pr = runner(ffprobePath, probeArgs, { timeoutMs: timeouts.probe });
    const pf = runFailure(pr);
    if (pf) { report.probe.failure = pf; noteUnavailable('probe', pf); return finish(); }
    let probe;
    try { probe = JSON.parse(pr.stdout); } catch { report.probe.failure = 'PROBE_OUTPUT_MALFORMED'; noteUnavailable('probe', 'PROBE_OUTPUT_MALFORMED'); return finish(); }
    if (!probe || typeof probe !== 'object' || !Array.isArray(probe.streams)) { report.probe.failure = 'PROBE_OUTPUT_MALFORMED'; noteUnavailable('probe', 'PROBE_OUTPUT_MALFORMED'); return finish(); }
    report.probe.ok = true;

    const vs = probe.streams.find((s) => s.codec_type === 'video');
    const as = probe.streams.find((s) => s.codec_type === 'audio');
    const vd = vs ? streamDuration(vs, probe.format?.duration) : { seconds: null, source: null };
    const ad = as ? streamDuration(as, probe.format?.duration) : { seconds: null, source: null };
    if (vs) report.streams.video = { codec: vs.codec_name ?? null, width: vs.width ?? null, height: vs.height ?? null, duration_seconds: round(vd.seconds), duration_source: vd.source, avg_frame_rate: vs.avg_frame_rate ?? null };
    if (as) report.streams.audio = { codec: as.codec_name ?? null, sample_rate: num(as.sample_rate), channels: as.channels ?? null, duration_seconds: round(ad.seconds), duration_source: ad.source };
    if (!vs) noteUnavailable('video_checks', 'NO_VIDEO_STREAM');
    if (!as) noteUnavailable('audio_checks', 'NO_AUDIO_STREAM');

    // --- A/V duration discrepancy (container-reported stream durations) ---
    if (vs && as) {
      if (vd.source === 'stream' && ad.source === 'stream') {
        report.av_duration_discrepancy_seconds = round(Math.abs(vd.seconds - ad.seconds));
      } else {
        noteUnavailable('av_duration_discrepancy', 'STREAM_DURATIONS_NOT_BOTH_REPORTED');
      }
    }

    // --- pass 1: full-file decode (any decoder complaint is evidence) ---
    const decodeArgs = ['-v', 'error', '-nostdin', '-i', filePath, '-f', 'null', '-'];
    report.methods.decode = `${path.basename(ffmpegPath)} ${decodeArgs.slice(0, 2).join(' ')} -nostdin -i <file> -f null -`;
    const dr = runner(ffmpegPath, decodeArgs, { timeoutMs: timeouts.analysis });
    const df = runFailure(dr);
    report.decode.ran = true;
    const errLines = String(dr.stderr ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
    report.decode.error_line_count = errLines.length;
    report.decode.error_lines = errLines.slice(0, MAX_ERROR_LINES_RECORDED);
    if (df && !(df.startsWith('EXIT_') && errLines.length > 0)) {
      // The decode pass itself did not run to a verdict (spawn error / timeout / killed / non-zero with no diagnostics).
      report.decode.ok = null; report.decode.failure = df;
      noteUnavailable('decode', df);
    } else {
      report.decode.ok = errLines.length === 0 && df === null;
      if (df) report.decode.failure = df;
    }

    // --- pass 2: black / freeze / loudness / silence (one decode of the file) ---
    const th = resolveQaThresholds(context);
    const vf = vs ? `blackdetect=d=${th.black.min_segment_seconds}:pic_th=${th.black.pic_th}:pix_th=${th.black.pix_th},freezedetect=n=${th.freeze.noise_db}dB:d=${th.freeze.min_segment_seconds}` : null;
    const af = as ? `ebur128=peak=true:framelog=quiet,silencedetect=n=${th.silence.noise_floor_db}dB:d=${th.silence.min_segment_seconds}` : null;
    if (vf || af) {
      const aArgs = ['-hide_banner', '-nostats', '-nostdin', '-i', filePath, ...(vf ? ['-vf', vf] : ['-vn']), ...(af ? ['-af', af] : ['-an']), '-f', 'null', '-'];
      report.methods.analysis = { video_filter: vf, audio_filter: af, note: 'single pass; log-level info; events never closed by FFmpeg are closed against stream duration and flagged unterminated' };
      const ar = runner(ffmpegPath, aArgs, { timeoutMs: timeouts.analysis });
      const af_ = runFailure(ar);
      if (af_) {
        for (const c of [vf && 'black', vf && 'freeze', af && 'loudness', af && 'silence'].filter(Boolean)) noteUnavailable(c, `ANALYSIS_${af_}`);
      } else {
        const parsed = parseAnalysisOutput(ar.stderr, { videoDuration: vd.seconds, audioDuration: ad.seconds });
        if (vf) {
          report.black.ran = true; report.black.segments = parsed.black;
          const bk = eventSecondsWithinVideo(sumDurations(parsed.black), vd.seconds);
          report.black.black_seconds = round(bk);
          report.black.ratio = vd.seconds ? round(bk / vd.seconds, 4) : null;
          report.freeze.ran = true; report.freeze.segments = parsed.freeze;
          const fz = eventSecondsWithinVideo(sumDurations(parsed.freeze), vd.seconds);
          report.freeze.frozen_seconds = round(fz);
          report.freeze.ratio = vd.seconds ? round(fz / vd.seconds, 4) : null;
          if (parsed.freeze.some((s) => s.unterminated && s.duration === null)) noteUnavailable('freeze_unterminated_extent', 'VIDEO_DURATION_UNKNOWN');
        }
        if (af) {
          if (!parsed.summaryFound || parsed.loudness === null) {
            noteUnavailable('loudness', 'EBUR128_SUMMARY_MISSING_OR_UNPARSEABLE');
          } else {
            report.loudness.ran = true; report.loudness.integrated_lufs = Number.isFinite(parsed.loudness) ? round(parsed.loudness, 1) : -Infinity;
            report.loudness.loudness_range_lu = parsed.loudnessRange === null ? null : (Number.isFinite(parsed.loudnessRange) ? round(parsed.loudnessRange, 1) : -Infinity);
            report.loudness.true_peak_dbfs = parsed.truePeak === null ? null : (Number.isFinite(parsed.truePeak) ? round(parsed.truePeak, 1) : -Infinity);
            report.loudness.deviation_lu = Number.isFinite(parsed.loudness) ? round(parsed.loudness - th.loudness.target_lufs, 1) : null;
            if (parsed.truePeak === null) noteUnavailable('true_peak', 'EBUR128_TRUE_PEAK_MISSING');
          }
          report.silence.ran = true; report.silence.segments = parsed.silence;
          const sl = silentSecondsWithinAudio(sumDurations(parsed.silence), ad.seconds);
          report.silence.silent_seconds = round(sl);
          report.silence.ratio = ad.seconds ? round(sl / ad.seconds, 4) : null;
          if (parsed.silence.some((s) => s.unterminated && s.duration === null)) noteUnavailable('silence_unterminated_extent', 'AUDIO_DURATION_UNKNOWN');
        }
      }
    }

    // --- single-colour frame detection (ported from JEMA check_single_colour; diagnostic only) ---
    const scTh = th.single_colour;
    const w = scTh.frame_width;
    const h = scTh.frame_height;
    const n = scTh.sample_frames;
    report.single_colour.threshold = scTh.threshold;

    if (!vs) {
      noteUnavailable('single_colour', 'NO_VIDEO_STREAM');
    } else {
      // Exact duration and timebase. No Number/Math.round is used in authoritative values.
      const tbExact = parseRational(vs.time_base);

      if (!tbExact || tbExact.num <= 0n) {
        noteUnavailable('single_colour', 'TIMEBASE_UNKNOWN');
      } else {
        // Retrieve duration_ts as text. JSON.parse may lose precision for
        // integer values larger than Number.MAX_SAFE_INTEGER.
        const durationArgs = [
          '-v', 'error',
          '-select_streams', 'v:0',
          '-show_entries', 'stream=duration_ts',
          '-of', 'default=noprint_wrappers=1:nokey=1',
          filePath
        ];
        report.methods.duration_ts_probe =
          `${path.basename(ffprobePath)} ${durationArgs.slice(0, -1).join(' ')} <file>`;

        const durationResult = runner(ffprobePath, durationArgs, {
          timeoutMs: timeouts.probe
        });
        const durationProbeFailure = runFailure(durationResult);

        let totalTicks = null;
        let durationTsValid = false;

        if (durationProbeFailure) {
          noteUnavailable('single_colour', 'DURATION_TS_PROBE_FAILED');
        } else {
          const durationText = String(durationResult.stdout ?? '').trim();

          if (durationText === '' || durationText === 'N/A') {
            noteUnavailable('single_colour', 'DURATION_UNKNOWN');
          } else {
            const tsValidation = validateDurationTsValue(durationText);

            if (!tsValidation.valid) {
              noteUnavailable('single_colour', 'INVALID_DURATION_TS');
            } else {
              durationTsValid = true;
              totalTicks = ratInt(tsValidation.bigInt);
            }
          }
        }

        // Do not decode the whole stream unless authoritative duration
        // metadata has been obtained and validated.
        if (totalTicks !== null) {
          const frameCount = countDecodedFrames(
            runner, ffprobePath, filePath, timeouts.analysis
          );

          if (frameCount.failure) {
            noteUnavailable('single_colour', frameCount.failure);
          } else {
            const exactDurationSeconds = ratMul(totalTicks, tbExact);
            const Sseconds = ratDiv(exactDurationSeconds, ratInt(n));
            const Hseconds = Sseconds
              ? ratDiv(Sseconds, ratInt(2))
              : null;
            const EPS_Q = ratDiv(ratInt(1), ratInt(EPS_Q_DEN));
            const EPS_Tseconds = Sseconds
              ? ratMul(EPS_Q, Sseconds)
              : null;

            const sStr = Sseconds ? expressionConstant(Sseconds) : null;
            const hStr = Hseconds ? expressionConstant(Hseconds) : null;
            const epsTStr = EPS_Tseconds
              ? expressionConstant(EPS_Tseconds)
              : null;

            if (!sStr || !hStr || !epsTStr) {
              noteUnavailable('single_colour', 'NON_TERMINATING_DECIMAL');
            } else {
              // Greedy midpoint selection: select the first frame at/after H, then the first frame in
              // each subsequent window. The final `)` closes gt(...); EPS_Q is exactly 1/1e9.
              const bin = `isnan(prev_selected_t)*gte(t+${epsTStr},${hStr})+gt(floor((t+${hStr})/${sStr}+1/${EPS_Q_DEN}),floor((prev_selected_t+${hStr})/${sStr}+1/${EPS_Q_DEN}))`;
              const vf = `setpts=PTS-STARTPTS,showinfo=checksum=0,select='${bin}',scale=${w}:${h},format=rgb24,showinfo=checksum=1`;
              report.methods.single_colour = {
                video_filter: vf,
                select_expression: bin,
                framehash: 'SHA256',
                duration_source: durationTsValid ? 'duration_ts' : null,
                time_base: vs.time_base ?? null,
                total_duration_ticks: `${totalTicks.num}/${totalTicks.den}`,
                binding: 'sha256-over-exact-raw-frames-vs-fd3-records',
                completion: 'measured-decoded-frame-count-plus-progress-end-plus-strict-showinfo-plus-uniform-CFR-endpoint',
                frame_count_source: 'ffprobe -count_frames (measured decoded frames, not container nb_frames)',
                terminal_evidence: 'ffmpeg -progress pipe:4 progress=end'
              };
              // One pass, no -frames:v: the whole decoded timeline reaches the upstream showinfo before select.
              // fd3 carries SHA-256 framehash records; fd4 carries the documented terminal progress marker;
              // fd1 carries the exact raw RGB24 frames they must bind to.
              const args = ['-hide_banner', '-nostats', '-nostdin', '-progress', 'pipe:4', '-i', filePath,
                '-map', '0:v:0', '-an',
                '-vf', vf,
                '-c:v', 'rawvideo', '-pix_fmt', 'rgb24',
                // Without passthrough the encoder duplicates selected frames to a CFR grid, breaking 1:1
                // showinfo PTS -> raw frame -> framehash record correspondence.
                '-fps_mode', 'passthrough',
                '-f', 'tee',
                '[f=rawvideo]pipe:1|[f=framehash:hash=sha256]pipe:3'];
              const r = runner(ffmpegPath, args, { timeoutMs: timeouts.analysis, encoding: null });
              const f = runFailure(r);
              if (f) {
                noteUnavailable('single_colour', f);
              } else {
                const verified = verifySingleColourEvidence({
                  stderr: r.stderr,
                  framehash: r.output4, // defaultRunner exposes fd3 as output4; never r.output[3].
                  rawFrames: r.stdout,
                  progress: r.output5, // defaultRunner exposes fd4 progress as output5.
                  totalTicks,
                  timeBase: tbExact,
                  sampleFrames: n,
                  width: w,
                  height: h,
                  shift: scTh.quantise_shift,
                  expectedFrameCount: frameCount.count
                });
                if (!verified.ok) {
                  noteUnavailable('single_colour', verified.reason);
                } else {
                  report.single_colour.ran = true;
                  report.single_colour.frames_sampled = verified.framehashCount;
                  report.single_colour.worst_ratio = round(verified.worstRatio, 4);
                  report.single_colour.worst_time_seconds = round(verified.worstTimeSeconds, 3);
                  report.single_colour.flagged = verified.worstRatio > scTh.threshold;
                  report.single_colour.binding_verified = true;
                  report.single_colour.scan_frame_count = verified.scanFrameCount;
                  report.single_colour.expected_frame_count = verified.expectedFrameCount;
                  report.single_colour.selected_pts = verified.selectedPts;
                  report.single_colour.window_labels = verified.labels;
                  report.single_colour.frame_bytes = verified.frameBytes;
                }
              }
            }
          }
        }
      }
    }

    // --- bitrate plausibility (ported from JEMA check_filesize; diagnostic only) ---
    const bpTh = th.bitrate;
    report.bitrate.min_kbps = bpTh.min_kbps;
    report.bitrate.max_kbps = bpTh.max_kbps;
    if (vs && vd.seconds && vd.seconds > 0) {
      const res = checkBitratePlausibility(st.size, vd.seconds, { minKbps: bpTh.min_kbps, maxKbps: bpTh.max_kbps });
      report.bitrate.ran = true;
      report.bitrate.kbps = round(res.kbps, 1);
      report.bitrate.flagged = res.flagged;
      if (res.reason && res.reason !== null && res.kbps === null) noteUnavailable('bitrate', res.reason.toUpperCase());
    } else if (vs) {
      noteUnavailable('bitrate', 'DURATION_UNKNOWN');
    } else {
      noteUnavailable('bitrate', 'NO_VIDEO_STREAM');
    }

    // --- findings (classification only; nothing is enforced) ---
    const add = (check, severity, detail) => findings.push({ check, severity, enforced: false, ...detail });
    if (report.single_colour.ran && report.single_colour.flagged) add('single_colour_frame', QA_SEVERITY.WARN, { worst_ratio: report.single_colour.worst_ratio, threshold: scTh.threshold, time_seconds: report.single_colour.worst_time_seconds });
    if (report.bitrate.ran && report.bitrate.flagged) add('bitrate_implausible', QA_SEVERITY.WARN, { kbps: report.bitrate.kbps, min_kbps: bpTh.min_kbps, max_kbps: bpTh.max_kbps });
    if (report.decode.ran && report.decode.ok === false) add('decode_errors', QA_SEVERITY.WARN, { error_line_count: report.decode.error_line_count, failure: report.decode.failure });
    if (report.av_duration_discrepancy_seconds !== null) {
      const d = report.av_duration_discrepancy_seconds;
      if (d > th.av_duration_mismatch.fail_candidate_seconds) add('av_duration_mismatch', QA_SEVERITY.WARN, { seconds: d });
      else if (d > th.av_duration_mismatch.warn_seconds) add('av_duration_mismatch', QA_SEVERITY.WARN, { seconds: d });
    }
    if (report.black.ran) {
      const longest = maxDuration(report.black.segments);
      if (report.black.ratio !== null && report.black.ratio >= th.black.fail_candidate_ratio_min) add('black_video', QA_SEVERITY.WARN, { ratio: report.black.ratio, black_seconds: report.black.black_seconds });
      else if (longest >= th.black.warn_min_segment_seconds) add('black_segment', QA_SEVERITY.WARN, { longest_segment_seconds: round(longest), black_seconds: report.black.black_seconds });
    }
    if (report.freeze.ran) {
      const longest = maxDuration(report.freeze.segments);
      const unterminated = report.freeze.segments.some((x) => x.unterminated);
      const expected = context.kenBurnsMotion === false ? { motion_disabled_stillness_expected: true } : {};
      if (report.freeze.ratio !== null && report.freeze.ratio >= 0.9) add('frozen_video', QA_SEVERITY.WARN, { ratio: report.freeze.ratio, frozen_seconds: report.freeze.frozen_seconds, unterminated, ...expected });
      else if (longest >= th.freeze.warn_min_segment_seconds) add('frozen_segment', QA_SEVERITY.WARN, { longest_segment_seconds: round(longest), frozen_seconds: report.freeze.frozen_seconds, unterminated, ...expected });
    }
    if (report.loudness.ran) {
      const i = report.loudness.integrated_lufs;
      if (i < th.silence.integrated_loudness_fail_candidate_below_lufs || (report.silence.ratio !== null && report.silence.ratio >= th.silence.silent_ratio_fail_candidate_min)) {
        add('effectively_silent_audio', QA_SEVERITY.WARN, { integrated_lufs: i, silent_ratio: report.silence.ratio });
      } else {
        const dev = Math.abs(report.loudness.deviation_lu);
        if (dev > th.loudness.fail_candidate_abs_deviation_lu) add('loudness_deviation', QA_SEVERITY.WARN, { integrated_lufs: i, deviation_lu: report.loudness.deviation_lu });
        else if (dev > th.loudness.warn_abs_deviation_lu) add('loudness_deviation', QA_SEVERITY.WARN, { integrated_lufs: i, deviation_lu: report.loudness.deviation_lu });
      }
      const tp = report.loudness.true_peak_dbfs;
      if (tp !== null && tp > th.true_peak.warn_above_dbtp) add('true_peak_overshoot', QA_SEVERITY.WARN, { true_peak_dbfs: tp, target_dbtp: th.true_peak.target_dbtp });
      if (context.music_attached !== true && report.loudness.loudness_range_lu !== null && report.loudness.loudness_range_lu < 3) {
        add('low_loudness_range_without_music', QA_SEVERITY.WARN, { loudness_range_lu: report.loudness.loudness_range_lu, threshold_lu: 3 });
      }
    } else if (report.silence.ran && report.silence.ratio !== null && report.silence.ratio >= th.silence.silent_ratio_fail_candidate_min) {
      add('effectively_silent_audio', QA_SEVERITY.WARN, { integrated_lufs: null, silent_ratio: report.silence.ratio });
    }

    // --- file must not have changed under the analysis ---
    let after;
    try { after = sha256OfFile(filePath); } catch { after = null; }
    if (after !== report.file.sha256) { noteUnavailable('file_stability', 'FILE_CHANGED_DURING_ANALYSIS'); report.status = QA_STATUS.INCOMPLETE; return finish(); }

    report.status = unavailable.length === 0 ? QA_STATUS.COMPLETE : QA_STATUS.INCOMPLETE;
    return finish();
  } catch (err) {
    // An unexpected exception during measurement is still an unmeasurable analysis, not a verified
    // result and not a hard failure verdict. Preserve WARN-only findings accumulated so far.
    noteUnavailable('analysis', `UNEXPECTED_${String(err?.message ?? err).split('\n')[0].slice(0, 200)}`);
    report.status = QA_STATUS.INCOMPLETE;
    return finish();
  }
}

// ---------------------------------------------------------------------------
// Persistence / binding (file artifact + decision_log reference; no migration)
// ---------------------------------------------------------------------------

/** MEDIA_QA=off disables the diagnostic step entirely. Default: on. Never alters render, validation or promotion. */
export function resolveMediaQaEnabled(env = process.env) {
  const v = (env.MEDIA_QA ?? 'on').trim().toLowerCase();
  if (v === '' || v === 'on' || v === '1' || v === 'true') return true;
  if (v === 'off' || v === '0' || v === 'false' || v === 'none') return false;
  return true; // an unrecognised value never silently disables evidence collection
}

/**
 * Writes the report beside the artifact, bound to it by the SHA-256 of the exact
 * bytes the report describes. Refuses (returns null) if the file now at
 * `artifactPath` is not the file that was analysed.
 */
export function writeQaReportArtifact({ dir, filename, report, artifactPath }) {
  const actual = sha256OfFile(artifactPath);
  if (!report?.file?.sha256 || actual !== report.file.sha256) {
    return { written: false, reason: 'ARTIFACT_CHECKSUM_MISMATCH', expected: report?.file?.sha256 ?? null, actual };
  }
  const bound = { ...report, file: { ...report.file, name: path.basename(artifactPath) } };
  const finalPath = path.join(dir, filename);
  const tmpPath = path.join(dir, `.${filename}.tmp-${process.pid}-${Date.now()}`);
  try {
    fs.writeFileSync(tmpPath, canonicalStringify(bound), 'utf8');
    fs.renameSync(tmpPath, finalPath);
  } finally { fs.rmSync(tmpPath, { force: true }); }
  return { written: true, path: finalPath, checksum: sha256OfFile(finalPath), artifactChecksum: actual };
}

/** Re-derives the binding from disk. A report attached to a different file (or edited) is detected. */
export function verifyQaReportBinding({ reportPath, artifactPath, expectedReportChecksum = null }) {
  let reportChecksum; let parsed;
  try { reportChecksum = sha256OfFile(reportPath); parsed = JSON.parse(fs.readFileSync(reportPath, 'utf8')); } catch { return { bound: false, reason: 'REPORT_UNREADABLE' }; }
  if (parsed?.artifact_type !== QA_REPORT_TYPE) return { bound: false, reason: 'NOT_A_QA_REPORT' };
  if (expectedReportChecksum && reportChecksum !== expectedReportChecksum) return { bound: false, reason: 'REPORT_CHECKSUM_MISMATCH' };
  let artifactChecksum;
  try { artifactChecksum = sha256OfFile(artifactPath); } catch { return { bound: false, reason: 'ARTIFACT_UNREADABLE' }; }
  if (parsed.file?.sha256 !== artifactChecksum) return { bound: false, reason: 'ARTIFACT_CHECKSUM_MISMATCH' };
  return { bound: true, reportChecksum, artifactChecksum };
}
