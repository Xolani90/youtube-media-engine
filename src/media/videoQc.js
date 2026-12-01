// Post-render video QC. Adapter over vendored vidlint (third_party/vidlint, MIT)
// plus a full-decode integrity pass. Read-only: never mutates the file, DB or config.
// Fails closed: any unreadable file / analysis crash / unknown profile => verdict ERROR, passed=false.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { lint } from '../../third_party/vidlint/src/index.mjs';

export const VIDEO_QC_SCHEMA = 'yme.video_qc/v1';

export const VIDEO_QC_PROFILES = Object.freeze({
  long_form: { orientation: 'landscape', maxDurationSeconds: null, minDurationSeconds: 1 },
  short_form: { orientation: 'portrait', maxDurationSeconds: 180, minDurationSeconds: 1 }
});

// vidlint's default freezeMotion (0.0015 mean abs luma diff/frame) is tuned for motion graphics.
// A slow Ken Burns zoom on a still scores far below it, so it read as a stalled render.
// A genuinely held frame scores ~0 after encoding, so a much lower floor still catches real stalls.
export const SLIDESHOW_FREEZE_MOTION = 0.00005;

// vidlint reports these as warnings; for a publishable render they are blocking.
const ESCALATE_TO_ERROR = new Set(['no-audio-track', 'silent-audio-track']);

function decodeCheck(file, { timeoutMs = 10 * 60 * 1000 } = {}) {
  return new Promise((resolve) => {
    const bin = process.env.VIDLINT_FFMPEG || process.env.FFMPEG_PATH || 'ffmpeg';
    let child;
    try {
      child = spawn(bin, ['-v', 'error', '-xerror', '-i', file, '-f', 'null', '-'], { stdio: ['ignore', 'ignore', 'pipe'] });
    } catch (err) {
      return resolve({ ok: false, errors: [`spawn_failed: ${err.message}`] });
    }
    let stderr = '';
    const timer = setTimeout(() => { child.kill('SIGKILL'); resolve({ ok: false, errors: ['decode_timeout'] }); }, timeoutMs);
    child.stderr.on('data', (d) => { if (stderr.length < 8000) stderr += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); resolve({ ok: false, errors: [`spawn_failed: ${e.message}`] }); });
    child.on('close', (code) => {
      clearTimeout(timer);
      const lines = stderr.split('\n').map((s) => s.trim()).filter(Boolean).slice(0, 10);
      resolve({ ok: code === 0 && lines.length === 0, exitCode: code, errors: lines });
    });
  });
}

function mkDefect(id, severity, message, evidence = {}) {
  return { id, severity, title: id, message, from: null, to: null, evidence, hint: null };
}

function errorResult(file, profile, reason, detail) {
  return {
    schema: VIDEO_QC_SCHEMA, verdict: 'ERROR', passed: false, profile, file,
    blocking: [reason], warnings: [], defects: [], media: null, metrics: null, decode: null,
    error: String(detail ?? reason)
  };
}

export async function runVideoQc(file, { profile = 'long_form', skipDecode = false, lintOptions = {} } = {}) {
  const spec = VIDEO_QC_PROFILES[profile];
  if (!spec) return errorResult(file, profile, 'unknown_profile', `unknown profile ${profile}`);
  if (typeof file !== 'string' || !fs.existsSync(file)) return errorResult(file, profile, 'file_missing', `not found: ${file}`);
  if (fs.statSync(file).size === 0) return errorResult(file, profile, 'file_empty', 'zero-byte file');

  let report;
  try {
    report = await lint(file, { spatialFps: 0, freezeMotion: SLIDESHOW_FREEZE_MOTION, ...lintOptions });
  } catch (err) {
    return errorResult(file, profile, 'analysis_failed', err?.message ?? err);
  }

  const defects = report.defects.map((d) => ({
    ...d, severity: ESCALATE_TO_ERROR.has(d.id) ? 'error' : d.severity
  }));

  // Defence in depth: a required audio analysis that did not complete is
  // blocking even if a future/older vidlint report carries only the error
  // metric and forgets the matching defect.
  const audioError = report.metrics?.audio?.error;
  if (audioError && !defects.some((d) => d.id === 'audio-analysis-failed')) {
    defects.push(mkDefect('audio-analysis-failed', 'error', `required audio analysis failed: ${audioError}`, { error: String(audioError) }));
  }

  const v = report.media?.video;
  const dur = report.media?.durationSeconds;
  if (v?.width && v?.height) {
    const w = v.displayWidth > 0 ? v.displayWidth : v.width;
    const h = v.displayHeight > 0 ? v.displayHeight : v.height;
    const landscape = w >= h;
    if ((spec.orientation === 'landscape') !== landscape) {
      defects.push(mkDefect('wrong-orientation', 'error', `${profile} requires ${spec.orientation}; got ${w}x${h}`, { width: w, height: h }));
    }
  }
  if (spec.maxDurationSeconds && dur > spec.maxDurationSeconds) {
    defects.push(mkDefect('duration-exceeds-profile', 'error', `${dur.toFixed(1)}s exceeds ${spec.maxDurationSeconds}s for ${profile}`, { durationSeconds: dur }));
  }
  if (dur != null && dur < spec.minDurationSeconds) {
    defects.push(mkDefect('duration-too-short', 'error', `${dur}s below minimum`, { durationSeconds: dur }));
  }

  let decode = null;
  if (!skipDecode) {
    decode = await decodeCheck(file);
    if (!decode.ok) defects.push(mkDefect('decode-errors', 'error', 'full decode reported errors (truncated or corrupt file)', { errors: decode.errors }));
  }

  const blocking = defects.filter((d) => d.severity === 'error').map((d) => d.id);
  const warnings = defects.filter((d) => d.severity === 'warn').map((d) => d.id);
  const verdict = blocking.length ? 'FAIL' : warnings.length ? 'WARN' : 'PASS';
  return {
    schema: VIDEO_QC_SCHEMA, verdict, passed: blocking.length === 0, profile, file,
    blocking, warnings, defects, media: report.media, metrics: report.metrics, decode
  };
}
