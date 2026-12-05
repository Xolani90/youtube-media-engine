// Narration interruption safety (src/media/pipeline.js + narration.js).
//
// The 2026-12-02 post-mortem established that a hard kill during narration
// leaves no narration.wav (the temp name is never mistaken for output). These
// tests cover the remaining, in-process failure modes: an engine that throws
// after writing partial bytes, and an engine that "succeeds" with a truncated
// file. Both must fail closed and must not disturb an earlier valid artifact.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';

import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { runProduction } from '../../src/production/pipeline.js';
import { runMediaProduction } from '../../src/media/pipeline.js';
import { AssetProvenanceRepository } from '../../src/state/AssetProvenance.js';

const nowISO = () => new Date().toISOString();

function freshStorage() {
  const dbPath = path.join(os.tmpdir(), `media-narration-${Date.now()}-${Math.random()}.db`);
  return { storage: new SqliteStorageDriver({ dbPath }), dbPath };
}

function freshDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), `${prefix}-`));
}

function cleanup(storage, dbPath, ...dirs) {
  storage.close();
  fs.rmSync(dbPath, { force: true });
  fs.rmSync(`${dbPath}-wal`, { force: true });
  fs.rmSync(`${dbPath}-shm`, { force: true });
  for (const d of dirs) if (d) fs.rmSync(d, { recursive: true, force: true });
}

function makeFixtureImage(dir, name) {
  const location = path.join(dir, name);
  execFileSync('ffmpeg', ['-f', 'lavfi', '-i', 'testsrc2=s=64x64:d=1', '-frames:v', '1', '-y', location], {
    stdio: ['ignore', 'pipe', 'pipe']
  });
  return location;
}

async function seedReadyForMedia() {
  const { storage, dbPath } = freshStorage();
  const productionArtifactsDir = freshDir('media-narr-production');
  const mediaArtifactsDir = freshDir('media-narr-media');
  const assetsDir = freshDir('media-narr-assets');
  await storage.migrate();

  const opportunityId = crypto.randomUUID();
  storage.run(
    "INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'T', 'rss', ?, 'DISCOVERED')",
    [opportunityId, nowISO()]
  );
  const contentBriefId = crypto.randomUUID();
  storage.run(
    `INSERT INTO content_briefs
      (id, opportunity_id, working_title, core_question, target_audience, viewer_promise,
       hook, angle, narrative_structure, key_claims, counterpoints, original_insights, visual_ideas,
       monetization_opportunities, risk_assessment, created_at)
     VALUES (?, ?, 'T', 'Q', 'A', 'P', 'H', 'Angle', 'Structure', '[]', 'C', 'I', 'V', 'M', 'R', ?)`,
    [contentBriefId, opportunityId, nowISO()]
  );
  const scriptId = crypto.randomUUID();
  storage.run(
    "INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, ?, '[]', ?)",
    [scriptId, contentBriefId, 'A short narration script for the interruption test.', nowISO()]
  );
  const contentVersionId = crypto.randomUUID();
  storage.run(
    "INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, 'PRODUCTION_READY', ?)",
    [contentVersionId, contentBriefId, scriptId, nowISO()]
  );

  const repo = new AssetProvenanceRepository(storage);
  const assetId = repo.recordAsset({ assetType: 'image', location: makeFixtureImage(assetsDir, 'a.png'), verificationStatus: 'VERIFIED' });
  repo.recordUsage({ assetId, contentVersionId, usageContext: 'b-roll' });

  const production = runProduction({ storage, contentBriefId, artifactsDir: productionArtifactsDir });
  assert.equal(production.outcome, 'PRODUCED');

  return { storage, dbPath, contentBriefId, contentVersionId, productionArtifactsDir, mediaArtifactsDir, assetsDir };
}

/** Engine that writes partial bytes and then reports failure (killed provider). */
function engineThatThrowsAfterWrite(bytes) {
  return (_text, outPath) => {
    fs.writeFileSync(outPath, bytes);
    throw new Error('synthesis interrupted');
  };
}

/** Engine that returns normally but left a truncated/empty file (provider bug). */
function engineThatWrites(bytes) {
  return (_text, outPath) => { fs.writeFileSync(outPath, bytes); };
}

const bothEngines = (fn) => ({ 'espeak-ng': fn, kokoro: fn });

test('narration engine failure after a partial write: NARRATION_FAILED, no narration.wav, no artifact', async () => {
  const ctx = await seedReadyForMedia();
  try {
    const result = runMediaProduction({
      storage: ctx.storage,
      contentBriefId: ctx.contentBriefId,
      artifactsDir: ctx.mediaArtifactsDir,
      narrationEngines: bothEngines(engineThatThrowsAfterWrite('RIFF partial bytes'))
    });

    assert.equal(result.outcome, 'NARRATION_FAILED');
    assert.equal(result.mediaArtifact, null);
    const dir = path.join(ctx.mediaArtifactsDir, ctx.contentVersionId);
    assert.equal(fs.existsSync(path.join(dir, 'narration.wav')), false, 'partial output must never be promoted');
    assert.deepEqual(fs.readdirSync(dir), [], 'no temp/partial file may be left behind');
    assert.equal(ctx.storage.get('SELECT * FROM media_artifacts WHERE content_version_id = ?', [ctx.contentVersionId]), undefined);
  } finally {
    cleanup(ctx.storage, ctx.dbPath, ctx.productionArtifactsDir, ctx.mediaArtifactsDir, ctx.assetsDir);
  }
});

test('provider that "succeeds" with a truncated file is rejected before promotion', async () => {
  const ctx = await seedReadyForMedia();
  try {
    const result = runMediaProduction({
      storage: ctx.storage,
      contentBriefId: ctx.contentBriefId,
      artifactsDir: ctx.mediaArtifactsDir,
      narrationEngines: bothEngines(engineThatWrites('RIFF'))
    });

    assert.equal(result.outcome, 'NARRATION_FAILED');
    assert.match(result.reason, /usable WAV|truncated/);
    const dir = path.join(ctx.mediaArtifactsDir, ctx.contentVersionId);
    assert.equal(fs.existsSync(path.join(dir, 'narration.wav')), false);
    assert.deepEqual(fs.readdirSync(dir), []);
  } finally {
    cleanup(ctx.storage, ctx.dbPath, ctx.productionArtifactsDir, ctx.mediaArtifactsDir, ctx.assetsDir);
  }
});

test('a failed narration attempt preserves pre-existing valid narration/video files', async () => {
  const ctx = await seedReadyForMedia();
  try {
    const dir = path.join(ctx.mediaArtifactsDir, ctx.contentVersionId);
    fs.mkdirSync(dir, { recursive: true });
    const narration = path.join(dir, 'narration.wav');
    const video = path.join(dir, 'video.mp4');
    fs.writeFileSync(narration, 'previous valid narration');
    fs.writeFileSync(video, 'previous valid video');
    const narrationBefore = fs.readFileSync(narration);
    const videoBefore = fs.readFileSync(video);

    const result = runMediaProduction({
      storage: ctx.storage,
      contentBriefId: ctx.contentBriefId,
      artifactsDir: ctx.mediaArtifactsDir,
      narrationEngines: bothEngines(engineThatThrowsAfterWrite('new partial bytes'))
    });

    assert.equal(result.outcome, 'NARRATION_FAILED');
    // Failure happened BEFORE this attempt's rename: the earlier files are intact.
    assert.deepEqual(fs.readFileSync(narration), narrationBefore);
    assert.deepEqual(fs.readFileSync(video), videoBefore);
    assert.equal(fs.readdirSync(dir).filter((f) => f.startsWith('.narration.wav.tmp-')).length, 0);
  } finally {
    cleanup(ctx.storage, ctx.dbPath, ctx.productionArtifactsDir, ctx.mediaArtifactsDir, ctx.assetsDir);
  }
});
