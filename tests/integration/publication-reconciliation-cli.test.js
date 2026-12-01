// B7: operator CLI over the donor-derived upload ledger. Provider-free: no
// network, credentials, publish call or automatic retry is exercised.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { parseArgs, runCli } from '../../scripts/reconcile-publication.js';
import { UploadReconciliationLedger } from '../../src/publication/uploadLedger.js';
import { failingQcGate, passingQcGate } from '../helpers/publication-qc.js';

const now = () => '2026-11-28T04:00:00.000Z';
const REPO_ROOT = fileURLToPath(new URL('../..', import.meta.url));
const CLI = fileURLToPath(new URL('../../scripts/reconcile-publication.js', import.meta.url));

async function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-reconcile-cli-'));
  const dbPath = path.join(dir, 'db.sqlite');
  const storage = new SqliteStorageDriver({ dbPath });
  t.after(() => {
    try { storage.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  await storage.migrate();

  const artifactPath = path.join(dir, 'video.mp4');
  fs.writeFileSync(artifactPath, 'synthetic-video-bytes');
  const checksum = crypto.createHash('sha256').update('synthetic-video-bytes').digest('hex');
  const ids = Object.fromEntries(['opportunity', 'brief', 'script', 'cv', 'production', 'artifact', 'publication'].map((k) => [k, crypto.randomUUID()]));

  storage.run(`INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'T', 'fixture', ?, 'DISCOVERED')`, [ids.opportunity, now()]);
  storage.run(
    `INSERT INTO content_briefs
      (id, opportunity_id, working_title, core_question, target_audience, viewer_promise, hook,
       angle, narrative_structure, key_claims, counterpoints, original_insights, visual_ideas,
       monetization_opportunities, risk_assessment, created_at)
     VALUES (?, ?, 'Title', 'Q', 'A', 'P', 'H', 'N', 'S', '[]', 'C', 'I', 'V', 'M', 'R', ?)`,
    [ids.brief, ids.opportunity, now()]
  );
  storage.run(`INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, 'Body.', '[]', ?)`, [ids.script, ids.brief, now()]);
  storage.run(`INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, 'FINAL_COMPLIANCE', ?)`, [ids.cv, ids.brief, ids.script, now()]);
  storage.run(
    `INSERT INTO productions (id, content_version_id, script_id, artifact_type, artifact_path, artifact_checksum, manifest_json, created_at)
     VALUES (?, ?, ?, 'production_manifest_v1', '/tmp/manifest', 'deadbeef', '{}', ?)`,
    [ids.production, ids.cv, ids.script, now()]
  );
  storage.run(
    `INSERT INTO media_artifacts
      (id, production_id, content_version_id, render_spec_json, render_spec_checksum, narration_path,
       narration_duration_seconds, artifact_path, artifact_checksum, duration_seconds, width, height,
       video_codec, audio_codec, created_at)
     VALUES (?, ?, ?, '{}', 'chk', '/tmp/n.wav', 1, ?, ?, 1, 1280, 720, 'h264', 'aac', ?)`,
    [ids.artifact, ids.production, ids.cv, artifactPath, checksum, now()]
  );
  storage.run(
    `INSERT INTO publications
      (id, content_version_id, media_artifact_id, provider, status, request_json, result_json,
       provider_state_json, attempt_count, created_at, updated_at)
     VALUES (?, ?, ?, 'youtube', 'AMBIGUOUS', ?, ?, ?, 1, ?, ?)`,
    [ids.publication, ids.cv, ids.artifact,
      JSON.stringify({ title: 'Title', description: 'D', tags: [], requestedVisibility: 'private' }),
      JSON.stringify({ status: 'AMBIGUOUS' }),
      JSON.stringify({ sessionUri: 'https://upload.test/stale' }), now(), now()]
  );
  return { dir, dbPath, storage, ids, checksum };
}

function capture() {
  const out = [];
  const err = [];
  return { out, err, stdout: (s) => out.push(s), stderr: (s) => err.push(s) };
}

test('parseArgs is strict: read-only list cannot carry evidence; apply requires explicit fields', () => {
  assert.deepEqual(parseArgs(['--list', '--json']), { list: true, json: true });
  assert.throws(() => parseArgs(['--list', '--operator', 'owner']), /read-only/);
  assert.throws(() => parseArgs(['--publication-id', 'pub']), /--operator is required/);
  assert.throws(
    () => parseArgs(['--publication-id', 'pub', '--operator', 'o', '--reason', 'r', '--confirmed-status', 'MAYBE', '--evidence-source', 's', '--confirmed-at', 't']),
    /confirmed-status/
  );
  assert.throws(() => parseArgs(['--unknown']), /unknown argument/);
});

test('CLI list is read-only and exposes no auto-retry authority', async (t) => {
  const { dbPath, storage, ids, checksum } = await setup(t);
  const io = capture();
  const code = await runCli(['--list', '--db', dbPath, '--json'], {
    stdout: io.stdout, stderr: io.stderr, nowISO: now
  });
  assert.equal(code, 0);
  assert.deepEqual(io.err, []);
  const report = JSON.parse(io.out.join('\n'));
  assert.equal(report.length, 1);
  assert.equal(report[0].publicationId, ids.publication);
  assert.equal(report[0].artifactSha256, checksum);
  assert.equal(report[0].autoRetryAllowed, false);
  assert.equal(storage.get('SELECT status FROM publications WHERE id = ?', [ids.publication]).status, 'AMBIGUOUS');
  assert.equal(storage.all('SELECT * FROM publication_upload_ledger').length, 0, 'list created no ledger rows');
});

test('CLI refuses incomplete evidence and writes nothing', async (t) => {
  const { dbPath, storage, ids } = await setup(t);
  const io = capture();
  const code = await runCli([
    '--publication-id', ids.publication, '--operator', 'owner', '--reason', 'checked console',
    '--confirmed-status', 'SUCCESS', '--evidence-source', 'provider-console-fixture', '--db', dbPath
  ], { stdout: io.stdout, stderr: io.stderr, nowISO: now });
  assert.equal(code, 2, 'missing required evidence is a usage error, not an applied reconciliation');
  assert.match(io.err.join('\n'), /usage error: --confirmed-at is required/);
  assert.equal(storage.get('SELECT status FROM publications WHERE id = ?', [ids.publication]).status, 'AMBIGUOUS');
  assert.equal(storage.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'publication_upload_ledger'").length, 0, 'refusal before evidence validation created no ledger table');
});

test('CLI applies explicit evidence durably without provider calls or lifecycle transition', async (t) => {
  const { dbPath, storage, ids, checksum } = await setup(t);
  const io = capture();
  const code = await runCli([
    '--publication-id', ids.publication, '--operator', 'owner', '--reason', 'video id verified in provider console',
    '--confirmed-status', 'SUCCESS', '--evidence-source', 'provider-console-fixture',
    '--confirmed-at', '2026-11-28T03:59:00.000Z', '--provider-item-id', 'VIDEO-99',
    '--provider-url', 'https://youtu.be/VIDEO-99', '--db', dbPath, '--json'
  ], { stdout: io.stdout, stderr: io.stderr, nowISO: now, videoQcOptions: { runQc: passingQcGate } });
  assert.equal(code, 0);
  assert.deepEqual(io.err, []);
  const result = JSON.parse(io.out.join('\n'));
  assert.equal(result.outcome, 'RECONCILED');
  assert.equal(result.publication.status, 'PUBLISHED');
  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [ids.cv]).state, 'FINAL_COMPLIANCE');
  const ledger = new UploadReconciliationLedger(storage, { now });
  assert.equal(ledger.findConfirmed({ contentSha256: checksum, provider: 'youtube' })?.provider_item_id, 'VIDEO-99');
  assert.equal(storage.all("SELECT id FROM decision_log WHERE subject_id = ? AND decision = 'PUBLICATION_RECONCILED'", [ids.publication]).length, 1);

  const io2 = capture();
  const code2 = await runCli(['--list', '--db', dbPath], { stdout: io2.stdout, stderr: io2.stderr, nowISO: now });
  assert.equal(code2, 0);
  assert.match(io2.out.join('\n'), /No publications require reconciliation/);
});

test('CLI refuses a SUCCESS reconciliation when fresh publication QC does not authorize', async (t) => {
  const { dbPath, storage, ids } = await setup(t);
  const io = capture();
  const code = await runCli([
    '--publication-id', ids.publication, '--operator', 'owner', '--reason', 'video id verified in provider console',
    '--confirmed-status', 'SUCCESS', '--evidence-source', 'provider-console-fixture',
    '--confirmed-at', '2026-11-28T03:59:00.000Z', '--provider-item-id', 'VIDEO-99',
    '--db', dbPath, '--json'
  ], { stdout: io.stdout, stderr: io.stderr, nowISO: now, videoQcOptions: { runQc: failingQcGate() } });
  assert.equal(code, 1);
  const result = JSON.parse(io.out.join('\n'));
  assert.equal(result.outcome, 'VIDEO_QC_NOT_AUTHORIZING');
  assert.match(result.reason, /VIDEO_QC_FAILED/);
  assert.equal(storage.get('SELECT status FROM publications WHERE id = ?', [ids.publication]).status, 'AMBIGUOUS');
  assert.equal(storage.all("SELECT id FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_NOT_AUTHORIZING'", [ids.publication]).length, 1);
  assert.equal(storage.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'publication_upload_ledger'").length, 0, 'no ledger evidence was written');
});

test('CLI child process exits cleanly with no unhandled rejection or orphaned handle', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-reconcile-cli-proc-'));
  const dbPath = path.join(dir, 'db.sqlite');
  try {
    const r = spawnSync(process.execPath, [CLI, '--list', '--db', dbPath], {
      cwd: REPO_ROOT, encoding: 'utf8', timeout: 30000
    });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /No publications require reconciliation/);
    assert.equal(r.stderr, '');
    assert.equal(r.error, undefined);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
