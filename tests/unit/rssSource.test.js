import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { RssSource } from '../../src/providers/opportunity/RssSource.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';

const FEED_XML = `<?xml version="1.0"?><rss version="2.0"><channel>
<item><title>Test Item One</title><link>https://example.com/1</link><description>Desc one</description><pubDate>Mon, 01 Jan 2024 00:00:00 GMT</pubDate><guid>g1</guid></item>
</channel></rss>`;

function startLocalFeedServer({ fail = false } = {}) {
  return new Promise((resolve) => {
    const server = http.createServer((req, res) => {
      if (fail) {
        res.writeHead(500);
        res.end('server error');
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
      res.end(FEED_XML);
    });
    server.listen(0, '127.0.0.1', () => resolve(server));
  });
}

// Deterministic closure even when an assertion fails mid-request: destroy any
// live keep-alive sockets, then resolve once the listener is really closed.
function closeServer(server) {
  return new Promise((resolve) => {
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
    try { server.close(() => resolve()); } catch { resolve(); }
  });
}

test('fetches and parses a real (local) RSS feed, preserving provenance', async () => {
  const server = await startLocalFeedServer();
  try {
    const port = server.address().port;
    const source = new RssSource({ feedUrls: [`http://127.0.0.1:${port}/feed`], allowPrivateHosts: true });

    const { candidates, failures } = await source.fetchCandidates();
    assert.equal(failures.length, 0);
    assert.equal(candidates.length, 1);
    assert.equal(candidates[0].title, 'Test Item One');
    assert.equal(candidates[0].feedUrl, `http://127.0.0.1:${port}/feed`);
    assert.ok(candidates[0].retrievedAt);

    const normalized = source.normalize(candidates[0]);
    assert.equal(normalized.sourceUrl, 'https://example.com/1');
    assert.equal(normalized.sourceId, 'g1');
    assert.equal(normalized.sourceType, 'rss');
    assert.ok(normalized.discoveredAt);
  } finally {
    await closeServer(server);
  }
});

test('isolates a failing feed without affecting other successful feeds', async () => {
  const goodServer = await startLocalFeedServer({ fail: false });
  const badServer = await startLocalFeedServer({ fail: true });
  try {
    const goodPort = goodServer.address().port;
    const badPort = badServer.address().port;

    const source = new RssSource({
      feedUrls: [`http://127.0.0.1:${badPort}/feed`, `http://127.0.0.1:${goodPort}/feed`],
      allowPrivateHosts: true
    });

    const { candidates, failures } = await source.fetchCandidates();
    assert.equal(candidates.length, 1, 'the good feed must still produce candidates despite the bad feed failing');
    assert.equal(failures.length, 1);
    assert.equal(failures[0].feedUrl, `http://127.0.0.1:${badPort}/feed`);
  } finally {
    await closeServer(goodServer);
    await closeServer(badServer);
  }
});

test('a feed with zero items is a successful-but-empty result, not a failure', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
    res.end('<?xml version="1.0"?><rss version="2.0"><channel></channel></rss>');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const source = new RssSource({ feedUrls: [`http://127.0.0.1:${port}/empty`], allowPrivateHosts: true });

    const { candidates, failures } = await source.fetchCandidates();
    assert.equal(candidates.length, 0);
    assert.equal(failures.length, 0, 'zero items from a valid feed is success-but-empty, not a failure');
  } finally {
    await closeServer(server);
  }
});

test('SSRF: loopback/private/scheme/credential feed URLs are blocked before fetch by default', async () => {
  let fetchCalls = 0;
  const countingFetch = markTestTransport(async () => { fetchCalls++; return { ok: true, async text() { return FEED_XML; } }; });
  const blocked = [
    'http://127.0.0.1:9999/feed',
    'http://10.0.0.5/feed',
    'http://192.168.1.10/feed',
    'http://172.16.0.9/feed',
    'http://[::1]/feed',
    'http://localhost:8080/feed',
    'file:///etc/passwd',
    'gopher://example.com/feed',
    'https://user:pass@example.com/feed',
  ];
  for (const url of blocked) {
    const source = new RssSource({ feedUrls: [url], fetchImpl: countingFetch });
    const { candidates, failures } = await source.fetchCandidates();
    assert.equal(candidates.length, 0, url);
    assert.equal(failures.length, 1, url);
    assert.match(failures[0].error, /Blocked|Invalid feed URL/, `${url}: ${failures[0].error}`);
  }
  assert.equal(fetchCalls, 0, 'blocked URLs must never reach fetch');
});

test('SSRF: redirect to a private host is blocked; redirect chains are capped', async () => {
  const redirectToPrivate = markTestTransport(async (url) => {
    if (url.startsWith('https://public.example/')) {
      return { ok: false, status: 302, headers: { get: () => 'http://127.0.0.1:9999/internal' }, async text() { return ''; } };
    }
    throw new Error(`unexpected fetch ${url}`);
  });
  const s1 = new RssSource({ feedUrls: ['https://public.example/feed'], fetchImpl: redirectToPrivate });
  const r1 = await s1.fetchCandidates();
  assert.equal(r1.candidates.length, 0);
  assert.match(r1.failures[0].error, /Blocked private\/loopback/);

  let hops = 0;
  const loopFetch = markTestTransport(async () => {
    hops++;
    return { ok: false, status: 302, headers: { get: () => 'https://public.example/next' }, async text() { return ''; } };
  });
  const s2 = new RssSource({ feedUrls: ['https://public.example/feed'], fetchImpl: loopFetch, maxRedirects: 3 });
  const r2 = await s2.fetchCandidates();
  assert.equal(r2.candidates.length, 0);
  assert.match(r2.failures[0].error, /Too many redirects/);
  assert.ok(hops <= 4, `redirect attempts bounded, saw ${hops}`);
});

test('SSRF pinning: DNS rebinding between pre-check and connect is blocked at the pinned lookup', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => { hits++; res.writeHead(200, { 'Content-Type': 'application/rss+xml' }); res.end(FEED_XML); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    let lookupCalls = 0;
    // First resolution (pre-check) says public; connect-time resolution
    // (rebinding) says loopback. Pinning must block the connect.
    const rebindingLookup = async () => {
      lookupCalls++;
      return lookupCalls === 1
        ? [{ address: '93.184.216.34', family: 4 }]
        : [{ address: '127.0.0.1', family: 4 }];
    };
    const source = new RssSource({ feedUrls: [`http://public.example:${port}/feed`], dnsLookup: rebindingLookup });
    const { candidates, failures } = await source.fetchCandidates();
    assert.equal(candidates.length, 0);
    assert.match(failures[0].error, /Blocked feed host resolving to a private address/);
    assert.equal(hits, 0, 'local server must never be contacted under rebinding');
    assert.ok(lookupCalls >= 2, 'both pre-check and pinned connect lookups ran');
  } finally {
    await closeServer(server);
  }
});

test('SSRF pinning: validated lookup result is the address dialled (explicit private opt-in fixture)', async () => {
  const server = await startLocalFeedServer();
  try {
    const port = server.address().port;
    const source = new RssSource({
      feedUrls: [`http://public.example:${port}/feed`],
      allowPrivateHosts: true,
      dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }],
    });
    const { candidates, failures } = await source.fetchCandidates();
    assert.equal(failures.length, 0, JSON.stringify(failures));
    assert.equal(candidates.length, 1);
  } finally {
    await closeServer(server);
  }
});

test('SSRF: alternative IP representations (decimal/hex/octal) are blocked', async () => {
  let fetchCalls = 0;
  const countingFetch = markTestTransport(async () => { fetchCalls++; return { ok: true, async text() { return FEED_XML; } }; });
  for (const url of ['http://2130706433/feed', 'http://0x7f000001/feed', 'http://0177.0.0.1/feed', 'http://3232235521/feed']) {
    const source = new RssSource({ feedUrls: [url], fetchImpl: countingFetch });
    const { candidates, failures } = await source.fetchCandidates();
    assert.equal(candidates.length, 0, url);
    assert.match(failures[0].error, /Blocked/, `${url}: ${failures[0].error}`);
  }
  assert.equal(fetchCalls, 0);
});

test('SSRF audit2: IPv4-mapped IPv6, NAT64-embedded and multicast hosts are blocked', async () => {
  let fetchCalls = 0;
  const countingFetch = markTestTransport(async () => { fetchCalls++; return { ok: true, async text() { return FEED_XML; } }; });
  for (const url of [
    'http://[::ffff:127.0.0.1]/feed',
    'http://[::ffff:7f00:1]/feed',
    'http://[64:ff9b::a9fe:a9fe]/feed',
    'http://[ff02::1]/feed',
    'http://localhost./feed',
  ]) {
    const source = new RssSource({ feedUrls: [url], fetchImpl: countingFetch });
    const { candidates, failures } = await source.fetchCandidates();
    assert.equal(candidates.length, 0, url);
    assert.match(failures[0].error, /Blocked/, `${url}: ${failures[0].error}`);
  }
  assert.equal(fetchCalls, 0);
});

test('SSRF audit2: after an oversized pinned body rejects, an independent valid request still succeeds', async () => {
  const server = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/rss+xml' });
    if (req.url === '/big') {
      res.end(`<rss>${'x'.repeat(5000)}</rss>`);
      return;
    }
    res.end(FEED_XML);
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    // 1. The oversized body must reject without taking the process/transport down.
    const oversized = new RssSource({ feedUrls: [`http://127.0.0.1:${port}/big`], allowPrivateHosts: true, maxBytes: 1024 });
    const first = await oversized.fetchCandidates();
    assert.equal(first.candidates.length, 0);
    assert.equal(first.failures.length, 1);
    assert.match(first.failures[0].error, /exceeds 1024 byte limit/);
    // 2. A genuinely valid feed must still be fetched and parsed afterwards.
    const ok = new RssSource({ feedUrls: [`http://127.0.0.1:${port}/feed`], allowPrivateHosts: true });
    const again = await ok.fetchCandidates();
    assert.equal(again.failures.length, 0, JSON.stringify(again.failures));
    assert.equal(again.candidates.length, 1);
    assert.equal(again.candidates[0].title, 'Test Item One');
  } finally {
    await closeServer(server);
  }
});

test('response size cap: oversized feed bodies are rejected', async () => {
  const big = `<rss>${'x'.repeat(5000)}</rss>`;
  const source = new RssSource({
    feedUrls: ['https://public.example/big'],
    fetchImpl: markTestTransport(async () => ({ ok: true, async text() { return big; } })),
    maxBytes: 1024,
  });
  const { candidates, failures } = await source.fetchCandidates();
  assert.equal(candidates.length, 0);
  assert.match(failures[0].error, /exceeds 1024 byte limit/);
});
