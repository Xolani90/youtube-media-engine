import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import https from 'node:https';
import { pinnedFetch, blockedLiteralHost, isPrivateIp, canonicalIpString, resolveSafeFetch, createPinnedTransport, markTestTransport, isPinnedTransport, isSafeProviderSessionUrl } from '../../src/network/ssrfGuard.js';
import { RssSource } from '../../src/providers/opportunity/RssSource.js';
import { retrieveSource } from '../../src/research/retrieval.js';
import { fetchViaReader } from '../../src/research/readerFallback.js';
import { fetchPublisherFeed } from '../../src/publisherFeeds/feedClient.js';
import { fetchFeedDocument } from '../../src/discovery/p1/feedAcquisition.js';
import { TLS_KEY, TLS_CERT } from '../helpers/tlsFixture.js';

function closeServer(server) {
  return new Promise((resolve) => {
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
    try { server.close(() => resolve()); } catch { resolve(); }
  });
}

/**
 * B-11 local execution evidence for the shared pinned transport
 * (src/network/ssrfGuard.js, used by the P1 acquisition path and
 * research retrieval whenever the real global fetch is in place).
 *
 * Scope honesty: this exercises the SYSTEM resolver path against a
 * loopback-only local server. It proves that a hostname resolving to a
 * private address is rejected by pinnedLookup before any dial, and that
 * literal private hosts are blocked. It does NOT prove behaviour against
 * a public attacker-controlled authoritative DNS server performing
 * rebinding; that remains NOT_TESTABLE without such an environment
 * (see AME_SECURITY_AND_RECOVERY_READINESS.md). No external network,
 * no metadata endpoint, and no production credential is involved.
 */
test('pinnedFetch rejects a loopback-resolving hostname before dialling (local server never hit)', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => { hits += 1; res.end('secret'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await assert.rejects(
      () => pinnedFetch(`http://localhost:${port}/feed`),
      /private address/i,
    );
    await assert.rejects(
      () => pinnedFetch(`http://127.0.0.1:${port}/feed`),
      /private address/i,
    );
    assert.equal(hits, 0, 'the local server must never receive a connection');
  } finally {
    await new Promise((resolve) => server.close(resolve));
  }
});

test('blockedLiteralHost flags loopback/private/metadata literals and passes public hosts', () => {
  for (const u of [
    'http://127.0.0.1/feed',
    'http://10.0.0.5/feed',
    'http://192.168.1.1/feed',
    'http://169.254.169.254/latest/meta-data/',
    'http://[::1]/feed',
    'http://localhost/feed',
    'http://2130706433/feed',
  ]) {
    assert.ok(blockedLiteralHost(u), `expected blocked: ${u}`);
  }
  assert.equal(blockedLiteralHost('https://example.com/feed'), null);
  assert.equal(blockedLiteralHost('https://93.184.216.34/feed'), null);
});

test('pinnedFetch dials exactly the address returned by the validating lookup (loopback opt-in fixture)', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => { hits += 1; res.writeHead(200); res.end('pinned-ok'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const dnsLookup = async () => [{ address: '127.0.0.1', family: 4 }];
    // Default: the same lookup result is refused before any dial.
    await assert.rejects(
      () => pinnedFetch(`http://validated.example:${port}/feed`, { dnsLookup }),
      /private address/i,
    );
    assert.equal(hits, 0, 'a non-public resolution must never be dialled by default');
    // Opt-in loopback fixture: the address returned by the validating lookup
    // (127.0.0.1) is the address actually dialled, while the URL host stays
    // validated.example. Public routing is not exercised offline.
    const res = await pinnedFetch(`http://validated.example:${port}/feed`, { dnsLookup, allowPrivateHosts: true });
    assert.equal(res.status, 200);
    assert.equal(await res.text(), 'pinned-ok');
    assert.equal(hits, 1);
  } finally {
    await closeServer(server);
  }
});

test('pinnedFetch does not follow redirects: the 3xx response is returned for caller revalidation', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => {
    hits += 1;
    res.writeHead(302, { Location: 'http://127.0.0.1/secret' });
    res.end();
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const res = await pinnedFetch(`http://redirect.example:${port}/feed`, {
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      allowPrivateHosts: true,
    });
    assert.equal(res.status, 302);
    assert.equal(res.headers.get('location'), 'http://127.0.0.1/secret');
    await res.body?.cancel?.();
    assert.equal(hits, 1, 'the redirect destination must not be requested by the transport');
  } finally {
    await closeServer(server);
  }
});

test('pinnedFetch aborts an in-flight request through its AbortSignal', async () => {
  let received;
  const gotRequest = new Promise((resolve) => { received = resolve; });
  const server = http.createServer((req) => { received(); /* never respond */ });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const controller = new AbortController();
    const pending = pinnedFetch(`http://slow.example:${port}/feed`, {
      signal: controller.signal,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      allowPrivateHosts: true,
    });
    await gotRequest;
    controller.abort();
    await assert.rejects(pending, (e) => e?.name === 'AbortError' || /abort/i.test(e?.message ?? ''));
  } finally {
    await closeServer(server);
  }
});

test('pinnedFetch verifies TLS against the original hostname, not the dialled address', async () => {
  const server = https.createServer({ key: TLS_KEY, cert: TLS_CERT }, (req, res) => {
    res.writeHead(200);
    res.end('tls-ok');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const dnsLookup = async () => [{ address: '127.0.0.1', family: 4 }];
    // Matching identity: the socket dials the validated loopback address and
    // TLS accepts the certificate for the original hostname (SNI preserved).
    const ok = await pinnedFetch(`https://localhost:${port}/feed`, { dnsLookup, allowPrivateHosts: true, ca: TLS_CERT });
    assert.equal(ok.status, 200);
    assert.equal(await ok.text(), 'tls-ok');
    // Mismatched identity: the same dialled address is used, but the URL
    // hostname is not in the certificate SAN, so verification must fail.
    await assert.rejects(
      () => pinnedFetch(`https://wrong.example:${port}/feed`, { dnsLookup, allowPrivateHosts: true, ca: TLS_CERT }),
      (e) => e?.code === 'ERR_TLS_CERT_ALTNAME_INVALID' || /altname|certificate/i.test(`${e?.code ?? ''} ${e?.message ?? ''}`),
    );
  } finally {
    await closeServer(server);
  }
});

test('isPrivateIp blocks 6to4, Teredo and reserved/benchmark ranges; public addresses pass', () => {
  const blocked = [
    '2002:7f00:1::', '2001:0:4136:e378:8000:63bf:3fff:fdd2',
    '100::1', '2001:db8::1', '2001:2::1', '3fff::1', '5f00::1', '::7f00:1',
    '198.18.0.1', '198.19.255.255', '192.0.2.1', '198.51.100.1', '203.0.113.1',
    '192.0.0.1', '192.88.99.1', '240.0.0.1',
  ];
  for (const ip of blocked) assert.equal(isPrivateIp(ip), true, `expected blocked: ${ip}`);
  for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700:4700::1111', '2001:4860:4860::8888']) {
    assert.equal(isPrivateIp(ip), false, `expected public: ${ip}`);
  }
  for (const u of [
    'http://[2002:7f00:1::]/feed',
    'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/feed',
    'http://198.18.0.1/feed',
    'http://192.0.2.1/feed',
  ]) assert.ok(blockedLiteralHost(u), `expected blocked URL: ${u}`);
});

test('special-range boundaries agree with the ipaddr.js donor tables where policy intends (donor cross-check)', () => {
  // Donor: whitequark/ipaddr.js 2.5.0 (MIT; see THIRD_PARTY_NOTICES.md,
  // "ipaddr.js special-range cross-check"). Its IPv4/IPv6 SpecialRanges
  // tables were used as an independent oracle over a 95-address boundary
  // corpus (2026-12-09 differential run, evidence outside the repo).
  // AME's policy is deliberately stricter than the donor's "named range"
  // notion in three recorded ways: embedded-IPv4 forms (mapped/translated/
  // NAT64) are judged by the embedded IPv4, everything outside 2000::/3 is
  // refused, and 2001::/23 is refused wholesale. The vectors below pin the
  // boundaries not already covered above, including the ranges the donor
  // names separately (deprecatedSiteLocal, orchid/drone, segmentRouting,
  // carrierGradeNat) and the IANA-global anycast ranges AME intentionally
  // leaves public (AS112/AMT IPv4, AS112v6 2620:4f:8000::/48).
  const blocked = [
    'fec0::1', '2001:10::1', '2001:20::1', '2001:30::1',
    '2001:3::1', '2001:4:112::1',
    '::2', '4000::1', '100:0:0:ffff::1', 'ff02::1',
    '255.255.255.255', '100.64.0.0', '100.127.255.255',
    '169.254.255.255', '172.31.255.255', '192.0.0.255', '198.19.0.0',
  ];
  for (const ip of blocked) assert.equal(isPrivateIp(ip), true, `expected blocked: ${ip}`);
  const publics = [
    '100.63.255.255', '100.128.0.0', '192.31.196.1', '192.175.48.1',
    '192.52.193.1', '2620:4f:8000::1', '2001:200::1',
  ];
  for (const ip of publics) assert.equal(isPrivateIp(ip), false, `expected public: ${ip}`);
});

test('canonicalisation makes equivalent IPv6 spellings classify identically (F-1)', () => {
  // Each group is the same address written differently; every spelling must
  // canonicalise to one form and produce one classification.
  const equivalentGroups = [
    ['0:0:0:0:0:ffff:127.0.0.1', '0000:0000:0000:0000:0000:ffff:7f00:0001', '::ffff:127.0.0.1', '::ffff:7f00:1'],
    ['64:ff9b:0:0:0:0:127.0.0.1', '64:FF9B::7F00:1', '64:ff9b:0000:0000:0000:0000:7f00:0001'],
    ['::ffff:0:0:127.0.0.1', '::FFFF:0:0:7F00:0001', '0:0:0:ffff:0:0:127.0.0.1'],
    ['::1', '0:0:0:0:0:0:0:1', '0000:0000:0000:0000:0000:0000:0000:0001'],
    ['2001:db8::1', '2001:0DB8:0000:0000:0000:0000:0000:0001'],
    ['2001:4860:4860::8888', '2001:4860:4860:0:0:0:0:8888'],
  ];
  for (const spellings of equivalentGroups) {
    const canonical = spellings.map((s) => canonicalIpString(s));
    assert.equal(new Set(canonical).size, 1, `spellings must canonicalise identically: ${spellings.join(' | ')} -> ${canonical.join(' | ')}`);
    const verdicts = spellings.map((s) => isPrivateIp(s));
    assert.equal(new Set(verdicts).size, 1, `spellings must classify identically: ${spellings.join(' | ')}`);
  }
  // The previously missed representations are now blocked...
  for (const ip of [
    '0:0:0:0:0:ffff:127.0.0.1',
    '0000:0000:0000:0000:0000:ffff:7f00:0001',
    '64:ff9b:0:0:0:0:127.0.0.1',
    '::ffff:0:0:127.0.0.1',
  ]) {
    assert.equal(isPrivateIp(ip), true, `expected blocked: ${ip}`);
  }
  // ...while the same shapes embedding a public IPv4 remain public.
  for (const ip of ['::ffff:8.8.8.8', '::ffff:0:0:8.8.8.8', '64:ff9b::808:808']) {
    assert.equal(isPrivateIp(ip), false, `expected public: ${ip}`);
  }
  // Malformed input fails closed as "not an IP", never as a false positive.
  for (const bad of ['', 'not-an-ip', '1.2.3.4.5', '::gggg', '%eth0']) {
    assert.equal(canonicalIpString(bad), null, `expected null for: ${bad}`);
  }
  // Zone identifiers classify by their address (differential finding vs
  // ipaddr.js, which accepts zones): zoned link-local/loopback are blocked,
  // a zoned public address canonicalises to the bare address. Production
  // URL parsing rejects zones outright; this pins the direct classifier.
  assert.equal(isPrivateIp('fe80::1%eth0'), true);
  assert.equal(isPrivateIp('fe80::1%25eth0'), true);
  assert.equal(isPrivateIp('::1%lo'), true);
  assert.equal(canonicalIpString('2606:4700:4700::1111%eth0'), '2606:4700:4700::1111');
  assert.equal(isPrivateIp('2606:4700:4700::1111%eth0'), false);
});

test('resolveSafeFetch builds a pinned transport for the real global fetch and keeps explicit pinned transports', () => {
  const built = resolveSafeFetch(globalThis.fetch);
  assert.equal(typeof built, 'function');
  assert.equal(isPinnedTransport(built), true);
  const explicit = createPinnedTransport({ allowPrivateHosts: true });
  assert.equal(isPinnedTransport(explicit), true);
  assert.equal(resolveSafeFetch(explicit), explicit);
});

test('resolveSafeFetch fails closed for wrapped, bound, proxied and custom transports', () => {
  const wrapped = async () => new Response('x');
  const bound = globalThis.fetch.bind(globalThis);
  const proxied = new Proxy(globalThis.fetch, {});
  for (const transport of [wrapped, bound, proxied]) {
    assert.throws(
      () => resolveSafeFetch(transport),
      (e) => e?.code === 'SSRF_UNSAFE_TRANSPORT' && /unpinned fetch transport/i.test(e.message),
    );
  }
});

test('resolveSafeFetch accepts an explicitly declared test double without claiming pinning', () => {
  const stub = markTestTransport(async () => new Response('x'));
  assert.equal(resolveSafeFetch(stub), stub);
  assert.equal(isPinnedTransport(stub), false);
  assert.throws(() => markTestTransport({}), TypeError);
});

test('transport brands cannot be forged as properties and do not survive wrapping a marked double', () => {
  // WeakSet brands: setting the old Symbol.for property keys by hand must
  // not authorize anything, and bind/Proxy identities differ from the
  // marked function, so they fail closed rather than inheriting trust.
  const forged = async () => new Response('x');
  forged[Symbol.for('ame.network.testTransport')] = true;
  forged[Symbol.for('ame.network.pinnedTransport')] = true;
  const marked = markTestTransport(async () => new Response('x'));
  for (const transport of [forged, marked.bind(undefined), new Proxy(marked, {})]) {
    assert.throws(
      () => resolveSafeFetch(transport),
      (e) => e?.code === 'SSRF_UNSAFE_TRANSPORT',
    );
  }
  assert.equal(resolveSafeFetch(marked), marked);
});

test('R-4: an explicitly branded transport installed as globalThis.fetch resolves to itself; the unbranded global fetch still resolves pinned', () => {
  const realGlobal = globalThis.fetch;
  assert.equal(isPinnedTransport(resolveSafeFetch(realGlobal)), true, 'unbranded real global fetch still becomes the pinned transport');
  const stub = markTestTransport(async () => new Response('stub'));
  globalThis.fetch = stub;
  try {
    assert.equal(resolveSafeFetch(globalThis.fetch), stub, 'explicit brand wins over global identity (test-stub preload pattern)');
  } finally {
    globalThis.fetch = realGlobal;
  }
});

test('unsafe transports fail closed as per-path results, preserving failure isolation', async () => {
  const wrapped = async () => new Response('x');
  // Research retrieval: FAILED result for this source, never a throw.
  const retrieved = await retrieveSource('https://example.com/a', { fetchImpl: wrapped, readerBaseUrl: null });
  assert.equal(retrieved.status, 'FAILED');
  assert.match(retrieved.error, /unpinned fetch transport/i);
  // Reader fallback: its never-throws contract returns ok:false.
  const viaReader = await fetchViaReader('https://example.com/a', { baseUrl: 'https://reader.example/', fetchImpl: wrapped });
  assert.equal(viaReader.ok, false);
  assert.match(viaReader.error, /unpinned fetch transport/i);
  // Publisher feeds: NOT_AUTHORIZED result, nothing written by callers.
  const feed = await fetchPublisherFeed(
    { id: 'openai-news', feedUrl: 'https://openai.com/news/rss.xml', hosts: ['openai.com'] },
    { fetchImpl: wrapped },
  );
  assert.equal(feed.ok, false);
  assert.equal(feed.reason, 'feed_not_authorized');
  // P1 acquisition: INVALID_PROTOCOL outcome, per-feed isolation preserved.
  const p1 = await fetchFeedDocument({ feedUrl: 'https://h.example/f' }, { fetchImpl: wrapped, robotsCache: new Map() });
  assert.equal(p1.extraction_status, 'INVALID_PROTOCOL');
  assert.match(p1.detail, /^ssrf_unsafe_transport:/);
});

test('isSafeProviderSessionUrl accepts public HTTPS session URLs and refuses internal/credentialed/ported forms', () => {
  for (const ok of [
    'https://upload.youtube.com/upload/session/abc',
    'https://rupload.facebook.com/video-upload/123',
    'https://upload.example.com/session/abc',
  ]) {
    assert.equal(isSafeProviderSessionUrl(ok), true, ok);
  }
  for (const bad of [
    'http://upload.youtube.com/session/abc',
    'https://user:pass@upload.youtube.com/session/abc',
    'https://upload.youtube.com:8443/session/abc',
    'https://127.0.0.1/session',
    'https://[::1]/session',
    'https://10.0.0.5/session',
    'https://169.254.169.254/latest/meta-data/',
    'https://2130706433/session',
    'https://localhost/session',
    'not a url',
    '',
  ]) {
    assert.equal(isSafeProviderSessionUrl(bad), false, bad);
  }
});

test('pinnedFetch sends PUT/POST bodies over the pinned connection and refuses unsupported method/body shapes', async () => {
  let seen = null;
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen = { method: req.method, range: req.headers['content-range'], body: Buffer.concat(chunks).toString() };
      res.writeHead(308, { Range: 'bytes=0-9/100' });
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const dnsLookup = async () => [{ address: '127.0.0.1', family: 4 }];
    const res = await pinnedFetch(`http://validated.example:${port}/upload`, {
      dnsLookup,
      allowPrivateHosts: true,
      method: 'PUT',
      headers: { 'Content-Range': 'bytes 0-9/100', 'Content-Type': 'video/mp4' },
      body: Buffer.from('0123456789'),
    });
    assert.equal(res.status, 308, 'a protocol 308 reaches the caller as a response (manual redirects)');
    assert.equal(seen.method, 'PUT');
    assert.equal(seen.range, 'bytes 0-9/100');
    assert.equal(seen.body, '0123456789');
    await assert.rejects(
      () => pinnedFetch(`http://validated.example:${port}/upload`, { dnsLookup, allowPrivateHosts: true, method: 'PATCH' }),
      /Unsupported method/,
    );
    await assert.rejects(
      () => pinnedFetch(`http://validated.example:${port}/upload`, { dnsLookup, allowPrivateHosts: true, method: 'PUT', body: new ReadableStream() }),
      (e) => e instanceof TypeError,
    );
    await assert.rejects(
      () => pinnedFetch(`http://validated.example:${port}/upload`, { dnsLookup, allowPrivateHosts: true, method: 'GET', body: Buffer.from('x') }),
      /must not carry a body/,
    );
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('pinnedFetch refuses a rebinding PUT hostname at connect time (mixed public/private resolution)', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => { hits++; res.end('secret'); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    await assert.rejects(
      () => pinnedFetch(`http://rebind.example:${port}/upload`, {
        dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }, { address: '127.0.0.1', family: 4 }],
        method: 'PUT',
        body: Buffer.from('x'),
      }),
      /private address/i,
    );
    assert.equal(hits, 0);
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('pinnedFetch serializes Buffer/Uint8Array/string/URLSearchParams bodies exactly and preserves caller headers', async () => {
  const seen = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      seen.push({ method: req.method, headers: req.headers, body: Buffer.concat(chunks) });
      res.writeHead(200, { 'Content-Type': 'text/plain' });
      res.end('ok');
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const url = `http://validated.example:${port}/submit`;
  const base = { dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }], allowPrivateHosts: true };
  try {
    await pinnedFetch(url, { ...base, method: 'POST', headers: { 'X-Custom': 'keep-me', 'Content-Type': 'application/octet-stream' }, body: Buffer.from([1, 2, 3]) });
    const u16 = new Uint8Array([9, 9, 1, 2, 3, 9]).subarray(2, 5);
    await pinnedFetch(url, { ...base, method: 'PUT', headers: { 'X-Custom': 'keep-me' }, body: u16 });
    await pinnedFetch(url, { ...base, method: 'POST', body: 'héllo' });
    await pinnedFetch(url, { ...base, method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ a: '1', b: 'x y' }) });

    assert.equal(seen.length, 4);
    assert.deepEqual([...seen[0].body], [1, 2, 3]);
    assert.equal(seen[0].headers['x-custom'], 'keep-me');
    assert.deepEqual([...seen[1].body], [1, 2, 3], 'Uint8Array subarray view must serialize only its view bytes');
    assert.equal(seen[1].method, 'PUT');
    assert.equal(seen[1].headers['x-custom'], 'keep-me');
    assert.equal(seen[2].body.toString('utf8'), 'héllo');
    assert.equal(seen[3].body.toString('utf8'), 'a=1&b=x+y');
    assert.equal(seen[3].headers['content-type'], 'application/x-www-form-urlencoded');

    await assert.rejects(
      () => pinnedFetch(url, { ...base, method: 'POST', body: { plain: 'object' } }),
      (e) => e instanceof TypeError,
    );
    assert.equal(seen.length, 4, 'unsupported body must fail before any request');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('pinnedFetch abort releases the socket mid-body (server observes client close)', async () => {
  let sawClose = false;
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.write('partial');
    req.socket.on('close', () => { sawClose = true; });
    // never end the response
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  try {
    const res = await pinnedFetch(`http://validated.example:${port}/slow`, {
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
      allowPrivateHosts: true,
      signal: AbortSignal.timeout(60),
    });
    await assert.rejects(() => res.text(), /abort|timed out|AbortError/i);
    for (let i = 0; i < 50 && !sawClose; i++) await new Promise((r) => setTimeout(r, 20));
    assert.equal(sawClose, true, 'server must observe the aborted client socket closing');
  } finally {
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  }
});

test('RssSource fails closed at construction on an unmarked custom transport', () => {
  assert.throws(
    () => new RssSource({ feedUrls: ['https://public.example/feed'], fetchImpl: async () => new Response('') }),
    (e) => e?.code === 'SSRF_UNSAFE_TRANSPORT',
  );
});

test('RssSource literal blocking agrees with the shared guard classification', async () => {
  const vectors = [
    'http://[2002:7f00:1::]/feed',
    'http://[2001:0:4136:e378:8000:63bf:3fff:fdd2]/feed',
    'http://198.18.0.1/feed',
    'http://192.0.2.1/feed',
    'http://203.0.113.9/feed',
    'http://[::ffff:127.0.0.1]/feed',
    'http://[64:ff9b::a9fe:a9fe]/feed',
    'http://2130706433/feed',
  ];
  for (const url of vectors) {
    assert.ok(blockedLiteralHost(url), `guard must block ${url}`);
    let calls = 0;
    const source = new RssSource({
      feedUrls: [url],
      fetchImpl: markTestTransport(async () => { calls += 1; return { ok: true, async text() { return ''; } }; }),
    });
    const { candidates, failures } = await source.fetchCandidates();
    assert.equal(candidates.length, 0, url);
    assert.equal(calls, 0, url);
    assert.match(failures[0].error, /Blocked/, `${url}: ${failures[0].error}`);
  }
});
