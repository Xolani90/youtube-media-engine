// Blocking post-render video QC gate for the (synchronous) media pipeline.
//
// src/media/videoQc.js is async (vidlint), but runMediaProduction/runShortFormProduction are
// synchronous and every caller treats them so. Rather than ripple async through the pipeline,
// the gate runs the existing read-only CLI (scripts/video-qc.mjs) in a child process with
// spawnSync, the same shape as the repo's other child-process steps (qaWorker, ASR).
//
// Contract:
//   - passed === true ONLY if the child exited 0 AND wrote a parseable report whose own
//     `passed` is true and whose verdict is PASS or WARN. Anything else is not a pass.
//   - never throws; every failure mode (spawn error, timeout, crash, missing/garbled report)
//     becomes verdict ERROR with passed=false (fail closed).
//   - WARN is non-blocking: warnings are evidence only.
import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { canonicalStringify } from '../production/manifest.js';
import { VIDEO_QC_SCHEMA } from './videoQc.js';

export const VIDEO_QC_MODE = Object.freeze({ ENFORCE: 'enforce', OFF: 'off' });
export const VIDEO_QC_REPORT_TYPE = 'media_video_qc_report_v1';
export const VIDEO_QC_PROFILE_FOR_STAGE = Object.freeze({ long_form: 'long_form', short_form: 'short_form' });

const CLI_PATH = fileURLToPath(new URL('../../scripts/video-qc.mjs', import.meta.url));
const DEFAULT_TIMEOUT_MS = 15 * 60 * 1000;

/** VIDEO_QC=enforce (default) | off. An unrecognised value never silently disables the gate. */
export function resolveVideoQcMode(env = process.env) {
  const v = (env.VIDEO_QC ?? VIDEO_QC_MODE.ENFORCE).trim().toLowerCase();
  if (v === 'off' || v === '0' || v === 'false' || v === 'none') return VIDEO_QC_MODE.OFF;
  return VIDEO_QC_MODE.ENFORCE;
}

function sha256OfFile(p) {
  return crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');
}

/**
 * True only when the file at `file` still has the exact bytes analysed by QC.
 * Never throws: a missing/unreadable file or an invalid hash is a mismatch.
 */
export function verifyVideoQcAnalysedBytes(file, analysedSha256) {
  if (typeof analysedSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(analysedSha256)) return false;
  try { return sha256OfFile(file) === analysedSha256; } catch { return false; }
}

function errorResult(file, profile, reason, detail) {
  return {
    schema: VIDEO_QC_SCHEMA, verdict: 'ERROR', passed: false, profile, file,
    blocking: [reason], warnings: [], defects: [], media: null, metrics: null, decode: null,
    error: String(detail ?? reason).slice(0, 500)
  };
}

/**
 * Runs the QC CLI against `file`. Returns the vidlint-adapter result object (see videoQc.js),
 * with `passed` re-derived defensively here. Never throws.
 */
export function runVideoQcSync(file, { profile, timeoutMs = DEFAULT_TIMEOUT_MS, cliPath = CLI_PATH, env = process.env } = {}) {
  let tmpDir = null;
  try {
    tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'yme-vqc-'));
    const jsonPath = path.join(tmpDir, 'report.json');
    const child = spawnSync(process.execPath, [cliPath, file, '--profile', profile, '--json', jsonPath], {
      stdio: ['ignore', 'pipe', 'pipe'], timeout: timeoutMs, killSignal: 'SIGKILL', env, encoding: 'utf8', maxBuffer: 8 * 1024 * 1024
    });
    if (child.error) {
      const timedOut = child.error.code === 'ETIMEDOUT';
      return errorResult(file, profile, timedOut ? 'qc_timeout' : 'qc_spawn_failed', child.error.message);
    }
    let report;
    try {
      report = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
    } catch (err) {
      return errorResult(file, profile, 'qc_report_missing', `exit=${child.status} ${String(child.stderr ?? '').split('\n')[0]} ${err.message}`);
    }
    if (report?.schema !== VIDEO_QC_SCHEMA || typeof report.verdict !== 'string' || !Array.isArray(report.blocking)) {
      return errorResult(file, profile, 'qc_report_malformed', 'report failed schema check');
    }
    const passed = child.status === 0
      && report.passed === true
      && (report.verdict === 'PASS' || report.verdict === 'WARN')
      && report.blocking.length === 0;
    return { ...report, passed };
  } catch (err) {
    return errorResult(file, profile, 'qc_gate_crashed', err?.message ?? err);
  } finally {
    if (tmpDir) fs.rmSync(tmpDir, { recursive: true, force: true });
  }
}

/** One-line, bounded summary for decision_log reasons and result.reason. */
export function summarizeVideoQc(result) {
  const blocking = (result.blocking ?? []).join(',') || 'none';
  const warnings = (result.warnings ?? []).join(',') || 'none';
  return `profile_${result.profile}_verdict_${result.verdict}_blocking_${blocking}_warnings_${warnings}`.slice(0, 500);
}

/**
 * Writes the QC report beside the artifact, bound to the SHA-256 of the exact bytes that were
 * analysed. Refuses if the file at `artifactPath` is no longer those bytes. Never throws.
 */
export function writeVideoQcReport({ dir, filename = 'video-qc.json', result, analysedSha256, artifactPath }) {
  try {
    const actual = sha256OfFile(artifactPath);
    if (!analysedSha256 || actual !== analysedSha256) {
      return { written: false, reason: 'ARTIFACT_CHECKSUM_MISMATCH' };
    }
    const bound = {
      artifact_type: VIDEO_QC_REPORT_TYPE,
      enforced: true,
      file: { name: path.basename(artifactPath), sha256: actual },
      result: { ...result, file: path.basename(artifactPath) }
    };
    const finalPath = path.join(dir, filename);
    const tmpPath = path.join(dir, `.${filename}.tmp-${process.pid}-${Date.now()}`);
    try {
      fs.writeFileSync(tmpPath, canonicalStringify(bound), 'utf8');
      fs.renameSync(tmpPath, finalPath);
    } finally {
      fs.rmSync(tmpPath, { force: true });
    }
    return { written: true, path: finalPath, checksum: sha256OfFile(finalPath), artifactChecksum: actual };
  } catch (err) {
    return { written: false, reason: `REPORT_WRITE_FAILED_${String(err?.message ?? err).split('\n')[0].slice(0, 120)}` };
  }
}

/** Failed renders are deleted, so the evidence is kept as an unbound diagnostic beside where the artifact would have been. Never throws. */
export function writeFailedVideoQcReport({ dir, filename = 'video-qc.failed.json', result }) {
  try {
    fs.writeFileSync(path.join(dir, filename), canonicalStringify({ artifact_type: VIDEO_QC_REPORT_TYPE, enforced: true, blocked: true, result }), 'utf8');
    return true;
  } catch { return false; }
}

/**
 * Pipeline entry point. Returns null when the gate is off; otherwise
 * { result, analysedSha256, blocked }. `blocked` is the single decision the pipeline acts on.
 */
export function runVideoQcGate(file, stage, { env = process.env, ...opts } = {}) {
  if (resolveVideoQcMode(env) === VIDEO_QC_MODE.OFF) {
    return { disabled: true, blocked: false, analysedSha256: null, result: null };
  }
  const profile = VIDEO_QC_PROFILE_FOR_STAGE[stage];
  if (!profile) {
    return { result: errorResult(file, stage, 'unknown_stage', `no QC profile for stage ${stage}`), analysedSha256: null, blocked: true };
  }
  let analysedSha256 = null;
  try { analysedSha256 = sha256OfFile(file); } catch { /* the child reports file_missing */ }
  const result = runVideoQcSync(file, { profile, env, ...opts });
  // The bytes must not change during analysis, or the verdict is about a different file.
  let after = null;
  try { after = sha256OfFile(file); } catch { /* treated as changed below */ }
  if (result.passed && (analysedSha256 === null || after !== analysedSha256)) {
    const changed = errorResult(file, profile, 'file_changed_during_qc', 'artifact bytes changed while QC ran');
    return { result: changed, analysedSha256, blocked: true };
  }
  return { result, analysedSha256, blocked: !result.passed };
}
