import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { runProduction } from '../../src/production/pipeline.js';
import { runMediaProduction, runShortFormProduction } from '../../src/media/pipeline.js';
import { sha256File } from '../../src/media/artifactStore.js';
import { verifyQaReportBinding, QA_STATUS } from '../../src/media/qaWorker.js';
import { AssetProvenanceRepository } from '../../src/state/AssetProvenance.js';

// Final-video QA through the REAL Media Production path (actual narration + FFmpeg + FFprobe).
// Evidence-first: QA records a bound report and NEVER changes the media outcome.

const freshDir = (prefix) => fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
const nowISO = () => new Date().toISOString();
const withEnv = (key, value, fn) => {
  const prev = process.env[key];
  if (value === undefined) delete process.env[key]; else process.env[key] = value;
  try { return fn(); } finally { if (prev === undefined) delete process.env[key]; else process.env[key] = prev; }
};

async function setup({ stillFilter = null, images = 2 } = {}) {
  const dbPath = path.join(os.tmpdir(), `qa-int-${Date.now()}-${Math.random()}.db`);
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  const dirs = { production: freshDir('qa-prod'), media: freshDir('qa-media'), assets: freshDir('qa-assets') };
  const opportunityId = crypto.randomUUID();
  storage.run(`INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'Test opportunity', 'rss', ?, 'DISCOVERED')`, [opportunityId, nowISO()]);
  const contentBriefId = crypto.randomUUID();
  storage.run(
    `INSERT INTO content_briefs
      (id, opportunity_id, working_title, core_question, target_audience, viewer_promise,
       hook, angle, narrative_structure, key_claims, counterpoints, original_insights, visual_ideas,
       monetization_opportunities, risk_assessment, created_at)
     VALUES (?, ?, 'QA E2E Title', 'Q', 'A', 'A concise promise', 'H', 'Angle', 'Structure', '[]', 'C', 'I', 'V', 'M', 'R', ?)`,
    [contentBriefId, opportunityId, nowISO()]
  );
  const scriptId = crypto.randomUUID();
  storage.run(`INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, ?, '[]', ?)`,
    [scriptId, contentBriefId, 'This is a short narration script for the QA test video. It has a second sentence too.', nowISO()]);
  const contentVersionId = crypto.randomUUID();
  storage.run(`INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, 'PRODUCTION_READY', ?)`, [contentVersionId, contentBriefId, scriptId, nowISO()]);
  const repo = new AssetProvenanceRepository(storage);
  for (let i = 0; i < images; i++) {
    const location = path.join(dirs.assets, `img${i}.png`);
    const src = stillFilter ? ['-f', 'lavfi', '-i', `color=c=black:s=640x360:d=1`] : ['-f', 'lavfi', '-i', 'testsrc2=s=640x360:r=1:d=1', '-vf', `hue=h=${i * 90}`];
    execFileSync('ffmpeg', [...src, '-frames:v', '1', '-y', location], { stdio: 'ignore' });
    const assetId = repo.recordAsset({ assetType: 'image', location, verificationStatus: 'VERIFIED' });
    repo.recordUsage({ assetId, contentVersionId, usageContext: 'b-roll' });
  }
  runProduction({ storage, contentBriefId, artifactsDir: dirs.production });
  return {
    storage, contentBriefId, contentVersionId, dirs,
    cleanup: () => {
      storage.close();
      for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(f, { force: true });
      for (const d of Object.values(dirs)) fs.rmSync(d, { recursive: true, force: true });
    }
  };
}

const qaRows = (ctx) => ctx.storage.all(`SELECT decision, reason FROM decision_log WHERE subject_id = ? AND decision LIKE 'MEDIA_QA_%'`, [ctx.contentVersionId]);

test('valid output continues through the production path; QA report is bound to the exact artifact checksum and referenced in decision_log', async () => {
  const ctx = await setup();
  const res = runMediaProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media });
  assert.equal(res.outcome, 'RENDERED', String(res.reason));
  const row = ctx.storage.get('SELECT * FROM media_artifacts WHERE content_version_id = ?', [ctx.contentVersionId]);
  assert.equal(sha256File(row.artifact_path), row.artifact_checksum);

  const reportPath = path.join(path.dirname(row.artifact_path), 'media-qa.json');
  assert.ok(fs.existsSync(reportPath), 'QA report written beside the artifact');
  const binding = verifyQaReportBinding({ reportPath, artifactPath: row.artifact_path });
  assert.equal(binding.bound, true);
  assert.equal(binding.artifactChecksum, row.artifact_checksum);

  const report = JSON.parse(fs.readFileSync(reportPath, 'utf8'));
  assert.equal(report.mode, 'DIAGNOSTIC');
  assert.equal(report.status, QA_STATUS.COMPLETE, JSON.stringify(report.unavailable));
  assert.ok(report.findings.every((f) => f.enforced === false));
  assert.equal(report.context.kenBurnsMotion, true);
  // Calibration: the real narration + loudnorm + AAC output measures about -1.0..-0.9 dBTP, which must not be flagged (warn line is -0.5).
  assert.ok(!report.findings.some((f) => f.check === 'true_peak_overshoot'), JSON.stringify(report.loudness));

  const logged = qaRows(ctx);
  assert.equal(logged.length, 1);
  assert.equal(logged[0].decision, 'MEDIA_QA_RECORDED');
  assert.ok(logged[0].reason.includes(`artifact_${row.artifact_checksum}`));
  assert.ok(logged[0].reason.includes(`report_${binding.reportChecksum}`));
  // A report cannot be re-attached to a different file undetected.
  const other = path.join(ctx.dirs.media, 'other.mp4');
  fs.copyFileSync(row.artifact_path, other); fs.appendFileSync(other, Buffer.from([0]));
  assert.equal(verifyQaReportBinding({ reportPath, artifactPath: other }).reason, 'ARTIFACT_CHECKSUM_MISMATCH');
  ctx.cleanup();
});

test('diagnostic only: a structurally valid but QA-defective render (all-black stills) is STILL RENDERED, with the defect recorded and no retry/quarantine side effects', async () => {
  const ctx = await setup({ stillFilter: 'black' });
  const retryBefore = ctx.storage.get(`SELECT COUNT(*) AS n FROM stage_retry_state`).n;
  // The blocking video QC (VIDEO_QC) would now reject all-black output; this test covers the diagnostic layer alone.
  const res = withEnv('VIDEO_QC', 'off', () => runMediaProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media }));
  assert.equal(res.outcome, 'RENDERED', `new QA findings must not reject a render: ${res.reason}`);
  const row = ctx.storage.get('SELECT * FROM media_artifacts WHERE content_version_id = ?', [ctx.contentVersionId]);
  assert.ok(row, 'artifact row persisted');
  const report = JSON.parse(fs.readFileSync(path.join(path.dirname(row.artifact_path), 'media-qa.json'), 'utf8'));
  const black = report.findings.find((f) => f.check === 'black_video');
  assert.ok(black, `black video must be recorded: ${JSON.stringify(report.findings)}`);
  assert.equal(black.severity, 'WARN');
  assert.equal(black.enforced, false);
  assert.equal(ctx.storage.get(`SELECT COUNT(*) AS n FROM stage_retry_state`).n, retryBefore);
  assert.equal(ctx.storage.all(`SELECT 1 FROM decision_log WHERE subject_id = ? AND decision = 'VALIDATION_FAILED'`, [ctx.contentVersionId]).length, 0);
  const disabled = ctx.storage.all(`SELECT decision, reason FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_DISABLED'`, [ctx.contentVersionId]);
  assert.equal(disabled.length, 1);
  assert.equal(disabled[0].reason, 'video_qc_disabled_stage_long_form');
  assert.equal(ctx.storage.all(`SELECT 1 FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_RECORDED'`, [ctx.contentVersionId]).length, 0);
  assert.equal(fs.existsSync(path.join(path.dirname(row.artifact_path), 'video-qc.json')), false);
  assert.equal(fs.existsSync(path.join(path.dirname(row.artifact_path), 'video-qc.failed.json')), false);
  ctx.cleanup();
});

test('blocking video QC (default): all-black stills are NOT promoted - VALIDATION_FAILED, no artifact row, failed report kept, no video.mp4 left', async () => {
  const ctx = await setup({ stillFilter: 'black' });
  const res = runMediaProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media });
  assert.equal(res.outcome, 'VALIDATION_FAILED', String(res.reason));
  assert.match(String(res.reason), /^video_qc_blocked_/);
  assert.equal(res.mediaArtifact ?? null, null);
  assert.equal(ctx.storage.get('SELECT COUNT(*) AS n FROM media_artifacts WHERE content_version_id = ?', [ctx.contentVersionId]).n, 0);
  const dir = path.join(ctx.dirs.media, ctx.contentVersionId);
  assert.equal(fs.existsSync(path.join(dir, 'video.mp4')), false);
  assert.equal(fs.existsSync(path.join(dir, 'video-qc.failed.json')), true);
  assert.equal(ctx.storage.all(`SELECT 1 FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_BLOCKED'`, [ctx.contentVersionId]).length, 1);
  ctx.cleanup();
});

test('blocking video QC (default): a clean render records a checksum-bound video-qc.json and a VIDEO_QC_RECORDED decision', async () => {
  const ctx = await setup();
  const res = runMediaProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media });
  assert.equal(res.outcome, 'RENDERED', String(res.reason));
  const row = ctx.storage.get('SELECT * FROM media_artifacts WHERE content_version_id = ?', [ctx.contentVersionId]);
  const rep = JSON.parse(fs.readFileSync(path.join(path.dirname(row.artifact_path), 'video-qc.json'), 'utf8'));
  assert.equal(rep.artifact_type, 'media_video_qc_report_v1');
  assert.equal(rep.file.sha256, row.artifact_checksum);
  assert.equal(ctx.storage.all(`SELECT 1 FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_RECORDED'`, [ctx.contentVersionId]).length, 1);
  ctx.cleanup();
});

test('blocking video QC: bytes substituted between the pre-promotion check and rename are not persisted', async () => {
  const ctx = await setup();
  const dir = path.join(ctx.dirs.media, ctx.contentVersionId);
  const finalPath = path.join(dir, 'video.mp4');
  const originalRenameSync = fs.renameSync;
  let injected = false;
  fs.renameSync = function injectedRenameSync(src, dest, ...rest) {
    if (!injected && path.resolve(dest) === path.resolve(finalPath) && path.basename(String(src)).startsWith('.video.tmp-')) {
      injected = true;
      fs.writeFileSync(src, Buffer.from('substituted-after-qc-before-rename'));
    }
    return originalRenameSync(src, dest, ...rest);
  };
  let res;
  try {
    res = runMediaProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media });
  } finally {
    fs.renameSync = originalRenameSync;
  }
  assert.equal(injected, true, 'the deterministic mutation must fire on the final artifact rename');
  assert.equal(res.outcome, 'VALIDATION_FAILED', String(res.reason));
  assert.equal(res.reason, 'video_qc_blocked_file_changed_after_qc');
  assert.equal(ctx.storage.get('SELECT COUNT(*) AS n FROM media_artifacts WHERE content_version_id = ?', [ctx.contentVersionId]).n, 0);
  assert.equal(fs.existsSync(finalPath), false, 'substituted bytes must not remain promoted');
  assert.equal(fs.existsSync(path.join(dir, 'video-qc.json')), false, 'no bound success report may remain');
  const failedPath = path.join(dir, 'video-qc.failed.json');
  assert.equal(fs.existsSync(failedPath), true);
  const failed = JSON.parse(fs.readFileSync(failedPath, 'utf8'));
  assert.equal(failed.blocked, true);
  assert.ok(failed.result.blocking.includes('file_changed_after_qc'));
  assert.equal(ctx.storage.all(`SELECT 1 FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_BLOCKED'`, [ctx.contentVersionId]).length, 1);
  assert.equal(ctx.storage.all(`SELECT 1 FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_RECORDED'`, [ctx.contentVersionId]).length, 0);
  ctx.cleanup();
});

test('after a substituted-byte block, a clean retry renders once with a QC report bound to the new artifact', async () => {
  const ctx = await setup();
  const dir = path.join(ctx.dirs.media, ctx.contentVersionId);
  const finalPath = path.join(dir, 'video.mp4');
  const originalRenameSync = fs.renameSync;
  let injected = false;
  fs.renameSync = function injectedRenameSync(src, dest, ...rest) {
    if (!injected && path.resolve(dest) === path.resolve(finalPath) && path.basename(String(src)).startsWith('.video.tmp-')) {
      injected = true;
      fs.writeFileSync(src, Buffer.from('substituted-before-retry'));
    }
    return originalRenameSync(src, dest, ...rest);
  };
  try {
    const blocked = runMediaProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media });
    assert.equal(blocked.outcome, 'VALIDATION_FAILED', String(blocked.reason));
  } finally {
    fs.renameSync = originalRenameSync;
  }
  const retry = runMediaProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media });
  assert.equal(retry.outcome, 'RENDERED', String(retry.reason));
  const rows = ctx.storage.all('SELECT * FROM media_artifacts WHERE content_version_id = ?', [ctx.contentVersionId]);
  assert.equal(rows.length, 1);
  assert.equal(rows[0].artifact_checksum, sha256File(rows[0].artifact_path));
  const report = JSON.parse(fs.readFileSync(path.join(dir, 'video-qc.json'), 'utf8'));
  assert.equal(report.file.sha256, rows[0].artifact_checksum);
  assert.equal(ctx.storage.all(`SELECT 1 FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_BLOCKED'`, [ctx.contentVersionId]).length, 1);
  assert.equal(ctx.storage.all(`SELECT 1 FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_RECORDED'`, [ctx.contentVersionId]).length, 1);
  ctx.cleanup();
});

test('MEDIA_QA=off writes no report and no decision_log row; the render outcome is unchanged', async () => {
  const ctx = await setup();
  const res = withEnv('MEDIA_QA', 'off', () => runMediaProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media }));
  assert.equal(res.outcome, 'RENDERED', String(res.reason));
  assert.equal(fs.existsSync(path.join(ctx.dirs.media, ctx.contentVersionId, 'media-qa.json')), false);
  assert.equal(qaRows(ctx).length, 0);
  ctx.cleanup();
});

test('short-form derivative records its own bound QA report', async () => {
  const ctx = await setup();
  assert.equal(runMediaProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media }).outcome, 'RENDERED');
  const short = runShortFormProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media });
  assert.equal(short.outcome, 'RENDERED');
  const reportPath = path.join(path.dirname(short.mediaArtifact.artifact_path), 'media-qa-short.json');
  const binding = verifyQaReportBinding({ reportPath, artifactPath: short.mediaArtifact.artifact_path });
  assert.equal(binding.bound, true);
  assert.equal(binding.artifactChecksum, short.mediaArtifact.artifact_checksum);
  assert.equal(JSON.parse(fs.readFileSync(reportPath, 'utf8')).context.stage, 'short_form');
  ctx.cleanup();
});

test('short-form blocking video QC: bytes substituted between the pre-promotion check and rename are not persisted', async () => {
  const ctx = await setup();
  assert.equal(runMediaProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media }).outcome, 'RENDERED');
  const dir = path.join(ctx.dirs.media, ctx.contentVersionId);
  const finalPath = path.join(dir, 'video-short.mp4');
  const originalRenameSync = fs.renameSync;
  let injected = false;
  fs.renameSync = function injectedRenameSync(src, dest, ...rest) {
    if (!injected && path.resolve(dest) === path.resolve(finalPath) && path.basename(String(src)).startsWith('.video-short.tmp-')) {
      injected = true;
      fs.writeFileSync(src, Buffer.from('substituted-short-after-qc-before-rename'));
    }
    return originalRenameSync(src, dest, ...rest);
  };
  let res;
  try {
    res = runShortFormProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media });
  } finally {
    fs.renameSync = originalRenameSync;
  }
  assert.equal(injected, true, 'the deterministic mutation must fire on the short-form final artifact rename');
  assert.equal(res.outcome, 'VALIDATION_FAILED', String(res.reason));
  assert.equal(res.reason, 'video_qc_blocked_file_changed_after_qc');
  assert.equal(ctx.storage.get('SELECT COUNT(*) AS n FROM short_form_media_artifacts WHERE content_version_id = ?', [ctx.contentVersionId]).n, 0);
  assert.equal(fs.existsSync(finalPath), false, 'substituted short-form bytes must not remain promoted');
  assert.equal(fs.existsSync(path.join(dir, 'video-qc-short.json')), false, 'no bound short-form success report may remain');
  const failedPath = path.join(dir, 'video-qc-short.failed.json');
  assert.equal(fs.existsSync(failedPath), true);
  const failed = JSON.parse(fs.readFileSync(failedPath, 'utf8'));
  assert.equal(failed.blocked, true);
  assert.ok(failed.result.blocking.includes('file_changed_after_qc'));
  assert.equal(ctx.storage.all(`SELECT 1 FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_BLOCKED'`, [ctx.contentVersionId]).length, 1);
  assert.equal(ctx.storage.all(`SELECT 1 FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_RECORDED'`, [ctx.contentVersionId]).length, 1); // long-form only
  ctx.cleanup();
});

test('VIDEO_QC=off persists an explicit disabled decision for short-form (no QC report/checksum fabricated)', async () => {
  const ctx = await setup();
  assert.equal(runMediaProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media }).outcome, 'RENDERED');
  const short = withEnv('VIDEO_QC', 'off', () => runShortFormProduction({ storage: ctx.storage, contentBriefId: ctx.contentBriefId, artifactsDir: ctx.dirs.media }));
  assert.equal(short.outcome, 'RENDERED', String(short.reason));
  const row = ctx.storage.get('SELECT * FROM short_form_media_artifacts WHERE content_version_id = ?', [ctx.contentVersionId]);
  assert.ok(row, 'short-form artifact row persisted');
  const disabled = ctx.storage.all(`SELECT decision, reason FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_DISABLED' AND reason = 'video_qc_disabled_stage_short_form'`, [ctx.contentVersionId]);
  assert.equal(disabled.length, 1);
  assert.equal(ctx.storage.all(`SELECT 1 FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_RECORDED'`, [ctx.contentVersionId]).length, 1); // long-form only
  assert.equal(fs.existsSync(path.join(path.dirname(row.artifact_path), 'video-qc-short.json')), false);
  assert.equal(fs.existsSync(path.join(path.dirname(row.artifact_path), 'video-qc-short.failed.json')), false);
  ctx.cleanup();
});