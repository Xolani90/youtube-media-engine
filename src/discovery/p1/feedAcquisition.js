import { parseFeedStrict } from '../../publisherFeeds/feedValidate.js';
import { readBoundedText } from '../../publisherFeeds/feedClient.js';
import { parsePublisherUrl, isAuthorizedHost } from '../../publisherFeeds/urlMatch.js';
import { blockedLiteralHost, resolveSafeFetch } from '../../network/ssrfGuard.js';

/**
 * P1 Stage 2 feed acquisition (PLAN4 Â§7). One deterministic outcome per
 * configured feed; sequential by orchestrator design; item links are
 * NEVER fetched (headline/feed documents only, Model B).
 *
 * OD-6 owner subset ratified 2026-12-08: UA token `AME-P1/1.0`; sequential
 * fetching with at least 1 s between requests to the same origin; at most
 * 20 feeds per run; `Crawl-delay` honoured and treated as a block when it
 * exceeds 60 s; the entire retry attempt must start before the 45 s overall
 * deadline. ToS/legal confirmation for live requests remains an operational
 * owner confirmation; tests stub every request.
 */
export const P1_USER_AGENT = 'AME-P1/1.0';
export const P1_MAX_BYTES = 1048576; // 1 MiB (Â§7.2)
export const P1_CONNECTION_TIMEOUT_MS = 15000;
export const P1_READ_TIMEOUT_MS = 30000;
export const P1_OVERALL_TIMEOUT_MS = 45000;
export const P1_MAX_REDIRECTS = 3;
export const P1_MIN_REQUEST_INTERVAL_MS = 1000;
export const P1_MAX_CRAWL_DELAY_MS = 60000;
export const P1_MAX_FEEDS_PER_RUN = 20;

function nowMs(now) {
  const value = typeof now === 'function' ? now() : now;
  if (typeof value === 'number') return value;
  const ms = value instanceof Date ? value.getTime() : Date.parse(value);
  return Number.isFinite(ms) ? ms : Date.now();
}

/**
 * Per-origin sequential request pacer. `wait` is always awaited immediately
 * before a request; the first request to an origin is never delayed. Delay
 * is max(1 s floor, honoured Crawl-delay). Clock and sleep are injectable so
 * tests can assert pacing without wall-clock waits.
 */
export function createRequestPacer({
  now = () => new Date(),
  sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  minIntervalMs = P1_MIN_REQUEST_INTERVAL_MS,
} = {}) {
  const lastByOrigin = new Map();
  return {
    async wait(origin, crawlDelayMs = 0) {
      const parsedDelay = Number(crawlDelayMs);
      const delay = Math.max(minIntervalMs, Number.isFinite(parsedDelay) && parsedDelay > 0 ? parsedDelay : 0);
      const previous = lastByOrigin.get(origin);
      if (previous !== undefined) {
        const elapsed = nowMs(now) - previous;
        if (elapsed < delay) await sleep(delay - elapsed);
      }
      lastByOrigin.set(origin, nowMs(now));
    },
  };
}

const DNS_CODES = new Set(['ENOTFOUND', 'EAI_AGAIN', 'EAI_FAIL', 'EAI_NONAME']);
const TLS_CODES = new Set(['UNABLE_TO_VERIFY_LEAF_SIGNATURE', 'CERT_HAS_EXPIRED', 'DEPTH_ZERO_SELF_SIGNED_CERT', 'ERR_CERT_AUTHORITY_INVALID', 'ERR_CERT_COMMON_NAME_INVALID']);

function errorCodes(err) {
  const codes = [];
  let cur = err;
  for (let depth = 0; cur && depth < 6; depth++) {
    if (typeof cur.code === 'string') codes.push(cur.code);
    cur = cur.cause;
  }
  return codes;
}

export function classifyFetchError(err) {
  const codes = errorCodes(err);
  if (codes.some((c) => DNS_CODES.has(c))) return 'DNS_FAILURE';
  if (codes.some((c) => c === 'ECONNREFUSED')) return 'CONNECTION_REFUSED';
  if (codes.some((c) => c.startsWith('ERR_TLS_') || c.startsWith('ERR_SSL_') || TLS_CODES.has(c))) return 'TLS_ERROR';
  return 'NETWORK_ERROR';
}

function parseRobots(text) {
  const groups = [];
  let current = null;
  for (const rawLine of String(text).split(/\r?\n/)) {
    const line = rawLine.split('#')[0].trim();
    if (!line) continue;
    const m = /^([^:]+):\s*(.*)$/.exec(line);
    if (!m) continue;
    const field = m[1].trim().toLowerCase();
    const value = m[2].trim();
    if (field === 'user-agent') {
      if (!current || current.rules.length > 0 || current.agents.length === 0) {
        current = { agents: [], rules: [], crawlDelay: 0 };
        groups.push(current);
      }
      current.agents.push(value.toLowerCase());
    } else if ((field === 'allow' || field === 'disallow') && current) {
      current.rules.push({ type: field, pattern: value });
    } else if (field === 'crawl-delay' && current) {
      const seconds = Number(value);
      if (Number.isFinite(seconds) && seconds >= 0) current.crawlDelay = Math.max(current.crawlDelay, seconds);
    }
  }
  const productToken = P1_USER_AGENT.toLowerCase();
  // A group applies to our crawler only on an exact product-token match
  // ('ame-p1' or the full 'ame-p1/1.0'), never on a bare prefix such as
  // 'a' or 'ame', which would hijack the '*' group (Gate J probe).
  const matchesAgent = (a) => a === productToken || productToken.startsWith(`${a}/`);
  const exact = groups.filter((g) => g.agents.some((a) => a !== '*' && matchesAgent(a)));
  const star = groups.filter((g) => g.agents.includes('*'));
  const chosen = exact.length > 0 ? exact : star;
  const rules = chosen.flatMap((g) => g.rules);
  // Crawl-delay is honoured conservatively: the largest recognised value in
  // the chosen group wins. Non-numeric/negative values are ignored.
  const crawlDelayMs = chosen.reduce((max, group) => {
    const delay = group.crawlDelay;
    return Number.isFinite(delay) && delay > max ? delay : max;
  }, 0) * 1000;
  const escapeRegExp = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const patternMatches = (pat, path) => {
    // REP semantics: '*' matches any sequence; a trailing '$' anchors the
    // pattern to the end of the path; otherwise the pattern is a prefix.
    const anchored = pat.endsWith('$');
    const core = anchored ? pat.slice(0, -1) : pat;
    const source = `^${core.split('*').map(escapeRegExp).join('.*')}${anchored ? '$' : ''}`;
    return new RegExp(source).test(path);
  };
  const patternLength = (pat) => pat.replace(/\*/g, '').replace(/\$$/, '').length;
  const isDisallowed = (path) => {
    let best = null;
    for (const rule of rules) {
      if (rule.pattern === '') continue; // empty Disallow = no restriction
      if (patternMatches(rule.pattern, path) && (!best || patternLength(rule.pattern) > patternLength(best.pattern))) best = rule;
    }
    return best ? best.type === 'disallow' : false;
  };
  return { isDisallowed, crawlDelayMs };
}

async function fetchRobotsPolicy(origin, { fetchImpl, signal, pacer, authorizedHosts = null }) {
  // Returns {blocked:false, reason, isDisallowed, crawlDelayMs} or blocked.
  let current = `${origin}/robots.txt`;
  for (let hop = 0; ; hop++) {
    let res;
    try {
      await pacer.wait(origin);
      res = await fetchImpl(current, { signal, redirect: 'manual', headers: { 'user-agent': P1_USER_AGENT } });
    } catch {
      return { blocked: true, reason: 'robots_unavailable' };
    }
    const status = res?.status;
    const location = typeof res?.headers?.get === 'function' ? res.headers.get('location') : null;
    if ([301, 302, 303, 307, 308].includes(status) && location) {
      if (hop >= P1_MAX_REDIRECTS) return { blocked: true, reason: 'robots_redirect_limit' };
      const next = new URL(location, current);
      if (!parsePublisherUrl(next.href)) return { blocked: true, reason: 'robots_invalid_redirect' };
      // GJ-12: robots-policy redirects obey the same hosts allowlist and
      // SSRF literal-host block as feed redirects.
      if (authorizedHosts && !isAuthorizedHost(next.href, authorizedHosts)) {
        return { blocked: true, reason: 'robots_redirect_host_not_authorized' };
      }
      if (blockedLiteralHost(next.href)) return { blocked: true, reason: 'robots_ssrf_blocked_host' };
      current = next.href;
      continue;
    }
    if (status === 404) return { blocked: false, reason: 'robots_404_allow', isDisallowed: () => false, crawlDelayMs: 0 };
    if (status === 200) {
      try {
        const { text } = await readBoundedText(res, { maxBytes: P1_MAX_BYTES, signal });
        const parsed = parseRobots(text);
        if (parsed.crawlDelayMs > P1_MAX_CRAWL_DELAY_MS) {
          return { blocked: true, reason: 'robots_crawl_delay_exceeds_limit', crawlDelayMs: parsed.crawlDelayMs };
        }
        return { blocked: false, reason: 'robots_parsed', ...parsed };
      } catch {
        return { blocked: true, reason: 'robots_unreadable' };
      }
    }
    return { blocked: true, reason: `robots_http_${status}` };
  }
}

function rootTestKind(text) {
  const stripped = String(text)
    .replace(/^\uFEFF/, '')
    .replace(/^(\s|<\?xml[\s\S]*?\?>|<!--[\s\S]*?-->|<!DOCTYPE[^>]*>)+/i, '');
  const m = /^<([A-Za-z][\w:.-]*)/.exec(stripped.trimStart());
  if (!m) return 'not_a_feed';
  const name = m[1];
  if (name === 'rss' || name === 'feed' || name === 'rdf:RDF') return 'feed';
  if (name.includes(':')) return 'malformed'; // prefixed feed attempt (Â§6.3)
  return 'not_a_feed';
}

const outcome = (partial) => ({
  extraction_status: 'NETWORK_ERROR', http_status: null, bytes_received: null,
  final_feed_url: null, redirect_count: 0, feed_format: null, items: [],
  detail: null, timeout_phase: null, ...partial,
});

/**
 * Fetch one configured feed document. feedConfig:
 * {feedUrl, publisher, sourceTypeDeclared}. robotsCache: Map shared per run.
 */
export async function fetchFeedDocument(feedConfig, {
  fetchImpl = fetch,
  robotsCache = new Map(),
  now = () => new Date(),
  pacer = createRequestPacer({ now }),
} = {}) {
  const startedAtMs = nowMs(now);
  if (!feedConfig || typeof feedConfig.feedUrl !== 'string' || !parsePublisherUrl(feedConfig.feedUrl)) {
    return outcome({ extraction_status: 'INVALID_PROTOCOL', detail: 'configured_url_invalid' });
  }
  // OD-6C allowlist: when the operator configures authorized hosts, the feed
  // host itself must be one of them (the shipped publisher-feed semantics of
  // `hosts`). Absent hosts (direct callers/tests) skip this check.
  const authorizedHosts = Array.isArray(feedConfig.hosts) && feedConfig.hosts.length > 0 ? feedConfig.hosts : null;
  if (authorizedHosts && !isAuthorizedHost(feedConfig.feedUrl, authorizedHosts)) {
    return outcome({ extraction_status: 'INVALID_PROTOCOL', detail: 'configured_host_not_authorized' });
  }
  // GJ-11: literal private/loopback hosts are blocked even when an operator
  // mistakenly lists them in hosts; the real-fetch path additionally pins.
  const blockedInitial = blockedLiteralHost(feedConfig.feedUrl);
  if (blockedInitial) {
    return outcome({ extraction_status: 'INVALID_PROTOCOL', detail: `ssrf_blocked_host: ${blockedInitial}` });
  }
  // Unsafe (unbranded) transports fail closed as a fetch outcome, preserving
  // per-feed isolation in runP1Discovery's loop (which has no per-feed catch).
  let effectiveFetch;
  try {
    effectiveFetch = resolveSafeFetch(fetchImpl);
  } catch (err) {
    return outcome({ extraction_status: 'INVALID_PROTOCOL', detail: `ssrf_unsafe_transport: ${err?.message ?? err}` });
  }
  const overallCtl = new AbortController();
  const overallTimer = setTimeout(() => overallCtl.abort(), P1_OVERALL_TIMEOUT_MS);
  const notes = [];
  try {
    const policyFor = async (urlString) => {
      const u = new URL(urlString);
      const key = `${u.protocol}//${u.hostname.toLowerCase()}`;
      if (!robotsCache.has(key)) {
        const robotsCtl = new AbortController();
        const t = setTimeout(() => robotsCtl.abort(), P1_CONNECTION_TIMEOUT_MS);
        try {
          robotsCache.set(key, await fetchRobotsPolicy(u.origin, { fetchImpl: effectiveFetch, signal: AbortSignal.any([overallCtl.signal, robotsCtl.signal]), pacer, authorizedHosts }));
        } finally { clearTimeout(t); }
      }
      return robotsCache.get(key);
    };
    const initialPolicy = await policyFor(feedConfig.feedUrl);
    if (initialPolicy.blocked) {
      return outcome({ extraction_status: 'ROBOTS_BLOCKED', detail: initialPolicy.reason });
    }
    if (initialPolicy.isDisallowed(new URL(feedConfig.feedUrl).pathname)) {
      return outcome({ extraction_status: 'ROBOTS_BLOCKED', detail: 'robots_disallow' });
    }

    let firstAttemptStatus = null;
    for (let attempt = 1; attempt <= 2; attempt++) {
      let current = feedConfig.feedUrl;
      let redirectCount = 0;
      let headersReceived = false;
      let readStarted = false;
      try {
        for (let hop = 0; ; hop++) {
          const hopCtl = new AbortController();
          const hopTimer = setTimeout(() => hopCtl.abort(), P1_CONNECTION_TIMEOUT_MS);
          let res;
          try {
            const hopPolicy = await policyFor(current);
            if (hopPolicy.blocked) {
              return outcome({ extraction_status: 'ROBOTS_BLOCKED', redirect_count: redirectCount, final_feed_url: current, detail: hopPolicy.reason });
            }
            await pacer.wait(new URL(current).origin, hopPolicy.crawlDelayMs ?? 0);
            res = await effectiveFetch(current, {
              signal: AbortSignal.any([overallCtl.signal, hopCtl.signal]),
              redirect: 'manual',
              headers: { 'user-agent': P1_USER_AGENT },
            });
          } finally { clearTimeout(hopTimer); }
          headersReceived = true;
          const status = res?.status;
          const location = typeof res?.headers?.get === 'function' ? res.headers.get('location') : null;
          const contentType = typeof res?.headers?.get === 'function' ? res.headers.get('content-type') : null;
          if (contentType) notes.push(`content-type:${contentType}`);
          if ([301, 302, 303, 307, 308].includes(status) && location) {
            try { await res.body?.cancel?.(); } catch { /* discard */ }
            if (hop >= P1_MAX_REDIRECTS) {
              return outcome({ extraction_status: 'REDIRECT_LIMIT_EXCEEDED', http_status: status, redirect_count: redirectCount, final_feed_url: current, detail: notes.join('; ') || null });
            }
            const next = new URL(location, current);
            if (!parsePublisherUrl(next.href)) {
              return outcome({ extraction_status: 'INVALID_PROTOCOL', http_status: status, redirect_count: redirectCount, final_feed_url: current, detail: `invalid redirect target: ${next.href}` });
            }
            if (authorizedHosts && !isAuthorizedHost(next.href, authorizedHosts)) {
              return outcome({ extraction_status: 'INVALID_PROTOCOL', http_status: status, redirect_count: redirectCount, final_feed_url: current, detail: `redirect_host_not_authorized: ${next.href}` });
            }
            if (blockedLiteralHost(next.href)) {
              return outcome({ extraction_status: 'INVALID_PROTOCOL', http_status: status, redirect_count: redirectCount, final_feed_url: current, detail: `ssrf_blocked_redirect_host: ${next.href}` });
            }
            const prevHost = new URL(current).hostname.toLowerCase();
            if (next.hostname.toLowerCase() !== prevHost) {
              const p = await policyFor(next.href);
              if (p.blocked || p.isDisallowed(next.pathname)) {
                return outcome({ extraction_status: 'ROBOTS_BLOCKED', http_status: status, redirect_count: redirectCount, final_feed_url: current, detail: `redirect host robots: ${p.reason ?? 'robots_disallow'}` });
              }
            }
            redirectCount++;
            current = next.href;
            headersReceived = false;
            continue;
          }
          if (status === 500) {
            try { await res.body?.cancel?.(); } catch { /* discard */ }
            if (attempt === 1 && nowMs(now) < startedAtMs + P1_OVERALL_TIMEOUT_MS) {
              firstAttemptStatus = 500;
              break; // outer retry loop
            }
            return outcome({ extraction_status: 'FEED_SERVER_ERROR', http_status: 500, redirect_count: redirectCount, final_feed_url: current, detail: notes.join('; ') || null });
          }
          if (!(status >= 200 && status < 300)) {
            try { await res.body?.cancel?.(); } catch { /* discard */ }
            const mapped = status === 404 ? 'FEED_NOT_FOUND' : status === 400 ? 'BAD_REQUEST' : (status >= 500 && status <= 599) ? 'FEED_SERVER_ERROR' : 'HTTP_ERROR';
            return outcome({ extraction_status: mapped, http_status: status, redirect_count: redirectCount, final_feed_url: current, detail: notes.join('; ') || null });
          }
          readStarted = true;
          const readCtl = new AbortController();
          const readTimer = setTimeout(() => readCtl.abort(), P1_READ_TIMEOUT_MS);
          let text;
          let bytes;
          try {
            ({ text, bytes } = await readBoundedText(res, { maxBytes: P1_MAX_BYTES, signal: AbortSignal.any([overallCtl.signal, readCtl.signal]) }));
          } catch (e) {
            if (e?.reason === 'feed_too_large') {
              return outcome({ extraction_status: 'OVERSIZED', http_status: status, redirect_count: redirectCount, final_feed_url: current, detail: e.extra?.error ?? 'too_large' });
            }
            if (e?.reason === 'feed_malformed') {
              return outcome({ extraction_status: 'MALFORMED', http_status: status, bytes_received: null, redirect_count: redirectCount, final_feed_url: current, detail: e.extra?.detail ?? 'invalid_utf8' });
            }
            throw e;
          } finally { clearTimeout(readTimer); }
          const kind = rootTestKind(text);
          if (kind === 'not_a_feed') {
            return outcome({ extraction_status: 'NOT_A_FEED', http_status: status, bytes_received: bytes, redirect_count: redirectCount, final_feed_url: current, detail: notes.join('; ') || null });
          }
          if (kind === 'malformed') {
            return outcome({ extraction_status: 'MALFORMED', http_status: status, bytes_received: bytes, redirect_count: redirectCount, final_feed_url: current, detail: 'prefixed_or_invalid_root' });
          }
          const parsed = parseFeedStrict(text);
          if (!parsed.ok) {
            const oversized = parsed.detail === 'too_many_elements' || parsed.detail === 'too_many_items';
            return outcome({ extraction_status: oversized ? 'OVERSIZED' : 'MALFORMED', http_status: status, bytes_received: bytes, redirect_count: redirectCount, final_feed_url: current, detail: parsed.detail });
          }
          const feedFormat = parsed.rootName === 'feed' ? 'ATOM' : 'RSS';
          if (firstAttemptStatus) notes.push(`attempts=2 first_status=${firstAttemptStatus}`);
          return outcome({
            extraction_status: parsed.items.length === 0 ? 'EMPTY_FEED' : 'SUCCESS',
            http_status: status, bytes_received: bytes, redirect_count: redirectCount,
            final_feed_url: current, feed_format: feedFormat, items: parsed.items,
            detail: notes.join('; ') || null,
          });
        }
        // break from hop loop only via 500-retry path:
        if (firstAttemptStatus === 500 && attempt === 1) continue;
        return outcome({ extraction_status: 'NETWORK_ERROR', detail: 'attempt_loop_exited' });
      } catch (err) {
        const aborted = overallCtl.signal.aborted || err?.name === 'AbortError';
        if (aborted) {
          const phase = overallCtl.signal.aborted ? 'overall' : (!headersReceived ? 'connection' : (readStarted ? 'read' : 'connection'));
          return outcome({ extraction_status: 'TIMEOUT', redirect_count: redirectCount, detail: `timeout_phase:${phase}`, timeout_phase: phase });
        }
        const mapped = classifyFetchError(err);
        return outcome({ extraction_status: mapped, redirect_count: redirectCount, detail: `${err?.message ?? String(err)}${errorCodes(err).length ? ` codes=${errorCodes(err).join(',')}` : ''}` });
      }
    }
    return outcome({ extraction_status: 'NETWORK_ERROR', detail: 'retry_exhausted' });
  } finally {
    clearTimeout(overallTimer);
  }
}
