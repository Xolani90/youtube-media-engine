import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { FacebookReelsAdapter } from '../../src/publication/facebook/FacebookReelsAdapter.js';
import { PUBLICATION_RESULT_STATUS } from '../../src/publication/constants.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';

function fakeCredentials() {
  return { pageId: 'page123', pageAccessToken: 'page-token' };
}

function tmpVideoFile() {
  const p = path.join(os.tmpdir(), `fb-reels-adapter-${crypto.randomUUID()}.mp4`);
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

function jsonResponse(status, body) {
  return { ok: status >= 200 && status < 300, status, json: async () => body };
}

test('SUCCESS: confirmed video id after start -> upload -> finish, with a clean status check', async () => {
  const request = baseRequest({ requestedVisibility: 'public' });
  const fetchImpl = makeFetchMock([
    ['video_reels', (url, init) => {
      const params = new URLSearchParams(init.body);
      if (params.get('upload_phase') === 'start') {
        return jsonResponse(200, { video_id: 'FBVIDEOID', upload_url: 'https://rupload.facebook.com/video-upload/FBVIDEOID' });
      }
      if (params.get('upload_phase') === 'finish') {
        assert.equal(params.get('video_state'), 'PUBLISHED');
        return jsonResponse(200, { success: true });
      }
      throw new Error(`unexpected upload_phase: ${params.get('upload_phase')}`);
    }],
    ['rupload.facebook.com', () => jsonResponse(200, { success: true })],
    ['FBVIDEOID?fields=status', () => jsonResponse(200, { status: { video_status: 'processing' } })]
  ]);
  const adapter = new FacebookReelsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.SUCCESS);
  assert.equal(result.provider, 'facebook_reels');
  assert.equal(result.providerItemId, 'FBVIDEOID');
  assert.match(result.providerUrl, /FBVIDEOID/);
  assert.equal(result.confirmedVisibility, 'public');

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('R-1: upload POST uses manual redirects; a 307 to loopback is an explicit failure, never followed', async () => {
  const request = baseRequest({ requestedVisibility: 'public' });
  const uploadInits = [];
  const fetchImpl = makeFetchMock([
    ['video_reels', (url, init) => {
      const params = new URLSearchParams(init.body);
      if (params.get('upload_phase') === 'start') {
        return jsonResponse(200, { video_id: 'FBVIDEOID', upload_url: 'https://rupload.facebook.com/video-upload/FBVIDEOID' });
      }
      throw new Error(`unexpected upload_phase: ${params.get('upload_phase')}`);
    }],
    ['rupload.facebook.com', (url, init) => {
      uploadInits.push(init);
      return { ok: false, status: 307, headers: { get: (h) => (h.toLowerCase() === 'location' ? 'http://127.0.0.1:9/secret' : null) }, json: async () => ({}) };
    }],
  ]);
  const adapter = new FacebookReelsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE);
  assert.match(result.errorClass, /upload_rejected_307/);
  assert.equal(uploadInits.length, 1, 'exactly one upload POST, never a follow');
  assert.equal(uploadInits[0].redirect, 'manual');

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('R-1 real socket: remaining redirect statuses (301/302/303/308) are explicit failures, never followed', async () => {
  const https = (await import('node:https')).default;
  const http2 = (await import('node:http')).default;
  const { SESSION_TLS_KEY, SESSION_TLS_CERT } = await import('../helpers/sessionTlsFixture.js');
  const { createPinnedTransport } = await import('../../src/network/ssrfGuard.js');
  let secretHits = 0;
  const secretServer = http2.createServer((req, res) => { secretHits++; res.end('secret'); });
  await new Promise((resolve) => secretServer.listen(0, '127.0.0.1', resolve));
  const secretPort = secretServer.address().port;

  let currentStatus = 301;
  const uploadPosts = [];
  const sessionServer = https.createServer({ key: SESSION_TLS_KEY, cert: SESSION_TLS_CERT }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks).toString();
      if (req.url.includes('video_reels') && body.includes('upload_phase=start')) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ video_id: 'FBVIDEOID', upload_url: 'https://rupload.facebook.com/video-upload/FBVIDEOID' }));
        return;
      }
      if (req.url.startsWith('/video-upload/')) {
        uploadPosts.push({ bodyLen: body.length, authorization: req.headers.authorization ?? null });
        res.writeHead(currentStatus, { Location: `http://127.0.0.1:${secretPort}/secret` });
        res.end();
        return;
      }
      res.writeHead(404); res.end('unexpected');
    });
  });
  await listen443(sessionServer);
  try {
    const pinnedTestTransport = createPinnedTransport({
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      allowPrivateHosts: true,
      ca: SESSION_TLS_CERT,
    });
    for (const status of [301, 302, 303, 307, 308]) {
      currentStatus = status;
      uploadPosts.length = 0;
      const request = baseRequest({ requestedVisibility: 'public' });
      const adapter = new FacebookReelsAdapter({ fetchImpl: pinnedTestTransport, credentialsProvider: fakeCredentials });
      const result = await adapter.publish(request);
      assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, `HTTP ${status}`);
      assert.match(result.errorClass, new RegExp(`upload_rejected_${status}`), `HTTP ${status}`);
      assert.equal(uploadPosts.length, 1, `HTTP ${status}: exactly one upload POST`);
      assert.ok(uploadPosts[0].authorization, `HTTP ${status}: OAuth header reached session endpoint only`);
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

test('CREDENTIALS_UNAVAILABLE: missing page credentials is an explicit failure, no network call attempted', async () => {
  const request = baseRequest();
  let called = false;
  const fetchImpl = async () => {
    called = true;
    throw new Error('should not be called');
  };
  const adapter = new FacebookReelsAdapter({ fetchImpl, credentialsProvider: () => ({}) });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE);
  assert.equal(result.errorClass, 'CREDENTIALS_UNAVAILABLE');
  assert.equal(called, false);

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('MEDIA_FILE_MISSING: an already-deleted artifact is an explicit failure', async () => {
  const request = baseRequest({ mediaFilePath: '/nonexistent/path/video.mp4' });
  const adapter = new FacebookReelsAdapter({ fetchImpl: async () => { throw new Error('should not be called'); }, credentialsProvider: fakeCredentials });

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
  const adapter = new FacebookReelsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE);
  assert.equal(result.errorClass, 'INVALID_VISIBILITY');
  assert.equal(called, false);

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('EXPLICIT_FAILURE: a status check reporting error after a successful finish is reported as explicit failure', async () => {
  const request = baseRequest({ requestedVisibility: 'public' });
  const fetchImpl = makeFetchMock([
    ['video_reels', (url, init) => {
      const params = new URLSearchParams(init.body);
      if (params.get('upload_phase') === 'start') {
        return jsonResponse(200, { video_id: 'FBVIDEOID', upload_url: 'https://rupload.facebook.com/video-upload/FBVIDEOID' });
      }
      return jsonResponse(200, { success: true });
    }],
    ['rupload.facebook.com', () => jsonResponse(200, { success: true })],
    ['FBVIDEOID?fields=status', () => jsonResponse(200, { status: { video_status: 'error', error: { message: 'Resolution too low.' } } })]
  ]);
  const adapter = new FacebookReelsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE);
  assert.match(result.errorClass, /error/);

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('AMBIGUOUS: finish returning a 2xx with no confirmed success is never fabricated as SUCCESS', async () => {
  const request = baseRequest();
  const fetchImpl = makeFetchMock([
    ['video_reels', (url, init) => {
      const params = new URLSearchParams(init.body);
      if (params.get('upload_phase') === 'start') {
        return jsonResponse(200, { video_id: 'FBVIDEOID', upload_url: 'https://rupload.facebook.com/video-upload/FBVIDEOID' });
      }
      return jsonResponse(200, {});
    }],
    ['rupload.facebook.com', () => jsonResponse(200, { success: true })]
  ]);
  const adapter = new FacebookReelsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.AMBIGUOUS);

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('AMBIGUOUS: a 5xx starting the upload session is never treated as a blind explicit failure', async () => {
  const request = baseRequest();
  const fetchImpl = makeFetchMock([
    ['video_reels', () => ({ ok: false, status: 503, json: async () => ({}) })]
  ]);
  const adapter = new FacebookReelsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.AMBIGUOUS);

  fs.rmSync(request.mediaFilePath, { force: true });
});

function redirectResponse(status) {
  return { ok: false, status, headers: { get: () => 'http://127.0.0.1:9/secret' }, body: null, json: async () => ({}) };
}

test('R-1: fixed-API start request uses manual redirects; every 3xx is an explicit failure and no upload is attempted', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const request = baseRequest({ requestedVisibility: 'public' });
    const startInits = [];
    let uploads = 0;
    const fetchImpl = makeFetchMock([
      ['video_reels', (url, init) => { startInits.push(init); return redirectResponse(status); }],
      ['rupload.facebook.com', () => { uploads++; return jsonResponse(200, { success: true }); }],
    ]);
    const adapter = new FacebookReelsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });

    const result = await adapter.publish(request);

    assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE, `HTTP ${status}`);
    assert.match(result.errorClass, new RegExp(`api_redirect_rejected_${status}`), `HTTP ${status}`);
    assert.equal(startInits.length, 1, `HTTP ${status}: exactly one start request, never a follow`);
    assert.equal(startInits[0].redirect, 'manual', `HTTP ${status}: redirect handling must be manual`);
    assert.equal(uploads, 0, `HTTP ${status}: no upload may follow a redirected start`);
    fs.rmSync(request.mediaFilePath, { force: true });
  }
});

test('R-1: fixed-API finish request uses manual redirects; a 308 is an explicit failure, never followed', async () => {
  const request = baseRequest({ requestedVisibility: 'public' });
  const finishInits = [];
  const fetchImpl = makeFetchMock([
    ['video_reels', (url, init) => {
      const params = new URLSearchParams(init.body);
      if (params.get('upload_phase') === 'start') {
        return jsonResponse(200, { video_id: 'FBVIDEOID', upload_url: 'https://rupload.facebook.com/video-upload/FBVIDEOID' });
      }
      finishInits.push(init);
      return redirectResponse(308);
    }],
    ['rupload.facebook.com', () => jsonResponse(200, { success: true })],
  ]);
  const adapter = new FacebookReelsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });

  const result = await adapter.publish(request);

  assert.equal(result.status, PUBLICATION_RESULT_STATUS.EXPLICIT_FAILURE);
  assert.match(result.errorClass, /api_redirect_rejected_308/);
  assert.equal(finishInits.length, 1, 'exactly one finish request, never a follow');
  assert.equal(finishInits[0].redirect, 'manual');

  fs.rmSync(request.mediaFilePath, { force: true });
});

test('R-1: status check after a confirmed finish uses manual redirects and is never followed (finish SUCCESS stands)', async () => {
  const request = baseRequest({ requestedVisibility: 'public' });
  const statusInits = [];
  const fetchImpl = makeFetchMock([
    ['video_reels', (url, init) => {
      const params = new URLSearchParams(init.body);
      if (params.get('upload_phase') === 'start') {
        return jsonResponse(200, { video_id: 'FBVIDEOID', upload_url: 'https://rupload.facebook.com/video-upload/FBVIDEOID' });
      }
      return jsonResponse(200, { success: true });
    }],
    ['rupload.facebook.com', () => jsonResponse(200, { success: true })],
    ['FBVIDEOID?fields=status', (url, init) => { statusInits.push(init); return redirectResponse(307); }],
  ]);
  const adapter = new FacebookReelsAdapter({ fetchImpl, credentialsProvider: fakeCredentials });

  const result = await adapter.publish(request);

  // Deliberate pre-existing semantics: `finish` already confirmed the
  // publish, and a status check that cannot complete (here: a refused
  // redirect carrying the page token in the query) must not undo it.
  // The redirect itself is never followed.
  assert.equal(result.status, PUBLICATION_RESULT_STATUS.SUCCESS);
  assert.equal(statusInits.length, 1, 'exactly one status request, never a follow');
  assert.equal(statusInits[0].redirect, 'manual');

  fs.rmSync(request.mediaFilePath, { force: true });
});