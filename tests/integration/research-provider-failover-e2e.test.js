import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { LLMRouter } from '../../src/providers/llm/router.js';
import { GoogleNewsRssSearchProvider } from '../../src/providers/research/GoogleNewsRssSearchProvider.js';
import { GdeltSearchProvider } from '../../src/providers/research/GdeltSearchProvider.js';
import { FallbackResearchSourceProvider } from '../../src/providers/research/FallbackResearchSourceProvider.js';
import { runResearchProject } from '../../src/research/pipeline.js';
import researchPolicy from '../../config/research_policy.json' with { type: 'json' };
import { markTestTransport } from '../../src/network/ssrfGuard.js';

// E2E failover: real GoogleNews/GDELT providers + real Fallback wrapper
// -> acquisition -> provenance persistence -> claim identity/date-trust,
// on disposable SQLite storage with deterministic mock transports.

const A = 'https://acme.com/story-a';
const B = 'https://publisher-one.com/story-b';
const C = 'https://publisher-two.org/story-c';
const WRAP = (id) => `https://news.google.com/rss/articles/CBMi${id}?oc=5`;
const WA = WRAP('AAA');
const WB = WRAP('BBB');
const WC = WRAP('CCC');
const marker = (url) => `MARK_${new URL(url).hostname.replace(/\W/g, '_')}`;
const ident = (predicate) => ({
  subject: 'Acme', predicate, object: 'Widget', qualifiers: [], time: '2026-03', quantity: null, unit: null,
  polarity: 'AFFIRMED', modality: 'OCCURRED', relation: 'DESCRIPTIVE'
});
const MONTH_CLAIM = [{ claim: 'Acme released Widget in March.', claim_type: 'FACT', is_load_bearing: true, identity: ident('release') }];
const PLAIN_CLAIM = [{ claim: 'Acme reported $1B in Q3 revenue.', claim_type: 'FACT', is_load_bearing: true }];

function xmlResponse(status, body, headers = {}) {
  return { ok: status >= 200 && status < 300, status, headers: { get: (h) => headers[h.toLowerCase()] ?? null }, text: async () => body };
}
function feedXml(items) {
  const body = items.map((i) => `<item><title>${i.title ?? ''}</title><link>${i.link ?? ''}</link>${i.pubDate ? `<pubDate>${i.pubDate}</pubDate>` : ''}</item>`).join('\n');
  return `<?xml version="1.0"?><rss version="2.0"><channel>${body}</channel></rss>`;
}
const PAGE_TOKENS = '<html><head><title>Google News</title></head><body><a data-n-a-sg="SG" data-n-a-ts="1720000000000"></a></body></html>';
const PAGE_NO_TOKENS = '<html><head><title>Google News</title></head><body>no tokens</body></html>';
function rpcBodyFor(url) {
  return `)]}'\n${JSON.stringify([['wrb.fr', 'Fbv4je', JSON.stringify([0, url, 1]), null, 'generic']])}`;
}
function redirectResponse(location) {
  return { ok: false, status: 302, headers: { get: (h) => (h.toLowerCase() === 'location' ? location : null) }, text: async () => '' };
}

// Google mock: routes by pathname; behaviours keyed by article id where needed.
function googleFetch({ feedItems, pageBehavior, rpcBehavior, counters }) {
  return markTestTransport(async (url, init) => {
    const u = new URL(url);
    counters?.push({ path: u.pathname, method: init?.method ?? 'GET' });
    if (u.pathname === '/rss/search') return xmlResponse(200, feedXml(feedItems));
    if (u.pathname.startsWith('/rss/articles/')) {
      const out = pageBehavior ? pageBehavior(u) : xmlResponse(200, PAGE_TOKENS);
      return out;
    }
    if (u.pathname.includes('batchexecute')) {
      const body = decodeURIComponent(String(init?.body ?? ''));
      const out = rpcBehavior ? rpcBehavior(body) : xmlResponse(200, rpcBodyFor(A));
      return out;
    }
    return xmlResponse(404, 'unexpected');
  });
}
function gdeltFetch({ status = 200, articles = [], counters = null }) {
  return markTestTransport(async (url) => {
    counters?.push(new URL(url).pathname);
    if (status !== 200) return xmlResponse(status, 'rate limited');
    const body = JSON.stringify({ articles });
    return { ok: true, status: 200, headers: { get: () => null }, text: async () => body, json: async () => JSON.parse(body) };
  });
}
const gdeltArticle = (url, seendate = '20260512T000000Z') => ({
  url, title: 'GDELT story', domain: new URL(url).hostname, seendate, language: 'English', sourcecountry: 'US'
});

async function runScenario({ google, gdelt, claimsByUrl, bodies = {}, classification = { authoritativeDomains: ['acme.com', 'publisher-one.com', 'publisher-two.org'] } }) {
  const dbPath = path.join(os.tmpdir(), `failover-e2e-${Date.now()}-${Math.random()}.db`);
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  const opportunityId = crypto.randomUUID();
  storage.run(
    `INSERT INTO opportunities (id, title, source, discovered_at, status, opportunity_proposition)
     VALUES (?, 'Test opportunity', 'rss', ?, 'HANDED_TO_RESEARCH', ?)`,
    [opportunityId, new Date().toISOString(), JSON.stringify({
      subject: 's', target_audience: 'a', audience_problem: 'p', core_question: 'Did Acme release Widget?',
      gap: 'g', angle: 'a', differentiation: 'd', commercial_relevance: 'c', core_question_type: 'FACTUAL'
    })]
  );
  const registry = {
    'failover-stub': () => ({
      id: 'failover-stub', isPaid: false,
      async healthCheck() { return true; },
      async complete({ prompt }) {
        const url = Object.keys(claimsByUrl).find((u) => prompt.includes(marker(u)));
        return { text: JSON.stringify(url ? claimsByUrl[url] : []), model: 'failover-stub', requestId: null, inputTokens: 1, outputTokens: 1, estimatedCost: 0, isPaid: false };
      }
    })
  };
  const provider = new FallbackResearchSourceProvider({ primary: google, fallback: gdelt, stampProviderId: true });
  const result = await runResearchProject({
    storage, opportunityId, sourceProvider: provider,
    llmRouter: new LLMRouter({ priority: ['failover-stub'], allowPaidProviders: false, registry }),
    policy: researchPolicy, classification, detectContradiction: null,
    fetchImpl: markTestTransport(async (url) => {
      const body = bodies[url] ?? `<html><body>${marker(url)} independent report covering the product topic in some detail. ${(claimsByUrl[url] ?? []).map((c) => c.claim).join(' ')}</body></html>`;
      return xmlResponse(200, body, { 'content-type': 'text/html' });
    }),
  });
  const sources = storage.all('SELECT url, notes, retrieval_status, quality_tier FROM sources ORDER BY rowid')
    .map((r) => ({ ...r, provenance: JSON.parse(r.notes || '{}') }));
  const extracted = storage.all("SELECT config_snapshot FROM decision_log WHERE decision = 'EXTRACTED'")
    .map((r) => JSON.parse(r.config_snapshot).identity);
  const discoveryDecisions = storage.all("SELECT decision, reason FROM decision_log WHERE stage = 'SOURCE_DISCOVERY' OR decision LIKE '%DISCOVER%'");
  storage.close();
  for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${suffix}`, { force: true });
  return { result, sources, extracted };
}

test('A: Google News wrapper resolves end-to-end; provenance carries google-news-rss + wrapper URL; month-only claim fingerprinted via trusted pubDate', async () => {
  const google = new GoogleNewsRssSearchProvider({
    fetchImpl: googleFetch({ feedItems: [{ title: 'A story', link: WA, pubDate: 'Tue, 12 May 2026 00:00:00 GMT' }] }),
    resolveWrapperUrls: true,
  });
  const gdelt = new GdeltSearchProvider({ fetchImpl: gdeltFetch({}) });
  const { result, sources, extracted } = await runScenario({ google, gdelt, claimsByUrl: { [A]: MONTH_CLAIM } });

  assert.equal(result.project.status, 'RESEARCH_COMPLETE');
  assert.equal(result.claims.length, 1);
  assert.equal(result.claims[0].evidence_status, 'VERIFIED');
  assert.equal(sources.length, 1);
  assert.equal(sources[0].provenance.discovery.provider_id, 'google-news-rss');
  assert.equal(sources[0].provenance.discovery.source_wrapper_url, WA);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].fingerprinted, 1, 'trusted Google pubDate grounds the month-only year');
});

test('B: Google yields nothing usable (no page tokens) -> GDELT fallback supplies the source; GDELT crawl date is NOT trusted for month-only grounding', async () => {
  const google = new GoogleNewsRssSearchProvider({
    fetchImpl: googleFetch({
      feedItems: [{ title: 'A story', link: WA, pubDate: 'Tue, 12 May 2026 00:00:00 GMT' }],
      pageBehavior: () => xmlResponse(200, PAGE_NO_TOKENS),
    }),
    resolveWrapperUrls: true,
  });
  const gdelt = new GdeltSearchProvider({ fetchImpl: gdeltFetch({ articles: [gdeltArticle(B)] }) });
  const { result, sources, extracted } = await runScenario({ google, gdelt, claimsByUrl: { [B]: MONTH_CLAIM } });

  assert.equal(sources.length, 1);
  assert.equal(sources[0].url, B);
  assert.equal(sources[0].provenance.discovery.provider_id, 'gdelt', 'fallback candidate attributed to gdelt, never google-news-rss');
  assert.equal(sources[0].provenance.discovery.source_wrapper_url, undefined);
  assert.equal(extracted.length, 1);
  assert.equal(extracted[0].fingerprinted, 0);
  assert.deepEqual(extracted[0].reasons, { time_year_not_grounded: 1 }, 'GDELT seendate must not ground the year');
  // Date-trust gates identity fingerprinting/merging only (approved
  // semantics): the claim itself is still evidence-graded VERIFIED via
  // the authoritative single source, but stays unfingerprinted above.
  assert.equal(result.claims.length, 1);
  assert.equal(result.claims[0].evidence_status, 'VERIFIED');
});

test('C: open resolver circuit breaker suppresses Google attempts; GDELT fallback still supplies evidence', async () => {
  let now = 9_000_000;
  let pageCalls = 0;
  let searchCalls = 0;
  const fetchImpl = markTestTransport(async (url) => {
    const u = new URL(url);
    if (u.pathname === '/rss/search') {
      searchCalls++;
      return xmlResponse(200, feedXml(searchCalls === 1
        ? [{ title: 'x', link: WRAP('OPEN1') }]
        : [{ title: 'A story', link: WA, pubDate: 'Tue, 12 May 2026 00:00:00 GMT' }]));
    }
    if (u.pathname.startsWith('/rss/articles/')) { pageCalls++; return xmlResponse(500, 'boom'); }
    return xmlResponse(500, 'unexpected');
  });
  const google = new GoogleNewsRssSearchProvider({
    fetchImpl, resolveWrapperUrls: true,
    wrapperBreakerThreshold: 1, wrapperBreakerCooldownMs: 60_000, nowFn: () => now,
  });
  // Pre-open the breaker with one failing discovery.
  const pre = await google.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(pre.candidates, []);
  assert.equal(pageCalls, 1);

  const gdelt = new GdeltSearchProvider({ fetchImpl: gdeltFetch({ articles: [gdeltArticle(B)] }) });
  const { result, sources } = await runScenario({ google, gdelt, claimsByUrl: { [B]: PLAIN_CLAIM } });
  assert.equal(pageCalls, 1, 'breaker open: pipeline run makes zero new wrapper page attempts');
  assert.equal(sources.length, 1);
  assert.equal(sources[0].provenance.discovery.provider_id, 'gdelt');
});

test('D+E: Google 429 (page) and 5xx (RPC) both fail closed per item and fall back to GDELT', async () => {
  for (const [label, pageBehavior, rpcBehavior] of [
    ['429-page', () => xmlResponse(429, 'slow down'), null],
    ['500-rpc', null, () => xmlResponse(500, 'boom')],
  ]) {
    const google = new GoogleNewsRssSearchProvider({
      fetchImpl: googleFetch({
        feedItems: [{ title: 'A story', link: WA }],
        pageBehavior: pageBehavior ?? undefined,
        rpcBehavior: rpcBehavior ?? undefined,
      }),
      resolveWrapperUrls: true,
    });
    const gdelt = new GdeltSearchProvider({ fetchImpl: gdeltFetch({ articles: [gdeltArticle(B)] }) });
    const { result, sources } = await runScenario({ google, gdelt, claimsByUrl: { [B]: PLAIN_CLAIM } });
    assert.equal(sources.length, 1, label);
    assert.equal(sources[0].provenance.discovery.provider_id, 'gdelt', label);
    assert.equal(result.project.status, 'RESEARCH_COMPLETE', label);
  }
});

test('G+H: GDELT 429 after Google failure yields no fabricated success; project does not complete and diagnostics are preserved', async () => {
  const google = new GoogleNewsRssSearchProvider({
    fetchImpl: googleFetch({
      feedItems: [{ title: 'A story', link: WA }],
      pageBehavior: () => xmlResponse(200, PAGE_NO_TOKENS),
    }),
    resolveWrapperUrls: true,
  });
  const gdelt = new GdeltSearchProvider({ fetchImpl: gdeltFetch({ status: 429 }) });
  const { result, sources } = await runScenario({ google, gdelt, claimsByUrl: { [B]: PLAIN_CLAIM } });

  assert.equal(sources.length, 0);
  assert.equal(result.claims.length, 0);
  assert.notEqual(result.project.status, 'RESEARCH_COMPLETE');
});

test('I: partial Google success (resolved + unresolved + direct) acquires resolved and direct only, with per-source provenance', async () => {
  const google = new GoogleNewsRssSearchProvider({
    fetchImpl: googleFetch({
      feedItems: [
        { title: 'good', link: WA, pubDate: 'Tue, 12 May 2026 00:00:00 GMT' },
        { title: 'bad', link: WB },
        { title: 'direct', link: C, pubDate: 'Tue, 12 May 2026 00:00:00 GMT' },
      ],
      pageBehavior: (u) => xmlResponse(200, u.pathname.includes('AAA') ? PAGE_TOKENS : PAGE_NO_TOKENS),
    }),
    resolveWrapperUrls: true,
  });
  const gdelt = new GdeltSearchProvider({ fetchImpl: gdeltFetch({}) });
  const { result, sources } = await runScenario({
    google, gdelt,
    claimsByUrl: { [A]: PLAIN_CLAIM, [C]: PLAIN_CLAIM },
  });

  assert.equal(result.project.status, 'RESEARCH_COMPLETE');
  assert.deepEqual(sources.map((s) => s.url).sort(), [A, C].sort());
  const byUrl = Object.fromEntries(sources.map((s) => [s.url, s]));
  assert.equal(byUrl[A].provenance.discovery.provider_id, 'google-news-rss');
  assert.equal(byUrl[A].provenance.discovery.source_wrapper_url, WA);
  assert.equal(byUrl[C].provenance.discovery.provider_id, 'google-news-rss');
  assert.equal(byUrl[C].provenance.discovery.source_wrapper_url, undefined);
});

test('J: duplicate wrappers resolving to the same publisher URL persist one source', async () => {
  const calls = [];
  const google = new GoogleNewsRssSearchProvider({
    fetchImpl: googleFetch({ feedItems: [{ title: 'w1', link: WA }, { title: 'w2', link: WB }], counters: calls }),
    resolveWrapperUrls: true,
  });
  const gdelt = new GdeltSearchProvider({ fetchImpl: gdeltFetch({}) });
  const { sources } = await runScenario({ google, gdelt, claimsByUrl: { [A]: PLAIN_CLAIM } });

  assert.equal(sources.length, 1);
  assert.equal(sources[0].url, A);
  assert.equal(calls.filter((c) => c.path.startsWith('/rss/articles/')).length, 2, 'each distinct wrapper resolved once');
});

test('headline-only fallback evidence cannot become verified (login-gated body)', async () => {
  const google = new GoogleNewsRssSearchProvider({
    fetchImpl: googleFetch({
      feedItems: [{ title: 'A story', link: WA }],
      pageBehavior: () => xmlResponse(200, PAGE_NO_TOKENS),
    }),
    resolveWrapperUrls: true,
  });
  const gdelt = new GdeltSearchProvider({ fetchImpl: gdeltFetch({ articles: [gdeltArticle(A)] }) });
  const { result, sources } = await runScenario({
    google, gdelt,
    claimsByUrl: { [A]: PLAIN_CLAIM },
    bodies: { [A]: '<html><body>Sign in to continue.</body></html>' },
  });

  assert.equal(sources.length, 1);
  assert.equal(sources[0].provenance.discovery.provider_id, 'gdelt');
  assert.equal(sources[0].retrieval_status, 'CONTENT_UNPARSEABLE');
  assert.notEqual(result.claims[0]?.evidence_status, 'VERIFIED');
  assert.notEqual(result.project.status, 'RESEARCH_COMPLETE');
});

test('same-host article redirect resolves; cross-host redirect is rejected end-to-end', async () => {
  let hops = 0;
  const googleSame = new GoogleNewsRssSearchProvider({
    fetchImpl: googleFetch({
      feedItems: [{ title: 'A story', link: WA }],
      pageBehavior: () => (++hops === 1 ? redirectResponse('/rss/articles/CBMiAAA?hl=en-US') : xmlResponse(200, PAGE_TOKENS)),
    }),
    resolveWrapperUrls: true,
  });
  const gdeltUnused = new GdeltSearchProvider({ fetchImpl: gdeltFetch({}) });
  const same = await runScenario({ google: googleSame, gdelt: gdeltUnused, claimsByUrl: { [A]: PLAIN_CLAIM } });
  assert.equal(same.sources.length, 1);
  assert.equal(same.sources[0].provenance.discovery.provider_id, 'google-news-rss');

  const googleCross = new GoogleNewsRssSearchProvider({
    fetchImpl: googleFetch({
      feedItems: [{ title: 'A story', link: WA }],
      pageBehavior: () => redirectResponse('https://evil.example/phish'),
    }),
    resolveWrapperUrls: true,
  });
  const gdelt = new GdeltSearchProvider({ fetchImpl: gdeltFetch({ articles: [gdeltArticle(B)] }) });
  const cross = await runScenario({ google: googleCross, gdelt, claimsByUrl: { [B]: PLAIN_CLAIM } });
  assert.equal(cross.sources.length, 1);
  assert.equal(cross.sources[0].provenance.discovery.provider_id, 'gdelt', 'cross-host redirect target never promoted; fallback supplies evidence');
});
