import { RETRIEVAL_STATUS } from './constants.js';
import { traceAsync, safeHost } from '../diagnostics/trace.js';
import { assessContent, CONTENT_VERDICT } from './contentAssessment.js';
import { readerFallbackBaseUrl, fetchViaReader } from './readerFallback.js';
import { blockedLiteralHost, resolveSafeFetch } from '../network/ssrfGuard.js';

// Sent on every article retrieval. Many publishers reject Node's default
// (header-less) fetch with HTTP 403; a descriptive, browser-compatible
// request identity and a normal document Accept header avoid that class of
// deterministic rejection. No browser automation or rendering is involved.
export const RETRIEVAL_REQUEST_HEADERS = Object.freeze({
  'User-Agent': 'Mozilla/5.0 (compatible; MediaEngineResearchBot/1.0; +https://github.com/Xolani90/youtube-media-engine)',
  Accept: 'text/html,application/xhtml+xml,application/xml;q=0.9,text/plain;q=0.8,*/*;q=0.5'
});

// HTTP statuses that are access denials, not transient failures. Repeating
// the identical request cannot recover, so the result is flagged
// `retryable: false` (status stays FAILED; acquisition.js skips retries).
const NON_RETRYABLE_HTTP_STATUSES = Object.freeze([401, 403]);

export const RETRIEVAL_MAX_BYTES = 10 * 1024 * 1024;
const MAX_RETRIEVAL_REDIRECTS = 3;
const REDIRECT_STATUSES = Object.freeze([301, 302, 303, 307, 308]);

/**
 * SSRF guard for article retrieval (§7.3): only http/https without embedded
 * credentials, and never a literal private/loopback/link-local host — the
 * URLs here originate from feed/search results, i.e. publisher-controlled
 * strings, so they are treated as untrusted until validated per hop.
 */
function unsafeRetrievalUrl(urlString) {
  let u;
  try { u = new URL(urlString); } catch { return true; }
  if (u.protocol !== 'http:' && u.protocol !== 'https:') return true;
  if (u.username !== '' || u.password !== '') return true;
  return blockedLiteralHost(urlString) !== null;
}

export async function readBoundedRetrievalText(res, maxBytes) {
  const tooLarge = () => { const e = new Error(`response exceeds ${maxBytes} byte limit`); e.code = 'RETRIEVAL_TOO_LARGE'; return e; };
  if (res.body && typeof res.body.getReader === 'function') {
    const reader = res.body.getReader();
    const chunks = [];
    let total = 0;
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        total += value.byteLength;
        if (total > maxBytes) { try { await reader.cancel(); } catch { /* discard */ } throw tooLarge(); }
        chunks.push(Buffer.from(value));
      }
    } finally { reader.releaseLock?.(); }
    return Buffer.concat(chunks).toString('utf8');
  }
  const text = await res.text();
  if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge();
  return text;
}

/**
 * Deterministic HTTP retrieval + text extraction (Research Subsystem
 * Specification v0.3 S3). Deliberately NOT a pluggable provider — a plain
 * function, conceptually similar to RssSource's existing HTTP-fetch-with-
 * timeout pattern, reused rather than reinvented. No browser automation,
 * no JS rendering, no general-purpose crawling: a source that genuinely
 * requires JS rendering is CONTENT_UNPARSEABLE, not a trigger to build
 * rendering infrastructure.
 *
 * @returns {Promise<{status: 'SUCCESS'|'FAILED'|'CONTENT_UNPARSEABLE', content: string|null, error: string|null, retryable?: false}>}
 *   `retryable: false` is present only on HTTP 401/403 FAILED results.
 */
export async function retrieveSource(url, { fetchImpl = fetch, timeoutMs = 10000, maxBytes = RETRIEVAL_MAX_BYTES, readerBaseUrl = readerFallbackBaseUrl(), readerFetchImpl = fetch } = {}) {
  const plain = await retrievePlain(url, { fetchImpl, timeoutMs, maxBytes });
  // Substantive plain content, or a hard failure (HTTP/network): no fallback.
  if (plain.status === RETRIEVAL_STATUS.SUCCESS || plain.status === RETRIEVAL_STATUS.FAILED) {
    return { ...plain, retrievalMethod: 'plain' };
  }
  // Weak / boilerplate / unparseable: exactly one optional reader attempt, fail-closed.
  const fallback = { attempted: false, success: false, error: null, trigger: plain.error };
  if (!readerBaseUrl) {
    return { ...plain, retrievalMethod: 'plain', fallback };
  }
  fallback.attempted = true;
  const viaReader = await traceAsync('research.retrieve.reader_fallback', { host: safeHost(url) }, () => fetchViaReader(url, { baseUrl: readerBaseUrl, fetchImpl: readerFetchImpl, timeoutMs }));
  if (viaReader.ok) {
    const assessment = assessContent(viaReader.content);
    if (assessment.verdict === CONTENT_VERDICT.SUBSTANTIVE) {
      fallback.success = true;
      return { status: RETRIEVAL_STATUS.SUCCESS, content: viaReader.content, error: null, retrievalMethod: 'reader_fallback', fallback, contentAssessment: assessment };
    }
    fallback.error = `reader content ${assessment.verdict}: ${assessment.reasons.join(',')}`;
  } else {
    fallback.error = viaReader.error;
  }
  // Never FAILED: acquisition's retry loop must not trigger a second attempt.
  return { ...plain, status: RETRIEVAL_STATUS.CONTENT_UNPARSEABLE, content: null, retrievalMethod: 'plain', fallback };
}

async function retrievePlain(url, { fetchImpl, timeoutMs, maxBytes }) {
  if (unsafeRetrievalUrl(url)) {
    return { status: RETRIEVAL_STATUS.FAILED, content: null, error: 'blocked unsafe retrieval URL' };
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  // A single try/finally spans the whole timer lifetime. Every return —
  // including the early redirect-rejection returns — and every thrown
  // exception clears the timer, so a rejected redirect can no longer hold
  // the event loop open for the configured timeout. Transport resolution
  // is inside the try so an unsafe-transport refusal fails this source
  // (FAILED result) instead of escaping per-source isolation and aborting
  // the whole acquisition loop.
  try {
    const doFetch = resolveSafeFetch(fetchImpl);
    let res;
    let current = url;
    for (let hop = 0; ; hop++) {
      res = await traceAsync('research.retrieve.http.request', { host: safeHost(current) }, () => doFetch(current, { signal: controller.signal, headers: RETRIEVAL_REQUEST_HEADERS, redirect: 'manual' }), (r) => ({ status: r?.status }));
      const status = res?.status;
      const location = typeof res?.headers?.get === 'function' ? res.headers.get('location') : null;
      if (REDIRECT_STATUSES.includes(status) && location) {
        try { await res.body?.cancel?.(); } catch { /* discard */ }
        if (hop >= MAX_RETRIEVAL_REDIRECTS) {
          return { status: RETRIEVAL_STATUS.FAILED, content: null, error: `HTTP ${status} (redirect limit)` };
        }
        let next;
        try { next = new URL(location, current); } catch {
          return { status: RETRIEVAL_STATUS.FAILED, content: null, error: 'invalid redirect location' };
        }
        if (unsafeRetrievalUrl(next.href)) {
          return { status: RETRIEVAL_STATUS.FAILED, content: null, error: 'blocked unsafe retrieval URL' };
        }
        current = next.href;
        continue;
      }
      break;
    }

    if (!res.ok) {
      const failure = { status: RETRIEVAL_STATUS.FAILED, content: null, error: `HTTP ${res.status}` };
      if (NON_RETRYABLE_HTTP_STATUSES.includes(res.status)) failure.retryable = false;
      return failure;
    }

    let raw;
    try {
      raw = await traceAsync('research.retrieve.http.body', { host: safeHost(current) }, () => readBoundedRetrievalText(res, maxBytes));
    } catch (err) {
      return { status: RETRIEVAL_STATUS.FAILED, content: null, error: err.message };
    }
    // The deadline covers the request/body only; content assessment below is
    // local work. The finally still clears it on every early path.
    clearTimeout(timer);

    const contentType = typeof res.headers?.get === 'function' ? res.headers.get('content-type') : null;
    const extracted = extractText(raw, contentType);
    if (extracted === null) {
      return { status: RETRIEVAL_STATUS.CONTENT_UNPARSEABLE, content: null, error: 'content could not be parsed into usable text' };
    }

    if (isGoogleNewsRssWrapperPage({ url: current, res, raw })) {
      return {
        status: RETRIEVAL_STATUS.CONTENT_UNPARSEABLE,
        content: null,
        error: 'Google News RSS article URL resolved to an unresolved wrapper/interstitial page, not publisher article content'
      };
    }

    const assessment = assessContent(extracted);
    if (assessment.verdict !== CONTENT_VERDICT.SUBSTANTIVE) {
      return {
        status: RETRIEVAL_STATUS.CONTENT_UNPARSEABLE,
        content: null,
        error: `retrieved content is ${assessment.verdict} (${assessment.reasons.join(',')}), not usable research text`,
        contentAssessment: assessment
      };
    }

    return { status: RETRIEVAL_STATUS.SUCCESS, content: extracted, error: null, contentAssessment: assessment };
  } catch (err) {
    return { status: RETRIEVAL_STATUS.FAILED, content: null, error: err.message };
  } finally {
    clearTimeout(timer);
  }
}

/**
 * Confirmed-reproduced failure mode: a Google News RSS `<link>`
 * (`https://news.google.com/rss/articles/...`) does not always resolve to
 * publisher article content. It can return an HTTP 200 Google-hosted
 * wrapper/interstitial page whose only static content is the site chrome
 * (observed: `<title>Google News</title>`, no `<article>` element, and
 * `extractText()` collapsing the whole page to the 11-character string
 * "Google News"). No general JS rendering or URL-resolution
 * infrastructure exists (or is being added) to recover the real article
 * from this page — see the "no browser automation, no JS rendering"
 * constraint above. This function only recognizes that specific,
 * demonstrated wrapper shape so it isn't misclassified as SUCCESS and fed
 * to claim extraction as if it were article text.
 *
 * Deliberately NOT a generic content-length/word-count check (that would
 * also reject genuinely short real articles) and NOT a blanket rejection
 * of every `news.google.com` response (a Google News URL that somehow did
 * return substantive publisher content — e.g. an `<article>` element, or a
 * `<title>` that isn't the bare wrapper chrome title — is left as SUCCESS).
 * Both the URL shape (host + `/rss/articles/` path) AND the wrapper
 * content signature (bare "Google News" title, no `<article>` element)
 * must match.
 */
export function isGoogleNewsRssWrapperPage({ url, res, raw }) {
  if (typeof raw !== 'string' || !raw) return false;

  const effectiveUrl = (typeof res?.url === 'string' && res.url) || url;
  let parsed;
  try {
    parsed = new URL(effectiveUrl);
  } catch {
    return false;
  }

  if (parsed.hostname !== 'news.google.com') return false;
  if (!parsed.pathname.startsWith('/rss/articles/')) return false;

  const titleMatch = raw.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
  const title = titleMatch ? titleMatch[1].replace(/\s+/g, ' ').trim() : null;
  if (title === null || title.toLowerCase() !== 'google news') return false;

  if (/<article[\s>]/i.test(raw)) return false;

  return true;
}

/**
 * Minimal, dependency-free HTML/text extraction — same targeted-not-full-
 * spec-parser spirit as rssParser.js. Returns null (=> CONTENT_UNPARSEABLE)
 * for binary/non-text content types or content that reduces to nothing.
 */
export function extractText(raw, contentType) {
  if (typeof raw !== 'string') return null;
  if (contentType && !/text|html|xml|json/i.test(contentType)) return null;

  const stripped = raw
    .replace(/<script[\s\S]*?<\/script>/gi, ' ')
    .replace(/<style[\s\S]*?<\/style>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/&nbsp;/gi, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!stripped) return null;
  return stripped;
}