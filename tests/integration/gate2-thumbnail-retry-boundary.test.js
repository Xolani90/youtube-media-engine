import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { runFinalCompliance } from '../../src/compliance/pipeline.js';
import { evaluateGate2 } from '../../src/compliance/evaluator.js';
import { loadGate2Policy } from '../../src/compliance/policy.js';
import { Gate2ComplianceRepository } from '../../src/compliance/repository.js';
import { disposeGate2Review, DISPOSITION_OUTCOME } from '../../src/compliance/disposition.js';
import { buildEvaluationRecord } from '../../src/compliance/evaluationRecord.js';
import { runPublication as runPublicationReal } from '../../src/publication/pipeline.js';
import { runPublicationWithQc as runPublication } from '../helpers/publication-qc.js';
import { PublicationProvider } from '../../src/publication/PublicationProvider.js';
import { PUBLICATION_RESULT_STATUS } from '../../src/publication/constants.js';
import { config } from '../../src/config/index.js';
import { withGate2Fixture, uuid, nowISO } from '../helpers/gate2-rule-fixture.js';

/**
 * ADR-0032 A3: the PUBLISHED-row thumbnail retry (runPublication step 3 ->
 * attemptThumbnailUpload) re-verifies Gate 2 before D-C2 and before any write
 * or provider call. Real runPublication, real Gate 2, disposable database,
 * mock adapter that records every publish()/publishThumbnail() call. The
 * thumbnail file is a real temp file set on media_artifacts.thumbnail_path,
 * so no renderer is involved.
 */

class Adapter extends PublicationProvider {
  constructor(thumbnailResults = ['SUCCESS']) {
    super();
    this.publishCalls = 0;
    this.thumbnailCalls = [];
    this.thumbnailResults = [...thumbnailResults];
  }
  get id() { return 'youtube'; }
  async publish() {
    this.publishCalls += 1;
    return { status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'youtube', providerItemId: 'VID-1', providerUrl: 'https://youtu.be/VID-1' };
  }
  async publishThumbnail(args) {
    this.thumbnailCalls.push(args);
    const next = this.thumbnailResults.shift() ?? 'SUCCESS';
    return { status: PUBLICATION_RESULT_STATUS[next], provider: 'youtube' };
  }
}

async function run(fx, adapter, { authorized = true } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g2thumb-auth-'));
  const file = path.join(dir, 'authorized.json');
  fs.writeFileSync(file, JSON.stringify(authorized ? [`publish:youtube:${fx.contentVersionId}`] : []));
  const saved = { p: config.authorizedExternalActionsPath, m: config.runMode, a: config.autonomousEnabled };
  Object.assign(config, { authorizedExternalActionsPath: file, runMode: 'LIVE', autonomousEnabled: true });
  try {
    return await runPublication({ storage: fx.storage, contentBriefId: fx.contentBriefId, adapter });
  } finally {
    Object.assign(config, { authorizedExternalActionsPath: saved.p, runMode: saved.m, autonomousEnabled: saved.a });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

const stateOf = (fx) => fx.storage.get('SELECT state FROM content_versions WHERE id = ?', [fx.contentVersionId]).state;
const pub = (fx) => fx.storage.get('SELECT * FROM publications WHERE content_version_id = ?', [fx.contentVersionId]);
const logs = (fx, decision) => fx.storage.all('SELECT reason FROM decision_log WHERE subject_id = ? AND decision = ? ORDER BY rowid', [fx.contentVersionId, decision]).map((r) => r.reason);
const gate2 = (fx) => runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId });

/** A real thumbnail file, so the retry path has something to upload (ensureThumbnailArtifact keeps an existing one). */
function giveThumbnail(fx) {
  const thumb = path.join(fx.dir, 'thumbnail.png');
  fs.writeFileSync(thumb, Buffer.from('png-bytes'));
  fx.storage.run('UPDATE media_artifacts SET thumbnail_path = ?, thumbnail_checksum = ? WHERE id = ?', [thumb, 'thumb-chk', fx.mediaArtifactId]);
  return thumb;
}

/** Genuinely published item whose first thumbnail attempt FAILED (retryable). */
async function publishedWithFailedThumbnail(fx) {
  assert.equal(gate2(fx).outcome, 'PASS');
  giveThumbnail(fx);
  const first = new Adapter(['EXPLICIT_FAILURE']);
  assert.equal((await run(fx, first)).outcome, 'PUBLISHED');
  assert.equal(first.publishCalls, 1);
  assert.equal(first.thumbnailCalls.length, 1);
  assert.equal(stateOf(fx), 'PUBLISHED');
  assert.equal(pub(fx).thumbnail_status, 'FAILED');
}

/** A publications row claiming a confirmed upload that never went through runPublication. */
function forgePublishedRow(fx) {
  fx.storage.run(
    `INSERT INTO publications (id, content_version_id, media_artifact_id, provider, status, request_json, provider_item_id, provider_url, created_at, updated_at)
     VALUES (?, ?, ?, 'youtube', 'PUBLISHED', '{}', 'FORGED-VID', 'https://youtu.be/FORGED-VID', ?, ?)`,
    [uuid(), fx.contentVersionId, fx.mediaArtifactId, nowISO(), nowISO()]
  );
}

/** Strongest compliance-record forgery without changing evidence (as in gate2-publication-boundary-e2e). */
function forgePass(fx) {
  const ev = evaluateGate2(fx.storage, fx.contentVersionId);
  const policy = loadGate2Policy();
  const createdAt = nowISO();
  const { n } = fx.storage.get('SELECT COUNT(*) AS n FROM gate2_compliance_records WHERE content_version_id = ?', [fx.contentVersionId]);
  const built = buildEvaluationRecord({
    contentVersionId: fx.contentVersionId, policyId: policy.policyId, policyVersion: policy.version, ruleIds: policy.ruleIds,
    ruleResults: ev.ruleResults.map((r) => (r.result === 'PASS' ? r : { ...r, result: 'PASS', reason: 'FORGED' })),
    decision: 'PASS', binding: ev.binding, evidence: ev.evidence, evaluatedAt: createdAt, evaluationSequence: n + 1
  });
  const r = built.record; const b = r.binding;
  fx.storage.run(
    `INSERT INTO gate2_compliance_records (id, content_version_id, decision, policy_version, rule_ids_json, rule_results_json,
       bound_content_script_id, bound_script_id, bound_script_version, bound_production_script_id, bound_media_artifact_id,
       bound_artifact_checksum, bound_working_title, bound_viewer_promise, bound_metadata_json, evidence_json, created_at,
       evaluation_json, evaluation_digest)
     VALUES (?, ?, 'PASS', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [uuid(), fx.contentVersionId, r.policy_version, JSON.stringify(r.rule_ids), JSON.stringify(r.rule_results),
      b.contentScriptId, b.scriptId, b.scriptVersion, b.productionScriptId, b.mediaArtifactId, b.artifactChecksum,
      b.workingTitle, b.viewerPromise, b.metadataJson, JSON.stringify(ev.evidence), createdAt, built.json, built.digest]
  );
}

/** Refusal contract for a thumbnail retry: no provider call, row untouched, one accurate refusal entry. */
async function expectThumbnailRefused(fx, reasonPrefix) {
  const before = pub(fx);
  const adapter = new Adapter();
  const out = await run(fx, adapter);
  assert.equal(out.outcome, 'ALREADY_PUBLISHED');
  assert.equal(adapter.thumbnailCalls.length, 0, 'publishThumbnail never called');
  assert.equal(adapter.publishCalls, 0, 'no video re-upload');
  const after = pub(fx);
  for (const k of ['thumbnail_status', 'thumbnail_attempt_count', 'thumbnail_result_json', 'thumbnail_updated_at', 'status', 'provider_item_id']) {
    assert.deepEqual(after[k], before[k], `publications.${k} untouched`);
  }
  const refusals = logs(fx, 'THUMBNAIL_GATE2_NOT_AUTHORIZING');
  assert.equal(refusals.length, 1, 'exactly one refusal recorded');
  assert.ok(refusals[0].startsWith(`thumbnail_gate2_non_authorizing_${reasonPrefix}`), refusals[0]);
  assert.equal(logs(fx, 'THUMBNAIL_AUTHORIZATION_DENIED').length, 0, 'refused before D-C2 was consulted');
}

describe('legitimate thumbnail behaviour is preserved', () => {
  test('a genuinely published item retries its FAILED thumbnail: uploaded, no second video upload', async () => {
    await withGate2Fixture(async (fx) => {
      await publishedWithFailedThumbnail(fx);
      const retry = new Adapter(['SUCCESS']);
      const out = await run(fx, retry);
      assert.equal(out.outcome, 'ALREADY_PUBLISHED');
      assert.equal(retry.publishCalls, 0);
      assert.equal(retry.thumbnailCalls.length, 1);
      assert.equal(retry.thumbnailCalls[0].videoId, 'VID-1');
      assert.equal(pub(fx).thumbnail_status, 'SUCCESS');
      assert.equal(pub(fx).thumbnail_attempt_count, 2);
      assert.equal(logs(fx, 'THUMBNAIL_GATE2_NOT_AUTHORIZING').length, 0);
      // SUCCESS is terminal for the thumbnail: a further run neither verifies nor uploads.
      const again = new Adapter();
      await run(fx, again);
      assert.equal(again.thumbnailCalls.length, 0);
    });
  });

  test('the thumbnail that follows a fresh video upload is still sent in the same run', async () => {
    await withGate2Fixture(async (fx) => {
      assert.equal(gate2(fx).outcome, 'PASS');
      giveThumbnail(fx);
      const adapter = new Adapter(['SUCCESS']);
      assert.equal((await run(fx, adapter)).outcome, 'PUBLISHED');
      assert.equal(adapter.publishCalls, 1);
      assert.equal(adapter.thumbnailCalls.length, 1);
      assert.equal(pub(fx).thumbnail_status, 'SUCCESS');
    });
  });

  test('Gate 2 passing does not bypass D-C2: an unauthorized retry is denied by authorization, not uploaded', async () => {
    await withGate2Fixture(async (fx) => {
      await publishedWithFailedThumbnail(fx);
      const adapter = new Adapter();
      await run(fx, adapter, { authorized: false });
      assert.equal(adapter.thumbnailCalls.length, 0);
      assert.equal(logs(fx, 'THUMBNAIL_AUTHORIZATION_DENIED').length, 1);
      assert.equal(logs(fx, 'THUMBNAIL_GATE2_NOT_AUTHORIZING').length, 0);
      assert.equal(pub(fx).thumbnail_status, 'FAILED', 'still retryable');
    });
  });
});

describe('thumbnail retry is refused without a currently valid Gate 2 PASS', () => {
  test('forged PUBLISHED row on an item that never passed Gate 2', async () => {
    await withGate2Fixture(async (fx) => {
      giveThumbnail(fx);
      forgePublishedRow(fx); // item still PRODUCED, no compliance record at all
      await expectThumbnailRefused(fx, 'STATE_NOT_FINAL_COMPLIANCE');
      assert.equal(stateOf(fx), 'PRODUCED');
    });
  });

  test('forged PUBLISHED row + forged PASS + forced PUBLISHED state on a failing item', async () => {
    await withGate2Fixture(async (fx) => {
      fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['  ', fx.contentBriefId]);
      giveThumbnail(fx);
      forgePass(fx);
      fx.storage.run("UPDATE content_versions SET state = 'PUBLISHED' WHERE id = ?", [fx.contentVersionId]);
      forgePublishedRow(fx);
      await expectThumbnailRefused(fx, 'EVALUATION_NOT_REPRODUCED');
    });
  });

  test('rejected item: refused at the state check; with triggers dropped and state forced, refused by Gate 2', async () => {
    await withGate2Fixture(async (fx) => {
      fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['  ', fx.contentBriefId]);
      assert.equal(gate2(fx).outcome, 'REVIEW');
      assert.equal(disposeGate2Review({ storage: fx.storage, contentVersionId: fx.contentVersionId, disposition: 'REJECTED', initiatedBy: 'reviewer', reason: 'unfit' }).outcome, DISPOSITION_OUTCOME.DISPOSED);
      giveThumbnail(fx);
      forgePublishedRow(fx);
      const adapter = new Adapter();
      const out = await run(fx, adapter);
      assert.equal(out.outcome, 'INELIGIBLE_STATE');
      assert.equal(adapter.thumbnailCalls.length, 0);

      // Unrestricted writer: drop every guard, force PUBLISHED, fix the content, append a perfect PASS.
      for (const { name } of fx.storage.all("SELECT name FROM sqlite_master WHERE type = 'trigger'")) fx.storage.run(`DROP TRIGGER "${name}"`);
      fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['You will understand the topic', fx.contentBriefId]);
      fx.storage.run("UPDATE content_versions SET state = 'PUBLISHED' WHERE id = ?", [fx.contentVersionId]);
      const ev = evaluateGate2(fx.storage, fx.contentVersionId);
      const policy = loadGate2Policy();
      new Gate2ComplianceRepository(fx.storage).append({ contentVersionId: fx.contentVersionId, decision: 'PASS', policyId: policy.policyId, policyVersion: policy.version, ruleIds: policy.ruleIds, ruleResults: ev.ruleResults, binding: ev.binding, evidence: ev.evidence });
      await expectThumbnailRefused(fx, 'REVIEW_DISPOSED');
    });
  });

  test('blocked item cannot trigger an upload', async () => {
    await withGate2Fixture(async (fx) => {
      fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['  ', fx.contentBriefId]);
      assert.equal(gate2(fx).outcome, 'REVIEW');
      assert.equal(disposeGate2Review({ storage: fx.storage, contentVersionId: fx.contentVersionId, disposition: 'BLOCKED', initiatedBy: 'reviewer', reason: 'rights concern' }).outcome, DISPOSITION_OUTCOME.DISPOSED);
      giveThumbnail(fx);
      forgePublishedRow(fx);
      const adapter = new Adapter();
      assert.equal((await run(fx, adapter)).outcome, 'INELIGIBLE_STATE');
      assert.equal(adapter.thumbnailCalls.length, 0);
      assert.equal(adapter.publishCalls, 0);
    });
  });

  test('published item whose Gate 2 evaluation is invalidated (metadata edited, then media replaced); restoring the metadata makes the retry legitimate again', async () => {
    await withGate2Fixture(async (fx) => {
      await publishedWithFailedThumbnail(fx);
      fx.storage.run('UPDATE content_briefs SET working_title = ? WHERE id = ?', ['An Edited Title', fx.contentBriefId]);
      await expectThumbnailRefused(fx, 'METADATA_BINDING_MISMATCH');

      fx.storage.run('UPDATE content_briefs SET working_title = ? WHERE id = ?', ['A Real Final Title', fx.contentBriefId]);
      const retry = new Adapter(['SUCCESS']);
      await run(fx, retry);
      assert.equal(retry.thumbnailCalls.length, 1, 'refusal left the thumbnail retryable');
      assert.equal(pub(fx).thumbnail_status, 'SUCCESS');
    });
    await withGate2Fixture(async (fx) => {
      await publishedWithFailedThumbnail(fx);
      fs.writeFileSync(fx.mediaPath, Buffer.from('substituted-after-publication'));
      await expectThumbnailRefused(fx, 'MEDIA_CHECKSUM_MISMATCH');
    });
  });

  test('a Gate 2 policy pack that cannot be loaded refuses the retry without calling the provider', async () => {
    await withGate2Fixture(async (fx) => {
      await publishedWithFailedThumbnail(fx);
      const saved = config.gate2PolicyPath;
      config.gate2PolicyPath = path.join(fx.dir, 'missing-policy.json');
      try {
        await expectThumbnailRefused(fx, 'GATE2_POLICY_LOAD_FAILURE_GATE2_POLICY_MISSING');
      } finally {
        config.gate2PolicyPath = saved;
      }
    });
  });
});
