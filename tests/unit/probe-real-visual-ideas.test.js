import { test } from 'node:test';
import assert from 'node:assert/strict';
import { pixabayHits } from '../../scripts/probe-real-visual-ideas-lib.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';

// Offline regression tests for scripts/probe-real-visual-ideas.js's hardened
// Pixabay probe (scripts/probe-real-visual-ideas-lib.js). No network, no real
// key: branded test doubles only, synthetic keys only.

test('no key configured: skipped status and no fetch is attempted', async () => {
  const saved = process.env.PIXABAY_API_KEY;
  delete process.env.PIXABAY_API_KEY;
  let calls = 0;
  try {
    const fetchImpl = markTestTransport(async () => { calls++; throw new Error('must not be called'); });
    const result = await pixabayHits('some query', { fetchImpl });
    assert.deepEqual(result, { status: 'skipped (PIXABAY_API_KEY not set)' });
    assert.equal(calls, 0);
  } finally {
    if (saved !== undefined) process.env.PIXABAY_API_KEY = saved;
  }
});

test('200: request preserves key/q/per_page on the exact Pixabay host, manual redirect', async () => {
  const calls = [];
  const fetchImpl = markTestTransport(async (url, init) => {
    calls.push({ url: new URL(String(url)), init });
    return { ok: true, status: 200, json: async () => ({ total: 42 }) };
  });
  const result = await pixabayHits('solar farm', { fetchImpl, apiKey: 'test-key-123' });
  assert.deepEqual(result, { status: 'HTTP 200', total: 42 });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url.hostname, 'pixabay.com');
  assert.equal(calls[0].url.searchParams.get('key'), 'test-key-123');
  assert.equal(calls[0].url.searchParams.get('q'), 'solar farm');
  assert.equal(calls[0].url.searchParams.get('per_page'), '3');
  assert.equal(calls[0].init.redirect, 'manual');
});

test('provider HTTP errors classify as HTTP <status> (existing contract)', async () => {
  const fetchImpl = markTestTransport(async () => ({ ok: false, status: 500, json: async () => ({}) }));
  const result = await pixabayHits('q', { fetchImpl, apiKey: 'test-key-123' });
  assert.deepEqual(result, { status: 'HTTP 500' });
});

test('redirects are never followed: 301/307/308 surface as HTTP <status> in exactly one call (key never forwarded)', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const calls = [];
    const fetchImpl = markTestTransport(async (url, init) => {
      calls.push({ url: String(url), init });
      return {
        ok: false, status,
        headers: { get: () => 'http://127.0.0.1:9/secret' },
        json: async () => ({}),
      };
    });
    const result = await pixabayHits('q', { fetchImpl, apiKey: 'test-key-123' });
    assert.deepEqual(result, { status: `HTTP ${status}` }, `HTTP ${status}`);
    assert.equal(calls.length, 1, `HTTP ${status}: exactly one request, never a follow`);
    assert.equal(calls[0].init.redirect, 'manual', `HTTP ${status}`);
    assert.equal(new URL(calls[0].url).hostname, 'pixabay.com', `HTTP ${status}: only the authorised host was contacted`);
  }
});

test('an unbranded custom transport is refused before any fetch', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return { ok: true, status: 200, json: async () => ({ total: 1 }) }; };
  await assert.rejects(
    () => pixabayHits('q', { fetchImpl, apiKey: 'test-key-123' }),
    (e) => e?.code === 'SSRF_UNSAFE_TRANSPORT',
  );
  assert.equal(calls, 0);
});
