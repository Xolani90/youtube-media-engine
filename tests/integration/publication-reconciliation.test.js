// B7: provider-ambiguity reconciliation using the donor-derived upload ledger.
// No provider adapter, network, credentials or live publication: the operator
// supplies evidence explicitly and the module only records it durably.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { buildReconciliationReport, recordOperatorReconciliation as recordOperatorReconciliationReal } from '../../src/publication/reconciliation.js';
import { reconcileWithQc as recordOperatorReconciliation } from '../helpers/publication-qc.js';
import { UploadReconciliationLedger, UPLOAD_LEDGER_STATUS } from '../../src/publication/uploadLedger.js';
import { failingQcGate } from '../helpers/publication-qc.js';

const now = () => '2026-11-28T03:00:00.000Z';
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');

async function setup(t, { status = 'AMBIGUOUS', failureReason = null } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'pub-reconcile-'));
  const storage = new SqliteStorageDriver({ dbPath: path.join(dir, 'db.sqlite') });
  t.after(() => {
    try { storage.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const ready = await storage.migrate();
  assert.ok(Array.isArray(ready));

  const artifactPath = path.join(dir, 'video.mp4');
  fs.writeFileSync(artifactPath, 'synthetic-video-bytes');
  const checksum = sha256('synthetic-video-bytes');
  const id = crypto.randomUUID();
  const opportunityId = crypto.randomUUID();
  const briefId = crypto.randomUUID();
  const scriptId = crypto.randomUUID();
  const cvId = crypto.randomUUID();
  const productionId = crypto.randomUUID();
  const artifactId = crypto.randomUUID();
  storage.run(`INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'T', 'fixture', ?, 'DISCOVERED')`, [opportunityId, now()]);
  storage.run(
    `INSERT INTO content_briefs
      (id, opportunity_id, working_title, core_question, target_audience, viewer_promise, hook,
       angle, narrative_structure, key_claims, counterpoints, original_insights, visual_ideas,
       monetization_opportunities, risk_assessment, created_at)
     VALUES (?, ?, 'Title', 'Q', 'A', 'P', 'H', 'N', 'S', '[]', 'C', 'I', 'V', 'M', 'R', ?)`,
    [briefId, opportunityId, now()]
  );
  storage.run(`INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, 'Body.', '[]', ?)`, [scriptId, briefId, now()]);
  storage.run(`INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, 'FINAL_COMPLIANCE', ?)`, [cvId, briefId, scriptId, now()]);
  storage.run(
    `INSERT INTO productions (id, content_version_id, script_id, artifact_type, artifact_path, artifact_checksum, manifest_json, created_at)
     VALUES (?, ?, ?, 'production_manifest_v1', '/tmp/manifest', 'deadbeef', '{}', ?)`,
    [productionId, cvId, scriptId, now()]
  );
  storage.run(
    `INSERT INTO media_artifacts
      (id, production_id, content_version_id, render_spec_json, render_spec_checksum, narration_path,
       narration_duration_seconds, artifact_path, artifact_checksum, duration_seconds, width, height,
       video_codec, audio_codec, created_at)
     VALUES (?, ?, ?, '{}', 'chk', '/tmp/n.wav', 1, ?, ?, 1, 1280, 720, 'h264', 'aac', ?)`,
    [artifactId, productionId, cvId, artifactPath, checksum, now()]
  );
  storage.run(
    `INSERT INTO publications
      (id, content_version_id, media_artifact_id, provider, status, request_json, result_json,
       failure_reason, provider_state_json, attempt_count, created_at, updated_at)
     VALUES (?, ?, ?, 'youtube', ?, ?, ?, ?, ?, 1, ?, ?)`,
    [id, cvId, artifactId, status,
      JSON.stringify({ title: 'Title', description: 'D', tags: [], requestedVisibility: 'private' }),
      JSON.stringify({ status: 'AMBIGUOUS', reconciliationInfo: { note: 'timeout' } }),
      failureReason, JSON.stringify({ sessionUri: 'https://upload.test/stale', sessionSignature: 's1' }), now(), now()]
  );
  return { dir, storage, id, cvId, artifactId, artifactPath, checksum };
}

test('report surfaces ambiguous attempts with no auto-retry authority', async (t) => {
  const { storage, id, checksum } = await setup(t);
  const report = buildReconciliationReport({ storage });
  assert.equal(report.length, 1);
  assert.equal(report[0].publicationId, id);
  assert.equal(report[0].status, 'AMBIGUOUS');
  assert.equal(report[0].artifactSha256, checksum);
  assert.equal(report[0].autoRetryAllowed, false);
  assert.equal(report[0].requiresOperatorEvidence, true);
  assert.ok(report[0].providerStateJson);
});

test('missing evidence fails closed and changes nothing', async (t) => {
  const { storage, id } = await setup(t);
  const r = recordOperatorReconciliation({
    storage, publicationId: id, operator: 'owner', reason: 'checked console',
    confirmedStatus: UPLOAD_LEDGER_STATUS.SUCCESS,
    evidence: { source: 'youtube studio' }, nowISO: now
  });
  assert.equal(r.outcome, 'INVALID_REQUEST');
  assert.match(r.reason, /confirmedAt/);
  assert.equal(storage.get('SELECT status FROM publications WHERE id = ?', [id]).status, 'AMBIGUOUS');
});

test('operator-confirmed SUCCESS is durable, idempotent, and does not transition lifecycle state', async (t) => {
  const { storage, id, cvId, checksum } = await setup(t);
  const r = recordOperatorReconciliation({
    storage, publicationId: id, operator: 'owner', reason: 'video id verified in provider console',
    confirmedStatus: UPLOAD_LEDGER_STATUS.SUCCESS,
    evidence: { source: 'provider-console-fixture', confirmedAt: '2026-11-28T02:59:00.000Z', providerItemId: 'VIDEO-42', providerUrl: 'https://youtu.be/VIDEO-42' },
    nowISO: now
  });
  assert.equal(r.outcome, 'RECONCILED');
  const row = storage.get('SELECT * FROM publications WHERE id = ?', [id]);
  assert.equal(row.status, 'PUBLISHED');
  assert.equal(row.provider_item_id, 'VIDEO-42');
  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [cvId]).state, 'FINAL_COMPLIANCE');
  const ledger = new UploadReconciliationLedger(storage, { now });
  assert.equal(ledger.findConfirmed({ contentSha256: checksum, provider: 'youtube' })?.provider_item_id, 'VIDEO-42');
  const decisions = storage.all("SELECT decision FROM decision_log WHERE subject_id = ? AND decision = 'PUBLICATION_RECONCILED'", [id]);
  assert.equal(decisions.length, 1);

  const again = recordOperatorReconciliation({
    storage, publicationId: id, operator: 'owner', reason: 'duplicate attempt',
    confirmedStatus: UPLOAD_LEDGER_STATUS.SUCCESS,
    evidence: { source: 'provider-console-fixture', confirmedAt: '2026-11-28T02:59:00.000Z', providerItemId: 'DIFFERENT' },
    nowISO: now
  });
  assert.equal(again.outcome, 'ALREADY_RECONCILED');
  assert.equal(storage.get('SELECT provider_item_id FROM publications WHERE id = ?', [id]).provider_item_id, 'VIDEO-42');
  assert.equal(buildReconciliationReport({ storage }).length, 0, 'resolved row no longer needs reconciliation');
});

test('AUD-007. operator SUCCESS evidence cannot set PUBLISHED when fresh publication QC refuses', async (t) => {
  const { storage, id, cvId } = await setup(t);
  const r = recordOperatorReconciliation({
    storage, publicationId: id, operator: 'owner', reason: 'video id verified in provider console',
    confirmedStatus: UPLOAD_LEDGER_STATUS.SUCCESS,
    evidence: { source: 'provider-console-fixture', confirmedAt: '2026-11-28T02:59:00.000Z', providerItemId: 'VIDEO-99' },
    nowISO: now,
    videoQcOptions: { runQc: failingQcGate() }
  });

  assert.equal(r.outcome, 'VIDEO_QC_NOT_AUTHORIZING');
  assert.match(r.reason, /VIDEO_QC_FAILED/);
  const row = storage.get('SELECT * FROM publications WHERE id = ?', [id]);
  assert.equal(row.status, 'AMBIGUOUS', 'publication status was not changed to PUBLISHED');
  assert.equal(row.provider_item_id, null, 'unverified provider item id was not persisted');
  assert.equal(storage.get('SELECT state FROM content_versions WHERE id = ?', [cvId]).state, 'FINAL_COMPLIANCE');
  assert.equal(storage.all("SELECT id FROM decision_log WHERE subject_id = ? AND decision = 'PUBLICATION_RECONCILED'", [id]).length, 0);
  assert.equal(storage.all("SELECT id FROM decision_log WHERE subject_id = ? AND decision = 'VIDEO_QC_NOT_AUTHORIZING'", [id]).length, 1);
  assert.equal(storage.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'publication_upload_ledger'").length, 0, 'no ledger evidence was written');
  assert.equal(storage.all('SELECT * FROM stage_retry_state WHERE subject_id = ?', [id]).length, 0, 'no retry budget was consumed');
});

test('EXPLICIT_FAILURE evidence is terminal for this attempt and never becomes a retry', async (t) => {
  const { storage, id } = await setup(t);
  const r = recordOperatorReconciliation({
    storage, publicationId: id, operator: 'owner', reason: 'provider console shows definitive rejection',
    confirmedStatus: UPLOAD_LEDGER_STATUS.EXPLICIT_FAILURE,
    evidence: { source: 'provider-console-fixture', confirmedAt: '2026-11-28T02:58:00.000Z', detail: 'quotaExceeded' },
    nowISO: now
  });
  assert.equal(r.outcome, 'RECONCILED');
  const row = storage.get('SELECT * FROM publications WHERE id = ?', [id]);
  assert.equal(row.status, 'FAILED');
  assert.equal(row.failure_reason, 'OPERATOR_RECONCILED_EXPLICIT_FAILURE');
  assert.equal(row.provider_item_id, null);
  assert.equal(storage.all('SELECT * FROM stage_retry_state WHERE subject_id = ?', [id]).length, 0, 'no retry budget consumed');
});

test('AMBIGUOUS evidence preserves ambiguity and cannot downgrade a confirmed success', async (t) => {
  const { storage, id, checksum } = await setup(t);
  const ambiguous = recordOperatorReconciliation({
    storage, publicationId: id, operator: 'owner', reason: 'still cannot confirm from provider',
    confirmedStatus: UPLOAD_LEDGER_STATUS.AMBIGUOUS,
    evidence: { source: 'provider-console-fixture', confirmedAt: '2026-11-28T02:57:00.000Z', detail: 'no record found' },
    nowISO: now
  });
  assert.equal(ambiguous.outcome, 'RECONCILED');
  assert.equal(storage.get('SELECT status FROM publications WHERE id = ?', [id]).status, 'AMBIGUOUS');

  const success = recordOperatorReconciliation({
    storage, publicationId: id, operator: 'owner', reason: 'later provider confirmation',
    confirmedStatus: UPLOAD_LEDGER_STATUS.SUCCESS,
    evidence: { source: 'provider-console-fixture', confirmedAt: '2026-11-28T02:59:00.000Z', providerItemId: 'VIDEO-43' },
    nowISO: now
  });
  assert.equal(success.outcome, 'RECONCILED');
  const downgrade = recordOperatorReconciliation({
    storage, publicationId: id, operator: 'owner', reason: 'attempted downgrade',
    confirmedStatus: UPLOAD_LEDGER_STATUS.EXPLICIT_FAILURE,
    evidence: { source: 'provider-console-fixture', confirmedAt: '2026-11-28T03:00:00.000Z' },
    nowISO: now
  });
  assert.equal(downgrade.outcome, 'ALREADY_RECONCILED');
  const ledger = new UploadReconciliationLedger(storage, { now });
  assert.equal(ledger.get({ contentSha256: checksum, provider: 'youtube' }).status, UPLOAD_LEDGER_STATUS.SUCCESS);
  assert.equal(ledger.get({ contentSha256: checksum, provider: 'youtube' }).provider_item_id, 'VIDEO-43');
});
