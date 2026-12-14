import { describe, test, mock } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { GeminiProvider } from '../../src/providers/llm/GeminiProvider.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';
import { LLMRouter } from '../../src/providers/llm/router.js';
import { extractClaims, ExtractionFailureError, EXTRACTION_PARSE_OUTCOME } from '../../src/research/claims.js';
import {
  classifyProviderError, classifyExtractionFailure, classifyFailureDetail, RESEARCH_FAILURE_NATURE as NATURE
} from '../../src/research/researchFailure.js';

/**
 * The REAL GeminiProvider timeout, with REAL undici and an in-flight request. The adapter arms
 * setTimeout(() => controller.abort(geminiTimeoutReason()), 120000). node:test mock timers drive ONLY that timer;
 * the server, fetch/undici and the abort are real. Only the URL is rewritten (Google -> local server); `init`,
 * including the adapter's own signal, reaches fetch untouched. AbortSignal.timeout() is never used.
 */
const TIMEOUT_MS = 120000; // GEMINI_REQUEST_TIMEOUT_MS (module constant, not exported)

async function withHangingServer(fn) {
  const received = [];
  let onRequest = null;
  const srv = http.createServer((req) => { received.push(req.url); onRequest?.(); req.resume(); });
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const base = `http://127.0.0.1:${srv.address().port}`;
  const nextRequest = () => new Promise((resolve) => { onRequest = resolve; });
  try { return await fn({ base, received, nextRequest }); }
  finally { srv.closeAllConnections?.(); await new Promise((r) => srv.close(r)); }
}

function makeProvider(fetchImpl) {
  let clock = 0;
  return new GeminiProvider({
    fetchImpl, apiKeyProvider: () => 'test-key',
    sleepImpl: async (ms) => { clock += ms; }, nowImpl: () => clock
  });
}

// fetchImpl that proves the request is in flight on the server BEFORE firing the adapter's armed timer.
function inFlightTimeoutFetch(srv, signals = []) {
  return markTestTransport(async (_u, init) => {
    signals.push(init.signal);
    const seen = srv.nextRequest();
    const inFlight = fetch(`${srv.base}/v1beta/models/m:generateContent`, init);
    inFlight.catch(() => {});
    await seen;
    assert.equal(init.signal.aborted, false, 'request is in flight on the server and NOT yet aborted');
    mock.timers.tick(TIMEOUT_MS - 1);
    assert.equal(init.signal.aborted, false, 'adapter timer has not fired 1 ms early');
    mock.timers.tick(1);
    assert.equal(init.signal.aborted, true, 'the adapter\'s own armed timer fired and aborted the in-flight request');
    return inFlight;
  });
}

async function realTimeoutRun(srv) {
  const signals = [];
  mock.timers.enable({ apis: ['setTimeout'] });
  try {
    const provider = makeProvider(inFlightTimeoutFetch(srv, signals));
    const error = await provider.complete({ prompt: 'p' }).then(() => null, (e) => e);
    return { error, signals, requests: srv.received.length };
  } finally { mock.timers.reset(); }
}

describe('Gemini adapter: genuine timeout (real undici, in-flight abort)', () => {
  test('timeout is controller.abort(geminiTimeoutReason()) -> DOMException TimeoutError; one bounded retry', async () => {
    await withHangingServer(async (srv) => {
      const { error, signals, requests } = await realTimeoutRun(srv);
      assert.ok(error instanceof DOMException && error instanceof Error);
      assert.equal(error.name, 'TimeoutError');
      assert.notEqual(error.name, 'AbortError');
      // The application contract is name + reason; the legacy numeric DOMException code is deliberately NOT asserted.
      assert.match(error.message, /timed out after 120000 ms/);
      assert.equal(signals.length, 2, 'one attempt + the adapter\'s single network retry');
      for (const s of signals) { assert.equal(s.aborted, true); assert.equal(s.reason.name, 'TimeoutError'); }
      assert.equal(signals.at(-1).reason, error, 'undici rethrows the abort reason unchanged');
      assert.equal(requests, 2, 'exactly two requests reached the server');
    });
  });

  test('classification: TRANSIENT directly, through LLMRouter, and through extractClaims (provider failure, not parse quality)', async () => {
    await withHangingServer(async (srv) => {
      const { error } = await realTimeoutRun(srv);
      assert.equal(classifyProviderError(error), NATURE.TRANSIENT);
      assert.equal(classifyFailureDetail({ code: error.code, status: null, name: error.name }), NATURE.TRANSIENT, 'a numeric DOMException code must not shadow the name');

      let routerError; let extractionError;
      mock.timers.enable({ apis: ['setTimeout'] });
      try {
        const router = new LLMRouter({
          priority: ['gemini-free'], allowPaidProviders: false,
          registry: { 'gemini-free': () => makeProvider(inFlightTimeoutFetch(srv)) }
        });
        routerError = await router.complete({ prompt: 'p' }).then(() => null, (e) => e);
        extractionError = await extractClaims({ sourceText: 'some source text', coreQuestion: 'Did X happen?' }, router).then(() => null, (e) => e);
      } finally { mock.timers.reset(); }

      assert.equal(routerError.failures.length, 1);
      const f = routerError.failures[0];
      assert.deepEqual({ id: f.id, name: f.name, status: f.status, causeCode: f.causeCode },
        { id: 'gemini-free', name: 'TimeoutError', status: null, causeCode: null });
      assert.equal(typeof f.code, 'number', 'numeric legacy code is carried through but is not part of the contract');
      // Working-tree router keeps the provider's ORIGINAL error (non-enumerable): identity survives the router wrapper.
      assert.ok(f.original instanceof DOMException && f.original.name === 'TimeoutError', 'original TimeoutError survives LLMRouter');
      assert.equal(Object.keys(f).includes('original'), false, 'non-enumerable: serialised/spread details are unchanged');
      assert.equal(classifyProviderError(routerError), NATURE.TRANSIENT);

      assert.ok(extractionError instanceof ExtractionFailureError);
      assert.equal(extractionError.parseOutcome, EXTRACTION_PARSE_OUTCOME.PROVIDER_FAILED);
      assert.equal(extractionError.cause.failures[0].name, 'TimeoutError');
      assert.equal(extractionError.cause.failures[0].original.name, 'TimeoutError', 'original error reachable through extractClaims');
      assert.equal(extractionError.claims, undefined, 'no claims are fabricated for a provider failure');
      assert.equal(classifyExtractionFailure(extractionError), NATURE.TRANSIENT);
    });
  });
});

describe('caller cancellation is distinct from the adapter timeout', () => {
  test('A: complete() has no caller-signal parameter; an already-aborted signal is ignored and a mocked success completes', async () => {
    const seen = [];
    const callerController = new AbortController(); callerController.abort();
    const provider = makeProvider(markTestTransport(async (_u, init) => {
      seen.push(init.signal);
      return { ok: true, status: 200, headers: { get: () => null }, json: async () => ({ candidates: [{ content: { parts: [{ text: 'ok' }] }, finishReason: 'STOP' }] }) };
    }));
    const out = await provider.complete({ prompt: 'p', signal: callerController.signal });
    assert.equal(out.text, 'ok');
    assert.equal(seen.length, 1);
    assert.notEqual(seen[0], callerController.signal);
    assert.equal(seen[0].aborted, false);
  });

  // B: FETCH-BOUNDARY SIMULATION of caller-originated cancellation (its own controller, fresh per attempt).
  // This does NOT prove or imply a caller-signal API: complete() accepts none (see test A).
  async function cancelledByCaller(srv, abortWith) {
    let calls = 0;
    const provider = makeProvider(markTestTransport(async (_u, init) => {
      calls += 1;
      const callerController = new AbortController();
      const seen = srv.nextRequest();
      const p = fetch(`${srv.base}/x`, { ...init, signal: callerController.signal }); p.catch(() => {});
      await seen; abortWith(callerController); return p;
    }));
    const error = await provider.complete({ prompt: 'p' }).then(() => null, (e) => e);
    return { error, calls };
  }

  test('B1: plain Error reason -> not retried, UNCLASSIFIED', async () => {
    await withHangingServer(async (srv) => {
      const { error, calls } = await cancelledByCaller(srv, (c) => c.abort(new Error('caller cancelled')));
      assert.equal(calls, 1); assert.equal(error.message, 'caller cancelled');
      assert.equal(classifyProviderError(error), NATURE.UNCLASSIFIED);
    });
  });

  test('B2: string reason -> not retried, no crash, UNCLASSIFIED', async () => {
    await withHangingServer(async (srv) => {
      const { error, calls } = await cancelledByCaller(srv, (c) => c.abort('stop'));
      assert.equal(calls, 1); assert.equal(error, 'stop');
      assert.doesNotThrow(() => classifyProviderError(error));
      assert.equal(classifyProviderError(error), NATURE.UNCLASSIFIED);
    });
  });

  test('B3: default abort() reason -> AbortError, not retried, UNCLASSIFIED (not TRANSIENT)', async () => {
    await withHangingServer(async (srv) => {
      const { error, calls } = await cancelledByCaller(srv, (c) => c.abort());
      assert.equal(error.name, 'AbortError');
      assert.notEqual(error.name, 'TimeoutError', 'cancellation never becomes a provider timeout');
      assert.equal(calls, 1, 'a bare AbortError is deliberately not retried');
      assert.equal(classifyProviderError(error), NATURE.UNCLASSIFIED);
    });
  });
});
