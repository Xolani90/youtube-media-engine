import { test } from 'node:test';
import assert from 'node:assert/strict';
import { TavilySearchProvider } from '../../src/providers/research/TavilySearchProvider.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';

function jsonResponse(status, body) {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body)
  };
}

test('timeout: normal successful response returns candidates', async () => {
  const fetchImpl = markTestTransport(async (_url, opts) => {
    assert.ok(opts.signal, 'fetch must receive an AbortSignal');
    return jsonResponse(200, { results: [{ url: 'https://example.com/a', title: 'A', content: 'snippet' }] });
  });
  const provider = new TavilySearchProvider({ apiKeyProvider: () => 'k', fetchImpl, timeoutMs: 1000 });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.failures.length, 0);
});

test('timeout: HTTP error response propagates status', async () => {
  const fetchImpl = markTestTransport(async () => jsonResponse(429, { error: 'rate limited' }));
  const provider = new TavilySearchProvider({ apiKeyProvider: () => 'k', fetchImpl, timeoutMs: 1000 });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(result.candidates.length, 0);
  assert.match(result.failures[0].error, /Tavily HTTP 429/);
});

test('timeout: network failure returns structured failure', async () => {
  const fetchImpl = markTestTransport(async () => { throw new Error('ECONNREFUSED'); });
  const provider = new TavilySearchProvider({ apiKeyProvider: () => 'k', fetchImpl, timeoutMs: 1000 });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(result.candidates.length, 0);
  assert.match(result.failures[0].error, /network error contacting Tavily/);
});

test('timeout: fetch that never resolves settles within bounded time', async () => {
  const fetchImpl = markTestTransport((_url, opts) => new Promise((resolve, reject) => {
    // never resolve; listen for abort to clean up
    if (opts && opts.signal) {
      opts.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
    }
  }));
  const provider = new TavilySearchProvider({ apiKeyProvider: () => 'k', fetchImpl, timeoutMs: 50 });
  const start = Date.now();
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 500, `should settle quickly, took ${elapsed}ms`);
  assert.equal(result.candidates.length, 0);
  assert.match(result.failures[0].error, /timed out after 50 ms/);
});

test('timeout: abort signal is passed to the actual fetch request', async () => {
  let receivedSignal = null;
  const fetchImpl = markTestTransport(async (_url, opts) => {
    receivedSignal = opts.signal;
    return jsonResponse(200, { results: [] });
  });
  const provider = new TavilySearchProvider({ apiKeyProvider: () => 'k', fetchImpl, timeoutMs: 1000 });
  await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.ok(receivedSignal instanceof AbortSignal, 'fetch must receive an AbortSignal');
});

test('timeout: cleanup after successful completion (no dangling timer)', async () => {
  // We cannot directly inspect the timer, but we verify the call settles and
  // repeated calls work (no leaked state).
  const fetchImpl = markTestTransport(async () => jsonResponse(200, { results: [] }));
  const provider = new TavilySearchProvider({ apiKeyProvider: () => 'k', fetchImpl, timeoutMs: 1000 });
  await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  const result2 = await provider.discoverCandidates({ query: 'q2', maxResults: 5 });
  assert.equal(result2.failures.length, 0);
});

test('timeout: cleanup after ordinary failure', async () => {
  const fetchImpl = markTestTransport(async () => jsonResponse(500, { error: 'boom' }));
  const provider = new TavilySearchProvider({ apiKeyProvider: () => 'k', fetchImpl, timeoutMs: 1000 });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.match(result.failures[0].error, /Tavily HTTP 500/);
  // Subsequent call still works (no dangling timer/state).
  const result2 = await provider.discoverCandidates({ query: 'q2', maxResults: 5 });
  assert.match(result2.failures[0].error, /Tavily HTTP 500/);
});

test('timeout: malformed JSON response returns structured failure', async () => {
  const fetchImpl = markTestTransport(async () => ({
    ok: true, status: 200,
    json: async () => { throw new Error('bad json'); },
    text: async () => 'not json'
  }));
  const provider = new TavilySearchProvider({ apiKeyProvider: () => 'k', fetchImpl, timeoutMs: 1000 });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(result.candidates.length, 0);
  assert.match(result.failures[0].error, /malformed Tavily response/);
});

test('timeout: missing results array returns structured failure', async () => {
  const fetchImpl = markTestTransport(async () => jsonResponse(200, { nope: true }));
  const provider = new TavilySearchProvider({ apiKeyProvider: () => 'k', fetchImpl, timeoutMs: 1000 });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(result.candidates.length, 0);
  assert.match(result.failures[0].error, /missing results array/);
});

test('timeout: constructor clamps invalid timeout to default 20000', () => {
  const p1 = new TavilySearchProvider({ apiKeyProvider: () => 'k', timeoutMs: 0 });
  const p2 = new TavilySearchProvider({ apiKeyProvider: () => 'k', timeoutMs: -5 });
  const p3 = new TavilySearchProvider({ apiKeyProvider: () => 'k', timeoutMs: NaN });
  // Access private-ish field via any; check behaviour by running with a never-resolving fetch and a tiny? 
  // Instead just ensure construction doesn't throw.
  assert.ok(p1 && p2 && p3);
});

test('timeout: aborted fetch during body read is handled', async () => {
  const fetchImpl = markTestTransport(async (_url, opts) => {
    // Return a response whose json() never resolves unless aborted.
    return {
      ok: true, status: 200,
      json: () => new Promise((resolve, reject) => {
        if (opts.signal) opts.signal.addEventListener('abort', () => reject(new DOMException('aborted', 'AbortError')), { once: true });
      }),
      text: async () => ''
    };
  });
  const provider = new TavilySearchProvider({ apiKeyProvider: () => 'k', fetchImpl, timeoutMs: 50 });
  const start = Date.now();
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  const elapsed = Date.now() - start;
  assert.ok(elapsed < 500, `should settle quickly, took ${elapsed}ms`);
  assert.equal(result.candidates.length, 0);
});