import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { LLMRouter } from '../../src/providers/llm/router.js';
import { GeminiProvider } from '../../src/providers/llm/GeminiProvider.js';
import { OpportunitySource } from '../../src/providers/opportunity/OpportunitySource.js';
import { ResearchSourceProvider } from '../../src/research/ResearchSourceProvider.js';
import { runAutonomousEntrypoint, RUN_FAILED_DECISION } from '../../src/index.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';

/**
 * Run 3 (2026-11-07) failed in Discovery with "All eligible LLM providers failed. Failures: gemini-free:
 * fetch failed". These tests drive the REAL entrypoint, router and GeminiProvider (its real retry loop);
 * only fetch/sleep are injected, so nothing touches the network and no real key is used.
 *
 * Contract proven: a provider failure ends the run FAILED (never left RUNNING, never a false completion),
 * with a classified RUN_FAILED record (TRANSIENT only for transport failures; a provider rejection is not
 * reported as transient), deterministic retry counts, no content rows, Discovery observations left
 * NOT_EVALUATED (non-suppressing), and a later run starts fresh and succeeds.
 */

const T0 = Date.parse('2026-03-01T00:00:00.000Z');
const STORY = { guid: 'g-1', link: 'https://news.test/one', title: 'Solar storage breakthrough' };

class Feed extends OpportunitySource {
  constructor(stories) { super(); this.stories = stories; }
  get id() { return 'static-feed'; }
  async healthCheck() { return true; }
  async fetchCandidates() { return { candidates: this.stories.map((s) => ({ ...s })), failures: [] }; }
  normalize(raw) {
    return {
      title: raw.title, description: `Description of ${raw.title}: a reasonably detailed practical description.`,
      source: 'test', sourceUrl: raw.link, sourceId: raw.guid, feedUrl: 'https://feed.test/rss', discoveredAt: new Date(T0).toISOString()
    };
  }
}
class NoCandidates extends ResearchSourceProvider {
  get id() { return 'none'; }
  async healthCheck() { return true; }
  async discoverCandidates() { return { candidates: [], failures: [] }; }
}

const PROPOSITION = JSON.stringify({
  subject: 'Solar storage', target_audience: 'Practitioners', audience_problem: 'They need reliable information.',
  core_question: 'What does this mean in practice?', gap: 'Coverage lacks a practical view.', angle: 'Practical angle.',
  differentiation: 'Concrete workflows.', commercial_relevance: 'Measurable value.', core_question_type: 'FACTUAL'
});
const ok = (text) => ({
  ok: true, status: 200, headers: { get: () => null },
  json: async () => ({ candidates: [{ content: { parts: [{ text }] }, finishReason: 'STOP' }], usageMetadata: {} }),
  text: async () => JSON.stringify({ candidates: [{ content: { parts: [{ text }] } }] })
});
const status = (code) => ({
  ok: false, status: code, headers: { get: () => null },
  json: async () => ({ error: { code, message: `HTTP ${code}` } }), text: async () => JSON.stringify({ error: { code, message: `HTTP ${code}` } })
});
// Exactly what undici throws for a reset connection.
const netError = () => new TypeError('fetch failed', { cause: Object.assign(new Error('read ECONNRESET'), { code: 'ECONNRESET' }) });

/** Real router + real GeminiProvider; `script` decides each fetch outcome in order. */
function geminiRouter(script) {
  const calls = { fetch: 0, sleeps: [] };
  const fetchImpl = markTestTransport(async () => {
    const step = script[Math.min(calls.fetch, script.length - 1)];
    calls.fetch++;
    if (step === 'NET') throw netError();
    if (typeof step === 'number') return status(step);
    return ok(PROPOSITION);
  });
  const router = new LLMRouter({
    priority: ['gemini-free'], allowPaidProviders: false,
    registry: {
      'gemini-free': () => new GeminiProvider({
        fetchImpl, apiKeyProvider: () => 'test-key-not-real',
        sleepImpl: async (ms) => { calls.sleeps.push(ms); }, pacingSleepImpl: async () => {}
      })
    }
  });
  return { router, calls };
}

const featuresFor = () => ({
  novelty: 90, competition: 10, story_potential: 90, evidence_availability: 90, production_difficulty: 10,
  audience_potential: 90, commercial_intent: 90, affiliate_potential: 90, lead_generation_potential: 90,
  product_adjacency: 90, sponsorship_potential: 90, policyRisk: 0, copyrightRisk: 0, repetitionRisk: 0
});

function env() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'entry-provider-failure-'));
  const storage = new SqliteStorageDriver({ dbPath: path.join(dir, 't.db') });
  const invoke = (llmRouter, { rawFeatures = featuresFor } = {}) => runAutonomousEntrypoint({
    storage, llmRouter, mode: 'SIMULATION',
    stageFns: { research: async () => {} },
    discovery: { opportunitySource: new Feed([STORY]), rawFeatures, topK: 1, now: () => new Date(T0) },
    research: { sourceProvider: new NoCandidates() }
  });
  return { storage, invoke, cleanup: () => { try { storage.close(); } catch { /* closed */ } fs.rmSync(dir, { recursive: true, force: true }); } };
}
const runs = (s) => s.all('SELECT * FROM system_runs ORDER BY started_at, id');
const runFailed = (s) => s.all('SELECT * FROM decision_log WHERE decision = ?', [RUN_FAILED_DECISION]);
const n = (s, t) => s.get(`SELECT COUNT(*) n FROM ${t}`).n;
function assertNoContent(s) {
  for (const t of ['opportunities', 'research_projects', 'content_briefs', 'scripts', 'content_versions', 'media_artifacts', 'gate2_compliance_records', 'publications']) {
    assert.equal(n(s, t), 0, `${t} must stay empty after a provider failure`);
  }
  assert.deepEqual(s.all('SELECT DISTINCT evaluation_outcome o FROM discovery_observations').map((r) => r.o), ['NOT_EVALUATED'], 'observations stay non-suppressing');
}

test('transient network failure, retries exhausted: run FAILED, classified TRANSIENT, deterministic retry, no content', async () => {
  const e = env();
  try {
    const { router, calls } = geminiRouter(['NET']);
    let thrown;
    await assert.rejects(e.invoke(router), (err) => { thrown = err; return /fetch failed/.test(err.message); });
    assert.equal(calls.fetch, 2, 'GeminiProvider: one network retry, exactly two attempts');
    assert.deepEqual(calls.sleeps, [1000], 'one fixed 1s backoff');
    const [run] = runs(e.storage);
    assert.equal(run.status, 'FAILED');
    assert.ok(run.finished_at, 'released, not left RUNNING');
    assert.match(run.stop_reason, /All eligible LLM providers failed/);
    const [rec] = runFailed(e.storage);
    assert.ok(rec, 'a classified RUN_FAILED record exists');
    assert.equal(rec.subject_id, run.id);
    assert.match(rec.reason, /^TRANSIENT:DISCOVERY_PIPELINE:llm_provider_failure:/);
    assert.match(rec.reason, /"causeCode":"ECONNRESET"/);
    assert.deepEqual(thrown.runFailure && { nature: thrown.runFailure.nature, phase: thrown.runFailure.phase }, { nature: 'TRANSIENT', phase: 'DISCOVERY_PIPELINE' });
    assertNoContent(e.storage);
  } finally { e.cleanup(); }
});

test('provider rejection (HTTP 400): not retried and NOT reported as transient', async () => {
  const e = env();
  try {
    const { router, calls } = geminiRouter([400]);
    await assert.rejects(e.invoke(router));
    assert.equal(calls.fetch, 1, '4xx is never retried');
    const [rec] = runFailed(e.storage);
    assert.match(rec.reason, /^UNCLASSIFIED:DISCOVERY_PIPELINE:llm_provider_failure:/);
    assert.match(rec.reason, /"status":400/);
    assert.equal(runs(e.storage)[0].status, 'FAILED');
    assertNoContent(e.storage);
  } finally { e.cleanup(); }
});

test('auth rejection (HTTP 403): classified INFRASTRUCTURE, not transient', async () => {
  const e = env();
  try {
    const { router } = geminiRouter([403]);
    await assert.rejects(e.invoke(router));
    assert.match(runFailed(e.storage)[0].reason, /^INFRASTRUCTURE:DISCOVERY_PIPELINE:/);
  } finally { e.cleanup(); }
});

test('recovery: one network failure then success is absorbed by the retry; run completes, no RUN_FAILED record', async () => {
  const e = env();
  try {
    const { router, calls } = geminiRouter(['NET', 'OK']);
    const result = await e.invoke(router);
    assert.equal(calls.fetch, 2);
    assert.equal(result.discovery.stats.selected, 1);
    const [run] = runs(e.storage);
    // Discovery recovered: no provider failure was recorded and the run was released normally. The run's final
    // status is the runner's own ADR-0028 verdict on the stubbed (no-op) Research stage -- "work attempted, none
    // succeeded" -- reported as stop_reason no_progress, never as a provider failure.
    assert.ok(run.finished_at);
    assert.equal(run.stop_reason, 'no_progress');
    assert.equal(runFailed(e.storage).length, 0, 'no RUN_FAILED record on recovery');
    assert.equal(n(e.storage, 'opportunities'), 1);
  } finally { e.cleanup(); }
});

test('after a failed run the next run starts fresh, acquires the guard and evaluates the same observations', async () => {
  const e = env();
  try {
    await assert.rejects(e.invoke(geminiRouter(['NET']).router));
    const second = await e.invoke(geminiRouter(['OK']).router);
    assert.equal(second.refused, undefined);
    const all = runs(e.storage);
    assert.equal(all.length, 2);
    assert.ok(all.every((r) => r.finished_at), 'neither run left RUNNING');
    assert.equal(runFailed(e.storage).length, 1, 'only the first run carries a provider-failure record');
    assert.equal(runFailed(e.storage)[0].subject_id, all.find((r) => /LLM providers failed/.test(r.stop_reason)).id);
    assert.equal(second.discovery.stats.selected, 1);
    assert.equal(n(e.storage, 'opportunities'), 1);
    assert.deepEqual(e.storage.all('SELECT DISTINCT evaluation_outcome o FROM discovery_observations').map((r) => r.o), ['SELECTED']);
  } finally { e.cleanup(); }
});

test('a provider failure inside feature computation fails the run (classified) instead of a false "ineligible" rejection', async () => {
  const e = env();
  try {
    const providerDown = () => { throw Object.assign(new Error('All eligible LLM providers failed. Failures: gemini-free: fetch failed'), { failures: [{ id: 'gemini-free', name: 'TypeError', causeCode: 'ECONNRESET' }] }); };
    await assert.rejects(e.invoke(geminiRouter(['OK']).router, { rawFeatures: providerDown }));
    assert.equal(runs(e.storage)[0].status, 'FAILED');
    assert.match(runFailed(e.storage)[0].reason, /^TRANSIENT:DISCOVERY_PIPELINE:/);
    assert.equal(e.storage.get("SELECT COUNT(*) n FROM decision_log WHERE reason = 'INELIGIBLE_FEATURE_COMPUTATION_FAILED'").n, 0, 'no false content rejection');
  } finally { e.cleanup(); }
});

test('unchanged: a content/parse failure in feature computation is still a per-candidate rejection and the run completes', async () => {
  const e = env();
  try {
    const malformed = () => { throw new Error('computeRawFeatures: LLM response was not valid JSON'); };
    const result = await e.invoke(geminiRouter(['OK']).router, { rawFeatures: malformed });
    assert.equal(result.discovery.stats.featureRejected, 1);
    assert.equal(runs(e.storage)[0].status, 'COMPLETED_NO_WORK');
    assert.equal(runFailed(e.storage).length, 0);
  } finally { e.cleanup(); }
});

// ---------------------------------------------------------------- non-Error thrown values
// The failure handler must never throw itself: a primitive, null, or a frozen error must reach the caller
// unchanged, and the run must still be released FAILED with a readable stop_reason and a RUN_FAILED record.
class ThrowingFeed extends Feed {
  constructor(value) { super([]); this.value = value; }
  async fetchCandidates() { throw this.value; }
}

const frozenError = Object.freeze(new Error('frozen boom'));
for (const [label, value, stopReason] of [
  ['throw "provider failed"', 'provider failed', 'non-Error thrown value (string): provider failed'],
  ['throw 123', 123, 'non-Error thrown value (number): 123'],
  ['throw null', null, 'non-Error thrown value (null): null'],
  ['throw undefined', undefined, 'non-Error thrown value (undefined): undefined'],
  ['a normal Error', new Error('discovery source exploded'), 'discovery source exploded'],
  ['a frozen Error', frozenError, 'frozen boom']
]) {
  test(`${label}: the original value reaches the caller, the run is released FAILED and RUN_FAILED is recorded`, async () => {
    const e = env();
    try {
      let caught = Symbol('not thrown');
      try {
        await runAutonomousEntrypoint({
          storage: e.storage, llmRouter: geminiRouter(['OK']).router, mode: 'SIMULATION',
          stageFns: { research: async () => {} },
          discovery: { opportunitySource: new ThrowingFeed(value), rawFeatures: featuresFor, topK: 1, now: () => new Date(T0) },
          research: { sourceProvider: new NoCandidates() }
        });
      } catch (err) {
        caught = err;
      }
      assert.ok(Object.is(caught, value), `the exact original value is rethrown (got ${String(caught)})`);
      const [run] = runs(e.storage);
      assert.equal(run.status, 'FAILED');
      assert.ok(run.finished_at, 'released, never left RUNNING');
      assert.equal(run.stop_reason, stopReason);
      const [rec] = runFailed(e.storage);
      assert.ok(rec, 'RUN_FAILED recorded');
      assert.equal(rec.subject_id, run.id);
      assert.match(rec.reason, /^UNCLASSIFIED:DISCOVERY_RSS_FETCH:not_a_provider_failure:\[\]$/);
      if (value instanceof Error && !Object.isFrozen(value)) assert.equal(value.runFailure.phase, 'DISCOVERY_RSS_FETCH');
      if (value === frozenError) assert.equal(Object.prototype.hasOwnProperty.call(frozenError, 'runFailure'), false, 'frozen error left untouched');
      // The guard was released: the next invocation acquires and runs.
      const next = await e.invoke(geminiRouter(['OK']).router);
      assert.equal(next.refused, undefined);
      assert.equal(runs(e.storage).length, 2);
    } finally { e.cleanup(); }
  });
}
