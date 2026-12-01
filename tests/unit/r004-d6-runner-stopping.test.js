import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { runAutonomousOperation } from '../../src/autonomous/runner.js';
import { EVIDENCE_VERSION_V3, RUN_STATUS } from '../../src/autonomous/runOutcome.js';

function freshStorage() {
  const dbPath = path.join(os.tmpdir(), `r004-d6-stop-${Date.now()}-${Math.random()}.db`);
  return { storage: new SqliteStorageDriver({ dbPath }), dbPath };
}
function cleanup(storage, dbPath) {
  try { storage.close(); } catch {}
  for (const f of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(f, { force: true });
}
function nowISO() { return new Date().toISOString(); }
function seedPublishable(storage) {
  const opp = crypto.randomUUID();
  storage.run(`INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'T', 'rss', ?, 'SELECTED')`, [opp, nowISO()]);
  const briefId = crypto.randomUUID();
  storage.run(`INSERT INTO content_briefs (id, opportunity_id, working_title, created_at) VALUES (?, ?, 'T', ?)`, [briefId, opp, nowISO()]);
  const scriptId = crypto.randomUUID();
  storage.run(`INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, 'Body.', '[]', ?)`, [scriptId, briefId, nowISO()]);
  const cvId = crypto.randomUUID();
  storage.run(`INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, 'FINAL_COMPLIANCE', ?)`, [cvId, briefId, scriptId, nowISO()]);
  const prodId = crypto.randomUUID();
  storage.run(`INSERT INTO productions (id, content_version_id, script_id, artifact_type, artifact_path, artifact_checksum, manifest_json, created_at) VALUES (?, ?, ?, 'production_manifest_v1', '/tmp/x', 'deadbeef', '{}', ?)`, [prodId, cvId, scriptId, nowISO()]);
  storage.run(`INSERT INTO media_artifacts (id, production_id, content_version_id, render_spec_json, render_spec_checksum, narration_path, narration_duration_seconds, artifact_path, artifact_checksum, duration_seconds, width, height, video_codec, audio_codec, created_at) VALUES (?, ?, ?, '{}', 'chk', '/tmp/n.wav', 5.0, '/tmp/v.mp4', 'chk2', 5.0, 1280, 720, 'h264', 'aac', ?)`, [crypto.randomUUID(), prodId, cvId, nowISO()]);
  return { briefId, cvId };
}
function evidenceOf(storage, runId) {
  const row = storage.get("SELECT reason FROM decision_log WHERE run_id = ? AND decision = 'RUN_COMPLETION_EVIDENCE' AND subject_type = 'system_run'", [runId]);
  return row ? JSON.parse(row.reason) : null;
}
function baseStageFns(overrides = {}) {
  const noop = async () => ({ outcome: 'NOOP' });
  return {
    research: noop, brief: noop, script: noop, 'fact-check': noop, originality: noop,
    'quality-gate': noop, production: noop, 'asset-provisioning': noop, 'rights-verification': noop,
    'media-production': noop, 'short-form-production': async () => ({ outcome: 'SHORT_FORM_NOT_SELECTED' }),
    'final-compliance': async () => ({ outcome: 'ALREADY_VALID' }), publication: async () => ({ outcome: 'NOT_YET_RENDERED' }),
    ...overrides
  };
}
function pf({ provider, contentVersionId, failureKind, outcome = 'PROVIDER_FAILURE', status = 'EXPLICIT_FAILURE', errorClass = 'PROVIDER_FAILURE', d6 = undefined, ambiguous = false, thumbnail = false, thumbnailOnly = false }) {
  return { outcome, status, provider, contentVersionId, errorClass, ambiguous, thumbnail, thumbnailOnly, d6: d6 !== undefined ? d6 : { eligible: true, failureKind } };
}

function isSuccessCall(call) {
  return call?.result?.outcome === 'PUBLISHED' || call?.result?.outcome === 'ALREADY_PUBLISHED';
}
function isFailureCall(call) {
  return call?.result?.outcome === 'PROVIDER_FAILURE';
}

test('A3: D6 fatal-stop contract is deterministic and order-independent (earlier success preserved, actual trigger, immediate stop, no fabricated failures)', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  try {
    // Seed multiple eligible items. Do NOT assume DB selection/insertion order.
    const seeded = [seedPublishable(storage), seedPublishable(storage), seedPublishable(storage), seedPublishable(storage)];
    const cvByBrief = new Map(seeded.map((s) => [s.briefId, s.cvId]));
    const seededCvIds = new Set(seeded.map((s) => s.cvId));

    // Ordered actual execution log across all publication substages.
    const publicationCalls = [];
    let fatalSeenInTest = false;

    const result = await runAutonomousOperation({
      storage,
      mode: 'SIMULATION',
      // Provider stage order is determined by this explicit array (buildStages preserves it),
      // not by DB row order. This makes "no subsequent publication substage" observable.
      publication: { providers: ['youtube', 'tiktok'] },
      failureClassification: { approvedKinds: ['K'] },
      stageFns: baseStageFns({
        publication: async (arg) => {
          // Guard: if production ever called after fatal, the test records it explicitly.
          assert.equal(fatalSeenInTest, false, 'publication called after fatal trigger was observed in test log');
          const cv = cvByBrief.get(arg.contentBriefId);
          assert.ok(cv, 'publication call must map to a seeded content version');
          assert.ok(seededCvIds.has(cv), 'publication call must target a seeded item');

          let res;
          if (arg.provider === 'youtube') {
            // Deterministic by actual execution order, not seeded ID/order:
            // first actual YouTube call succeeds; subsequent YouTube calls return
            // eligible D6 failures with same approved kind and distinct item IDs.
            const youtubeCallsSoFar = publicationCalls.filter((c) => c.provider === 'youtube').length;
            if (youtubeCallsSoFar === 0) {
              res = { outcome: 'PUBLISHED', status: 'PUBLISHED', provider: 'youtube', contentVersionId: cv };
            } else {
              res = pf({ provider: 'youtube', contentVersionId: cv, failureKind: 'K' });
            }
          } else if (arg.provider === 'tiktok') {
            // Should be unreachable if fatal stop occurs in youtube substage first.
            res = pf({ provider: 'tiktok', contentVersionId: cv, failureKind: 'K' });
          } else {
            res = { outcome: 'SKIPPED', provider: arg.provider, contentVersionId: cv };
          }

          publicationCalls.push({ provider: arg.provider, contentVersionId: cv, result: res });

          // Detect the actual fatal trigger by the tracker's real repetition threshold:
          // same provider, canonical publication stage, same approved kind, distinct item IDs.
          // The first YouTube call is success (not eligible failure). The next two distinct
          // YouTube failures with kind K establish PROVIDER_WIDE/INVOCATION_REPETITION.
          const youtubeFailures = publicationCalls.filter(
            (c) => c.provider === 'youtube' && isFailureCall(c) && c.result?.d6?.eligible === true && c.result?.d6?.failureKind === 'K'
          );
          const distinctFailedYoutubeIds = new Set(youtubeFailures.map((c) => c.contentVersionId));
          if (arg.provider === 'youtube' && isFailureCall({ result: res }) && distinctFailedYoutubeIds.size >= 2) {
            fatalSeenInTest = true;
          }
          return res;
        }
      })
    });

    const ev = evidenceOf(storage, result.runId);
    assert.ok(ev, 'RUN_COMPLETION_EVIDENCE must exist');

    // A. Actual fatal trigger / terminal evidence
    assert.equal(result.stopReason, 'd6_provider_wide_publication_failure');
    assert.equal(ev.status, RUN_STATUS.FAILED);
    assert.equal(ev.v, EVIDENCE_VERSION_V3);
    assert.equal(ev.invocationFatal.classification, 'PROVIDER_WIDE');
    assert.equal(ev.invocationFatal.scope, 'INVOCATION');
    assert.equal(ev.invocationFatal.canonicalStage, 'publication');
    assert.equal(ev.invocationFatal.provider, 'youtube');
    assert.equal(ev.invocationFatal.runId, result.runId);
    assert.equal(typeof ev.invocationFatal.triggerItemId, 'string');
    assert.ok(Array.isArray(ev.invocationFatal.distinctItemIds));
    assert.ok(ev.invocationFatal.distinctItemIds.length >= 2, 'fatal evidence must record >=2 distinct item IDs');
    assert.equal(new Set(ev.invocationFatal.distinctItemIds).size, ev.invocationFatal.distinctItemIds.length, 'distinctItemIds must be unique');
    assert.ok(ev.invocationFatal.distinctItemIds.includes(ev.invocationFatal.triggerItemId), 'trigger must be in distinctItemIds');

    // B. Earlier success preserved before actual fatal trigger (order-independent)
    const triggerIdx = publicationCalls.findIndex(
      (c) => c.provider === ev.invocationFatal.provider && c.contentVersionId === ev.invocationFatal.triggerItemId && isFailureCall(c)
    );
    assert.ok(triggerIdx >= 0, 'trigger item call must exist in actual call log');
    const triggerCall = publicationCalls[triggerIdx];
    assert.equal(triggerCall.provider, 'youtube');
    assert.equal(triggerCall.result?.d6?.eligible, true);
    assert.equal(triggerCall.result?.d6?.failureKind, 'K');

    const successCalls = publicationCalls.filter(isSuccessCall);
    assert.ok(successCalls.length >= 1, 'at least one actual publication succeeded before fatality');
    const earlierSuccessIdx = publicationCalls.findIndex(isSuccessCall);
    assert.ok(earlierSuccessIdx < triggerIdx, 'successful publication must occur before fatal trigger in actual execution order');
    const earlierSuccess = publicationCalls[earlierSuccessIdx];
    assert.equal(earlierSuccess.provider, 'youtube');
    assert.ok(seededCvIds.has(earlierSuccess.contentVersionId));

    // Trigger is the actual second distinct eligible failure for same provider/stage/kind.
    const youtubeEligibleFailuresUpToTrigger = publicationCalls
      .slice(0, triggerIdx + 1)
      .filter((c) => c.provider === 'youtube' && isFailureCall(c) && c.result?.d6?.eligible === true && c.result?.d6?.failureKind === 'K');
    const distinctFailedIdsUpToTrigger = new Set(youtubeEligibleFailuresUpToTrigger.map((c) => c.contentVersionId));
    assert.equal(distinctFailedIdsUpToTrigger.size, 2, 'trigger must be the actual 2nd distinct eligible failure for youtube/publication/K');
    assert.ok(distinctFailedIdsUpToTrigger.has(triggerCall.contentVersionId));

    // C. Immediate stop - trigger call is final publication call; no calls after it.
    assert.equal(triggerIdx, publicationCalls.length - 1, 'fatal trigger call must be the final publication call');
    assert.deepEqual(publicationCalls.slice(triggerIdx + 1), [], 'no publication calls may occur after fatal trigger');

    // No remaining items in triggering youtube substage after trigger.
    const youtubeCalls = publicationCalls.filter((c) => c.provider === 'youtube');
    assert.equal(youtubeCalls[youtubeCalls.length - 1]?.contentVersionId, ev.invocationFatal.triggerItemId);

    // No subsequent publication substages executed. Provider stage order is [youtube, tiktok]
    // as configured above; buildStages preserves that order. This is not DB row ordering.
    const tiktokCalls = publicationCalls.filter((c) => c.provider === 'tiktok');
    assert.deepEqual(tiktokCalls, [], 'no subsequent publication substage should execute after fatal');

    // D. No fabricated failures - stage counts match actual calls.
    const ytStage = ev.stages['publication:youtube'] || ev.stages.publication;
    assert.ok(ytStage, 'youtube publication stage evidence must exist');
    const actualYoutubeSuccesses = youtubeCalls.filter(isSuccessCall).length;
    const actualYoutubeFailures = youtubeCalls.filter(isFailureCall).length;
    assert.equal(ytStage.attempted, youtubeCalls.length, 'attempted count must match actual youtube calls');
    assert.equal(ytStage.succeeded, actualYoutubeSuccesses, 'success count must match actual youtube successes');
    assert.equal(ytStage.failed, actualYoutubeFailures, 'failed count must match actual youtube failures');
    assert.equal(ytStage.attempted, ytStage.succeeded + ytStage.failed + ytStage.verdicts + ytStage.skippedByPolicy);

    const tiktokStage = ev.stages['publication:tiktok'];
    if (tiktokStage) {
      assert.equal(tiktokStage.attempted, 0, 'unreached tiktok substage must not fabricate attempts');
      assert.equal(tiktokStage.failed, 0);
    }

    // No failure record refers to an unattempted item. Evidence failures carry stage/outcome only;
    // assert all recorded failures map to actual failed publication calls and no extra failures exist.
    const actualFailedOutcomes = publicationCalls.filter(isFailureCall).map((c) => ({ stage: `publication:${c.provider}`, outcome: c.result.outcome }));
    for (const f of ev.failures) {
      if (String(f.stage).startsWith('publication')) {
        assert.ok(
          actualFailedOutcomes.some((a) => a.stage === f.stage && a.outcome === f.outcome),
          `evidence failure must correspond to an actual failed call: ${JSON.stringify(f)}`
        );
      }
    }
    const publicationFailureSamples = ev.failures.filter((f) => String(f.stage).startsWith('publication'));
    assert.ok(publicationFailureSamples.length <= actualFailedOutcomes.length);

    // Later pipeline stages: publication is currently the final stage in buildStages ordering.
    // This test does not assert a post-publication stage was skipped because none exists in
    // current production ordering; runner guard coverage for stage/sweep breaks remains source-evidenced.
  } finally { cleanup(storage, dbPath); }
});

test('A3: non-fatal PROVIDER_WIDE-equivalent should not exist from tracker; only PROVIDER_WIDE+INVOCATION_REPETITION triggers fatality', async () => {
  // Single item cannot be fatal even with approved kind.
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  try {
    const a = seedPublishable(storage);
    const result = await runAutonomousOperation({
      storage, mode: 'SIMULATION', publication: { providers: ['youtube'] },
      failureClassification: { approvedKinds: ['K'] },
      stageFns: baseStageFns({ publication: async () => pf({ provider: 'youtube', contentVersionId: a.cvId, failureKind: 'K' }) })
    });
    assert.notEqual(result.stopReason, 'd6_provider_wide_publication_failure');
    assert.equal(evidenceOf(storage, result.runId).invocationFatal, undefined);
  } finally { cleanup(storage, dbPath); }
});

test('A3: provider isolation - fatal evidence belongs to one triggering provider/stage identity; other provider repetition state is not conflated', async () => {
  const { storage, dbPath } = freshStorage();
  await storage.migrate();
  try {
    // Seed multiple eligible items; no assumption about DB selection order.
    const seeded = [seedPublishable(storage), seedPublishable(storage), seedPublishable(storage), seedPublishable(storage)];
    const cvByBrief = new Map(seeded.map((s) => [s.briefId, s.cvId]));
    const seededCvIds = new Set(seeded.map((s) => s.cvId));
    const publicationCalls = [];
    let fatalSeenInTest = false;

    const result = await runAutonomousOperation({
      storage,
      mode: 'SIMULATION',
      publication: { providers: ['youtube', 'youtube_shorts'] },
      failureClassification: { approvedKinds: ['K'] },
      stageFns: baseStageFns({
        publication: async (arg) => {
          assert.equal(fatalSeenInTest, false, 'publication called after fatal trigger was observed in test log');
          const cv = cvByBrief.get(arg.contentBriefId);
          assert.ok(cv && seededCvIds.has(cv));

          // Order-independent deterministic behavior per provider:
          // first actual call for that provider succeeds; subsequent calls for that
          // provider return eligible same-kind failures with distinct item IDs.
          const providerCallsSoFar = publicationCalls.filter((c) => c.provider === arg.provider).length;
          const res = providerCallsSoFar === 0
            ? { outcome: 'PUBLISHED', status: 'PUBLISHED', provider: arg.provider, contentVersionId: cv }
            : pf({ provider: arg.provider, contentVersionId: cv, failureKind: 'K' });

          publicationCalls.push({ provider: arg.provider, contentVersionId: cv, result: res });
          const providerFailures = publicationCalls.filter(
            (c) => c.provider === arg.provider && isFailureCall(c) && c.result?.d6?.eligible === true && c.result?.d6?.failureKind === 'K'
          );
          const distinctProviderFailureIds = new Set(providerFailures.map((c) => c.contentVersionId));
          if (isFailureCall({ result: res }) && distinctProviderFailureIds.size >= 2) fatalSeenInTest = true;
          return res;
        }
      })
    });

    const ev = evidenceOf(storage, result.runId);
    assert.ok(ev);
    assert.equal(ev.status, RUN_STATUS.FAILED);
    assert.equal(result.stopReason, 'd6_provider_wide_publication_failure');
    assert.equal(ev.v, EVIDENCE_VERSION_V3);
    assert.equal(ev.invocationFatal.classification, 'PROVIDER_WIDE');
    assert.equal(ev.invocationFatal.scope, 'INVOCATION');
    assert.equal(ev.invocationFatal.canonicalStage, 'publication');
    assert.ok(['youtube', 'youtube_shorts'].includes(ev.invocationFatal.provider), 'fatal provider must be one configured provider');

    // Fatal evidence belongs to exactly one provider identity.
    const fatalProvider = ev.invocationFatal.provider;
    const otherProvider = fatalProvider === 'youtube' ? 'youtube_shorts' : 'youtube';
    assert.notEqual(fatalProvider, otherProvider);

    const fatalProviderCalls = publicationCalls.filter((c) => c.provider === fatalProvider);
    const otherProviderCalls = publicationCalls.filter((c) => c.provider === otherProvider);

    // Trigger call is the last actual publication call and belongs to fatal provider.
    const triggerIdx = publicationCalls.findIndex(
      (c) => c.provider === fatalProvider && c.contentVersionId === ev.invocationFatal.triggerItemId && isFailureCall(c)
    );
    assert.ok(triggerIdx >= 0);
    assert.equal(triggerIdx, publicationCalls.length - 1, 'trigger must be final actual publication call');

    // Fatal provider had an earlier success before trigger (order-independent).
    const fatalSuccessIdx = publicationCalls.findIndex((c) => c.provider === fatalProvider && isSuccessCall(c));
    assert.ok(fatalSuccessIdx >= 0 && fatalSuccessIdx < triggerIdx);
    assert.ok(ev.invocationFatal.distinctItemIds.every((id) => fatalProviderCalls.some((c) => c.contentVersionId === id)));

    // Provider isolation: no evidence item/failure from other provider is conflated into fatal distinct IDs.
    assert.ok(ev.invocationFatal.distinctItemIds.every((id) => !otherProviderCalls.some((c) => c.contentVersionId === id && isFailureCall(c) && c.result?.d6?.failureKind === 'K' && c.provider !== fatalProvider)));

    // The other provider may or may not have been attempted before fatal depending on stage order;
    // it must not be attempted after fatal and its failures must not be attributed to fatal provider.
    assert.deepEqual(publicationCalls.slice(triggerIdx + 1), []);
    const otherStage = ev.stages[`publication:${otherProvider}`];
    if (otherStage) {
      assert.equal(otherStage.attempted, otherProviderCalls.length);
      assert.equal(otherStage.failed, otherProviderCalls.filter(isFailureCall).length);
      assert.equal(otherStage.succeeded, otherProviderCalls.filter(isSuccessCall).length);
    }
  } finally { cleanup(storage, dbPath); }
});