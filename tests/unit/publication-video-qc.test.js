import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { verifyPublicationVideoQc, PUBLICATION_QC_REFUSAL } from '../../src/publication/videoQc.js';
import { VIDEO_QC_SCHEMA } from '../../src/media/videoQc.js';
import { DECISION_LOG_DECISION, publicationTargetForProvider } from '../../src/publication/constants.js';
import { failingQcGate, independentSha256, passingQcGate } from '../helpers/publication-qc.js';

const now = () => '2026-11-30T00:00:00.000Z';
const sha = (bytes) => crypto.createHash('sha256').update(bytes).digest('hex');
const MEDIA_BYTES = Buffer.from('aud-007-publication-qc-fixture-bytes');

async function fixture(t, { target = 'LONGFORM', bytes = MEDIA_BYTES } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-qc-'));
  const storage = new SqliteStorageDriver({ dbPath: path.join(dir, 'db.sqlite') });
  t.after(() => {
    try { storage.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await storage.migrate();

  const ids = Object.fromEntries(
    ['opportunity', 'brief', 'script', 'cv', 'production', 'artifact'].map((k) => [k, crypto.randomUUID()])
  );
  storage.run(
    `INSERT INTO system_runs (id, mode, autonomous_enabled, started_at, status, config_snapshot)
     VALUES ('run-qc', 'SIMULATION', 0, ?, 'RUNNING', '{}')`,
    [now()]
  );
  storage.run(
    `INSERT INTO opportunities (id, title, source, discovered_at, status)
     VALUES (?, 'T', 'fixture', ?, 'DISCOVERED')`,
    [ids.opportunity, now()]
  );
  storage.run(
    `INSERT INTO content_briefs
      (id, opportunity_id, working_title, core_question, target_audience, viewer_promise, created_at)
     VALUES (?, ?, 'Title', 'Q', 'A', 'P', ?)`,
    [ids.brief, ids.opportunity, now()]
  );
  storage.run(
    `INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at)
     VALUES (?, ?, 1, 'Body.', '[]', ?)`,
    [ids.script, ids.brief, now()]
  );
  storage.run(
    `INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at)
     VALUES (?, ?, ?, 'FINAL_COMPLIANCE', ?)`,
    [ids.cv, ids.brief, ids.script, now()]
  );
  storage.run(
    `INSERT INTO productions
      (id, content_version_id, script_id, artifact_type, artifact_path, artifact_checksum, manifest_json, created_at)
     VALUES (?, ?, ?, 'production_manifest_v1', '/tmp/manifest', 'manifest-chk', '{}', ?)`,
    [ids.production, ids.cv, ids.script, now()]
  );

  const artifactPath = path.join(dir, target === 'SHORT_FORM' ? 'video-short.mp4' : 'video.mp4');
  fs.writeFileSync(artifactPath, bytes);
  const checksum = sha(bytes);
  storage.run(
    `INSERT INTO media_artifacts
      (id, production_id, content_version_id, render_spec_json, render_spec_checksum, narration_path,
       narration_duration_seconds, artifact_path, artifact_checksum, duration_seconds, width, height,
       video_codec, audio_codec, created_at)
     VALUES (?, ?, ?, '{}', 'spec-chk', '/tmp/n.wav', 1, ?, ?, 1, ?, ?, 'h264', 'aac', ?)`,
    [
      ids.artifact, ids.production, ids.cv, artifactPath, checksum,
      target === 'SHORT_FORM' ? 1080 : 1280, target === 'SHORT_FORM' ? 1920 : 720, now()
    ]
  );

  let shortFormArtifactId = null;
  if (target === 'SHORT_FORM') {
    shortFormArtifactId = crypto.randomUUID();
    storage.run(
      `INSERT INTO short_form_media_artifacts
        (id, media_artifact_id, content_version_id, segment_start_seconds, segment_end_seconds,
         render_spec_json, render_spec_checksum, artifact_path, artifact_checksum, duration_seconds,
         width, height, video_codec, audio_codec, created_at)
       VALUES (?, ?, ?, 0, 1, '{}', 'spec-chk', ?, ?, 1, 1080, 1920, 'h264', 'aac', ?)`,
      [shortFormArtifactId, ids.artifact, ids.cv, artifactPath, checksum, now()]
    );
  }

  return { dir, storage, ids, artifactPath, checksum, shortFormArtifactId, target };
}

function call(fx, overrides = {}) {
  return verifyPublicationVideoQc({
    storage: fx.storage,
    contentVersionId: fx.ids.cv,
    provider: fx.target === 'SHORT_FORM' ? 'youtube_shorts' : 'youtube',
    target: fx.target,
    runId: 'run-qc',
    nowISO: now,
    runQc: passingQcGate,
    ...overrides
  });
}

function assertRefusal(result, reason) {
  assert.equal(result.authorizing, false, `expected refusal ${reason}`);
  assert.equal(result.reason, reason);
}

test('valid long-form pass authorizes and logs an authorization decision', async (t) => {
  const fx = await fixture(t);
  const result = call(fx);
  assert.equal(result.authorizing, true);
  assert.equal(result.profile, 'long_form');
  assert.equal(result.analysedSha256, fx.checksum);
  assert.equal(result.artifact.artifactPath, fx.artifactPath);
  assert.equal(
    fx.storage.get('SELECT decision FROM decision_log WHERE decision = ?', [DECISION_LOG_DECISION.VIDEO_QC_AUTHORIZED])?.decision,
    DECISION_LOG_DECISION.VIDEO_QC_AUTHORIZED
  );
});

test('VIDEO_QC=off cannot disable publication enforcement', async (t) => {
  const fx = await fixture(t);
  let seen = null;
  const result = call(fx, {
    qcOptions: { env: { ...process.env, VIDEO_QC: 'off' } },
    runQc: (file, stage, opts) => {
      seen = { file, stage, env: opts.env.VIDEO_QC };
      return passingQcGate(file, stage, opts);
    }
  });
  assert.equal(result.authorizing, true);
  assert.deepEqual(seen, { file: fx.artifactPath, stage: 'long_form', env: 'enforce' });
});

test('valid short-form pass uses the short_form profile and short-form artifact', async (t) => {
  const fx = await fixture(t, { target: 'SHORT_FORM' });
  let seen = null;
  const result = call(fx, {
    mediaArtifact: {
      id: fx.ids.artifact,
      short_form_media_artifact_id: fx.shortFormArtifactId,
      artifact_path: fx.artifactPath,
      artifact_checksum: fx.checksum
    },
    runQc: (file, stage, opts) => {
      seen = { file, stage };
      return passingQcGate(file, stage, opts);
    }
  });
  assert.equal(result.authorizing, true);
  assert.equal(result.profile, 'short_form');
  assert.deepEqual(seen, { file: fx.artifactPath, stage: 'short_form' });
});

test('provider targets select the correct QC profile for every supported provider', async (t) => {
  const cases = [
    ['youtube', 'LONGFORM', 'long_form'],
    ['facebook', 'LONGFORM', 'long_form'],
    ['youtube_shorts', 'SHORT_FORM', 'short_form'],
    ['tiktok', 'SHORT_FORM', 'short_form'],
    ['facebook_reels', 'SHORT_FORM', 'short_form']
  ];
  for (const [provider, expectedTarget, expectedProfile] of cases) {
    assert.equal(publicationTargetForProvider(provider), expectedTarget);
    const fx = await fixture(t, { target: expectedTarget });
    let seen = null;
    const mediaArtifact = expectedTarget === 'SHORT_FORM'
      ? {
        id: fx.ids.artifact,
        short_form_media_artifact_id: fx.shortFormArtifactId,
        artifact_path: fx.artifactPath,
        artifact_checksum: fx.checksum
      }
      : null;
    const result = call(fx, {
      provider,
      target: expectedTarget,
      mediaArtifact,
      runQc: (file, stage, opts) => {
        seen = { file, stage };
        return passingQcGate(file, stage, opts);
      }
    });
    assert.equal(result.authorizing, true, `${provider} should authorize with fresh passing QC`);
    assert.equal(result.profile, expectedProfile, `${provider} profile`);
    assert.deepEqual(seen, { file: fx.artifactPath, stage: expectedProfile }, `${provider} exact artifact and stage`);
  }
});

test('legacy video-qc.json / video-qc-short.json PASS reports are never trusted', async (t) => {
  const fx = await fixture(t);
  const stalePass = JSON.stringify({ verdict: 'PASS', passed: true, blocking: [], file: path.basename(fx.artifactPath) });
  fs.writeFileSync(path.join(fx.dir, 'video-qc.json'), stalePass);
  fs.writeFileSync(path.join(fx.dir, 'video-qc-short.json'), stalePass);

  // A stale PASS report does not authorize when the fresh run fails.
  assertRefusal(call(fx, { runQc: failingQcGate() }), PUBLICATION_QC_REFUSAL.FAILED);

  // A stale PASS report bound to older bytes does not authorize tampered bytes.
  fs.writeFileSync(fx.artifactPath, 'tampered after legacy report');
  assertRefusal(call(fx), PUBLICATION_QC_REFUSAL.CHECKSUM_MISMATCH);
});

test('missing artifact fails closed', async (t) => {
  const fx = await fixture(t);
  fs.rmSync(fx.artifactPath);
  assertRefusal(call(fx), PUBLICATION_QC_REFUSAL.PROCESS_FAILURE);
});

test('wrong artifact identity fails closed', async (t) => {
  const fx = await fixture(t);
  assertRefusal(call(fx, { mediaArtifactId: 'another-artifact' }), PUBLICATION_QC_REFUSAL.WRONG_ARTIFACT);
});

test('wrong artifact path fails closed', async (t) => {
  const fx = await fixture(t);
  assertRefusal(call(fx, {
    mediaArtifact: { ...fx.storage.get('SELECT * FROM media_artifacts WHERE id = ?', [fx.ids.artifact]), artifact_path: path.join(fx.dir, 'other.mp4') }
  }), PUBLICATION_QC_REFUSAL.WRONG_ARTIFACT_PATH);
});

test('database checksum mismatch fails closed', async (t) => {
  const fx = await fixture(t);
  assertRefusal(call(fx, {
    mediaArtifact: { ...fx.storage.get('SELECT * FROM media_artifacts WHERE id = ?', [fx.ids.artifact]), artifact_checksum: sha('different') }
  }), PUBLICATION_QC_REFUSAL.CHECKSUM_MISMATCH);
});

test('missing QC result fails closed', async (t) => {
  const fx = await fixture(t);
  assertRefusal(call(fx, { runQc: () => null }), PUBLICATION_QC_REFUSAL.MISSING_RESULT);
});

test('disabled QC result fails closed even though the verifier forces enforce mode', async (t) => {
  const fx = await fixture(t);
  assertRefusal(call(fx, {
    runQc: () => ({ disabled: true, blocked: false, analysedSha256: null, result: null })
  }), PUBLICATION_QC_REFUSAL.DISABLED);
});

test('failed and ERROR verdicts fail closed', async (t) => {
  const fx = await fixture(t);
  assertRefusal(call(fx, { runQc: failingQcGate({ verdict: 'FAIL' }) }), PUBLICATION_QC_REFUSAL.FAILED);
  assertRefusal(call(fx, { runQc: failingQcGate({ verdict: 'ERROR', blocking: ['analysis_failed'] }) }), PUBLICATION_QC_REFUSAL.ERROR_VERDICT);
});

test('malformed, incomplete, timeout and process-failure results fail closed', async (t) => {
  const fx = await fixture(t);
  const base = (file, stage, extra = {}) => ({
    ...passingQcGate(file, stage),
    ...extra
  });

  assertRefusal(call(fx, {
    runQc: (file, stage) => base(file, stage, { result: { ...passingQcGate(file, stage).result, blocking: ['qc_report_malformed'] } })
  }), PUBLICATION_QC_REFUSAL.MALFORMED_REPORT);
  assertRefusal(call(fx, {
    runQc: (file, stage) => base(file, stage, {
      result: { schema: VIDEO_QC_SCHEMA, verdict: 'PASS', passed: true, profile: stage, file, blocking: [] }
    })
  }), PUBLICATION_QC_REFUSAL.INCOMPLETE);
  assertRefusal(call(fx, {
    runQc: (file, stage) => base(file, stage, { result: { ...passingQcGate(file, stage).result, blocking: ['qc_timeout'] } })
  }), PUBLICATION_QC_REFUSAL.TIMEOUT);
  assertRefusal(call(fx, {
    runQc: (file, stage) => base(file, stage, { result: { ...passingQcGate(file, stage).result, blocking: ['qc_spawn_failed'] } })
  }), PUBLICATION_QC_REFUSAL.PROCESS_FAILURE);
});

test('wrong profile and wrong QC artifact path fail closed', async (t) => {
  const fx = await fixture(t, { target: 'SHORT_FORM' });
  assertRefusal(call(fx, {
    runQc: (file, stage, opts) => {
      const gate = passingQcGate(file, stage, opts);
      return { ...gate, result: { ...gate.result, profile: 'long_form' } };
    }
  }), PUBLICATION_QC_REFUSAL.WRONG_PROFILE);
  assertRefusal(call(fx, {
    runQc: (file, stage, opts) => {
      const gate = passingQcGate(file, stage, opts);
      return { ...gate, result: { ...gate.result, file: path.join(fx.dir, 'long.mp4') } };
    }
  }), PUBLICATION_QC_REFUSAL.WRONG_ARTIFACT_PATH);
});

test('byte substitution during QC fails closed', async (t) => {
  const fx = await fixture(t);
  const analysedSha256 = independentSha256(fx.artifactPath);
  assertRefusal(call(fx, {
    runQc: (file, stage, opts) => {
      fs.writeFileSync(file, Buffer.from('substituted-during-qc'));
      const gate = passingQcGate(file, stage, opts);
      // The QC report honestly identifies the bytes at analysis start; the
      // file was swapped before the verifier's post-QC rehash.
      return { ...gate, analysedSha256 };
    }
  }), PUBLICATION_QC_REFUSAL.CHANGED_DURING_QC);
});

test('DB checksum substitution after QC fails closed', async (t) => {
  const fx = await fixture(t);
  const analysedSha256 = independentSha256(fx.artifactPath);
  assertRefusal(call(fx, {
    runQc: (file, stage) => {
      fx.storage.run('UPDATE media_artifacts SET artifact_checksum = ? WHERE id = ?', [sha('substituted-db-checksum'), fx.ids.artifact]);
      return failingQcGate({ analysedSha256 })(file, stage);
    }
  }), PUBLICATION_QC_REFUSAL.CHANGED_AFTER_QC);
});

test('refusal is recorded as VIDEO_QC_NOT_AUTHORIZING', async (t) => {
  const fx = await fixture(t);
  assertRefusal(call(fx, { runQc: failingQcGate({ verdict: 'FAIL' }) }), PUBLICATION_QC_REFUSAL.FAILED);
  const row = fx.storage.get(
    'SELECT decision, reason FROM decision_log WHERE decision = ?',
    [DECISION_LOG_DECISION.VIDEO_QC_NOT_AUTHORIZING]
  );
  assert.ok(row, 'refusal decision must be logged');
  assert.match(row.reason, /VIDEO_QC_FAILED/);
});
