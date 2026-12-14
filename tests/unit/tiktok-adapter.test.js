import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import http from 'node:http';
import https from 'node:https';
import { TikTokAdapter } from '../../src/publication/tiktok/TikTokAdapter.js';
import { SESSION_TLS_KEY, SESSION_TLS_CERT } from '../helpers/sessionTlsFixture.js';
import { createPinnedTransport } from '../../src/network/ssrfGuard.js';
import { PUBLICATION_RESULT_STATUS } from '../../src/publication/constants.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';

function fakeCredentials() {
  return { clientKey: 'key', clientSecret: 'secret', refreshToken: 'refresh' };
}

function tmpVideoFile() {
  const p = path.join(os.tmpdir(), `tiktok-adapter-${crypto.randomUUID()}.mp4`);
  fs.writeFileSync(p, 'fake mp4 bytes');
  return p;
}

function baseRequest(overrides = {}) {
  return {
    contentVersionId: 'cv1',
    title: 'Test title',
    description: 'Test description',
    mediaFilePath: tmpVideoFile(),
    mediaChecksum: 'chk',
    durationSeconds: 5,
    requestedPublishAt: null,
    requestedVisibility: null,
    ...overrides
  };
}

function makeFetchMock(responders) {
  return markTestTransport(async (url, init) => {
    for (const [match, respond] of responders) {
      if (url.toString().includes(match)) {
        return respond(url, init);
      }
    }
    throw new Error(`Unmocked fetch call: ${url}`);
  });
}

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

/** Listen on 443 with retry: sibling test files bind 443 in parallel child
 * processes during gate runs; transient EADDRINUSE must not flake. */
async function listen443(server) {
  for (let attempt = 0; attempt < 40; attempt++) {
    try {
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(443, '127.0.0.1', resolve);
      });
      return;
    } catch (err) {
      if (err?.code !== 'EADDRINUSE') throw err;
      await new Promise((r) => setTimeout(r, 250));
    }
  }
  throw new Error('port 443 unavailable after retries (parallel test collision)');
}

function noSleep() {
  return () => Promise.resolve();
}

test('SUCCESS: confirmed post id after init -> upload -> PUBLISH_COMPLETE status', async () => {
  const request = baseRequest();
  const fetchImpl = makeFetchMock([
    ['oauth/token', () => jsonResponse(200, { access_token: 'tok123' })],
    ['post/publish/video/init', () => jsonResponse(200, { data: { publish_id: 'pub123', upload_url: 'https://upload.example.com/session/abc' }, error: { code: 'ok' } })],
    ['upload.example.com/session/abc', () => ({ ok: false, status: 201, json: async () => ({}) })],
    ['post/publish/status/fetch', () => jsonResponse(200, { data: { status: 'PUBLISH_COMPLETE', publicaly_available_post_id: ['TT_POST_ID'] } })]
  ]);
  const adapter = new TikTokAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: noSleep() });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.SUCCESS);
  assert.equal(result.provider, 'tiktok');
  assert.equal(result.providerItemId, 'TT_POST_ID');
  assert.match(result.providerUrl, /TT_POST_ID/);

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('unsafe upload session URL: metadata upload_url from init is refused before any PUT', async () => {
  const request = baseRequest();
  const fetched = [];
  const fetchImpl = makeFetchMock([
    ['oauth/token', () => jsonResponse(200, { access_token: 'tok123' })],
    ['post/publish/video/init', () => jsonResponse(200, { data: { publish_id: 'pub123', upload_url: 'http://169.254.169.254/latest/meta-data/' }, error: { code: 'ok' } })],
  ]);
  const recordingFetch = markTestTransport(async (url, init) => { fetched.push(String(url)); return fetchImpl(url, init); });
  const adapter = new TikTokAdapter({ fetchImpl: recordingFetch, credentialsProvider: fakeCredentials, sleepImpl: noSleep() });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE);
  assert.match(result.errorClass, /unsafe_upload_session_url/);
  assert.ok(!fetched.some((u) => u.includes('169.254.169.254')), 'metadata URL must never be fetched');

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('R-1: session PUT uses manual redirects; every 3xx is an explicit failure and never followed', async () => {
  let loopbackHits = 0;
  const server = http.createServer((req, res) => { loopbackHits++; res.end('secret'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    for (const status of [301, 302, 303, 307, 308]) {
      const request = baseRequest();
      const putInits = [];
      const fetchImpl = makeFetchMock([
        ['oauth/token', () => jsonResponse(200, { access_token: 'tok123' })],
        ['post/publish/video/init', () => jsonResponse(200, { data: { publish_id: 'pub123', upload_url: 'https://upload.example.com/session/abc' }, error: { code: 'ok' } })],
        ['upload.example.com/session/abc', (url, init) => {
          putInits.push(init);
          return { ok: false, status, headers: { get: (h) => (h.toLowerCase() === 'location' ? `http://127.0.0.1:${port}/secret` : null) }, json: async () => ({}) };
        }],
      ]);
      const adapter = new TikTokAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: noSleep() });
      const result = await adapter.publish(request);
      assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, `HTTP ${status}`);
      assert.match(result.errorClass, new RegExp(`upload_rejected_${status}`));
      assert.equal(putInits.length, 1, `HTTP ${status}: exactly one PUT, never a follow`);
      assert.equal(putInits[0].redirect, 'manual', `HTTP ${status}: redirect handling must be manual`);
      fs.rmSync(request.mediaFilePath, { force: true });
    }
    assert.equal(loopbackHits, 0, 'redirect target on loopback must never be contacted');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('R-1 real socket: session PUT redirect statuses are never followed (pinned transport to loopback HTTPS)', async () => {
  let secretHits = 0;
  const secretServer = http.createServer((req, res) => { secretHits++; res.end('secret'); });
  await new Promise((resolve) => secretServer.listen(0, '127.0.0.1', resolve));
  const secretPort = secretServer.address().port;

  let currentStatus = 307;
  const sessionPuts = [];
  const sessionServer = https.createServer({ key: SESSION_TLS_KEY, cert: SESSION_TLS_CERT }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      if (req.url.includes('oauth/token')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ access_token: 'tok123' }));
        return;
      }
      if (req.url.includes('post/publish/video/init')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ data: { publish_id: 'pub123', upload_url: 'https://upload.example.com/session/abc' }, error: { code: 'ok' } }));
        return;
      }
      if (req.url === '/session/abc') {
        sessionPuts.push({ method: req.method, bodyLen: body.length, contentRange: req.headers['content-range'] });
        res.writeHead(currentStatus, { Location: `http://127.0.0.1:${secretPort}/secret` });
        res.end();
        return;
      }
      res.writeHead(404); res.end('unexpected');
    });
  });
  await listen443(sessionServer);
  try {
    // Test-only pinned transport: branded pinned, DNS stubbed to loopback,
    // private resolutions allowed ONLY here (production adapters resolve
    // the real global fetch to the strictly pinned transport instead).
    const pinnedTestTransport = createPinnedTransport({
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      allowPrivateHosts: true,
      ca: SESSION_TLS_CERT,
    });
    for (const status of [301, 302, 303, 307, 308]) {
      currentStatus = status;
      sessionPuts.length = 0;
      const request = baseRequest();
      const fileSize = fs.statSync(request.mediaFilePath).size;
      const adapter = new TikTokAdapter({ fetchImpl: pinnedTestTransport, credentialsProvider: fakeCredentials, sleepImpl: noSleep() });
      const result = await adapter.publish(request);
      assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, `HTTP ${status}`);
      assert.match(result.errorClass, new RegExp(`upload_rejected_${status}`), `HTTP ${status}`);
      assert.equal(sessionPuts.length, 1, `HTTP ${status}: exactly one PUT reached the session endpoint`);
      assert.equal(sessionPuts[0].bodyLen, fileSize, `HTTP ${status}: body sent once, to the session endpoint only`);
      fs.rmSync(request.mediaFilePath, { force: true });
    }
    assert.equal(secretHits, 0, 'redirect target must receive zero requests');
  } finally {
    sessionServer.closeAllConnections?.();
    secretServer.closeAllConnections?.();
    await new Promise((resolve) => sessionServer.close(resolve));
    await new Promise((resolve) => secretServer.close(resolve));
  }
});

test('CREDENTIALS_UNAVAILABLE: missing credentials is an explicit failure, no network call attempted', async () => {
  const request = baseRequest();
  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error('should not be called');
  };
  const adapter = new TikTokAdapter({ fetchImpl, credentialsProvider: () => ({}), sleepImpl: noSleep() });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE);
  assert.equal(result.errorClass, 'CREDENTIALS_UNAVAILABLE');
  assert.equal(result.retryable, false);
  assert.equal(called, false);

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('MEDIA_FILE_MISSING: an already-deleted artifact is an explicit failure', async () => {
  const request = baseRequest({ mediaFilePath: '/nonexistent/path/video.mp4' });
  const fetchImpl = makeFetchMock([
    ['oauth/token', () => jsonResponse(200, { access_token: 'tok123' })]
  ]);
  const adapter = new TikTokAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: noSleep() });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE);
  assert.equal(result.errorClass, 'MEDIA_FILE_MISSING');
});

test('INVALID_VISIBILITY: an unsupported requested visibility is rejected before any network call', async () => {
  const request = baseRequest({ requestedVisibility: 'unlisted' });
  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error('should not be called');
  };
  const adapter = new TikTokAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: noSleep() });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE);
  assert.equal(result.errorClass, 'INVALID_VISIBILITY');
  assert.equal(called, false);

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('EXPLICIT_FAILURE: a confirmed FAILED status is reported as explicit, not ambiguous', async () => {
  const request = baseRequest();
  const fetchImpl = makeFetchMock([
    ['oauth/token', () => jsonResponse(200, { access_token: 'tok123' })],
    ['post/publish/video/init', () => jsonResponse(200, { data: { publish_id: 'pub123', upload_url: 'https://upload.example.com/session/abc' }, error: { code: 'ok' } })],
    ['upload.example.com/session/abc', () => ({ ok: false, status: 201, json: async () => ({}) })],
    ['post/publish/status/fetch', () => jsonResponse(200, { data: { status: 'FAILED', fail_reason: 'video_format_check_failed' } })]
  ]);
  const adapter = new TikTokAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: noSleep() });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE);
  assert.match(result.errorClass, /video_format_check_failed/);

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('AMBIGUOUS: still processing after the bounded poll window is never fabricated as success', async () => {
  const request = baseRequest();
  const fetchImpl = makeFetchMock([
    ['oauth/token', () => jsonResponse(200, { access_token: 'tok123' })],
    ['post/publish/video/init', () => jsonResponse(200, { data: { publish_id: 'pub123', upload_url: 'https://upload.example.com/session/abc' }, error: { code: 'ok' } })],
    ['upload.example.com/session/abc', () => ({ ok: false, status: 201, json: async () => ({}) })],
    ['post/publish/status/fetch', () => jsonResponse(200, { data: { status: 'PROCESSING_UPLOAD' } })]
  ]);
  const adapter = new TikTokAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: noSleep(), statusPollAttempts: 2 });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.AMBIGUOUS);
  assert.equal(result.reconciliationInfo.publishId, 'pub123');

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('AMBIGUOUS: init init succeeding with a 5xx is never treated as a blind explicit failure', async () => {
  const request = baseRequest();
  const fetchImpl = makeFetchMock([
    ['oauth/token', () => jsonResponse(200, { access_token: 'tok123' })],
    ['post/publish/video/init', () => ({ ok: false, status: 503, json: async () => ({}) })]
  ]);
  const adapter = new TikTokAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: noSleep() });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.AMBIGUOUS);

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('R-1: fixed-API token request uses manual redirects; every 3xx is refused and never followed', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const request = baseRequest();
    const tokenInits = [];
    const fetchImpl = makeFetchMock([
      ['oauth/token', (url, init) => {
        tokenInits.push(init);
        return { ok: false, status, headers: { get: () => 'http://127.0.0.1:9/secret' }, json: async () => ({}) };
      }],
    ]);
    const adapter = new TikTokAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: noSleep() });

    const result = await adapter.publish(request);

    assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, `HTTP ${status}`);
    assert.equal(result.errorClass, 'CREDENTIALS_UNAVAILABLE', `HTTP ${status}: a redirected token request must not be treated as authenticated`);
    assert.equal(tokenInits.length, 1, `HTTP ${status}: exactly one token request, never a follow`);
    assert.equal(tokenInits[0].redirect, 'manual', `HTTP ${status}: redirect handling must be manual`);
    fs.rmSync(request.mediaFilePath, { force: true });
  }
});

test('R-1: fixed-API init request uses manual redirects; every 3xx is an explicit failure and no PUT is attempted', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const request = baseRequest();
    const initInits = [];
    let puts = 0;
    const fetchImpl = makeFetchMock([
      ['oauth/token', () => jsonResponse(200, { access_token: 'tok123' })],
      ['post/publish/video/init', (url, init) => {
        initInits.push(init);
        return { ok: false, status, headers: { get: () => 'http://127.0.0.1:9/secret' }, json: async () => ({}) };
      }],
      ['upload.example.com/session/abc', () => { puts++; return jsonResponse(201, {}); }],
    ]);
    const adapter = new TikTokAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: noSleep() });

    const result = await adapter.publish(request);

    assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, `HTTP ${status}`);
    assert.match(result.errorClass, new RegExp(`api_redirect_rejected_${status}`), `HTTP ${status}`);
    assert.equal(initInits.length, 1, `HTTP ${status}: exactly one init request, never a follow`);
    assert.equal(initInits[0].redirect, 'manual', `HTTP ${status}: redirect handling must be manual`);
    assert.equal(puts, 0, `HTTP ${status}: no session PUT may follow a redirected init`);
    fs.rmSync(request.mediaFilePath, { force: true });
  }
});

test('R-1: fixed-API status-fetch request uses manual redirects; a 307 is ambiguous (not followed) after a confirmed PUT', async () => {
  const request = baseRequest();
  const statusInits = [];
  const fetchImpl = makeFetchMock([
    ['oauth/token', () => jsonResponse(200, { access_token: 'tok123' })],
    ['post/publish/video/init', () => jsonResponse(200, { data: { publish_id: 'pub123', upload_url: 'https://upload.example.com/session/abc' }, error: { code: 'ok' } })],
    ['upload.example.com/session/abc', () => ({ ok: false, status: 201, json: async () => ({}) })],
    ['post/publish/status/fetch', (url, init) => {
      statusInits.push(init);
      return { ok: false, status: 307, headers: { get: () => 'http://127.0.0.1:9/secret' }, json: async () => ({}) };
    }],
  ]);
  const adapter = new TikTokAdapter({ fetchImpl, credentialsProvider: fakeCredentials, sleepImpl: noSleep() });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.AMBIGUOUS);
  assert.match(result.reconciliationInfo.note, /api_redirect_rejected_307/);
  assert.equal(statusInits.length, 1, 'exactly one status request, never a follow');
  assert.equal(statusInits[0].redirect, 'manual');

  fs.rmSync(request.mediaFilePath, { force: true });
});