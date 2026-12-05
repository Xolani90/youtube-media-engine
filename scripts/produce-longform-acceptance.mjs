#!/usr/bin/env node
// Repository-owned long-form acceptance harness.
//
// Produces a disposable, synthetic long-form media artifact through the real
// production + media pipeline (real ffmpeg, real narration, real Video QC) and
// writes reviewable evidence next to it. It never publishes, never calls a
// paid provider, and never touches the production database.
//
// Usage:
//   node scripts/produce-longform-acceptance.mjs [--seconds 600]
//        [--evidence-dir <dir>] [--work-dir <dir>] [--assets 12]
//        [--asset-mode video_clip|still]
//
// Safety: refuses to run when RUN_MODE=LIVE, AUTONOMOUS_ENABLED=true, or when
// config/authorized_external_actions.json is non-empty. It then forces a
// SIMULATION, non-autonomous, QC-enforcing environment for the in-process run.
//
// Evidence retention: before the media pipeline's ordinary cleanup removes the
// chunk directory, the original chunk manifest and a normalised chunk index are
// copied into <evidence-dir>/render/. See preserveChunkEvidence().

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(SCRIPT_DIR, '..');

export const ACCEPTANCE_SCHEMA = 'yme.longform_acceptance/v2';
export const DEFAULT_SECONDS = 600;
export const MIN_SECONDS = 4;
export const MAX_SECONDS = 3600;
export const DEFAULT_ASSET_COUNT = 12;
const LONGFORM_MIN_SECONDS = 480;
const LONGFORM_MAX_SECONDS = 720;
const TRUEPEAK_CEILING_DBFS = -0.1;

export class AcceptanceError extends Error {
  constructor(message, { code = 'ACCEPTANCE_ERROR', exitCode = 2 } = {}) {
    super(message);
    this.name = 'AcceptanceError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

const round3 = (n) => Math.round(n * 1000) / 1000;

function isPathInside(child, parent) {
  const c = path.resolve(child);
  const p = path.resolve(parent);
  const norm = (s) => (process.platform === 'win32' ? s.toLowerCase() : s);
  const cn = norm(c);
  const pn = norm(p);
  return cn === pn || cn.startsWith(`${pn}${path.sep}`);
}

function stamp() {
  return new Date().toISOString().replace(/[:.]/g, '-');
}

function firstLine(text) {
  return String(text ?? '').split(/\r?\n/).find((l) => l.trim())?.trim().slice(0, 200) ?? '';
}

// ---------------------------------------------------------------------------
// CLI
// ---------------------------------------------------------------------------

const VALUE_OPTIONS = new Map([
  ['--seconds', 'seconds'],
  ['--duration', 'seconds'],
  ['--evidence-dir', 'evidenceDir'],
  ['--out', 'evidenceDir'],
  ['--work-dir', 'workDir'],
  ['--work', 'workDir'],
  ['--assets', 'assetCount'],
  ['--asset-count', 'assetCount'],
  ['--asset-mode', 'assetMode']
]);

export function parseArgs(argv = []) {
  const raw = { seconds: undefined, evidenceDir: undefined, workDir: undefined, assetCount: undefined, assetMode: undefined };
  const positional = [];
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token === '--help' || token === '-h') return { help: true };
    if (token.startsWith('--')) {
      const eq = token.indexOf('=');
      const key = eq >= 0 ? token.slice(0, eq) : token;
      const inline = eq >= 0 ? token.slice(eq + 1) : undefined;
      const field = VALUE_OPTIONS.get(key);
      if (!field) throw new AcceptanceError(`unknown option ${key}`, { code: 'UNKNOWN_OPTION' });
      const value = inline !== undefined ? inline : argv[++i];
      if (value === undefined || value === '') throw new AcceptanceError(`${key} requires a value`, { code: 'MISSING_VALUE' });
      raw[field] = value;
      continue;
    }
    positional.push(token);
  }
  if (raw.seconds === undefined && positional.length > 0) raw.seconds = positional.shift();
  if (raw.evidenceDir === undefined && positional.length > 0) raw.evidenceDir = positional.shift();
  if (positional.length > 0) throw new AcceptanceError(`unexpected argument(s): ${positional.join(' ')}`, { code: 'UNEXPECTED_ARGUMENT' });

  const seconds = raw.seconds === undefined ? DEFAULT_SECONDS : Number(raw.seconds);
  if (!Number.isInteger(seconds) || seconds < MIN_SECONDS || seconds > MAX_SECONDS) {
    throw new AcceptanceError(
      `duration must be an integer between ${MIN_SECONDS} and ${MAX_SECONDS} seconds (got ${JSON.stringify(raw.seconds ?? DEFAULT_SECONDS)})`,
      { code: 'INVALID_DURATION' }
    );
  }
  const assetCount = raw.assetCount === undefined ? DEFAULT_ASSET_COUNT : Number(raw.assetCount);
  if (!Number.isInteger(assetCount) || assetCount < 1 || assetCount > 60) {
    throw new AcceptanceError(`--assets must be an integer between 1 and 60 (got ${JSON.stringify(raw.assetCount)})`, { code: 'INVALID_ASSET_COUNT' });
  }
  const assetMode = raw.assetMode ?? process.env.DEMO_ASSET_MODE ?? 'video_clip';
  if (!['video_clip', 'still'].includes(assetMode)) {
    throw new AcceptanceError(`--asset-mode must be video_clip or still (got ${JSON.stringify(assetMode)})`, { code: 'INVALID_ASSET_MODE' });
  }
  return { help: false, seconds, evidenceDir: raw.evidenceDir, workDir: raw.workDir, assetCount, assetMode };
}

export function resolveLayout({ seconds, evidenceDir, workDir }, { repoRoot = REPO_ROOT, tmpRoot = os.tmpdir() } = {}) {
  const resolvedEvidence = path.resolve(evidenceDir ?? path.join(tmpRoot, 'ame-release-evidence-longform', `acceptance-${stamp()}`));
  if (isPathInside(resolvedEvidence, repoRoot)) {
    throw new AcceptanceError(
      `evidence directory must live outside the repository (got ${resolvedEvidence}); generated evidence is never committed`,
      { code: 'EVIDENCE_INSIDE_REPO' }
    );
  }
  fs.mkdirSync(resolvedEvidence, { recursive: true });

  const resolvedWork = workDir
    ? path.resolve(workDir)
    : fs.mkdtempSync(path.join(resolvedEvidence, 'run-'));
  if (isPathInside(resolvedWork, repoRoot)) {
    throw new AcceptanceError(
      `work directory must live outside the repository (got ${resolvedWork}); the production database and media must never be reused`,
      { code: 'WORK_INSIDE_REPO' }
    );
  }
  fs.mkdirSync(resolvedWork, { recursive: true });

  const dbPath = path.join(resolvedWork, 'demo.sqlite');
  const productionDatabase = path.join(repoRoot, 'data', 'media-engine.db');
  if (path.resolve(dbPath).toLowerCase() === path.resolve(productionDatabase).toLowerCase()) {
    throw new AcceptanceError('refusing to use the production database; a disposable SQLite path is required', { code: 'PRODUCTION_DB' });
  }
  return {
    repoRoot,
    seconds,
    evidenceDir: resolvedEvidence,
    workDir: resolvedWork,
    dbPath,
    dirs: {
      production: path.join(resolvedWork, 'production'),
      media: path.join(resolvedWork, 'media'),
      assets: path.join(resolvedWork, 'assets')
    }
  };
}

export function usage() {
  return [
    'Usage: node scripts/produce-longform-acceptance.mjs [options]',
    '',
    'Options:',
    `  --seconds <n>        target narration duration in seconds (default ${DEFAULT_SECONDS}, ${MIN_SECONDS}-${MAX_SECONDS})`,
    '  --evidence-dir <d>   evidence output directory (must be outside the repository)',
    '  --work-dir <d>       reuse a previous work directory to resume interrupted chunks',
    `  --assets <n>         synthetic asset count (default ${DEFAULT_ASSET_COUNT})`,
    '  --asset-mode <m>     video_clip (default) or still',
    '  --help               show this help',
    '',
    'The run is always SIMULATION, non-autonomous, QC-enforcing, and publishes nothing.'
  ].join('\n');
}

// ---------------------------------------------------------------------------
// Safety and prerequisites
// ---------------------------------------------------------------------------

export function assertSafeEnvironment(env = process.env, authorizedActions = []) {
  if (String(env.RUN_MODE ?? '').toUpperCase() === 'LIVE') {
    throw new AcceptanceError('refusing to run while RUN_MODE=LIVE; acceptance is simulation-only', { code: 'LIVE_MODE' });
  }
  if (['true', '1'].includes(String(env.AUTONOMOUS_ENABLED ?? '').toLowerCase())) {
    throw new AcceptanceError('refusing to run while AUTONOMOUS_ENABLED is enabled; acceptance is non-autonomous', { code: 'AUTONOMOUS_ENABLED' });
  }
  if (!Array.isArray(authorizedActions) || authorizedActions.length !== 0) {
    throw new AcceptanceError('refusing to run while config/authorized_external_actions.json is non-empty', { code: 'EXTERNAL_ACTIONS_AUTHORIZED' });
  }
}

/** Forces the safe acceptance environment in-process and reports what changed. */
export function applySafeEnvironment(env = process.env) {
  const forced = [];
  const set = (key, value) => {
    if (env[key] !== value) { env[key] = value; forced.push(key); }
  };
  set('RUN_MODE', 'SIMULATION');
  set('AUTONOMOUS_ENABLED', 'false');
  set('VIDEO_QC', 'enforce');
  set('NARRATION_PROVIDER', 'espeak-ng');
  set('ALLOW_PAID_PROVIDERS', 'false');
  set('MAX_DAILY_SPEND', '0');
  set('MAX_MONTHLY_SPEND', '0');
  set('MAX_COST_PER_CONTENT', '0');
  set('MAX_CUMULATIVE_COST_PER_CONTENT', '0');
  // Acceptance artefacts are validated by the blocking Video QC gate on the
  // assembled programme; the optional cinematic finish is a separate concern.
  // Default it OFF so the run is deterministic and fits the execution window,
  // while still honouring an explicit operator choice.
  if (env.FINISH_PROFILE === undefined) set('FINISH_PROFILE', 'off');
  // Chunked rendering is what makes long-form resumable; default it ON.
  if (env.RENDER_CHUNKED === undefined) set('RENDER_CHUNKED', 'on');
  return { forced };
}

export function defaultRun(command, args, { timeoutMs = 15000 } = {}) {
  const r = spawnSync(command, args, { encoding: 'utf8', timeout: timeoutMs, windowsHide: true });
  return {
    status: r.status,
    stdout: r.stdout ?? '',
    stderr: r.stderr ?? '',
    error: r.error ? { code: r.error.code ?? null, message: String(r.error.message) } : null
  };
}

export function runPreflight({ run = defaultRun, repoRoot = REPO_ROOT, env = process.env } = {}) {
  const checks = [];
  const nodeMajor = Number(String(process.versions.node).split('.')[0]);
  checks.push({ name: 'node', ok: nodeMajor >= 20, detail: process.versions.node, required: true });

  const tools = [
    ['ffmpeg', ['-version']],
    ['ffprobe', ['-version']],
    ['espeak-ng', ['--version']]
  ];
  for (const [name, args] of tools) {
    const r = run(name, args);
    const ok = !r.error && r.status === 0;
    checks.push({ name, ok, detail: ok ? firstLine(r.stdout || r.stderr) : (r.error?.message ?? `exit ${r.status}`), required: true });
  }

  const requiredFiles = [
    'src/production/pipeline.js',
    'src/media/pipeline.js',
    'src/media/videoQc.js',
    'third_party/vidlint/src/index.mjs',
    'package-lock.json'
  ];
  for (const rel of requiredFiles) {
    checks.push({ name: `file:${rel}`, ok: fs.existsSync(path.join(repoRoot, rel)), detail: rel, required: true });
  }

  const authorizedPath = path.join(repoRoot, 'config', 'authorized_external_actions.json');
  let authorized = null;
  try { authorized = JSON.parse(fs.readFileSync(authorizedPath, 'utf8')); } catch { /* reported below */ }
  checks.push({
    name: 'authorized_external_actions',
    ok: Array.isArray(authorized) && authorized.length === 0,
    detail: Array.isArray(authorized) ? `${authorized.length} entries` : 'unreadable',
    required: true
  });

  if (String(env.RUN_MODE ?? '').toUpperCase() === 'LIVE') checks.push({ name: 'run_mode', ok: false, detail: 'LIVE', required: true });
  if (['true', '1'].includes(String(env.AUTONOMOUS_ENABLED ?? '').toLowerCase())) checks.push({ name: 'autonomy', ok: false, detail: 'enabled', required: true });

  const failed = checks.filter((c) => c.required && !c.ok);
  return { ok: failed.length === 0, checks, failed };
}

// ---------------------------------------------------------------------------
// Synthetic input
// ---------------------------------------------------------------------------

export function buildNarrationText(seconds) {
  const paragraph = [
    'This is a synthetic local release-validation recording for the Autonomous Media Engine.',
    'It exercises production planning, narration, rendering, media validation, and the blocking quality gate.',
    'The content contains no real allegations, no real people, and no external publication.',
    'Every stage uses disposable local data so the evidence can be reviewed safely.'
  ].join(' ');
  // espeak-ng at the pipeline default speaks at roughly 0.425 s/word.
  const targetWords = Math.ceil(seconds * 2.35);
  const baseWords = paragraph.split(/\s+/).filter(Boolean).length;
  const repeats = Math.max(1, Math.ceil(targetWords / baseWords));
  return Array.from({ length: repeats }, () => paragraph).join(' ');
}

export function estimateWords(text) {
  return String(text ?? '').split(/\s+/).filter(Boolean).length;
}

// ---------------------------------------------------------------------------
// Evidence helpers
// ---------------------------------------------------------------------------

function sha256FileSync(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  const buffer = Buffer.allocUnsafe(1024 * 1024);
  try {
    let read;
    while ((read = fs.readSync(fd, buffer, 0, buffer.length, null)) > 0) hash.update(buffer.subarray(0, read));
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function writeJson(filePath, value) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(value, null, 2), 'utf8');
}

export function createLogger(logPath) {
  fs.mkdirSync(path.dirname(logPath), { recursive: true });
  fs.writeFileSync(logPath, '', 'utf8');
  const emit = (level, message, extra) => {
    const suffix = extra === undefined ? '' : ` ${JSON.stringify(extra)}`;
    const line = `${new Date().toISOString()} ${level} ${message}${suffix}`;
    fs.appendFileSync(logPath, `${line}\n`, 'utf8');
    // Keep stdout/stderr useful in CI while the file remains the durable record.
    if (level === 'ERROR') console.error(line); else console.log(line);
  };
  return {
    info: (m, e) => emit('INFO', m, e),
    warn: (m, e) => emit('WARN', m, e),
    error: (m, e) => emit('ERROR', m, e),
    logPath
  };
}

export function summarizeProbe(probe) {
  const video = (probe?.streams ?? []).find((s) => s.codec_type === 'video');
  const audio = (probe?.streams ?? []).find((s) => s.codec_type === 'audio');
  return {
    durationSeconds: Number(probe?.format?.duration ?? NaN),
    sizeBytes: Number(probe?.format?.size ?? NaN),
    bitrate: Number(probe?.format?.bit_rate ?? NaN),
    video: video ? {
      codec: video.codec_name ?? null,
      profile: video.profile ?? null,
      width: Number(video.width ?? NaN),
      height: Number(video.height ?? NaN),
      fps: video.r_frame_rate ?? null,
      frames: video.nb_frames ?? null
    } : null,
    audio: audio ? {
      codec: audio.codec_name ?? null,
      profile: audio.profile ?? null,
      sampleRate: Number(audio.sample_rate ?? NaN),
      channels: Number(audio.channels ?? NaN)
    } : null
  };
}

/**
 * Pure acceptance decision. Returns every failed criterion, so the report is
 * actionable rather than a bare boolean.
 */
export function evaluateAcceptance({ targetSeconds, probe, decode, qc, chunked, chunkEvidence }) {
  const failures = [];
  const summary = summarizeProbe(probe);
  const { video, audio, durationSeconds } = summary;

  if (!Number.isFinite(durationSeconds) || durationSeconds <= 0) failures.push('duration_unreadable');
  if (targetSeconds >= LONGFORM_MIN_SECONDS) {
    if (Number.isFinite(durationSeconds) && durationSeconds < LONGFORM_MIN_SECONDS) failures.push(`duration_below_8min:${durationSeconds}`);
    if (Number.isFinite(durationSeconds) && durationSeconds > LONGFORM_MAX_SECONDS) failures.push(`duration_above_12min:${durationSeconds}`);
  }
  if (video?.codec !== 'h264') failures.push(`video_codec:${video?.codec ?? 'missing'}`);
  if (audio?.codec !== 'aac') failures.push(`audio_codec:${audio?.codec ?? 'missing'}`);
  if (!video || !(video.width >= 1280)) failures.push(`width:${video?.width ?? 'missing'}`);
  if (!video || !(video.height >= 720)) failures.push(`height:${video?.height ?? 'missing'}`);
  if (!decode?.ok) failures.push(`decode:${decode?.failure ?? `exit_${decode?.exitCode}`}`);
  if (!qc || !['PASS', 'WARN'].includes(qc.verdict)) failures.push(`qc_verdict:${qc?.verdict ?? 'missing'}`);
  if ((qc?.blocking ?? []).length > 0) failures.push(`qc_blocking:${qc.blocking.join(',')}`);
  const truePeak = qc?.metrics?.audio?.truePeakDbfs;
  if (Number.isFinite(truePeak) && truePeak >= TRUEPEAK_CEILING_DBFS) failures.push(`true_peak_above_ceiling:${truePeak}`);
  if (chunked && !chunkEvidence?.preserved) failures.push(`chunk_evidence_missing:${chunkEvidence?.reason ?? 'unknown'}`);

  return { ok: failures.length === 0, failures, summary };
}

function probeFile(filePath, { run = defaultRun } = {}) {
  const r = run('ffprobe', ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', filePath], { timeoutMs: 120000 });
  if (r.error || r.status !== 0) {
    const detail = r.error?.message || firstLine(r.stderr) || `exit ${r.status}`;
    throw new AcceptanceError(`ffprobe failed: ${detail}`, { code: 'FFPROBE_FAILED', exitCode: 1 });
  }
  return JSON.parse(r.stdout);
}

function decodeFile(filePath, { run = defaultRun } = {}) {
  const r = run('ffmpeg', ['-v', 'error', '-nostdin', '-i', filePath, '-f', 'null', '-'], { timeoutMs: 30 * 60 * 1000 });
  const errorLines = String(r.stderr ?? '').split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  return { ok: r.status === 0 && errorLines.length === 0, exitCode: r.status, failure: r.error?.message ?? null, errorLines: errorLines.slice(0, 20) };
}

/** Finds and preserves a chunk manifest left behind by an interrupted run. */
function preserveLeftoverChunks(mediaDir, evidenceDir) {
  const found = [];
  const walk = (dir) => {
    let entries;
    try { entries = fs.readdirSync(dir, { withFileTypes: true }); } catch { return; }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (entry.name.startsWith('.render-chunks-')) {
          const manifestPath = path.join(full, 'manifest.json');
          if (fs.existsSync(manifestPath)) found.push({ chunkRoot: full, manifestPath });
        } else {
          walk(full);
        }
      }
    }
  };
  walk(mediaDir);
  return found;
}

// ---------------------------------------------------------------------------
// Main
// ---------------------------------------------------------------------------

async function runAcceptance(args, { logger, layout, deps = {} }) {
  const { seconds, evidenceDir, workDir, dbPath, dirs } = layout;
  const run = deps.run ?? defaultRun;

  logger.info('preflight', { seconds, evidenceDir, workDir });
  const preflight = runPreflight({ run, repoRoot: layout.repoRoot });
  for (const check of preflight.checks) logger.info(`check ${check.name}`, { ok: check.ok, detail: check.detail });
  if (!preflight.ok) {
    throw new AcceptanceError(
      `prerequisites failed: ${preflight.failed.map((c) => `${c.name} (${c.detail})`).join(', ')}`,
      { code: 'PREREQUISITES_FAILED', exitCode: 2 }
    );
  }

  const authorizedActions = JSON.parse(fs.readFileSync(path.join(layout.repoRoot, 'config', 'authorized_external_actions.json'), 'utf8'));
  assertSafeEnvironment(process.env, authorizedActions);
  const safety = applySafeEnvironment(process.env);
  logger.info('safety enforced', { forced: safety.forced, runMode: process.env.RUN_MODE, autonomous: process.env.AUTONOMOUS_ENABLED, qc: process.env.VIDEO_QC, narration: process.env.NARRATION_PROVIDER });

  for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });

  const startedAt = Date.now();
  const nowISO = () => new Date().toISOString();
  const phase = { name: 'import' };
  let storage = null;
  let evidence = {
    schema: ACCEPTANCE_SCHEMA,
    generatedAt: nowISO(),
    synthetic: true,
    published: false,
    targetSeconds: seconds,
    assetMode: args.assetMode,
    assetCount: args.assetCount,
    workDir,
    dbPath,
    evidenceDir,
    safety: {
      runMode: process.env.RUN_MODE,
      autonomousEnabled: process.env.AUTONOMOUS_ENABLED,
      narrationProvider: process.env.NARRATION_PROVIDER,
      videoQc: process.env.VIDEO_QC
    }
  };
  let exitCode = 0;

  try {
    // Dynamic imports happen only after the safe environment is in force.
    const { SqliteStorageDriver } = await import('../src/storage/SqliteStorageDriver.js');
    const { AssetProvenanceRepository } = await import('../src/state/AssetProvenance.js');
    const { runProduction } = await import('../src/production/pipeline.js');
    const { runMediaProduction } = await import('../src/media/pipeline.js');
    const { runVideoQc } = await import('../src/media/videoQc.js');
    const { preserveChunkEvidence } = await import('../src/media/chunkedRender.js');
    const { config } = await import('../src/config/index.js');

    if (config.runMode !== 'SIMULATION' || config.autonomousEnabled !== false) {
      throw new AcceptanceError(`config safety mismatch after load: runMode=${config.runMode} autonomous=${config.autonomousEnabled}`, { code: 'CONFIG_UNSAFE' });
    }

    phase.name = 'database';
    storage = new SqliteStorageDriver({ dbPath });
    await storage.migrate();
    logger.info('database ready', { dbPath });

    phase.name = 'seed';
    let contentBriefId = storage.get('SELECT id FROM content_briefs ORDER BY rowid LIMIT 1')?.id ?? null;
    const fresh = !contentBriefId;
    if (fresh) {
      const opportunityId = crypto.randomUUID();
      storage.run(
        `INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'Synthetic long-form release validation', 'test', ?, 'DISCOVERED')`,
        [opportunityId, nowISO()]
      );
      contentBriefId = crypto.randomUUID();
      storage.run(
        `INSERT INTO content_briefs
          (id, opportunity_id, working_title, core_question, target_audience, viewer_promise,
           hook, angle, narrative_structure, key_claims, counterpoints, original_insights, visual_ideas,
           monetization_opportunities, risk_assessment, created_at)
         VALUES (?, ?, ?, 'Synthetic validation', 'Local reviewer', 'Local MP4 evidence', 'Synthetic', 'Synthetic', 'Synthetic', '[]', 'none', 'none', 'synthetic clips', 'none', 'synthetic', ?)`,
        [contentBriefId, opportunityId, 'Synthetic Long-Form Release Validation', nowISO()]
      );
      const narrationText = buildNarrationText(seconds);
      const scriptId = crypto.randomUUID();
      storage.run(
        `INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, ?, '[]', ?)`,
        [scriptId, contentBriefId, narrationText, nowISO()]
      );
      const contentVersionId = crypto.randomUUID();
      storage.run(
        `INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, 'PRODUCTION_READY', ?)`,
        [contentVersionId, contentBriefId, scriptId, nowISO()]
      );
      logger.info('synthetic content seeded', { words: estimateWords(narrationText), estimatedSeconds: round3(estimateWords(narrationText) * 0.425) });
    }
    const contentVersionId = storage.get('SELECT id FROM content_versions WHERE content_brief_id = ?', [contentBriefId]).id;

    phase.name = 'assets';
    const repo = new AssetProvenanceRepository(storage);
    const clipSeconds = Math.max(30, Math.ceil(seconds / args.assetCount) + 30);
    for (let i = 0; fresh && i < args.assetCount; i++) {
      const location = path.join(dirs.assets, args.assetMode === 'video_clip' ? `clip-${i}.mp4` : `still-${i}.png`);
      const hue = (i * 137) % 360;
      if (!fs.existsSync(location) || fs.statSync(location).size === 0) {
        if (args.assetMode === 'video_clip') {
          const r = run('ffmpeg', [
            '-f', 'lavfi', '-i', `testsrc2=size=1280x720:rate=24:duration=${clipSeconds},hue=h=${hue}`,
            '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '28', '-pix_fmt', 'yuv420p', '-an', '-y', location
          ], { timeoutMs: 10 * 60 * 1000 });
          if (r.status !== 0) throw new AcceptanceError(`asset ${i} generation failed: ${r.error?.message ?? firstLine(r.stderr)}`, { code: 'ASSET_FAILED', exitCode: 1 });
        } else {
          const r = run('ffmpeg', ['-f', 'lavfi', '-i', `testsrc2=s=1280x720:r=1:d=1,hue=h=${hue}`, '-frames:v', '1', '-y', location], { timeoutMs: 60000 });
          if (r.status !== 0) throw new AcceptanceError(`asset ${i} generation failed: ${r.error?.message ?? firstLine(r.stderr)}`, { code: 'ASSET_FAILED', exitCode: 1 });
        }
      }
      const assetId = repo.recordAsset({ assetType: args.assetMode === 'video_clip' ? 'video_clip' : 'image', location, verificationStatus: 'VERIFIED' });
      repo.recordUsage({ assetId, contentVersionId, usageContext: 'b-roll' });
    }
    const assetsReadyAt = Date.now();
    logger.info('assets ready', { count: args.assetCount, seconds: round3((assetsReadyAt - startedAt) / 1000) });

    phase.name = 'production';
    const production = runProduction({ storage, contentBriefId, artifactsDir: dirs.production });
    if (production.outcome !== 'PRODUCED' && production.outcome !== 'ALREADY_PRODUCED') {
      throw new AcceptanceError(`production outcome=${production.outcome}`, { code: 'PRODUCTION_FAILED', exitCode: 1 });
    }
    logger.info('production complete', { outcome: production.outcome });

    phase.name = 'media';
    const media = runMediaProduction({
      storage,
      contentBriefId,
      artifactsDir: dirs.media,
      acceptanceEvidenceDir: evidenceDir
    });
    const finishedAt = Date.now();
    if (media.outcome !== 'RENDERED' && media.outcome !== 'ALREADY_RENDERED') {
      throw new AcceptanceError(`media outcome=${media.outcome} reason=${media.reason ?? 'unknown'}`, { code: 'MEDIA_FAILED', exitCode: 1 });
    }

    phase.name = 'evidence';
    const artifact = media.mediaArtifact;
    if (!artifact?.artifact_path || !fs.existsSync(artifact.artifact_path)) {
      throw new AcceptanceError('media artifact path is missing on disk', { code: 'ARTIFACT_MISSING', exitCode: 1 });
    }
    const finalPath = path.join(evidenceDir, 'final.mp4');
    fs.copyFileSync(artifact.artifact_path, finalPath);
    const copiedChecksum = sha256FileSync(finalPath);
    const probe = probeFile(finalPath, { run });
    writeJson(path.join(evidenceDir, 'ffprobe.json'), probe);
    const decode = decodeFile(finalPath, { run });
    writeJson(path.join(evidenceDir, 'decode.json'), decode);

    const qc = await runVideoQc(finalPath, { profile: 'long_form' });
    writeJson(path.join(evidenceDir, 'video-qc.json'), qc);

    // Render spec + decision log from the disposable DB.
    const artifactRow = storage.get(
      'SELECT render_spec_json, render_spec_checksum, duration_seconds FROM media_artifacts WHERE content_version_id = ?',
      [contentVersionId]
    );
    let renderSpec = null;
    if (artifactRow?.render_spec_json) {
      try { renderSpec = JSON.parse(artifactRow.render_spec_json); } catch { renderSpec = null; }
    }
    writeJson(path.join(evidenceDir, 'render-spec.json'), {
      generatedAt: nowISO(),
      renderSpecChecksum: artifactRow?.render_spec_checksum ?? null,
      durationSeconds: artifactRow?.duration_seconds ?? null,
      renderSpec
    });

    // Preserve the original manifest written by the pipeline, or recover one
    // left behind by an interrupted run.
    let chunkEvidence = { preserved: false, reason: 'NOT_CHUNKED' };
    const chunked = !['off', '0', 'false', 'none'].includes((process.env.RENDER_CHUNKED ?? 'on').trim().toLowerCase());
    const pipelineManifest = path.join(evidenceDir, 'render', 'chunk-manifest.json');
    if (fs.existsSync(pipelineManifest)) {
      const chunksPath = path.join(evidenceDir, 'render', 'chunks.json');
      chunkEvidence = { preserved: true, manifestPath: pipelineManifest, chunksPath: fs.existsSync(chunksPath) ? chunksPath : null };
      if (!chunksPath || !fs.existsSync(chunksPath)) {
        // Rebuild the normalised index from the preserved manifest.
        const manifest = JSON.parse(fs.readFileSync(pipelineManifest, 'utf8'));
        writeJson(chunksPath, {
          schema: 'yme.acceptance_chunk_index/v1',
          generatedAt: nowISO(),
          key: manifest.key ?? null,
          totalDurationSeconds: manifest.totalDurationSeconds ?? null,
          chunkCount: Array.isArray(manifest.chunks) ? manifest.chunks.length : 0,
          chunks: (manifest.chunks ?? []).map((c) => ({ ...c, status: 'completed' }))
        });
      }
    } else if (chunked) {
      const leftovers = preserveLeftoverChunks(dirs.media, evidenceDir);
      if (leftovers.length > 0) {
        const preserved = preserveChunkEvidence({ ...leftovers[0], destDir: path.join(evidenceDir, 'render') });
        chunkEvidence = preserved;
      } else {
        chunkEvidence = { preserved: false, reason: 'MANIFEST_MISSING' };
      }
    }
    logger.info('chunk evidence', chunkEvidence);

    // Media QA is diagnostic; copy it and explain its status, never promote it.
    const artifactDir = path.dirname(artifact.artifact_path);
    const mediaQaPath = path.join(artifactDir, 'media-qa.json');
    let mediaQa = null;
    if (fs.existsSync(mediaQaPath)) {
      fs.copyFileSync(mediaQaPath, path.join(evidenceDir, 'media-qa.json'));
      try {
        const report = JSON.parse(fs.readFileSync(mediaQaPath, 'utf8'));
        mediaQa = {
          status: report.status ?? null,
          clean: report.clean ?? null,
          mode: report.mode ?? null,
          unavailable: Array.isArray(report.unavailable) ? report.unavailable : [],
          findings: Array.isArray(report.findings) ? report.findings : []
        };
      } catch { mediaQa = { status: 'UNREADABLE' }; }
    }

    const decisionLog = storage.all(
      `SELECT decision, reason FROM decision_log WHERE subject_id = ? AND (decision LIKE 'VIDEO_QC%' OR decision = 'RENDERED' OR decision LIKE 'MEDIA_QA%') ORDER BY rowid`,
      [contentVersionId]
    );

    const acceptance = evaluateAcceptance({
      targetSeconds: seconds,
      probe,
      decode,
      qc,
      chunked,
      chunkEvidence
    });

    evidence = {
      ...evidence,
      generatedAt: nowISO(),
      outcome: media.outcome,
      artifactPath: artifact.artifact_path,
      finalPath,
      artifactChecksum: artifact.artifact_checksum,
      copiedChecksum,
      checksumMatches: artifact.artifact_checksum === copiedChecksum,
      assetsReadySeconds: round3((assetsReadyAt - startedAt) / 1000),
      renderSeconds: round3((finishedAt - assetsReadyAt) / 1000),
      totalElapsedSeconds: round3((finishedAt - startedAt) / 1000),
      probe: summarizeProbe(probe),
      decode,
      qc: {
        verdict: qc.verdict,
        passed: qc.passed,
        blocking: qc.blocking,
        warnings: qc.warnings,
        defects: qc.defects,
        metrics: qc.metrics
      },
      chunkEvidence,
      mediaQa,
      renderSpecChecksum: artifactRow?.render_spec_checksum ?? null,
      decisionLog,
      acceptance,
      evidenceFiles: fs.readdirSync(evidenceDir).sort(),
      logPath: logger.logPath
    };
    writeJson(path.join(evidenceDir, 'evidence.json'), evidence);

    if (!acceptance.ok) {
      logger.error('acceptance failed', { failures: acceptance.failures });
      exitCode = 1;
    } else {
      logger.info('acceptance passed', {
        durationSeconds: evidence.probe.durationSeconds,
        width: evidence.probe.video?.width,
        height: evidence.probe.video?.height,
        qc: qc.verdict
      });
    }
    return exitCode;
  } catch (err) {
    exitCode = err instanceof AcceptanceError ? err.exitCode : 1;
    const failure = {
      schema: ACCEPTANCE_SCHEMA,
      generatedAt: nowISO(),
      outcome: 'FAILED',
      phase: phase.name,
      error: { name: err?.name ?? 'Error', code: err?.code ?? null, message: String(err?.message ?? err) },
      targetSeconds: seconds,
      workDir,
      dbPath,
      evidenceDir,
      logPath: logger.logPath
    };
    try { writeJson(path.join(evidenceDir, 'failure.json'), failure); } catch { /* best effort */ }
    try {
      writeJson(path.join(evidenceDir, 'evidence.json'), { ...evidence, generatedAt: nowISO(), outcome: 'FAILED', failure });
    } catch { /* best effort */ }
    logger.error('acceptance failed', failure.error);
    return exitCode;
  } finally {
    try { storage?.close(); } catch { /* already closed */ }
  }
}

export async function main(argv = process.argv.slice(2), deps = {}) {
  let args;
  try { args = parseArgs(argv); }
  catch (err) {
    console.error(`error: ${err.message}\n\n${usage()}`);
    return err instanceof AcceptanceError ? err.exitCode : 2;
  }
  if (args.help) { console.log(usage()); return 0; }

  let layout;
  try { layout = resolveLayout(args, { repoRoot: deps.repoRoot ?? REPO_ROOT }); }
  catch (err) {
    console.error(`error: ${err.message}`);
    return err instanceof AcceptanceError ? err.exitCode : 2;
  }

  const logger = deps.logger ?? createLogger(path.join(layout.evidenceDir, 'console.log'));
  try {
    return await runAcceptance(args, { logger, layout, deps });
  } catch (err) {
    logger.error('unhandled failure', { message: String(err?.message ?? err) });
    return 1;
  }
}

const invokedDirectly = process.argv[1] && pathToFileURL(path.resolve(process.argv[1])).href === import.meta.url;
if (invokedDirectly) {
  main().then((code) => { process.exitCode = code; }).catch((err) => {
    console.error(err);
    process.exitCode = 1;
  });
}
