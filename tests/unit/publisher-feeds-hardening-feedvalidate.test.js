import { test } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { fetchPublisherFeed } from '../../src/publisherFeeds/feedClient.js';
import { validateFeedStructure, parseFeedStrict } from '../../src/publisherFeeds/feedValidate.js';
import { FEED_FAILURE } from '../../src/publisherFeeds/constants.js';
import { feedXml } from '../helpers/publisherFeedsFixture.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';

const FEED = { id: 'openai-news', feedUrl: 'https://openai.com/news/rss.xml', hosts: ['openai.com'] };
const ok = (xml) => markTestTransport(async () => new Response(xml, { status: 200 }));
const L1 = 'https://openai.com/index/a';
const L2 = 'https://openai.com/index/b';
const item = (link, extra = '') => `<item><title>T</title><link>${link}</link><guid>${link}</guid>${extra}</item>`;
const rss = (body, tail = '</channel></rss>') => `<?xml version="1.0"?><rss version="2.0"><channel><title>X</title>${body}${tail}`;

async function rejected(xml, label) {
  const r = await fetchPublisherFeed(FEED, { fetchImpl: ok(xml) });
  assert.equal(r.ok, false, `${label}: must be rejected`);
  assert.equal(r.reason, FEED_FAILURE.MALFORMED_FEED, `${label}: reason`);
  assert.equal(r.items, undefined, `${label}: no partial items are returned`);
  return r;
}

test('control: well-formed feeds (CDATA with markup, comments, PI, guid-less items) are accepted unchanged', async () => {
  const xml = feedXml([{ link: L1, description: 'a <b>bold</b> summary & more' }, { link: L2, guid: null }]);
  const r = await fetchPublisherFeed(FEED, { fetchImpl: ok(xml) });
  assert.equal(r.ok, true);
  assert.equal(r.items.length, 2);
  const withComment = rss(`<!-- c -->${item(L1)}`);
  assert.equal((await fetchPublisherFeed(FEED, { fetchImpl: ok(withComment) })).ok, true);
});

test('truncated feeds are rejected as a whole: cut mid-item, mid-tag, before </rss>, before </channel>', async () => {
  const full = rss(item(L1) + item(L2));
  assert.equal((await fetchPublisherFeed(FEED, { fetchImpl: ok(full) })).ok, true, 'control');
  await rejected(full.slice(0, full.indexOf('<item>', full.indexOf('<item>') + 1) + 20), 'cut inside second item');
  await rejected(full.slice(0, full.length - 3), 'cut inside </rss>');
  await rejected(full.replace('</rss>', ''), 'missing </rss>');
  await rejected(full.replace('</channel></rss>', ''), 'missing channel and rss close');
  await rejected(rss(item(L1) + `<item><title>T</title><link>${L2}</link>`), 'unclosed final <item> still ends the document');
  await rejected(rss(item(L1) + `<item><title>T</title><link>${L2}</link>`, ''), 'document ends inside final item');
});

test('malformed markup is rejected: mismatched, crossed, unterminated comment/CDATA/PI, stray <, text after root, extra root', async () => {
  await rejected(rss(`<item><title>T</title><link>${L1}</link></itm>`), 'mismatched close tag');
  await rejected(rss(`<item><title>T<link>${L1}</link></title></item>`).replace('</title></item>', '</item></title>'), 'crossed tags');
  await rejected(rss(`${item(L1)}<!-- never closed`), 'unterminated comment');
  await rejected(rss(`<item><title><![CDATA[never closed</title><link>${L1}</link></item>`), 'unterminated CDATA');
  await rejected(rss(`<?pi never closed ${item(L1)}`), 'unterminated PI');
  await rejected(rss(`<item><title>a < b</title><link>${L1}</link></item>`), 'stray < in text');
  await rejected(rss(item(L1)) + 'trailing garbage', 'text after root');
  await rejected(rss(item(L1)) + '<rss></rss>', 'second root');
  await rejected(rss(item(L1)) + `<item>${L2}</item>`, 'element after root closed');
  await rejected('<rss><channel><item><title>T</title><link>' + L1, 'cut during link text');
});

test('DOCTYPE / entity declarations are rejected', async () => {
  await rejected(`<?xml version="1.0"?><!DOCTYPE rss [<!ENTITY x "y">]><rss><channel>${item(L1)}</channel></rss>`, 'doctype with entity');
});

test('invalid item/link structures are rejected: missing, empty, duplicate, relative, wrong scheme, userinfo, port', async () => {
  await rejected(rss('<item><title>No link here</title></item>'), 'item without link');
  await rejected(rss(`${item(L1)}<item><title>No link</title><guid>g</guid></item>`), 'second item without link');
  await rejected(rss('<item><title>T</title><link></link></item>'), 'empty link');
  await rejected(rss('<item><title>T</title><link>   </link></item>'), 'blank link');
  await rejected(rss(`<item><title>T</title><link>${L1}</link><link>${L2}</link></item>`), 'two links');
  await rejected(rss('<item><title>T</title><link>/index/relative</link></item>'), 'relative link');
  await rejected(rss('<item><title>T</title><link>javascript:alert(1)</link></item>'), 'javascript link');
  await rejected(rss('<item><title>T</title><link>ftp://openai.com/x</link></item>'), 'ftp link');
  await rejected(rss('<item><title>T</title><link>https://u:p@openai.com/x</link></item>'), 'userinfo link');
  await rejected(rss('<item><title>T</title><link>https://openai.com:8443/x</link></item>'), 'alternate-port link');
  await rejected(rss(`<item><title>T</title><link>${L1}</link><guid></guid></item>`), 'empty guid');
});

test('one bad item rejects the whole feed: a valid matching first item yields no partial result', async () => {
  const r = await rejected(rss(item(L1) + '<item><title>bad</title></item>' + item(L2)), 'valid, invalid, valid');
  assert.ok(r.detail);
});

test('Atom: single alternate link accepted; rel=self is ignored, never used as the item link', async () => {
  const entry = (l) => `<entry><title>T</title><link href="${l}"/><id>${l}</id></entry>`;
  const atom = (b) => `<?xml version="1.0"?><feed xmlns="http://www.w3.org/2005/Atom"><title>X</title>${b}</feed>`;
  assert.equal((await fetchPublisherFeed(FEED, { fetchImpl: ok(atom(entry(L1))) })).ok, true);
  const selfPlusAlt = await fetchPublisherFeed(FEED, { fetchImpl: ok(atom(`<entry><title>T</title><link rel="self" href="https://openai.com/feed"/><link rel="alternate" href="${L1}"/><id>x</id></entry>`)) });
  assert.equal(selfPlusAlt.ok, true);
  assert.equal(selfPlusAlt.items[0].link, L1);
  await rejected(atom(`<entry><title>T</title><link rel="self" href="https://openai.com/feed"/><id>x</id></entry>`), 'self-only entry has no usable link');
  await rejected(atom(`<entry><title>T</title><link href="${L1}"/><link rel="alternate" href="${L2}"/><id>x</id></entry>`), 'two alternates are ambiguous');
  await rejected(atom(`<entry><title>T</title><id>x</id></entry>`), 'atom entry without link');
});

test('non-feed documents keep their existing classifications; zero items stays no_items', async () => {
  assert.equal((await fetchPublisherFeed(FEED, { fetchImpl: ok('<html><body>challenge</body></html>') })).reason, FEED_FAILURE.NOT_A_FEED);
  assert.equal((await fetchPublisherFeed(FEED, { fetchImpl: ok(rss(''))})).reason, FEED_FAILURE.NO_ITEMS);
});

test('validateFeedStructure: unit-level negatives for empty and non-string input', () => {
  for (const v of ['', '   ', null, undefined, 5]) assert.equal(validateFeedStructure(v).ok, false);
});

test('SSRF: literal private/loopback publisher feed hosts are never fetched (§7.3)', async () => {
  for (const feedUrl of [
    'http://127.0.0.1/feed.xml',
    'http://169.254.169.254/feed.xml',
    'http://10.0.0.5/feed.xml',
    'http://192.0.2.1/feed.xml',
    'http://[::1]/feed.xml',
    'http://[2002:7f00:1::]/feed.xml',
    'http://2130706433/feed.xml',
  ]) {
    let calls = 0;
    const fetchImpl = markTestTransport(async () => { calls++; return new Response(feedXml([{ link: L1 }]), { status: 200 }); });
    const r = await fetchPublisherFeed({ id: 'x', feedUrl, hosts: ['x.example'] }, { fetchImpl });
    assert.equal(r.ok, false, feedUrl);
    assert.equal(r.reason, FEED_FAILURE.NOT_AUTHORIZED, feedUrl);
    assert.equal(calls, 0, `${feedUrl} must never be requested`);
  }
});

function closeServer(server) {
  return new Promise((resolve) => {
    try { server.closeAllConnections?.(); } catch { /* ignore */ }
    try { server.close(() => resolve()); } catch { resolve(); }
  });
}

test('SSRF: a publisher-feed hostname resolving to loopback is blocked before any dial', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => { hits += 1; res.end(feedXml([{ link: L1 }])); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    const r = await fetchPublisherFeed(
      { id: 'x', feedUrl: `http://rebind.example:${port}/feed.xml`, hosts: ['rebind.example'] },
      { fetchImpl: fetch, dnsLookup: async () => [{ address: '127.0.0.1', family: 4 }] },
    );
    assert.equal(r.ok, false);
    assert.equal(r.reason, FEED_FAILURE.NOT_AUTHORIZED);
    assert.match(r.reasonDetail ?? '', /ssrf_blocked_host/);
    assert.equal(hits, 0, 'the loopback server must never receive a connection');
  } finally {
    await closeServer(server);
  }
});

test('SSRF: a publisher-feed hostname resolving to a private address is blocked', async () => {
  const r = await fetchPublisherFeed(
    { id: 'x', feedUrl: 'http://internal.example/feed.xml', hosts: ['internal.example'] },
    { fetchImpl: fetch, dnsLookup: async () => [{ address: '10.1.2.3', family: 4 }] },
  );
  assert.equal(r.ok, false);
  assert.equal(r.reason, FEED_FAILURE.NOT_AUTHORIZED);
  assert.match(r.reasonDetail ?? '', /ssrf_blocked_host/);
});

test('SSRF: mixed public/private DNS answers are blocked (any non-public answer fails the host)', async () => {
  const r = await fetchPublisherFeed(
    { id: 'x', feedUrl: 'http://mixed.example/feed.xml', hosts: ['mixed.example'] },
    { fetchImpl: fetch, dnsLookup: async () => [
      { address: '93.184.216.34', family: 4 },
      { address: '192.168.1.10', family: 4 },
    ] },
  );
  assert.equal(r.ok, false);
  assert.equal(r.reason, FEED_FAILURE.NOT_AUTHORIZED);
  assert.match(r.reasonDetail ?? '', /ssrf_blocked_host/);
});

test('SSRF: DNS rebinding (public pre-check, loopback connect) is blocked at the pinned lookup', async () => {
  let hits = 0;
  const server = http.createServer((req, res) => { hits += 1; res.end(feedXml([{ link: L1 }])); });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    const port = server.address().port;
    let lookups = 0;
    const r = await fetchPublisherFeed(
      { id: 'x', feedUrl: `http://rebind.example:${port}/feed.xml`, hosts: ['rebind.example'] },
      {
        fetchImpl: fetch,
        dnsLookup: async () => {
          lookups += 1;
          return lookups === 1
            ? [{ address: '93.184.216.34', family: 4 }]
            : [{ address: '127.0.0.1', family: 4 }];
        },
      },
    );
    assert.equal(r.ok, false);
    assert.equal(r.reason, FEED_FAILURE.NOT_AUTHORIZED);
    assert.match(r.reasonDetail ?? '', /ssrf_blocked_host/);
    assert.equal(hits, 0, 'the connect-time lookup must reject before dialling the rebound address');
    assert.ok(lookups >= 2, `pre-check and pinned connect lookups must both run (saw ${lookups})`);
  } finally {
    await closeServer(server);
  }
});

test('SSRF: the existing publisher-feed policy still reports 3xx and never follows a redirect', async () => {
  let calls = 0;
  const impl = markTestTransport(async () => {
    calls += 1;
    return new Response(null, { status: 302, headers: { location: 'http://127.0.0.1/internal' } });
  });
  const r = await fetchPublisherFeed(FEED, { fetchImpl: impl });
  assert.equal(r.ok, false);
  assert.equal(r.reason, FEED_FAILURE.REDIRECT_NOT_FOLLOWED);
  assert.equal(calls, 1, 'a redirect destination must not be requested');
});

test('publisher-feed response size cap rejects an oversized streamed body', async () => {
  const big = feedXml([{ link: L1 }]) + 'x'.repeat(500);
  const r = await fetchPublisherFeed(FEED, { fetchImpl: markTestTransport(async () => new Response(big, { status: 200 })), maxBytes: 100 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, FEED_FAILURE.TOO_LARGE);
});

test('publisher-feed timeout aborts an in-flight request and reports TIMEOUT', async () => {
  const hang = markTestTransport((url, { signal }) => new Promise((resolve, reject) => {
    signal.addEventListener('abort', () => {
      const e = new Error('aborted');
      e.name = 'AbortError';
      reject(e);
    });
  }));
  const r = await fetchPublisherFeed(FEED, { fetchImpl: hang, timeoutMs: 20 });
  assert.equal(r.ok, false);
  assert.equal(r.reason, FEED_FAILURE.TIMEOUT);
});
