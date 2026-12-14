import { test, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { GeminiProvider } from '../../src/providers/llm/GeminiProvider.js';
import { LLMRouter } from '../../src/providers/llm/router.js';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { ResearchSourceProvider } from '../../src/research/ResearchSourceProvider.js';
import { runResearchProject } from '../../src/research/pipeline.js';
import researchPolicy from '../../config/research_policy.json' with { type: 'json' };
import { markTestTransport } from '../../src/network/ssrfGuard.js';

// ADR-0039 (B4): resumable Research recovery. Provider/infrastructure failure
// must never masquerade as a completed (or INSUFFICIENT_EVIDENCE) result, and a
// retry must resume from the committed checkpoints without duplicating evidence.

function setup() {
  const dbPath = path.join(os.tmpdir(), `research-resume-${Date.now()}-${Math.random()}.db`);
  return { storage: new SqliteStorageDriver({ dbPath }), dbPath };
}
function cleanup(storage, dbPath) {
  storage.close();
  for (const s of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${s}`, { force: true });
}
function seed(storage) {
  const id = crypto.randomUUID();
  storage.run(
    `INSERT INTO opportunities (id, title, source, discovered_at, status, opportunity_proposition)
     VALUES (?, 'T', 'rss', ?, 'HANDED_TO_RESEARCH', ?)`,
    [id, new Date().toISOString(), JSON.stringify({
      subject: 'Acme Widget', target_audience: 'a', audience_problem: 'p', core_question: 'Did Acme launch Widget?',
      gap: 'g', angle: 'a', differentiation: 'd', commercial_relevance: 'c', core_question_type: 'FACTUAL'
    })]
  );
  return id;
}
const count = (storage, sql, params = []) => storage.get(sql, params).n;
const pageFor = (marker) => `<html><body>An independent report covering the product topic in some detail. ${marker}</body></html>`;
const fakeFetch = markTestTransport(async (url) => ({
  ok: true, status: 200, headers: { get: () => 'text/html' },
  text: async () => pageFor(String(url).includes('publisher-one') ? 'MARKERALPHA' : 'MARKERBETA')
}));


class OneSource extends ResearchSourceProvider {
  get id() { return 'one-stub'; }
  async healthCheck() { return true; }
  async discoverCandidates() { return { candidates: [{ url: 'https://publisher-one.com/a', title: 't', snippet: 's' }] }; }
}

test('real Gemini adapter timeout (real undici, in-flight abort) -> Research attempt is TRANSIENT, basis names TimeoutError, one attempt recorded, nothing extracted', async () => {
  const { storage, dbPath } = setup();
  let onRequest = null; let requests = 0;
  const srv = http.createServer((req) => { requests += 1; onRequest?.(); req.resume(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  try {
    await storage.migrate();
    const oppId = seed(storage);
    let clock = 0;
    const fetchImpl = markTestTransport(async (_u, init) => {
      const seen = new Promise((resolve) => { onRequest = resolve; });
      const inFlight = fetch(`${base}/x`, init); inFlight.catch(() => {});
      await seen;                                                // the request reached the server: genuinely in flight
      assert.equal(init.signal.aborted, false);
      mock.timers.tick(120000);                                  // the adapter's own armed setTimeout -> controller.abort(geminiTimeoutReason())
      assert.equal(init.signal.aborted, true);
      assert.equal(init.signal.reason.name, 'TimeoutError');
      return inFlight;
    });
    const registry = { 'gemini-free': () => new GeminiProvider({ fetchImpl, apiKeyProvider: () => 'k', sleepImpl: async (ms) => { clock += ms; }, nowImpl: () => clock }) };
    const router = new LLMRouter({ priority: ['gemini-free'], allowPaidProviders: false, registry });

    mock.timers.enable({ apis: ['setTimeout'] });
    let result;
    try {
      result = await runResearchProject({ storage, opportunityId: oppId, sourceProvider: new OneSource(), llmRouter: router, policy: researchPolicy, fetchImpl: fakeFetch });
    } finally { mock.timers.reset(); }

    assert.equal(result.stopReason, 'RESEARCH_TRANSIENT_FAILURE');
    assert.deepEqual(result.attemptFailure, { nature: 'TRANSIENT', basis: 'extraction:TimeoutError' });
    assert.equal(requests, 2, 'adapter: first attempt + its single network retry; the Research layer did not re-call the provider');
    assert.equal(count(storage, "SELECT COUNT(*) n FROM decision_log WHERE decision IN ('EXTRACTED','EXTRACTION_FAILED')"), 0);
    assert.equal(count(storage, 'SELECT COUNT(*) n FROM claims'), 0);
    const attempt = storage.get("SELECT * FROM stage_retry_state WHERE stage = 'RESEARCH'");
    assert.equal(attempt.attempt_count, 1, 'a genuine timeout consumes exactly one RESEARCH retry attempt');
    const logged = storage.get("SELECT reason FROM decision_log WHERE decision = 'RESEARCH_ATTEMPT_FAILED'");
    assert.equal(logged.reason, 'extraction:TimeoutError', 'the recorded evidence keeps the original error name');
    assert.equal(storage.get('SELECT status FROM research_projects').status, 'RESEARCHING', 'project stays resumable');
    assert.equal(count(storage, "SELECT COUNT(*) n FROM decision_log WHERE decision = 'RESEARCH_ATTEMPT_FAILED'"), 1, 'exactly one failed-attempt decision');
  } finally {
    srv.closeAllConnections?.(); await new Promise((r) => srv.close(r)); cleanup(storage, dbPath);
  }
});
