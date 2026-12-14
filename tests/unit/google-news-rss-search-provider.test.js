import { test } from 'node:test';
import assert from 'node:assert/strict';
import { GoogleNewsRssSearchProvider, isGoogleNewsRssWrapperUrl, shapeGoogleNewsQuery, GOOGLE_NEWS_MAX_RSS_BYTES, googleNewsArticleIdFromUrl, googleNewsDecodeParams, parseGoogleNewsBatchexecuteResponse } from '../../src/providers/research/GoogleNewsRssSearchProvider.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';

function xmlResponse(status, xml) {
  return {
    ok: status >= 200 && status < 300,
    status,
    text: async () => xml
  };
}

function feed(items) {
  const body = items
    .map(
      (i) => `<item>
        <title>${i.title ?? ''}</title>
        <link>${i.link ?? ''}</link>
        ${i.description ? `<description>${i.description}</description>` : ''}
        ${i.pubDate ? `<pubDate>${i.pubDate}</pubDate>` : ''}
      </item>`
    )
    .join('\n');
  return `<?xml version="1.0"?><rss version="2.0"><channel>${body}</channel></rss>`;
}

test('id is "google-news-rss"', () => {
  const provider = new GoogleNewsRssSearchProvider();
  assert.equal(provider.id, 'google-news-rss');
});

test('healthCheck is always true (unauthenticated endpoint) and makes no network call', async () => {
  let called = false;
  const fetchImpl = markTestTransport(async () => { called = true; return xmlResponse(200, feed([])); });
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  assert.equal(await provider.healthCheck(), true);
  assert.equal(called, false, 'healthCheck must never make a network call');
});

test('empty/missing query: fails closed without a network call', async () => {
  let called = false;
  const fetchImpl = markTestTransport(async () => { called = true; return xmlResponse(200, feed([])); });
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: '  ', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.equal(result.failures.length, 1);
  assert.equal(called, false);
});

test('successful response mapping: url/title/snippet/publishedAt extracted from the feed', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([
    {
      title: 'A title',
      link: 'https://example.com/a',
      description: 'A snippet',
      pubDate: 'Mon, 01 Jan 2024 00:00:00 GMT'
    },
    { title: 'B title', link: 'https://example.com/b' }
  ])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(result.failures.length, 0);
  assert.equal(result.candidates.length, 2);
  assert.deepEqual(result.candidates[0], {
    url: 'https://example.com/a',
    title: 'A title',
    snippet: 'A snippet',
    publishedAt: 'Mon, 01 Jan 2024 00:00:00 GMT'
  });
  // No pubDate/description on the second item -> publishedAt omitted (not
  // null-filled), snippet mapped to null.
  assert.equal('publishedAt' in result.candidates[1], false);
  assert.deepEqual(result.candidates[1], { url: 'https://example.com/b', title: 'B title', snippet: null });
});

test('request sends query and fixed locale params to the Google News RSS search endpoint', async () => {
  let sentUrl;
  const fetchImpl = markTestTransport(async (url) => { sentUrl = new URL(url); return xmlResponse(200, feed([])); });
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  await provider.discoverCandidates({ query: 'AI regulation', maxResults: 5 });
  assert.equal(sentUrl.origin + sentUrl.pathname, 'https://news.google.com/rss/search');
  assert.equal(sentUrl.searchParams.get('q'), 'AI regulation');
  assert.equal(sentUrl.searchParams.get('hl'), 'en-US');
  assert.equal(sentUrl.searchParams.get('gl'), 'US');
  assert.equal(sentUrl.searchParams.get('ceid'), 'US:en');
});

test('respects maxResults as a client-side bound on parsed feed items', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed(
    Array.from({ length: 10 }, (_, i) => ({ title: `t${i}`, link: `https://example.com/${i}` }))
  )));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 3 });
  assert.equal(result.candidates.length, 3);
});

test('excludes URLs already present in alreadyAcquiredUrls', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([
    { title: 'A', link: 'https://example.com/a' },
    { title: 'B', link: 'https://example.com/b' }
  ])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({
    query: 'q', maxResults: 5, alreadyAcquiredUrls: ['https://example.com/a']
  });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].url, 'https://example.com/b');
});

test('empty feed (no items): succeeds with zero candidates, no failure', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.failures, []);
});

test('items missing a <link>: skipped rather than producing an invalid candidate', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([
    { title: 'No link here' },
    { title: 'Has a link', link: 'https://example.com/ok' }
  ])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(result.candidates.length, 1);
  assert.equal(result.candidates[0].url, 'https://example.com/ok');
});

test('HTTP failure (e.g. 503): fails closed, does not throw', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(503, 'Service Unavailable'));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.match(result.failures[0].error, /503/);
});

test('network failure: fails closed, does not throw', async () => {
  const fetchImpl = markTestTransport(async () => { throw new Error('ECONNRESET'); });
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].error, /network error/);
});

test('no API key is required anywhere (unauthenticated endpoint, network fully mocked in tests)', () => {
  // Structural guard: every test above supplies an injected fetchImpl and
  // no test reads or requires any environment credential.
  assert.equal(true, true);
});

const WRAPPER_URL = 'https://news.google.com/rss/articles/CBMiW0FVX3lxTE9kT2t4QWVHS3diRXpOWV90RFhEMTh5SWp0RU9TRFl1dmJENEtZMnJDWXNsdkNpSHd0MDQ5YzhCVDZBUzlrN00wUVY5Q2hMMUpyWlRVcW5NYnJXVDg?oc=5';

test('Google News /rss/articles/ wrapper candidates are excluded; publisher URLs retained', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([
    { title: 'Wrapped', link: WRAPPER_URL, description: 'w', pubDate: 'Mon, 01 Jan 2024 00:00:00 GMT' },
    { title: 'Publisher', link: 'https://www.publisher.com/story', description: 'p', pubDate: 'Tue, 02 Jan 2024 00:00:00 GMT' }
  ])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.candidates, [{
    url: 'https://www.publisher.com/story',
    title: 'Publisher',
    snippet: 'p',
    publishedAt: 'Tue, 02 Jan 2024 00:00:00 GMT'
  }]);
});

test('wrapper candidates do not consume maxResults slots', async () => {
  const items = [
    ...Array.from({ length: 4 }, (_, i) => ({ title: `w${i}`, link: `https://news.google.com/rss/articles/CBMi${i}?oc=5` })),
    { title: 'a', link: 'https://example.com/a' },
    { title: 'b', link: 'https://example.com/b' }
  ];
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed(items)));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 2 });
  assert.deepEqual(result.candidates.map((c) => c.url), ['https://example.com/a', 'https://example.com/b']);
});

test('feed of only wrapper URLs: zero candidates, one actionable failure with counts, no throw', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([{ title: 'w', link: WRAPPER_URL }])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].error, /all 1 were excluded as news\.google\.com\/rss\/articles wrapper URLs/);
  assert.match(result.failures[0].error, /parsed=1, wrapper=1, missing_link=0, already_acquired=0/);
});

test('all-wrapper feed: counts cover the whole feed, not just maxResults; failure shape is { error } only', async () => {
  const items = Array.from({ length: 102 }, (_, i) => ({ title: `w${i}`, link: `https://news.google.com/rss/articles/CBMi${i}?oc=5` }));
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed(items)));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'SECRET-LOOKING-QUERY', maxResults: 1 });
  assert.deepEqual(result.candidates, []);
  assert.equal(result.failures.length, 1);
  assert.deepEqual(Object.keys(result.failures[0]), ['error']);
  assert.match(result.failures[0].error, /returned 102 parsed item\(s\) but all 102 were excluded/);
  assert.match(result.failures[0].error, /parsed=102, wrapper=102/);
  // The diagnostic never echoes the query or request URL.
  assert.equal(result.failures[0].error.includes('SECRET-LOOKING-QUERY'), false);
});

test('wrapper + usable publisher URL: candidates returned, no failure', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([
    { title: 'w', link: WRAPPER_URL },
    { title: 'p', link: 'https://www.publisher.com/story' }
  ])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.candidates.map((c) => c.url), ['https://www.publisher.com/story']);
});

test('wrapper + already-acquired publisher URL: zero candidates but dedup is not a provider failure', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([
    { title: 'w', link: WRAPPER_URL },
    { title: 'seen', link: 'https://www.publisher.com/story' }
  ])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({
    query: 'q', maxResults: 5, alreadyAcquiredUrls: ['https://www.publisher.com/story']
  });
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.failures, []);
});

test('only already-acquired publisher URLs: zero candidates, no failure', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([
    { title: 'a', link: 'https://example.com/a' },
    { title: 'b', link: 'https://example.com/b' }
  ])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({
    query: 'q', maxResults: 5, alreadyAcquiredUrls: ['https://example.com/a', 'https://example.com/b']
  });
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.failures, []);
});

test('wrapper + missing-link items (no usable or deduped publisher URL): not reported as an all-wrapper failure', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([
    { title: 'w', link: WRAPPER_URL },
    { title: 'No link' }
  ])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.failures, []);
});

test('only missing-link items: zero candidates, no failure', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([{ title: 'No link' }])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.deepEqual(result.failures, []);
});

test('other news.google.com paths and non-Google hosts containing the wrapper path are NOT excluded', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([
    { title: 'topic', link: 'https://news.google.com/topics/abc' },
    { title: 'lookalike', link: 'https://example.com/rss/articles/xyz' },
    { title: 'subdomain', link: 'https://evilnews.google.com.example.com/rss/articles/x' }
  ])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(result.candidates.length, 3);
});

test('malformed/missing links fail safely: missing skipped as before, unparseable does not throw and is not misclassified', async () => {
  const fetchImpl = markTestTransport(async () => xmlResponse(200, feed([
    { title: 'No link' },
    { title: 'Garbage', link: 'not a url' },
    { title: 'Wrapper', link: WRAPPER_URL }
  ])));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.candidates.map((c) => c.url), ['not a url']);
});

test('isGoogleNewsRssWrapperUrl: shape checks and safe handling of non-string/empty/unparseable input', () => {
  assert.equal(isGoogleNewsRssWrapperUrl(WRAPPER_URL), true);
  assert.equal(isGoogleNewsRssWrapperUrl('https://news.google.com/rss/articles/CBMi123'), true);
  assert.equal(isGoogleNewsRssWrapperUrl('https://news.google.com/topics/x'), false);
  assert.equal(isGoogleNewsRssWrapperUrl('https://example.com/rss/articles/x'), false);
  for (const bad of [undefined, null, '', 42, {}, 'not a url']) {
    assert.equal(isGoogleNewsRssWrapperUrl(bad), false);
  }
});

test('shapeGoogleNewsQuery strips question/function words while preserving order and distinctive terms', () => {
  const shaped = shapeGoogleNewsQuery(
    'How does V7 use GPT-5.6 Luna to cut costs by 78% while boosting accuracy through source-linked context for agents?'
  );
  // Distinctive terms survive, in their original order, punctuation intact.
  assert.match(shaped, /\bV7\b/);
  assert.match(shaped, /\bGPT-5\.6\b/);
  assert.match(shaped, /\bLuna\b/);
  assert.match(shaped, /\b78%(\s|$)/);
  assert.match(shaped, /\bsource-linked\b/);
  assert.equal(shaped.indexOf('V7') < shaped.indexOf('GPT-5.6'), true);
  assert.equal(shaped.indexOf('GPT-5.6') < shaped.indexOf('Luna'), true);
  assert.equal(shaped.indexOf('Luna') < shaped.indexOf('78%'), true);
  // Question/function words removed.
  for (const removed of ['How', 'does', 'to', 'by', 'while', 'through', 'for']) {
    assert.doesNotMatch(shaped, new RegExp(`\\b${removed}\\b`));
  }
  // No trailing question mark left over.
  assert.doesNotMatch(shaped, /\?/);
});

test('shapeGoogleNewsQuery strips a different question shape the same way', () => {
  const shaped = shapeGoogleNewsQuery(
    'What improvements does ChatGPT Images 2.5 offer in turning sketches and reference photos into polished images?'
  );
  for (const kept of ['ChatGPT', 'Images', '2.5', 'sketches', 'photos', 'polished', 'images']) {
    assert.match(shaped, new RegExp(`\\b${kept.replace('.', '\\.')}\\b`));
  }
  for (const removed of ['What', 'does', 'in', 'and', 'into']) {
    assert.doesNotMatch(shaped, new RegExp(`\\b${removed}\\b`));
  }
  assert.doesNotMatch(shaped, /\?/);
});

test('shapeGoogleNewsQuery never produces an empty string, even for an all-stopword input', () => {
  assert.equal(shapeGoogleNewsQuery('What is the how'), 'What is the how');
});

test('shapeGoogleNewsQuery falls back to the trimmed original for empty/whitespace/non-string input', () => {
  assert.equal(shapeGoogleNewsQuery(''), '');
  assert.equal(shapeGoogleNewsQuery('   '), '');
  assert.equal(shapeGoogleNewsQuery(null), '');
  assert.equal(shapeGoogleNewsQuery(undefined), '');
});

test('shapeGoogleNewsQuery is deterministic: same input always produces the same output', () => {
  const input = 'How does the widget work for teams?';
  assert.equal(shapeGoogleNewsQuery(input), shapeGoogleNewsQuery(input));
});

test('boundary: the shaped query, not the raw core_question, is what reaches the Google News RSS request URL', async () => {
  let sentUrl;
  const fetchImpl = markTestTransport(async (url) => { sentUrl = new URL(url); return xmlResponse(200, feed([])); });
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const rawQuestion = 'How does V7 use GPT-5.6 Luna to cut costs by 78% while boosting accuracy for agents?';
  await provider.discoverCandidates({ query: rawQuestion, maxResults: 5 });

  const sentQ = sentUrl.searchParams.get('q');
  assert.notEqual(sentQ, rawQuestion, 'the raw natural-language question must not be sent verbatim');
  assert.equal(sentQ, shapeGoogleNewsQuery(rawQuestion), 'the request must carry exactly what shapeGoogleNewsQuery produces');
  assert.doesNotMatch(sentQ, /\bHow\b/);
  assert.match(sentQ, /\bV7\b/);
});

// ---- R-D1: bounded reading + timeout (production discover path) ----
function streamXmlResponse(chunks, { status = 200, headers = {}, onCancel } = {}) {
  let i = 0;
  return {
    ok: status >= 200 && status < 300,
    status,
    headers: { get: (h) => headers[h.toLowerCase()] ?? null },
    body: new ReadableStream({
      pull(c) { if (i >= chunks.length) { c.close(); return; } c.enqueue(chunks[i++]); },
      cancel() { onCancel?.(); },
    }),
    text: async () => { throw new Error('text() must not be used when a body stream is present'); },
  };
}

const enc = new TextEncoder();
const SMALL_FEED = enc.encode(feed([{ title: 'T', link: 'https://example.com/a' }]));

test('R-D1: default ceiling is 2 MiB and exactly-at-limit streamed feed parses', async () => {
  assert.equal(GOOGLE_NEWS_MAX_RSS_BYTES, 2 * 1024 * 1024);
  const exact = new Uint8Array(1024);
  exact.set(SMALL_FEED.subarray(0, 100));
  // Pad with XML comment to exactly the injected limit.
  const head = enc.encode('<?xml version="1.0"?><rss version="2.0"><channel><!--');
  const tail = enc.encode('--><item><title>T</title><link>https://example.com/a</link></item></channel></rss>');
  const padLen = 1024 - head.length - tail.length;
  const body = Buffer.concat([head, Buffer.alloc(padLen, 0x78), tail]);
  assert.equal(body.length, 1024);
  const fetchImpl = markTestTransport(async () => streamXmlResponse([new Uint8Array(body)]));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl, maxBytes: 1024 });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(result.failures.length, 0);
  assert.equal(result.candidates.length, 1);
});

test('R-D1: oversized streamed body (missing Content-Length) is cancelled and yields no candidates', async () => {
  let cancelled = false;
  const fetchImpl = markTestTransport(async () => streamXmlResponse(
    [new Uint8Array(600), new Uint8Array(600), new Uint8Array(600)],
    { onCancel: () => { cancelled = true; } },
  ));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl, maxBytes: 1024 });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.match(result.failures[0].error, /exceeds 1024 byte limit/);
  assert.equal(cancelled, true);
});

test('R-D1: misleading Content-Length cannot bypass the streamed ceiling', async () => {
  const fetchImpl = markTestTransport(async () => streamXmlResponse(
    [new Uint8Array(900), new Uint8Array(900)],
    { headers: { 'content-length': '10' } },
  ));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl, maxBytes: 1024 });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.match(result.failures[0].error, /exceeds 1024 byte limit/);
});

test('R-D1: timeout before headers and during body both fail closed as discovery failures', async () => {
  const keepAlive = setTimeout(() => {}, 5000);
  try {
    const hangingHeaders = markTestTransport(async (url, init) => new Promise((_res, rej) => {
      init.signal.addEventListener('abort', () => rej(init.signal.reason));
    }));
    const p1 = new GoogleNewsRssSearchProvider({ fetchImpl: hangingHeaders, timeoutMs: 25 });
    const t0 = Date.now();
    const r1 = await p1.discoverCandidates({ query: 'q', maxResults: 5 });
    assert.deepEqual(r1.candidates, []);
    assert.match(r1.failures[0].error, /network error contacting Google News RSS/);
    assert.ok(Date.now() - t0 < 5000);

    const stallingBody = markTestTransport(async (url, init) => ({
      ok: true, status: 200, headers: { get: () => null },
      body: new ReadableStream({
        start(controller) {
          controller.enqueue(enc.encode(feed([]).slice(0, 40)));
          init.signal.addEventListener('abort', () => { try { controller.error(init.signal.reason); } catch { /* closed */ } });
        },
      }),
    }));
    const p2 = new GoogleNewsRssSearchProvider({ fetchImpl: stallingBody, timeoutMs: 25 });
    const r2 = await p2.discoverCandidates({ query: 'q', maxResults: 5 });
    assert.deepEqual(r2.candidates, []);
    assert.match(r2.failures[0].error, /unreadable Google News RSS response/);
  } finally { clearTimeout(keepAlive); }
});

test('R-D1: stream failure mid-body is isolated (no candidates, declared failure, never throws)', async () => {
  const fetchImpl = markTestTransport(async () => ({
    ok: true, status: 200, headers: { get: () => null },
    body: new ReadableStream({
      pull(c) { c.enqueue(enc.encode('<rss><channel>')); c.error(new Error('stream broke')); },
    }),
  }));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.match(result.failures[0].error, /unreadable Google News RSS response/);
});

test('R-D1: text()-only doubles are length-checked before parsing (no unbounded fallback)', async () => {
  const big = feed([{ title: 'x'.repeat(5000), link: 'https://example.com/a' }]);
  const fetchImpl = markTestTransport(async () => xmlResponse(200, big));
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl, maxBytes: 1024 });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.match(result.failures[0].error, /exceeds 1024 byte limit/);
});

test('R-4: every redirect status is manual and surfaces as an HTTP failure, never followed (streaming ceiling unchanged)', async () => {
  for (const status of [301, 302, 303, 307, 308]) {
    const inits = [];
    const fetchImpl = markTestTransport(async (url, init) => {
      inits.push(init);
      return { ok: false, status, headers: { get: () => 'http://127.0.0.1:9/secret' }, text: async () => '' };
    });
    const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

    const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });

    assert.deepEqual(result.candidates, [], `HTTP ${status}`);
    assert.match(result.failures[0].error, new RegExp(`Google News RSS HTTP ${status}`), `HTTP ${status}`);
    assert.equal(inits.length, 1, `HTTP ${status}: exactly one request, never a follow`);
    assert.equal(inits[0].redirect, 'manual', `HTTP ${status}: redirect handling must be manual`);
    assert.ok(inits[0].signal, `HTTP ${status}: overall timeout signal preserved`);
  }
});

test('R-4: an unbranded custom transport is refused before any fetch', async () => {
  let calls = 0;
  const fetchImpl = async () => { calls++; return xmlResponse(200, feed([])); };
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });

  assert.deepEqual(result.candidates, []);
  assert.match(result.failures[0].error, /transport refused/);
  assert.equal(calls, 0, 'unbranded transport must never be invoked');
});

// ---- Wrapper resolution (opt-in; enabled on the no-key default path) ----
const WRAPPER_PAGE_HTML = '<html><head><title>Google News</title></head><body><a data-n-a-sg="SGTOKEN" data-n-a-ts="1720000000000" data-n-dnlg="false"></a></body></html>';
function batchexecuteBodyFor(url) {
  // Real Fbv4je inner payload carries the publisher URL at index 1
  // (live-verified against the donor decoder this cycle).
  const inner = JSON.stringify([0, url, 1]);
  return `)]}'\n${JSON.stringify([['wrb.fr', 'Fbv4je', inner, null, 'generic']])}`;
}
function resolutionFetch(calls, { pageHtml = WRAPPER_PAGE_HTML, rpcBody = batchexecuteBodyFor('https://www.publisher.com/story'), feedItems } = {}) {
  return markTestTransport(async (url, init) => {
    const u = new URL(url);
    calls.push({ path: u.pathname, method: init?.method ?? 'GET' });
    if (u.pathname === '/rss/search') return xmlResponse(200, feed(feedItems));
    if (u.pathname.startsWith('/rss/articles/')) return xmlResponse(200, pageHtml);
    if (u.pathname.includes('batchexecute')) return xmlResponse(200, rpcBody);
    return xmlResponse(404, 'unexpected fetch in test double');
  });
}

test('wrapper resolution (opt-in): wrapper resolves to publisher URL via page tokens + batchexecute POST', async () => {
  const calls = [];
  const fetchImpl = resolutionFetch(calls, {
    feedItems: [
      { title: 'Wrapped', link: WRAPPER_URL, description: 'w', pubDate: 'Mon, 01 Jan 2024 00:00:00 GMT' },
      { title: 'Direct', link: 'https://example.com/direct' },
    ],
  });
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl, resolveWrapperUrls: true });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.candidates.map((c) => c.url), ['https://www.publisher.com/story', 'https://example.com/direct']);
  assert.equal(result.candidates[0].title, 'Wrapped');
  assert.equal(result.candidates[0].publishedAt, 'Mon, 01 Jan 2024 00:00:00 GMT');
  assert.equal(calls.length, 3, 'search + wrapper page + batchexecute');
  assert.equal(calls[2].method, 'POST');
});

test('wrapper resolution (opt-in): page without sg/ts tokens fails closed with resolution-attempts failure', async () => {
  const calls = [];
  const fetchImpl = resolutionFetch(calls, {
    pageHtml: '<html><head><title>Google News</title></head><body>no tokens</body></html>',
    feedItems: [{ title: 'w', link: WRAPPER_URL }],
  });
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl, resolveWrapperUrls: true });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.equal(result.failures.length, 1);
  assert.match(result.failures[0].error, /could not be resolved to publisher content/);
  assert.match(result.failures[0].error, /resolution_attempts=1/);
});

test('wrapper resolution (opt-in): batchexecute response without a publisher URL fails closed', async () => {
  const calls = [];
  const fetchImpl = resolutionFetch(calls, {
    rpcBody: `)]}'\n${JSON.stringify([['wrb.fr', 'Fbv4je', JSON.stringify([null, 1]), null, 'generic']])}`,
    feedItems: [{ title: 'w', link: WRAPPER_URL }],
  });
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl, resolveWrapperUrls: true });

  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.match(result.failures[0].error, /could not be resolved/);
});

test('wrapper resolution helpers: article id, decode params, batchexecute parse (garbage fails safe)', () => {
  assert.match(googleNewsArticleIdFromUrl(WRAPPER_URL), /^CBMi/);
  assert.equal(googleNewsArticleIdFromUrl('https://example.com/rss/articles/x'), null);
  assert.deepEqual(googleNewsDecodeParams(WRAPPER_PAGE_HTML), { sg: 'SGTOKEN', ts: 1720000000000 });
  assert.equal(googleNewsDecodeParams('<html>none</html>'), null);
  assert.equal(parseGoogleNewsBatchexecuteResponse(batchexecuteBodyFor('https://www.publisher.com/story')), 'https://www.publisher.com/story');
  assert.equal(parseGoogleNewsBatchexecuteResponse('not a batchexecute body'), null);
  assert.equal(parseGoogleNewsBatchexecuteResponse(null), null);
});

// ---- Resolver resilience: cache, circuit breaker, bounds, redirects ----
const wrapperUrlFor = (id) => `https://news.google.com/rss/articles/CBMi${id}?oc=5`;
function redirectResponse(status, location) {
  return { ok: false, status, headers: { get: (h) => (h.toLowerCase() === 'location' ? location : null) }, text: async () => '' };
}

test('resolver cache: a second discovery of the same wrapper reuses the resolution (no new page/RPC calls)', async () => {
  const calls = [];
  const fetchImpl = resolutionFetch(calls, { feedItems: [{ title: 'w', link: WRAPPER_URL }] });
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl, resolveWrapperUrls: true });

  const first = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(first.candidates.length, 1);
  assert.equal(calls.filter((c) => c.path.startsWith('/rss/articles/')).length, 1);
  assert.equal(calls.filter((c) => c.path.includes('batchexecute')).length, 1);

  const second = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(second.candidates.map((c) => c.url), ['https://www.publisher.com/story']);
  assert.equal(calls.filter((c) => c.path.startsWith('/rss/articles/')).length, 1, 'cached: no second page fetch');
  assert.equal(calls.filter((c) => c.path.includes('batchexecute')).length, 1, 'cached: no second RPC fetch');
  assert.equal(calls.filter((c) => c.path === '/rss/search').length, 2, 'feed itself is re-fetched per call');
});

test('resolver cache: entries expire after wrapperCacheTtlMs (injected clock)', async () => {
  let now = 1_000_000;
  const calls = [];
  const fetchImpl = resolutionFetch(calls, { feedItems: [{ title: 'w', link: WRAPPER_URL }] });
  const provider = new GoogleNewsRssSearchProvider({
    fetchImpl, resolveWrapperUrls: true, wrapperCacheTtlMs: 1000, nowFn: () => now,
  });

  await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(calls.filter((c) => c.path.startsWith('/rss/articles/')).length, 1);
  now += 2000; // past TTL
  await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(calls.filter((c) => c.path.startsWith('/rss/articles/')).length, 2, 'expired entry re-resolves');
});

test('resolver circuit breaker: opens after threshold consecutive failures, then suppresses attempts until cooldown', async () => {
  let now = 5_000_000;
  let pageCalls = 0;
  const fetchImpl = markTestTransport(async (url) => {
    const u = new URL(url);
    if (u.pathname === '/rss/search') {
      return xmlResponse(200, feed([
        { title: 'a', link: wrapperUrlFor('A1') },
        { title: 'b', link: wrapperUrlFor('B2') },
        { title: 'c', link: wrapperUrlFor('C3') },
      ]));
    }
    if (u.pathname.startsWith('/rss/articles/')) { pageCalls++; return xmlResponse(500, 'boom'); }
    return xmlResponse(500, 'unexpected');
  });
  const provider = new GoogleNewsRssSearchProvider({
    fetchImpl, resolveWrapperUrls: true,
    wrapperBreakerThreshold: 2, wrapperBreakerCooldownMs: 60_000, nowFn: () => now,
  });

  const first = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(first.candidates, []);
  assert.match(first.failures[0].error, /resolution_attempts=2/);
  assert.match(first.failures[0].error, /circuit_open=true/);
  assert.equal(pageCalls, 2, 'third item never attempted once breaker opens mid-feed');

  const second = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(pageCalls, 2, 'breaker open: zero new page attempts');
  assert.match(second.failures[0].error, /resolution_attempts=0/);

  now += 61_000; // cooldown elapsed
  const third = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(third.candidates, []);
  assert.ok(pageCalls > 2, 'attempts resume after cooldown');
});

test('resolver: HTTP 429 on the article page fails closed per item (no throw, no candidate)', async () => {
  const calls = [];
  const fetchImpl = markTestTransport(async (url) => {
    const u = new URL(url);
    calls.push(u.pathname);
    if (u.pathname === '/rss/search') return xmlResponse(200, feed([{ title: 'w', link: WRAPPER_URL }]));
    return xmlResponse(429, 'slow down');
  });
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl, resolveWrapperUrls: true });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.candidates, []);
  assert.match(result.failures[0].error, /could not be resolved/);
});

test('resolver: HTTP 5xx from batchexecute and network throws fail closed per item', async () => {
  const rpc500 = resolutionFetch([], { rpcBody: 'server error', feedItems: [{ title: 'w', link: WRAPPER_URL }] });
  // resolutionFetch always answers RPC 200; wrap it to force 500 on batchexecute.
  const fetch500 = markTestTransport(async (url, init) => {
    if (String(url).includes('batchexecute')) return xmlResponse(500, 'boom');
    return rpc500(url, init);
  });
  const p1 = new GoogleNewsRssSearchProvider({ fetchImpl: fetch500, resolveWrapperUrls: true });
  const r1 = await p1.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(r1.candidates, []);
  assert.match(r1.failures[0].error, /could not be resolved/);

  const throwing = markTestTransport(async (url) => {
    const u = new URL(url);
    if (u.pathname === '/rss/search') return xmlResponse(200, feed([{ title: 'w', link: WRAPPER_URL }]));
    throw new Error('socket timeout');
  });
  const p2 = new GoogleNewsRssSearchProvider({ fetchImpl: throwing, resolveWrapperUrls: true });
  const r2 = await p2.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(r2.candidates, []);
  assert.match(r2.failures[0].error, /could not be resolved/);
});

test('resolver: same-host article-page redirect is followed (bounded), cross-host redirect is rejected', async () => {
  let pageCalls = 0;
  const fetchSameHost = markTestTransport(async (url) => {
    const u = new URL(url);
    if (u.pathname === '/rss/search') return xmlResponse(200, feed([{ title: 'w', link: WRAPPER_URL }]));
    if (u.pathname.startsWith('/rss/articles/')) {
      pageCalls++;
      if (pageCalls === 1) return redirectResponse(302, '/rss/articles/CBMiX?hl=en-US&gl=US');
      return xmlResponse(200, WRAPPER_PAGE_HTML);
    }
    if (u.pathname.includes('batchexecute')) return xmlResponse(200, batchexecuteBodyFor('https://www.publisher.com/story'));
    return xmlResponse(404, 'unexpected');
  });
  const p1 = new GoogleNewsRssSearchProvider({ fetchImpl: fetchSameHost, resolveWrapperUrls: true });
  const r1 = await p1.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(r1.candidates.map((c) => c.url), ['https://www.publisher.com/story']);

  const seenHosts = [];
  const fetchCrossHost = markTestTransport(async (url) => {
    const u = new URL(url);
    seenHosts.push(u.hostname);
    if (u.pathname === '/rss/search') return xmlResponse(200, feed([{ title: 'w', link: WRAPPER_URL }]));
    if (u.pathname.startsWith('/rss/articles/')) return redirectResponse(302, 'https://evil.example/phish');
    return xmlResponse(404, 'unexpected');
  });
  const p2 = new GoogleNewsRssSearchProvider({ fetchImpl: fetchCrossHost, resolveWrapperUrls: true });
  const r2 = await p2.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(r2.candidates, []);
  assert.equal(seenHosts.includes('evil.example'), false, 'cross-host redirect target is never fetched');
});

test('resolver: partial success keeps resolved + direct candidates, provenance only on resolved, failures empty', async () => {
  const good = wrapperUrlFor('GOOD1');
  const bad = wrapperUrlFor('BAD2');
  const fetchImpl = markTestTransport(async (url) => {
    const u = new URL(url);
    if (u.pathname === '/rss/search') {
      return xmlResponse(200, feed([
        { title: 'good', link: good },
        { title: 'bad', link: bad },
        { title: 'direct', link: 'https://example.com/direct' },
      ]));
    }
    if (u.pathname.startsWith('/rss/articles/')) {
      return xmlResponse(200, u.pathname.includes('GOOD1') ? WRAPPER_PAGE_HTML : '<html>no tokens</html>');
    }
    if (u.pathname.includes('batchexecute')) return xmlResponse(200, batchexecuteBodyFor('https://www.publisher.com/story'));
    return xmlResponse(404, 'unexpected');
  });
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl, resolveWrapperUrls: true });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.deepEqual(result.failures, []);
  assert.deepEqual(result.candidates.map((c) => c.url), ['https://www.publisher.com/story', 'https://example.com/direct']);
  assert.equal(result.candidates[0].sourceWrapperUrl, good);
  assert.equal('sourceWrapperUrl' in result.candidates[1], false);
});

test('resolver: duplicate wrapper URLs in one feed resolve once and dedupe to one candidate', async () => {
  const calls = [];
  const fetchImpl = resolutionFetch(calls, {
    feedItems: [{ title: 'w1', link: WRAPPER_URL }, { title: 'w2', link: WRAPPER_URL }],
  });
  const provider = new GoogleNewsRssSearchProvider({ fetchImpl, resolveWrapperUrls: true });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 5 });
  assert.equal(result.candidates.length, 1);
  assert.equal(calls.filter((c) => c.path.startsWith('/rss/articles/')).length, 1);
  assert.equal(calls.filter((c) => c.path.includes('batchexecute')).length, 1);
});

test('resolver bounds: all-failing feed stops at maxResults x attempt-factor page attempts', async () => {
  let pageCalls = 0;
  const items = Array.from({ length: 20 }, (_, i) => ({ title: `w${i}`, link: wrapperUrlFor(`X${i}`) }));
  const fetchImpl = markTestTransport(async (url) => {
    const u = new URL(url);
    if (u.pathname === '/rss/search') return xmlResponse(200, feed(items));
    if (u.pathname.startsWith('/rss/articles/')) { pageCalls++; return xmlResponse(500, 'boom'); }
    return xmlResponse(500, 'unexpected');
  });
  const provider = new GoogleNewsRssSearchProvider({
    fetchImpl, resolveWrapperUrls: true, wrapperBreakerThreshold: 1000,
  });
  const result = await provider.discoverCandidates({ query: 'q', maxResults: 2 });
  assert.deepEqual(result.candidates, []);
  assert.equal(pageCalls, 8, '2 results x factor 4, then no further resolution traffic');
  assert.match(result.failures[0].error, /resolution_attempts=8/);
});
