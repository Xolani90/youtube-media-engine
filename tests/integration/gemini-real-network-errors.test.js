import test, { after, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { LLMRouter } from '../../src/providers/llm/router.js';
import { GeminiProvider } from '../../src/providers/llm/GeminiProvider.js';
import { OpportunitySource } from '../../src/providers/opportunity/OpportunitySource.js';
import { ResearchSourceProvider } from '../../src/research/ResearchSourceProvider.js';
import { runAutonomousEntrypoint, classifyRunFailure, RUN_FAILED_DECISION } from '../../src/index.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';

/**
 * GENUINE errors, not hand-built shapes: Node's real fetch (undici) is pointed at local sockets that refuse,
 * reset or answer with real HTTP 400/403, plus a real DNS failure and a real AbortError. Each goes through the
 * REAL GeminiProvider (its retry loop), LLMRouter, classifier and entrypoint. No Gemini endpoint and no real
 * key are contacted; only the request URL is redirected.
 *
 * Shapes observed on Node v22.23.3: TypeError("fetch failed") with cause.code ECONNREFUSED / ENOTFOUND /
 * ECONNRESET (a dual-stack refusal arrives as cause = AggregateError, still with code ECONNREFUSED);
 * an abort is AbortError with numeric code 20.
 */

const T0 = Date.parse('2026-03-01T00:00:00.000Z');
let refusedUrl; let resetUrl; let statusUrl; let resetServer; let statusServer;

before(async () => {
  const probe = net.createServer();
  await new Promise((r) => probe.listen(0, '127.0.0.1', r));
  refusedUrl = `http://127.0.0.1:${probe.address().port}/`;
  await new Promise((r) => probe.close(r)); // nothing listens there any more
  resetServer = net.createServer((s) => s.destroy());
  await new Promise((r) => resetServer.listen(0, '127.0.0.1', r));
  resetUrl = `http://127.0.0.1:${resetServer.address().port}/`;
  statusServer = http.createServer((req, res) => {
    const code = Number(new URL(req.url, 'http://x').searchParams.get('status'));
    res.writeHead(code, { 'content-type': 'application/json' });
    res.end(JSON.stringify({ error: { code, message: `HTTP ${code} from local test server` } }));
  });
  await new Promise((r) => statusServer.listen(0, '127.0.0.1', r));
  statusUrl = `http://127.0.0.1:${statusServer.address().port}/`;
});
after(() => { resetServer?.close(); statusServer?.close(); });

/** Real GeminiProvider whose request URL is redirected; `target(init)` returns the real fetch promise. */
function routerTo(target) {
  const calls = { fetch: 0 };
  const fetchImpl = markTestTransport((url, init) => { calls.fetch++; return target(init); });
  const router = new LLMRouter({
    priority: ['gemini-free'], allowPaidProviders: false,
    registry: { 'gemini-free': () => new GeminiProvider({ fetchImpl, apiKeyProvider: () => 'test-key-not-real', sleepImpl: async () => {}, pacingSleepImpl: async () => {} }) }
  });
  return { router, calls };
}

class Feed extends OpportunitySource {
  get id() { return 'static-feed'; }
  async healthCheck() { return true; }
  async fetchCandidates() { return { candidates: [{ guid: 'g-1', link: 'https://news.test/one', title: 'Solar storage breakthrough' }], failures: [] }; }
  normalize(raw) {
    return { title: raw.title, description: `Description of ${raw.title}: a reasonably detailed practical description.`, source: 'test', sourceUrl: raw.link, sourceId: raw.guid, feedUrl: 'https://feed.test/rss', discoveredAt: new Date(T0).toISOString() };
  }
}
class NoCandidates extends ResearchSourceProvider {
  get id() { return 'none'; }
  async healthCheck() { return true; }
  async discoverCandidates() { return { candidates: [], failures: [] }; }
}

async function runWith(router) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'gemini-real-net-'));
  const storage = new SqliteStorageDriver({ dbPath: path.join(dir, 't.db') });
  try {
    let caught = null;
    await runAutonomousEntrypoint({
      storage, llmRouter: router, mode: 'SIMULATION', stageFns: { research: async () => {} },
      discovery: { opportunitySource: new Feed(), rawFeatures: () => ({}), topK: 1, now: () => new Date(T0) },
      research: { sourceProvider: new NoCandidates() }
    }).catch((err) => { caught = err; });
    const run = storage.get('SELECT * FROM system_runs');
    const rec = storage.get('SELECT reason FROM decision_log WHERE decision = ?', [RUN_FAILED_DECISION]);
    return { caught, run, rec };
  } finally {
    storage.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

for (const [label, target, cause] of [
  ['connection refused', (init) => fetch(refusedUrl, init), 'ECONNREFUSED'],
  // Node 20/undici on Linux surfaces a reset as UND_ERR_SOCKET; Node 22
  // surfaces ECONNRESET. Both are the genuine reset cause.
  ['connection reset', (init) => fetch(resetUrl, init), /^(ECONNRESET|UND_ERR_SOCKET)$/],
  ['DNS failure', (init) => fetch('http://no-such-host.invalid/', init), /^(ENOTFOUND|EAI_AGAIN)$/]
]) {
  test(`genuine undici ${label}: retried once, classified TRANSIENT, original error preserved`, async () => {
    const { router, calls } = routerTo(target);
    const { caught, run, rec } = await runWith(router);
    assert.equal(calls.fetch, 2, 'one network retry');
    assert.equal(run.status, 'FAILED');
    assert.ok(run.finished_at);
    assert.match(rec.reason, /^TRANSIENT:DISCOVERY_PIPELINE:llm_provider_failure:/);
    assert.equal(caught.runFailure.nature, 'TRANSIENT');
    const [detail] = caught.failures;
    const original = detail.original;
    assert.ok(original instanceof TypeError && original.message === 'fetch failed', 'the genuine undici TypeError is kept');
    if (cause instanceof RegExp) assert.match(original.cause.code, cause); else assert.equal(original.cause.code, cause);
    assert.equal(detail.causeCode, original.cause.code, 'the classified evidence is the real cause code');
    assert.ok(!('original' in JSON.parse(JSON.stringify(detail))), 'non-enumerable: serialised detail unchanged');
  });
}

test('genuine pre-aborted caller signal (AbortSignal.abort() passed to fetch) -> bare AbortError: not retried, UNCLASSIFIED (fails closed)', async () => {
  const { router, calls } = routerTo((init) => fetch(resetUrl, { ...init, signal: AbortSignal.abort() }));
  const { caught, rec } = await runWith(router);
  assert.equal(calls.fetch, 1);
  assert.equal(caught.failures[0].name, 'AbortError');
  assert.equal(caught.failures[0].original.name, 'AbortError');
  assert.match(rec.reason, /^UNCLASSIFIED:/);
});

test('genuine HTTP 400 from a real server: not retried, NOT transient', async () => {
  const { router, calls } = routerTo((init) => fetch(`${statusUrl}?status=400`, init));
  const { caught, run, rec } = await runWith(router);
  assert.equal(calls.fetch, 1);
  assert.equal(run.status, 'FAILED');
  assert.match(rec.reason, /^UNCLASSIFIED:DISCOVERY_PIPELINE:llm_provider_failure:.*"status":400/);
  assert.notEqual(caught.runFailure.nature, 'TRANSIENT');
});

test('genuine HTTP 403 from a real server: INFRASTRUCTURE', async () => {
  const { router, calls } = routerTo((init) => fetch(`${statusUrl}?status=403`, init));
  const { rec } = await runWith(router);
  assert.equal(calls.fetch, 1);
  assert.match(rec.reason, /^INFRASTRUCTURE:DISCOVERY_PIPELINE:.*"status":403/);
});

test('missing or ambiguous evidence fails closed (never TRANSIENT)', () => {
  const via = (original) => {
    const detail = { id: 'gemini-free', error: original.message, code: original.code ?? null, status: null, finishReason: null, name: original.name, causeCode: original.cause?.code ?? null };
    return classifyRunFailure(Object.assign(new Error('All eligible LLM providers failed.'), { failures: [detail] })).nature;
  };
  assert.equal(via(new TypeError('fetch failed')), 'UNCLASSIFIED', 'fetch failed with NO cause');
  assert.equal(via(new TypeError('fetch failed', { cause: new Error('mystery') })), 'UNCLASSIFIED', 'cause without a code');
  assert.equal(via(new TypeError("Cannot read properties of undefined (reading 'x')")), 'UNCLASSIFIED', 'a programming TypeError');
  assert.equal(classifyRunFailure(Object.assign(new Error('x'), { failures: [] })).nature, 'UNCLASSIFIED', 'empty failure list');
  // Mixed: one provider transient, one rejected -> the conservative class wins.
  const mixed = Object.assign(new Error('x'), { failures: [{ id: 'a', name: 'TypeError', causeCode: 'ECONNRESET' }, { id: 'b', status: 400 }] });
  assert.equal(classifyRunFailure(mixed).nature, 'UNCLASSIFIED');
});
