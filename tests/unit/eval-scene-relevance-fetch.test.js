import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pixabaySearch, fetchImageBounded } from '../../scripts/eval-scene-relevance-fetch-lib.js';
import { markTestTransport, resolveSafeFetch, isPinnedTransport } from '../../src/network/ssrfGuard.js';

// Offline regression tests for the v1 eval script's hardened transport
// (scripts/eval-scene-relevance-fetch-lib.js). No network, no API key:
// every transport is a branded test double; the one pinned-contract test
// only checks resolution identity, never dials. Real DNS-pinning socket
// evidence lives in tests/unit/ssrf-pinned-transport-local.test.js.

function mockResponse({ status = 200, body = 'img-bytes', location = null, arrayBufferError = null } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (h) => (String(h).toLowerCase() === 'location' ? location : null) },
    body: { cancel: async () => { mockResponse.lastCancelled = true; } },
    arrayBuffer: async () => {
      if (arrayBufferError) throw arrayBufferError;
      return new TextEncoder().encode(body).buffer;
    },
    json: async () => ({}),
  };
}

test('transport contract: the real global fetch resolves to the DNS-pinned transport', () => {
  assert.equal(isPinnedTransport(resolveSafeFetch(globalThis.fetch)), true);
});

test('search: manual redirect is surfaced, never followed; fixed Pixabay host only', async () => {
  const calls = [];
  const fetchImpl = markTestTransport(async (url, init) => {
    calls.push({ url: String(url), init });
    return mockResponse({ status: 302, location: 'http://127.0.0.1:9/secret' });
  });
  const res = await pixabaySearch('https://pixabay.com/api/?key=test&q=x', { fetchImpl });
  assert.equal(res.status, 302);
  assert.equal(calls.length, 1, 'redirect target must never be contacted');
  assert.equal(calls[0].init.redirect, 'manual');
  assert.equal(new URL(calls[0].url).hostname, 'pixabay.com');
});

test('image download: allowlisted 200 returns exact bytes in one manual call', async () => {
  const inits = [];
  const fetchImpl = markTestTransport(async (url, init) => {
    inits.push(init);
    return mockResponse({ status: 200, body: 'jpeg-bytes' });
  });
  const buf = await fetchImageBounded('https://cdn.pixabay.com/photo/1.jpg', { fetchImpl });
  assert.equal(buf.toString('utf8'), 'jpeg-bytes');
  assert.equal(inits.length, 1);
  assert.equal(inits[0].redirect, 'manual');
});

test('image download: unauthorised initial hosts are rejected before any fetch', async () => {
  let calls = 0;
  const fetchImpl = markTestTransport(async () => { calls++; return mockResponse({}); });
  for (const bad of [
    'https://evil.example.com/x.jpg',
    'https://cdn.pixabay.com.evil.example.com/x.jpg',
    'https://pixabay.com.evil.example.com/x.jpg',
    'http://cdn.pixabay.com/x.jpg',
    'https://user:pass@cdn.pixabay.com/x.jpg',
    'https://cdn.pixabay.com:8443/x.jpg',
    'https://127.0.0.1/x.jpg',
    'https://169.254.169.254/latest/meta-data/',
    'https://[::1]/x.jpg',
  ]) {
    await assert.rejects(() => fetchImageBounded(bad, { fetchImpl }), /approved Pixabay download host/);
  }
  assert.equal(calls, 0);
});

test('image download: redirect within the allowlist is followed per-hop; body cancelled', async () => {
  mockResponse.lastCancelled = false;
  const seen = [];
  const fetchImpl = markTestTransport(async (url) => {
    seen.push(String(url));
    if (seen.length === 1) return mockResponse({ status: 307, location: 'https://pixabay.com/photo/1.jpg' });
    return mockResponse({ status: 200, body: 'final' });
  });
  const buf = await fetchImageBounded('https://cdn.pixabay.com/photo/1.jpg', { fetchImpl });
  assert.equal(buf.toString('utf8'), 'final');
  assert.deepEqual(seen, [
    'https://cdn.pixabay.com/photo/1.jpg',
    'https://pixabay.com/photo/1.jpg',
  ]);
  assert.equal(mockResponse.lastCancelled, true, 'redirect response body must be cancelled');
});

test('image download: redirect to an unauthorised host is rejected and never fetched', async () => {
  const seen = [];
  const fetchImpl = markTestTransport(async (url) => {
    seen.push(String(url));
    return mockResponse({ status: 302, location: 'https://evil.example.com/steal.jpg' });
  });
  await assert.rejects(
    () => fetchImageBounded('https://cdn.pixabay.com/photo/1.jpg', { fetchImpl }),
    /redirect to an unapproved host/,
  );
  assert.deepEqual(seen, ['https://cdn.pixabay.com/photo/1.jpg'], 'evil redirect target must never be contacted');
});

test('image download: redirect loop stops at the hop ceiling (initial + 3 hops)', async () => {
  const seen = [];
  const fetchImpl = markTestTransport(async (url) => {
    seen.push(String(url));
    return mockResponse({ status: 302, location: 'https://cdn.pixabay.com/loop.jpg' });
  });
  await assert.rejects(
    () => fetchImageBounded('https://cdn.pixabay.com/photo/1.jpg', { fetchImpl }),
    /HTTP 302/,
  );
  assert.equal(seen.length, 4, 'initial fetch plus exactly 3 followed hops');
});

test('image download: redirect without Location and HTTP errors fail closed in one call', async () => {
  let calls = 0;
  const noLocation = markTestTransport(async () => { calls++; return mockResponse({ status: 301, location: null }); });
  await assert.rejects(() => fetchImageBounded('https://cdn.pixabay.com/a.jpg', { fetchImpl: noLocation }), /HTTP 301/);
  assert.equal(calls, 1);

  const fiveHundred = markTestTransport(async () => { calls++; return mockResponse({ status: 500 }); });
  await assert.rejects(() => fetchImageBounded('https://cdn.pixabay.com/a.jpg', { fetchImpl: fiveHundred }), /HTTP 500/);
  assert.equal(calls, 2);
});

test('image download: actual-byte ceiling rejects oversized bodies', async () => {
  const fetchImpl = markTestTransport(async () => mockResponse({ status: 200, body: '12345' }));
  await assert.rejects(
    () => fetchImageBounded('https://cdn.pixabay.com/a.jpg', { fetchImpl, maxBytes: 4 }),
    /exceeds the size ceiling/,
  );
});

test('image download: partial-body failure propagates as a download failure (no partial bytes returned)', async () => {
  const fetchImpl = markTestTransport(async () => mockResponse({ status: 200, arrayBufferError: new Error('stream broke') }));
  await assert.rejects(
    () => fetchImageBounded('https://cdn.pixabay.com/a.jpg', { fetchImpl }),
    /stream broke/,
  );
});

test('image download: an unbranded custom transport is refused before any fetch', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return mockResponse({}); };
  await assert.rejects(
    () => fetchImageBounded('https://cdn.pixabay.com/a.jpg', { fetchImpl }),
    (e) => e?.code === 'SSRF_UNSAFE_TRANSPORT',
  );
  assert.equal(calls, 0);
});
