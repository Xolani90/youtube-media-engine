import { test } from 'node:test';
import assert from 'node:assert/strict';
import { YouTubeAnalyticsAdapter } from '../../src/analytics/youtube/YouTubeAnalyticsAdapter.js';
import { ANALYTICS_RESULT_STATUS } from '../../src/analytics/constants.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';

/**
 * Phase 3 unit tests: YouTubeAnalyticsAdapter in isolation, via
 * dependency-injected fetch/sleep (no network, no timers) -- mirrors
 * the credentialsProvider/fetchImpl injection pattern already used by
 * ../../src/publication/youtube/YouTubeAdapter.js's own tests.
 */

function fakeCredentials() {
  return { clientId: 'client', clientSecret: 'secret', refreshToken: 'refresh' };
}

function tokenResponse() {
  return { ok: true, status: 200, json: async () => ({ access_token: 'tok' }) };
}

test('batches multiple video ids into a single request and normalizes only reported metrics', async () => {
  const calls = [];
  const fetchImpl = markTestTransport(async (url) => {
    calls.push(String(url));
    if (String(url).includes('oauth2.googleapis.com')) return tokenResponse();
    return {
      ok: true,
      status: 200,
      json: async () => ({
        columnHeaders: [{ name: 'video' }, { name: 'views' }, { name: 'likes' }],
        rows: [['vid1', 100, 5], ['vid2', 200, 10]]
      })
    };
  });
  const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });
  const result = await adapter.collect({ videoIds: ['vid1', 'vid2'], periodStart: '2026-09-01', periodEnd: '2026-09-01' });

  assert.equal(result.status, ANALYTICS_RESULT_STATUS.SUCCESS);
  assert.deepEqual(result.byVideoId.vid1, { views: 100, likes: 5 });
  assert.deepEqual(result.byVideoId.vid2, { views: 200, likes: 10 });
  assert.equal(result.byVideoId.vid1.comments, undefined, 'a metric YouTube did not report must never be fabricated');
  // Exactly one token exchange + one batched report call for TWO videos.
  assert.equal(calls.length, 2);
});

test('a video with no row in the response normalizes to null, never zero', async () => {
  const fetchImpl = markTestTransport(async (url) => {
    if (String(url).includes('oauth2')) return tokenResponse();
    return { ok: true, status: 200, json: async () => ({ columnHeaders: [{ name: 'video' }, { name: 'views' }], rows: [['vid1', 5]] }) };
  });
  const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });
  const result = await adapter.collect({ videoIds: ['vid1', 'vid2'], periodStart: '2026-09-01', periodEnd: '2026-09-01' });

  assert.equal(result.byVideoId.vid1.views, 5);
  assert.equal(result.byVideoId.vid2, null);
});

test('401/403 classify as AUTH_FAILURE and are never retried', async () => {
  let reportCalls = 0;
  const fetchImpl = markTestTransport(async (url) => {
    if (String(url).includes('oauth2')) return tokenResponse();
    reportCalls += 1;
    return { ok: false, status: 401, text: async () => 'insufficient scope' };
  });
  const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });
  const result = await adapter.collect({ videoIds: ['vid1'], periodStart: '2026-09-01', periodEnd: '2026-09-01' });

  assert.equal(result.status, ANALYTICS_RESULT_STATUS.AUTH_FAILURE);
  assert.equal(reportCalls, 1);
});

test('429 is retried a bounded number of times, then classifies as RATE_LIMITED', async () => {
  let reportCalls = 0;
  const fetchImpl = markTestTransport(async (url) => {
    if (String(url).includes('oauth2')) return tokenResponse();
    reportCalls += 1;
    return { ok: false, status: 429, text: async () => 'quota exceeded' };
  });
  const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: async () => {} });
  const result = await adapter.collect({ videoIds: ['vid1'], periodStart: '2026-09-01', periodEnd: '2026-09-01' });

  assert.equal(result.status, ANALYTICS_RESULT_STATUS.RATE_LIMITED);
  assert.equal(reportCalls, 3, 'exactly 1 initial attempt + 2 bounded retries -- never unbounded');
});

test('5xx / network errors are retried a bounded number of times, then classify as TRANSIENT_FAILURE', async () => {
  let reportCalls = 0;
  const fetchImpl = markTestTransport(async (url) => {
    if (String(url).includes('oauth2')) return tokenResponse();
    reportCalls += 1;
    return { ok: false, status: 503, text: async () => 'unavailable' };
  });
  const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: async () => {} });
  const result = await adapter.collect({ videoIds: ['vid1'], periodStart: '2026-09-01', periodEnd: '2026-09-01' });

  assert.equal(result.status, ANALYTICS_RESULT_STATUS.TRANSIENT_FAILURE);
  assert.equal(reportCalls, 3);
});

test('a malformed/rejected request (4xx other than 401/403/429) classifies as PERMANENT_FAILURE', async () => {
  const fetchImpl = markTestTransport(async (url) => {
    if (String(url).includes('oauth2')) return tokenResponse();
    return { ok: false, status: 400, text: async () => 'bad filter' };
  });
  const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });
  const result = await adapter.collect({ videoIds: ['vid1'], periodStart: '2026-09-01', periodEnd: '2026-09-01' });

  assert.equal(result.status, ANALYTICS_RESULT_STATUS.PERMANENT_FAILURE);
});

test('missing credentials classify as AUTH_FAILURE without making any network call', async () => {
  let called = false;
  const fetchImpl = markTestTransport(async () => {
    called = true;
    return { ok: true, status: 200, json: async () => ({}) };
  });
  const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: () => ({ clientId: '', clientSecret: '', refreshToken: '' }) });
  const result = await adapter.collect({ videoIds: ['vid1'], periodStart: '2026-09-01', periodEnd: '2026-09-01' });

  assert.equal(result.status, ANALYTICS_RESULT_STATUS.AUTH_FAILURE);
  assert.equal(called, false);
});

test('no video ids requested classifies as PERMANENT_FAILURE without making any network call', async () => {
  let called = false;
  const fetchImpl = markTestTransport(async () => {
    called = true;
    return { ok: true, status: 200, json: async () => ({}) };
  });
  const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });
  const result = await adapter.collect({ videoIds: [], periodStart: '2026-09-01', periodEnd: '2026-09-01' });

  assert.equal(result.status, ANALYTICS_RESULT_STATUS.PERMANENT_FAILURE);
  assert.equal(called, false);
});

test('the adapter exposes only collect() -- no publish/publishThumbnail surface exists', async () => {
  const adapter = new YouTubeAnalyticsAdapter({ fetchImpl: markTestTransport(async () => ({ ok: true, status: 200, json: async () => ({}) })) });
  assert.equal(typeof adapter.collect, 'function');
  assert.equal(adapter.publish, undefined);
  assert.equal(adapter.publishThumbnail, undefined);
});
test('request uses only documented metrics, sorts, and bounds maxResults (no impressions / CTR)', async () => {
  const calls = [];
  const fetchImpl = markTestTransport(async (url) => {
    calls.push(String(url));
    if (String(url).includes('oauth2.googleapis.com')) return tokenResponse();
    return { ok: true, status: 200, json: async () => ({ columnHeaders: [{ name: 'video' }, { name: 'views' }], rows: [['a', 1], ['b', 2]] }) };
  });
  const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });
  await adapter.collect({ videoIds: ['a', 'b'], periodStart: '2026-09-01', periodEnd: '2026-09-07' });
  const q = new URL(calls[1]).searchParams;
  assert.deepEqual(q.get('metrics').split(','), [
    'views', 'likes', 'comments', 'shares', 'estimatedMinutesWatched', 'averageViewDuration', 'averageViewPercentage'
  ]);
  assert.equal(q.get('dimensions'), 'video');
  assert.equal(q.get('sort'), '-views');
  assert.equal(q.get('maxResults'), '2');
  assert.equal(q.get('filters'), 'video==a,b');
});

test('undocumented impressions columns in a response are ignored, never copied', async () => {
  const fetchImpl = markTestTransport(async (url) => String(url).includes('oauth2') ? tokenResponse() : ({
    ok: true, status: 200,
    json: async () => ({ columnHeaders: [{ name: 'video' }, { name: 'views' }, { name: 'impressions' }], rows: [['a', 1, 999]] })
  }));
  const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });
  const r = await adapter.collect({ videoIds: ['a'], periodStart: '2026-09-01', periodEnd: '2026-09-07' });
  assert.deepEqual(r.byVideoId.a, { views: 1 });
});

test('R-4: token request uses manual redirects; every 3xx is AUTH_FAILURE and the secret body is sent exactly once, never followed', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const inits = [];
    const fetchImpl = markTestTransport(async (url, init) => {
      inits.push(init);
      return { ok: false, status, headers: { get: () => 'http://127.0.0.1:9/secret' }, json: async () => ({}), text: async () => '' };
    });
    const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });

    const result = await adapter.collect({ videoIds: ['vid1'], periodStart: '2026-09-01', periodEnd: '2026-09-01' });

    assert.equal(result.status, ANALYTICS_RESULT_STATUS.AUTH_FAILURE, `HTTP ${status}`);
    assert.match(result.errorClass, new RegExp(`token_refresh_failed_${status}`), `HTTP ${status}`);
    assert.equal(inits.length, 1, `HTTP ${status}: exactly one token request, never a follow`);
    assert.equal(inits[0].redirect, 'manual', `HTTP ${status}: redirect handling must be manual`);
    assert.match(String(inits[0].body), /client_secret=secret/, `HTTP ${status}: URLSearchParams body preserved`);
  }
});

test('R-4: report request uses manual redirects; every 3xx is a permanent failure and the Bearer token is sent exactly once, never followed', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const reportInits = [];
    const fetchImpl = markTestTransport(async (url, init) => {
      if (String(url).includes('oauth2')) return tokenResponse();
      reportInits.push(init);
      return { ok: false, status, headers: { get: () => 'http://127.0.0.1:9/secret' }, json: async () => ({}), text: async () => '' };
    });
    const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: async () => {} });

    const result = await adapter.collect({ videoIds: ['vid1'], periodStart: '2026-09-01', periodEnd: '2026-09-01' });

    assert.equal(result.status, ANALYTICS_RESULT_STATUS.PERMANENT_FAILURE, `HTTP ${status}`);
    assert.match(result.errorClass, new RegExp(`http_${status}`), `HTTP ${status}`);
    assert.equal(reportInits.length, 1, `HTTP ${status}: exactly one report request, never a follow and never retried`);
    assert.equal(reportInits[0].redirect, 'manual', `HTTP ${status}: redirect handling must be manual`);
    assert.equal(reportInits[0].headers.Authorization, 'Bearer tok', `HTTP ${status}: token sent once, to the endpoint only`);
  }
});

test('R-4: an unbranded custom transport is refused before any fetch (secret never sent)', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return tokenResponse(); };
  const adapter = new YouTubeAnalyticsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });

  const result = await adapter.collect({ videoIds: ['vid1'], periodStart: '2026-09-01', periodEnd: '2026-09-01' });

  assert.equal(result.status, ANALYTICS_RESULT_STATUS.AUTH_FAILURE);
  assert.match(result.errorClass, /unsafe_api_transport/);
  assert.equal(calls, 0, 'unbranded transport must never be invoked');
});
