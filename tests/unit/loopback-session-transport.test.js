import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';

import { SESSION_TLS_KEY, SESSION_TLS_CERT } from '../helpers/sessionTlsFixture.js';
import {
  createLoopbackSessionTransport,
  listenOnAssignedLoopbackPort,
  remapProviderUrlToLoopbackPort
} from '../helpers/loopbackSessionTransport.js';
import {
  isPinnedTransport,
  isTestTransport,
  resolveSafeFetch
} from '../../src/network/ssrfGuard.js';

// Regression coverage for the R-1 real-socket fixtures (ubuntu CI run
// 49439656585): the adapter tests must never depend on the privileged port
// 443, because unprivileged Ubuntu runners cannot bind it
// (`listen EACCES: permission denied 127.0.0.1:443`). These tests pin the two
// mechanisms that make that true: an OS-assigned loopback port, and a
// transport that rewrites ONLY the port of named-host HTTPS provider dials.

test('remap: a default-port provider URL is redirected to the assigned loopback port, path and query intact', () => {
  assert.equal(
    remapProviderUrlToLoopbackPort('https://upload.youtube.com/session/x', 49152),
    'https://upload.youtube.com:49152/session/x'
  );
  assert.equal(
    remapProviderUrlToLoopbackPort('https://upload.example.com/session/abc?offset=5', 65535),
    'https://upload.example.com:65535/session/abc?offset=5'
  );
  assert.equal(
    remapProviderUrlToLoopbackPort('https://open.tiktokapis.com/v2/post/publish/video/init/', 40001),
    'https://open.tiktokapis.com:40001/v2/post/publish/video/init/'
  );
});

test('remap: redirect "secret" targets and non-provider schemes are left byte-for-byte untouched', () => {
  // The redirect assertions count hits on these targets: a followed redirect
  // must still reach the real listener, so the helper must never rewrite it.
  for (const raw of [
    'http://127.0.0.1:41234/secret',
    'https://127.0.0.1:41234/secret',
    'http://[::1]:41234/secret',
    'http://169.254.169.254/latest/meta-data/',
    'https://localhost/secret',
    'https://upload.example.com.localhost/secret',
    'https://upload.example.com:8443/session/x',
    'not a url'
  ]) {
    assert.equal(remapProviderUrlToLoopbackPort(raw, 40000), raw, raw);
  }
});

test('remap: refuses to run without a real assigned port', () => {
  for (const bad of [0, -1, 70000, 1.5, NaN, '443', undefined]) {
    assert.throws(() => remapProviderUrlToLoopbackPort('https://upload.example.com/x', bad), TypeError, String(bad));
  }
});

test('listen: binds 127.0.0.1 on an OS-assigned unprivileged port, never 443, and does not collide', async () => {
  const first = https.createServer({ key: SESSION_TLS_KEY, cert: SESSION_TLS_CERT });
  const second = https.createServer({ key: SESSION_TLS_KEY, cert: SESSION_TLS_CERT });
  try {
    const [a, b] = await Promise.all([
      listenOnAssignedLoopbackPort(first),
      listenOnAssignedLoopbackPort(second)
    ]);
    for (const port of [a, b]) {
      assert.ok(Number.isInteger(port) && port > 0 && port <= 65535);
      assert.ok(port > 1023, `port ${port} must be unprivileged`);
      assert.notEqual(port, 443);
    }
    assert.notEqual(a, b, 'two listeners must not be assigned the same port');
    assert.equal(first.address().address, '127.0.0.1');
    assert.equal(first.address().port, a);
  } finally {
    await new Promise((resolve) => first.close(resolve));
    await new Promise((resolve) => second.close(resolve));
  }
});

test('transport: a real TLS PUT to a provider hostname completes on the assigned port with SNI and host preserved', async () => {
  const seen = [];
  const sessionServer = https.createServer({ key: SESSION_TLS_KEY, cert: SESSION_TLS_CERT }, (req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({
        url: req.url,
        method: req.method,
        bodyLen: Buffer.concat(chunks).length,
        host: req.headers.host ?? null,
        servername: req.socket.servername ?? null
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });
  const secretHits = [];
  const secretServer = http.createServer((req, res) => { secretHits.push(req.url); res.end('secret'); });
  try {
    const sessionPort = await listenOnAssignedLoopbackPort(sessionServer);
    await new Promise((resolve) => secretServer.listen(0, '127.0.0.1', resolve));
    const secretPort = secretServer.address().port;

    const transport = createLoopbackSessionTransport({
      port: sessionPort,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      allowPrivateHosts: true,
      ca: SESSION_TLS_CERT
    });

    // Adapters accept it through resolveSafeFetch, and it is a declared test
    // transport rather than a production pinning claim.
    assert.equal(isTestTransport(transport), true);
    assert.equal(isPinnedTransport(transport), false);
    assert.equal(resolveSafeFetch(transport), transport);

    const response = await transport('https://upload.youtube.com/session/probe?offset=5', {
      method: 'PUT',
      body: Buffer.from('abc'),
      headers: { authorization: 'Bearer tok' }
    });
    assert.equal(response.status, 200);
    assert.deepEqual(await response.json(), { ok: true });

    assert.equal(seen.length, 1, 'exactly one request reached the real loopback TLS server');
    assert.equal(seen[0].url, '/session/probe?offset=5', 'path and query survive the port remap');
    assert.equal(seen[0].method, 'PUT');
    assert.equal(seen[0].bodyLen, 3, 'the PUT body is sent over the real socket');
    assert.equal(seen[0].host, `upload.youtube.com:${sessionPort}`, 'Host carries the assigned port');
    assert.equal(seen[0].servername, 'upload.youtube.com', 'TLS SNI still names the provider host');
    assert.ok(sessionPort !== 443);
    assert.equal(secretHits.length, 0, 'the redirect target is never contacted by a plain provider dial');

    // The one endpoint the remap must never touch: the redirect "secret"
    // target. Fetching it explicitly must land on the secret listener itself,
    // so a followed redirect stays observable.
    const secretResponse = await transport(`http://127.0.0.1:${secretPort}/secret`);
    assert.equal(secretResponse.status, 200);
    assert.equal(await secretResponse.text(), 'secret');
    assert.deepEqual(secretHits, ['/secret']);
  } finally {
    sessionServer.closeAllConnections?.();
    secretServer.closeAllConnections?.();
    await new Promise((resolve) => sessionServer.close(resolve));
    await new Promise((resolve) => secretServer.close(resolve));
  }
});

test('transport: requires the assigned port and delegates every call to the real pinned transport', async () => {
  for (const bad of [undefined, 0, -1, 70000, '443']) {
    assert.throws(() => createLoopbackSessionTransport({ port: bad }), TypeError, String(bad));
  }
  const transport = createLoopbackSessionTransport({ port: 40000, allowPrivateHosts: true });
  // The delegate is pinnedFetch, not a re-implementation: its method gate
  // rejects before any socket is dialled, so nothing is listening here.
  await assert.rejects(
    () => transport('https://upload.example.com/session/x', { method: 'PATCH' }),
    /Unsupported method PATCH/
  );
});
