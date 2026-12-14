import { ResearchSourceProvider } from '../../research/ResearchSourceProvider.js';
import { resolveSafeFetch } from '../../network/ssrfGuard.js';
import { parseFeed } from '../../discovery/rssParser.js';
import { traceAsync, safeUrl } from '../../diagnostics/trace.js';

/**
 * Small, explicit set of natural-language question/function words that
 * are poor Google News search terms. Deliberately NOT a general English
 * stopword list -- just enough to turn a `core_question`-shaped sentence
 * into a compact keyword query, per the live-evidence finding (run #72/
 * #73: Google News RSS returned zero candidates, `failures=[]`, for the
 * raw natural-language `core_question` on both live Research projects).
 * Matched case-insensitively against each token with leading/trailing
 * punctuation stripped, so it never touches a word's letters.
 */
const GOOGLE_NEWS_QUERY_STOPWORDS = new Set([
  'a', 'an', 'the', 'is', 'are', 'was', 'were', 'do', 'does', 'did',
  'how', 'what', 'which', 'who', 'whom', 'why', 'when', 'where',
  'in', 'on', 'of', 'to', 'by', 'for', 'with', 'while', 'through', 'into', 'and', 'or', 'but'
]);

/**
 * Deterministic, bounded query-shaping step specific to this provider's
 * request construction. Google News RSS's `q` param is a keyword search,
 * not a natural-language question endpoint; this strips
 * `GOOGLE_NEWS_QUERY_STOPWORDS` tokens from `rawQuery` while preserving
 * token order and every other token verbatim (named entities, products,
 * versions, numbers, and any punctuation attached to them, e.g.
 * "GPT-5.6" or "78%" survive unchanged) -- a single pass, no LLM call, no
 * entity-extraction subsystem.
 *
 * Scope discipline: this function is called ONLY from this provider's
 * `discoverCandidates()`, immediately before building the request URL.
 * It does not touch `src/research/acquisition.js`, any other provider,
 * or the `query` value Research itself persists/logs -- GDELT, Tavily,
 * and every other consumer of `core_question` are unaffected.
 *
 * Never returns an empty string: if removing stopwords would leave
 * nothing (a degenerate/very short query), the original trimmed query is
 * returned unchanged rather than sending an empty search.
 */
export function shapeGoogleNewsQuery(rawQuery) {
  const trimmed = typeof rawQuery === 'string' ? rawQuery.trim() : '';
  if (!trimmed) return trimmed;

  const kept = trimmed
    .split(/\s+/)
    // Drop trailing sentence/question punctuation from each token (e.g.
    // "agents?" -> "agents"); leaves punctuation WITHIN a token (hyphens,
    // decimal points, "%") untouched.
    .map((token) => token.replace(/[?.,!;:"'()]+$/, ''))
    .filter((token) => {
      const bare = token.replace(/^[?.,!;:"'()]+/, '').toLowerCase();
      return bare.length > 0 && !GOOGLE_NEWS_QUERY_STOPWORDS.has(bare);
    });

  return kept.length > 0 ? kept.join(' ') : trimmed;
}

/**
 * Concrete 'google-news-rss' ResearchSourceProvider. Turns a Research
 * `core_question` into candidate URLs/metadata via Google News' public,
 * unauthenticated RSS search feed, in the exact shape
 * `ResearchSourceProvider.discoverCandidates()` requires. Mirrors
 * GdeltSearchProvider's/TavilySearchProvider's injectable-`fetchImpl`
 * pattern so tests never need the real network.
 *
 * Scope discipline, per ResearchSourceProvider.js's own docstring: this
 * class does candidate DISCOVERY only. It never fetches page content itself
 * -- content retrieval remains entirely owned by src/research/retrieval.js,
 * unchanged.
 *
 *   - Endpoint: GET https://news.google.com/rss/search
 *   - Auth: none. Fully public, unauthenticated search-feed endpoint -- no
 *     key, no signup, no billing surface.
 *   - Query params used here: `q` (the Research query), plus the standard
 *     `hl`/`gl`/`ceid` locale params Google's own feed documentation uses
 *     (`en-US`/`US`/`US:en`), fixed rather than configurable -- there is no
 *     demonstrated need yet for locale selection.
 *   - Response shape: RSS 2.0 (`<item><title><link><description><pubDate>`).
 *     Parsed with the EXISTING `rssParser.js` used by Discovery's
 *     `RssSource` -- no second XML parser. `<link>` is the URL
 *     `retrieveSource()` fetches. Items whose `<link>` is a Google News
 *     `/rss/articles/...` wrapper are EXCLUDED here (see
 *     `isGoogleNewsRssWrapperUrl`): the opaque wrapper cannot be resolved
 *     to publisher content within R0 and always fails retrieval.
 *   - `pubDate` is RSS's standard RFC-822 string and is mapped to
 *     `publishedAt` verbatim when present, exactly as GDELT's `seendate` and
 *     Tavily's `published_date` are passed through verbatim -- Research does
 *     not parse or rely on this field (isSourceFreshness uses the
 *     retrieval-time `retrieved_at`, not discovery-time metadata).
 *   - `description` is mapped to `snippet` verbatim when present. Unlike
 *     GDELT (which has no excerpt field), Google News RSS does provide one;
 *     it is passed through as-is, unmodified -- Research always re-fetches
 *     and re-extracts the real page via retrieveSource() regardless.
 *   - No metered/billed quota -- this is a public search-feed endpoint, not
 *     a rate-limited API product. This provider makes exactly one request
 *     per `discoverCandidates()` call, the same call shape as GDELT/Tavily,
 *     so it never needs internal rate-limiting logic of its own.
 *
 * Per ResearchSourceProvider.js's documented contract, a failed discovery
 * attempt is isolated: this method NEVER throws. It always resolves to
 * `{ candidates, failures }`, with `failures` describing what went wrong
 * (HTTP status, network error, unparseable feed) and `candidates` being
 * `[]` when nothing could be discovered.
 */
// R-D1 bounds: the RSS body is streamed under a hard actual-byte ceiling
// (Content-Length is never trusted) and the whole request (headers + body)
// is bounded by one timeout. 2 MiB is generous headroom over observed
// Google News RSS responses; both bounds are overridable for tests.
export const GOOGLE_NEWS_MAX_RSS_BYTES = 2 * 1024 * 1024;
export const GOOGLE_NEWS_DEFAULT_TIMEOUT_MS = 15_000;
const GOOGLE_NEWS_ERROR_DETAIL_BYTES = 64 * 1024;
// Wrapper-resolution bounds (opt-in, see resolveWrapperUrls): the
// article interstitial page is ~0.6 MiB observed; 4 MiB is headroom.
// Resolution attempts are capped relative to the requested result
// count so a feed of nothing but wrappers cannot fan out unboundedly.
export const GOOGLE_NEWS_MAX_WRAPPER_PAGE_BYTES = 4 * 1024 * 1024;
export const GOOGLE_NEWS_WRAPPER_ATTEMPT_FACTOR = 4;
const GOOGLE_NEWS_BATCHEXECUTE_URL = 'https://news.google.com/_/DotsSplashUi/data/batchexecute';
const GOOGLE_NEWS_DECODER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0.0.0 Safari/537.36';

export class GoogleNewsRssSearchProvider extends ResearchSourceProvider {
  /**
   * @param {object} [opts]
   * @param {typeof fetch} [opts.fetchImpl] - injectable for tests; defaults to global fetch.
   * @param {string} [opts.baseUrl] - defaults to Google News' documented RSS search endpoint; overridable for tests.
   * @param {number} [opts.timeoutMs] - overall request deadline (headers + body). Defaults to 15s.
   * @param {number} [opts.maxBytes] - hard streamed-body ceiling in bytes. Defaults to 2 MiB.
   * @param {boolean} [opts.resolveWrapperUrls] - when true, `/rss/articles/`
   *   wrapper links are resolved to publisher URLs via Google's own
   *   article-redirect page signature + batchexecute RPC (bounded,
   *   pinned transport, no redirect following, fail-closed per item).
   *   Defaults to false: wrappers are excluded exactly as before.
   */
  constructor({
    fetchImpl = fetch,
    baseUrl = 'https://news.google.com/rss/search',
    timeoutMs = GOOGLE_NEWS_DEFAULT_TIMEOUT_MS,
    maxBytes = GOOGLE_NEWS_MAX_RSS_BYTES,
    resolveWrapperUrls = false,
    wrapperCacheTtlMs = 15 * 60_000,
    wrapperBreakerThreshold = 5,
    wrapperBreakerCooldownMs = 60_000,
    nowFn = () => Date.now()
  } = {}) {
    super();
    this._fetch = fetchImpl;
    this._baseUrl = baseUrl;
    this._timeoutMs = timeoutMs;
    this._maxBytes = maxBytes;
    this._resolveWrapperUrls = resolveWrapperUrls === true;
    this._wrapperCacheTtlMs = wrapperCacheTtlMs;
    this._wrapperBreakerThreshold = wrapperBreakerThreshold;
    this._wrapperBreakerCooldownMs = wrapperBreakerCooldownMs;
    this._nowFn = nowFn;
    // Successful resolutions only (wrapperUrl -> {url, expiresAt});
    // failures are never cached. In-memory per instance: a run's
    // repeated discoveries reuse resolutions, a new process re-resolves.
    this._wrapperCache = new Map();
    this._wrapperFailureStreak = 0;
    this._wrapperBreakerOpenUntil = 0;
  }

  /**
   * Resolve one wrapper URL to its publisher URL, or null on any
   * failure (caller excludes the item; never throws). Two pinned
   * requests: the article page (to read data-n-a-sg/ts) and the
   * batchexecute RPC. Redirects are never followed (manual), both
   * bodies are byte-capped, and the host is the fixed Google News
   * origin, revalidated/pinned by the branded transport.
   * Adapted concepts (MIT): dariandanciu/google-news-url-decoder
   * (data-n-a-sg/ts extraction + Fbv4je batchexecute), cross-checked
   * against SSujitX/google-news-url-decoder. See THIRD_PARTY_NOTICES.md.
   */
  async _resolveWrapperUrl(wrapperUrl, doFetch) {
    const articleId = googleNewsArticleIdFromUrl(wrapperUrl);
    if (!articleId) return null;
    // The article page 302s once to the same-host locale variant of
    // itself before serving 200 (observed live). Follow at most 3
    // such hops, manually, each re-entering the pinned transport and
    // constrained to news.google.com/rss/articles/ — never elsewhere.
    let pageRes;
    let currentUrl = wrapperUrl;
    for (let hop = 0; hop <= 3; hop++) {
      try {
        pageRes = await doFetch(currentUrl, {
          signal: AbortSignal.timeout(this._timeoutMs),
          headers: { 'user-agent': GOOGLE_NEWS_DECODER_UA, 'accept-language': 'en-US,en;q=0.9' },
          redirect: 'manual'
        });
      } catch { return null; }
      if (pageRes?.ok) break;
      if (![301, 302, 303, 307, 308].includes(pageRes?.status)) return null;
      const location = pageRes.headers?.get?.('location');
      if (!location) return null;
      let next;
      try { next = new URL(location, currentUrl); } catch { return null; }
      if (next.hostname !== 'news.google.com' || !next.pathname.startsWith('/rss/articles/')) return null;
      currentUrl = next.toString();
    }
    if (!pageRes?.ok) return null;
    let html;
    try {
      html = await this._readBoundedText(pageRes, GOOGLE_NEWS_MAX_WRAPPER_PAGE_BYTES);
    } catch { return null; }
    const params = googleNewsDecodeParams(html);
    if (!params) return null;
    let rpcRes;
    try {
      rpcRes = await doFetch(GOOGLE_NEWS_BATCHEXECUTE_URL, {
        method: 'POST',
        headers: {
          'content-type': 'application/x-www-form-urlencoded',
          'user-agent': GOOGLE_NEWS_DECODER_UA,
          'accept-language': 'en-US,en;q=0.9'
        },
        body: googleNewsBatchexecuteBody(articleId, params),
        signal: AbortSignal.timeout(this._timeoutMs),
        redirect: 'manual'
      });
    } catch { return null; }
    if (!rpcRes?.ok) return null;
    let text;
    try {
      text = await this._readBoundedText(rpcRes, GOOGLE_NEWS_MAX_RSS_BYTES);
    } catch { return null; }
    return parseGoogleNewsBatchexecuteResponse(text);
  }

  /**
   * Read a response body as UTF-8 text under an actual-byte ceiling.
   * Streaming is preferred (real/pinned fetch always provides a body
   * stream) and cancels on overflow; the text() fallback exists only for
   * injected doubles without a stream and is still length-checked before
   * any parsing. Throws a coded GOOGLE_NEWS_TOO_LARGE error on overflow.
   */
  async _readBoundedText(res, maxBytes) {
    const tooLarge = () => {
      const e = new Error(`Google News RSS response exceeds ${maxBytes} byte limit`);
      e.code = 'GOOGLE_NEWS_TOO_LARGE';
      return e;
    };
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > maxBytes) {
            try { await reader.cancel(); } catch { /* discard */ }
            throw tooLarge();
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        try { reader.releaseLock?.(); } catch { /* ignore */ }
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    const text = await res.text();
    if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge();
    return text;
  }

  get id() {
    return 'google-news-rss';
  }

  /**
   * No credential to check -- the endpoint is unauthenticated, so
   * "healthy" degenerates to "provider is configured at all", which is
   * always true. Never makes a network call, matching GDELT's/Tavily's
   * credential-only healthCheck contract.
   */
  async healthCheck() {
    return true;
  }

  /**
   * @returns {Promise<{ candidates: Array<{url, title, snippet, publishedAt?}>, failures: Array<{error}> }>}
   */
  async discoverCandidates({ query, maxResults, alreadyAcquiredUrls = [] } = {}) {
    if (!query || typeof query !== 'string' || !query.trim()) {
      return { candidates: [], failures: [{ error: 'discoverCandidates requires a non-empty query' }] };
    }

    const boundedMaxResults = clampMaxResults(maxResults);

    const url = new URL(this._baseUrl);
    url.searchParams.set('q', shapeGoogleNewsQuery(query));
    url.searchParams.set('hl', 'en-US');
    url.searchParams.set('gl', 'US');
    url.searchParams.set('ceid', 'US:en');

    // R-4: the real global fetch becomes the DNS-pinned transport and any
    // other implementation must be explicitly branded; manual redirects mean
    // a 3xx is surfaced to the !res.ok failure below, never followed. The
    // streamed actual-byte ceiling and overall timeout are unchanged.
    let doFetch;
    try {
      doFetch = resolveSafeFetch(this._fetch);
    } catch (err) {
      return { candidates: [], failures: [{ error: `Google News RSS transport refused: ${err?.message ?? String(err)}` }] };
    }

    let res;
    try {
      res = await traceAsync('research.discover.http.request', { provider: 'google-news-rss', endpoint: safeUrl(url) }, () => doFetch(url.toString(), { signal: AbortSignal.timeout(this._timeoutMs), redirect: 'manual' }), (r) => ({ status: r?.status }));
    } catch (err) {
      // Network-level failure reaching Google News.
      return { candidates: [], failures: [{ error: `network error contacting Google News RSS: ${err.message}` }] };
    }

    if (!res.ok) {
      let detail = '';
      try {
        detail = (await this._readBoundedText(res, GOOGLE_NEWS_ERROR_DETAIL_BYTES)).slice(0, 200);
      } catch {
        // Best-effort only; an unreadable body doesn't change the outcome.
      }
      return {
        candidates: [],
        failures: [{ error: `Google News RSS HTTP ${res.status}${detail ? `: ${detail}` : ''}` }]
      };
    }

    let xml;
    try {
      xml = await traceAsync('research.discover.http.body', { provider: 'google-news-rss' }, () => this._readBoundedText(res, this._maxBytes));
    } catch (err) {
      return { candidates: [], failures: [{ error: `unreadable Google News RSS response: ${err.message}` }] };
    }

    let items;
    try {
      items = parseFeed(xml);
    } catch (err) {
      // parseFeed is a targeted regex parser, not a full-spec XML parser --
      // isolate any unexpected failure the same way a malformed/non-JSON
      // GDELT body is isolated, rather than letting it throw out of
      // discoverCandidates.
      return { candidates: [], failures: [{ error: `malformed Google News RSS feed: ${err.message}` }] };
    }

    if (!Array.isArray(items) || items.length === 0) {
      return { candidates: [], failures: [] };
    }

    const alreadySeen = new Set(alreadyAcquiredUrls ?? []);
    const candidates = [];
    let wrapperAttempts = 0;
    const maxWrapperAttempts = boundedMaxResults * GOOGLE_NEWS_WRAPPER_ATTEMPT_FACTOR;
    for (let item of items) {
      if (candidates.length >= boundedMaxResults) break;
      if (!item || typeof item.link !== 'string' || !item.link) continue;
      // Google News wrapper URLs are opaque article tokens. With
      // resolveWrapperUrls they are resolved (bounded, fail-closed)
      // and the RESOLVED publisher URL becomes the candidate; without
      // it (default) they are excluded BEFORE the maxResults count
      // and never occupy a candidate slot, exactly as before.
      if (isGoogleNewsRssWrapperUrl(item.link)) {
        if (!this._resolveWrapperUrls) continue;
        const originalWrapperUrl = item.link;
        let resolvedUrl = null;
        const cached = this._wrapperCache.get(originalWrapperUrl);
        if (cached && this._nowFn() < cached.expiresAt) {
          resolvedUrl = cached.url;
        } else {
          if (cached) this._wrapperCache.delete(originalWrapperUrl);
          if (this._nowFn() < this._wrapperBreakerOpenUntil) continue;
          if (wrapperAttempts >= maxWrapperAttempts) continue;
          wrapperAttempts++;
          resolvedUrl = await this._resolveWrapperUrl(originalWrapperUrl, doFetch);
          if (resolvedUrl) {
            this._wrapperCache.set(originalWrapperUrl, { url: resolvedUrl, expiresAt: this._nowFn() + this._wrapperCacheTtlMs });
            this._wrapperFailureStreak = 0;
          } else {
            this._wrapperFailureStreak++;
            if (this._wrapperFailureStreak >= this._wrapperBreakerThreshold) {
              this._wrapperBreakerOpenUntil = this._nowFn() + this._wrapperBreakerCooldownMs;
            }
          }
        }
        if (!resolvedUrl) continue;
        item = { ...item, link: resolvedUrl, sourceWrapperUrl: originalWrapperUrl };
      }
      if (alreadySeen.has(item.link)) continue;
      if (item.sourceWrapperUrl && candidates.some((c) => c.url === item.link)) continue;

      const candidate = {
        url: item.link,
        title: typeof item.title === 'string' ? item.title : null,
        snippet: typeof item.description === 'string' && item.description ? item.description : null
      };
      // Provenance: a wrapper-resolved candidate records the original
      // wrapper URL it came from; direct candidates carry no such field.
      if (item.sourceWrapperUrl) candidate.sourceWrapperUrl = item.sourceWrapperUrl;
      if (typeof item.pubDate === 'string' && item.pubDate) {
        candidate.publishedAt = item.pubDate;
      }
      candidates.push(candidate);
    }

    // Diagnostic visibility only -- no change to which items are excluded.
    // When parsing yielded items but EVERY one was a Google News wrapper
    // URL, "0 candidates, no failure" is indistinguishable from "feed was
    // empty". Surface it through the existing `failures` contract.
    // Ordinary deduplication (alreadyAcquiredUrls), missing links, or a mix
    // of wrapper and other exclusions is NOT a provider failure.
    if (candidates.length === 0) {
      const counts = countParsedItemOutcomes(items, alreadySeen);
      if (counts.wrapper === counts.parsed) {
        const error = this._resolveWrapperUrls
          ? describeAllWrapperResolutionFailure(counts, wrapperAttempts, this._nowFn() < this._wrapperBreakerOpenUntil)
          : describeAllWrapperExclusion(counts);
        return { candidates, failures: [{ error }] };
      }
    }

    return { candidates, failures: [] };
  }
}

/**
 * Classifies every parsed item (the whole feed, independent of the
 * maxResults early-exit) by why it would not become a candidate. Wrapper is
 * checked in the same order as the candidate loop: missing link first, then
 * wrapper, then already-acquired.
 */
function countParsedItemOutcomes(items, alreadySeen) {
  const counts = { parsed: items.length, wrapper: 0, missingLink: 0, alreadyAcquired: 0 };
  for (const item of items) {
    if (!item || typeof item.link !== 'string' || !item.link) counts.missingLink++;
    else if (isGoogleNewsRssWrapperUrl(item.link)) counts.wrapper++;
    else if (alreadySeen.has(item.link)) counts.alreadyAcquired++;
  }
  return counts;
}

function describeAllWrapperResolutionFailure({ parsed, wrapper }, attempts, circuitOpen = false) {
  return `Google News RSS returned ${parsed} parsed item(s) but all ${wrapper} were ` +
    'news.google.com/rss/articles wrapper URLs that could not be resolved to publisher content; ' +
    `0 usable candidates (parsed=${parsed}, wrapper=${wrapper}, resolution_attempts=${attempts}${circuitOpen ? ', circuit_open=true' : ''}). ` +
    'This provider cannot produce candidates from the current feed; use a different research source provider.';
}

function describeAllWrapperExclusion({ parsed, wrapper }) {
  return `Google News RSS returned ${parsed} parsed item(s) but all ${wrapper} were excluded as ` +
    'news.google.com/rss/articles wrapper URLs (unresolvable to publisher content); ' +
    `0 usable candidates (parsed=${parsed}, wrapper=${wrapper}, missing_link=0, already_acquired=0). ` +
    'This provider cannot produce candidates from the current feed; use a different research source provider.';
}

/**
 * URL-shape-only check for a Google News RSS article wrapper
 * (`https://news.google.com/rss/articles/...`). Same host + path shape as
 * the retrieval-time guard `isGoogleNewsRssWrapperPage` in
 * src/research/retrieval.js, which is intentionally left unchanged as a
 * safety net (it additionally inspects response content, which is not
 * available at discovery time). An unparseable URL is NOT treated as a
 * wrapper: it is passed through exactly as before, so existing behavior
 * for non-wrapper links is preserved and this never throws.
 */
export function isGoogleNewsRssWrapperUrl(url) {
  if (typeof url !== 'string' || !url) return false;
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return false;
  }
  return parsed.hostname === 'news.google.com' && parsed.pathname.startsWith('/rss/articles/');
}

/**
 * Wrapper-resolution helpers. Adapted concepts (MIT, see
 * THIRD_PARTY_NOTICES.md): dariandanciu/google-news-url-decoder
 * (data-n-a-sg/ts extraction from the article page + the Fbv4je
 * batchexecute RPC that returns the publisher URL), cross-checked
 * against SSujitX/google-news-url-decoder. Reimplemented here on
 * AME's pinned transport with byte caps, timeouts, manual redirects,
 * and per-item fail-closed semantics; no donor code is vendored.
 */
export function googleNewsArticleIdFromUrl(input) {
  if (typeof input !== 'string' || !input) return null;
  let parsed;
  try { parsed = new URL(input); } catch { return null; }
  if (parsed.hostname !== 'news.google.com') return null;
  return parsed.pathname.match(/\/(?:rss\/)?(?:articles|read)\/([\w-]+)/)?.[1] ?? null;
}

export function googleNewsDecodeParams(html) {
  if (typeof html !== 'string') return null;
  const sg = html.match(/data-n-a-sg="([^"]+)"/)?.[1];
  const ts = html.match(/data-n-a-ts="([^"]+)"/)?.[1];
  if (!sg || !ts) return null;
  const tsNum = Number(ts);
  return Number.isFinite(tsNum) ? { sg, ts: tsNum } : null;
}

export function googleNewsBatchexecuteBody(articleId, { sg, ts }) {
  const inner = JSON.stringify([
    'garturlreq',
    [['X', 'X', ['X', 'X'], null, null, 1, 1, 'US:en', null, 1, null, null, null, null, null, 0, 1], 'X', 'X', 1, [1, 1, 1], 1, 1, null, 0, 0, null, 0],
    articleId, ts, sg,
  ]);
  return `f.req=${encodeURIComponent(JSON.stringify([[['Fbv4je', inner, null, 'generic']]]))}`;
}

export function parseGoogleNewsBatchexecuteResponse(text) {
  if (typeof text !== 'string') return null;
  for (const line of text.split('\n')) {
    if (!line.startsWith('[[')) continue;
    let rows;
    try { rows = JSON.parse(line); } catch { continue; }
    if (!Array.isArray(rows)) continue;
    for (const row of rows) {
      if (Array.isArray(row) && row[1] === 'Fbv4je' && typeof row[2] === 'string') {
        let url;
        try { url = JSON.parse(row[2])?.[1]; } catch { continue; }
        if (typeof url === 'string' && /^https?:\/\//.test(url)) return url;
      }
    }
  }
  return null;
}

/**
 * Google News RSS has no documented result-count parameter -- the feed
 * simply returns whatever it returns. `maxResults` is therefore enforced
 * client-side (a slice of the parsed items), the same "policy value drives
 * a client-side bound" shape GDELT uses server-side via `maxrecords`, just
 * applied after fetch instead of in the request. Floors/ceilings guard
 * against a degenerate policy value (e.g. 0, negative, non-finite).
 */
function clampMaxResults(maxResults) {
  const n = Number.isFinite(maxResults) ? Math.floor(maxResults) : 5;
  return Math.max(1, n);
}

export default GoogleNewsRssSearchProvider;
