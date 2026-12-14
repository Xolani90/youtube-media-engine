import { OpportunitySource } from './OpportunitySource.js';
import { parseFeed } from '../../discovery/rssParser.js';
import { RSS_ADMISSION } from '../../discovery/constants.js';
import { traceAsync, safeUrl } from '../../diagnostics/trace.js';
import dns from 'node:dns/promises';
import { pinnedFetch, resolveSafeFetch, validateHostResolution } from '../../network/ssrfGuard.js';

/**
 * RssSource is the first production OpportunitySource implementation
 * (v0.6 §5 in the original v0.1 material — RSS is the initial source
 * because it is free, simple, automatable, auditable).
 *
 * fetchCandidates() isolates failures per-feed: one broken/timing-out
 * feed URL must not prevent other configured feeds from being processed
 * (v0.6 acceptance criteria — source failure isolation).
 */
export class RssSource extends OpportunitySource {
  constructor({ feedUrls = [], fetchImpl = fetch, timeoutMs = 10000, maxBytes = 8 * 1024 * 1024, maxRedirects = 3, allowPrivateHosts = false, dnsLookup = dns.lookup } = {}) {
    super();
    this.feedUrls = feedUrls;
    // A non-default transport must be either a declared test double or an
    // explicitly created pinned transport; an unrecognised wrapper fails
    // closed here instead of silently losing DNS pinning at fetch time.
    this.fetchImpl = fetchImpl === fetch ? fetch : resolveSafeFetch(fetchImpl);
    this.timeoutMs = timeoutMs;
    this.maxBytes = maxBytes;
    this.maxRedirects = maxRedirects;
    // Loopback/private targets are blocked by default; local fixture
    // servers in tests opt in explicitly ({ allowPrivateHosts: true }).
    this.allowPrivateHosts = allowPrivateHosts === true;
    this._isDefaultFetch = fetchImpl === fetch;
    // Injectable for rebinding tests; production uses node:dns lookup.
    this._dnsLookup = dnsLookup;
  }

  /**
   * Validate a candidate feed/redirect URL (§9.1 SSRF): http/https only,
   * no credentials in URL, no loopback/private literal hosts (unless
   * allowPrivateHosts), and — for the real fetch only — no hostname that
   * currently resolves to a private address. This pre-check is defence
   * in depth only: the real connection (default-fetch path) goes through
   * _fetchPinned, whose lookup revalidates and pins the exact address
   * used, closing the DNS-rebinding TOCTOU window for the socket.
   * Throws on violation; callers keep per-feed failure isolation.
   */
  async _assertUrlAllowed(rawUrl, signal) {
    let url;
    try { url = new URL(rawUrl); } catch { throw new Error(`Invalid feed URL: ${rawUrl}`); }
    if (url.protocol !== 'http:' && url.protocol !== 'https:') {
      throw new Error(`Blocked feed URL scheme ${url.protocol} for ${rawUrl} (http/https only)`);
    }
    if (url.username || url.password) throw new Error(`Blocked feed URL with embedded credentials: ${rawUrl}`);
    // One authoritative guard: literal checks always apply; the DNS
    // pre-check runs only for the real fetch so injected test transports
    // never trigger a resolver call. Non-SSRF resolution failures are left
    // for the fetch itself to surface (no worse than before).
    try {
      await validateHostResolution(url.href, {
        dnsLookup: this._dnsLookup,
        signal,
        allowPrivateHosts: this.allowPrivateHosts,
        skipDns: !this._isDefaultFetch,
      });
    } catch (e) {
      if (e?.code === 'SSRF_BLOCKED' || e?.name === 'AbortError') throw e;
    }
    return url;
  }

  async _readBoundedBody(res, signal) {
    // Streamed cap where available (real fetch); text()+length fallback
    // for test doubles without a body stream.
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let total = 0;
      try {
        for (;;) {
          const { done, value } = await reader.read();
          if (done) break;
          total += value.byteLength;
          if (total > this.maxBytes) {
            await reader.cancel().catch(() => {});
            throw new Error(`Feed response exceeds ${this.maxBytes} byte limit`);
          }
          chunks.push(Buffer.from(value));
        }
      } finally {
        reader.releaseLock?.();
      }
      return Buffer.concat(chunks).toString('utf8');
    }
    const textBody = await traceAsync('discovery.rss.http.body', {}, () => res.text());
    if (Buffer.byteLength(textBody, 'utf8') > this.maxBytes) {
      throw new Error(`Feed response exceeds ${this.maxBytes} byte limit`);
    }
    if (signal?.aborted) throw new Error('Feed fetch aborted (timeout)');
    return textBody;
  }

  /**
   * Real-network fetch with connection pinning. Delegates to the one shared
   * `pinnedFetch` transport (§3.3 critical): its custom lookup resolves the
   * hostname, refuses the connection if ANY resolved address is private
   * (unless allowPrivateHosts), and hands net.connect exactly a validated
   * address — so the address checked is the address dialled, even under
   * rebinding. TLS verifies against the original hostname for DNS names and
   * against the literal for IP addresses; `pinnedFetch` never disables
   * certificate verification and only sets SNI when the target is a name.
   * Responses are streamed through the same byte cap; we never request
   * compressed encodings and never decompress, so compressed-expansion
   * cannot bypass the cap on this path.
   */
  async _fetchPinned(url, signal) {
    const res = await pinnedFetch(url.href, {
      signal,
      dnsLookup: this._dnsLookup,
      allowPrivateHosts: this.allowPrivateHosts,
      headers: { Accept: 'application/rss+xml, application/atom+xml, application/xml, text/xml, */*' },
    });
    const status = res.status;
    const location = res.headers.get('location');
    if ([301, 302, 303, 307, 308].includes(status) && location) {
      try { await res.body?.cancel?.(); } catch { /* ignore */ }
      return { status, location, text: null };
    }
    const text = await this._readBoundedBody(res, signal);
    return { status, location, text };
  }

  get id() {
    return 'rss';
  }

  async healthCheck() {
    return this.feedUrls.length > 0;
  }

  /**
   * Fetches every configured feed. Returns:
   * { candidates: [...raw items with feedUrl attached], failures: [{feedUrl, error}],
   *   ceilings: { perFeedCapReached: [feedUrl, ...], globalCapReached: boolean } }
   * A feed that fails does not prevent others from being processed.
   *
   * ADR-0038: RSS admission workload bounds. Per-feed cap (50) and global cap
   * (100), applied in configured feed order and within-feed parser/document
   * order; unused per-feed capacity is never redistributed to other feeds.
   * A cap only reports "reached" when it actually excluded an item (an
   * exact-fit feed, or a run that ends exactly at a cap with nothing left,
   * reports no ceiling event for that cap).
   */
  async fetchCandidates() {
    const candidates = [];
    const failures = [];
    const perFeedCapReached = [];
    let globalCapReached = false;
    let globalAdmitted = 0;

    for (const feedUrl of this.feedUrls) {
      if (globalAdmitted >= RSS_ADMISSION.GLOBAL_CAP) {
        // The global cap was already reached by an earlier configured feed:
        // this and every remaining configured feed must never be processed.
        globalCapReached = true;
        break;
      }
      try {
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), this.timeoutMs);
        let text;
        try {
          // SSRF-hardened fetch: validate initial URL and every redirect
          // hop, cap redirects, cap streamed response size (§9.1).
          let current = feedUrl;
          for (let hop = 0; ; hop++) {
            const url = await this._assertUrlAllowed(current, controller.signal);
            let status;
            let location;
            if (this._isDefaultFetch) {
              const pinned = await traceAsync('discovery.rss.http.request', { feed: safeUrl(url.href) }, () => this._fetchPinned(url, controller.signal), (r) => ({ status: r?.status }));
              status = pinned.status;
              location = pinned.location;
              if ([301, 302, 303, 307, 308].includes(status) && location) {
                if (hop >= this.maxRedirects) throw new Error(`Too many redirects fetching ${feedUrl}`);
                current = new URL(location, url.href).href;
                continue;
              }
              if (!(status >= 200 && status < 300)) {
                throw new Error(`HTTP ${status} fetching ${feedUrl}`);
              }
              text = pinned.text;
              break;
            }
            const res = await traceAsync('discovery.rss.http.request', { feed: safeUrl(url.href) }, () => this.fetchImpl(url.href, { signal: controller.signal, redirect: 'manual' }), (r) => ({ status: r?.status }));
            status = res?.status;
            location = typeof res?.headers?.get === 'function' ? res.headers.get('location') : null;
            if ([301, 302, 303, 307, 308].includes(status) && location) {
              if (hop >= this.maxRedirects) throw new Error(`Too many redirects fetching ${feedUrl}`);
              current = new URL(location, url.href).href;
              continue;
            }
            if (!res.ok) {
              throw new Error(`HTTP ${status} fetching ${feedUrl}`);
            }
            text = await this._readBoundedBody(res, controller.signal);
            break;
          }
        } finally {
          clearTimeout(timer);
        }
        const items = parseFeed(text);
        let feedAdmitted = 0;
        for (const item of items) {
          if (feedAdmitted >= RSS_ADMISSION.PER_FEED_CAP) {
            perFeedCapReached.push(feedUrl);
            break;
          }
          if (globalAdmitted >= RSS_ADMISSION.GLOBAL_CAP) {
            globalCapReached = true;
            break;
          }
          candidates.push({ ...item, feedUrl, retrievedAt: new Date().toISOString() });
          feedAdmitted++;
          globalAdmitted++;
        }
      } catch (err) {
        failures.push({ feedUrl, error: err.message });
      }
    }

    return { candidates, failures, ceilings: { perFeedCapReached, globalCapReached } };
  }

  /**
   * Normalizes one raw RSS item into the shared observation shape consumed
   * by the discovery pipeline (see src/discovery/normalize.js for the
   * canonical Opportunity-candidate shape this feeds into).
   */
  normalize(raw) {
    return {
      title: raw.title || null,
      description: raw.description || null,
      sourceUrl: raw.link || null,
      sourceId: raw.guid || raw.link || null,
      sourceType: 'rss',
      feedUrl: raw.feedUrl,
      publishedAt: raw.pubDate ? new Date(raw.pubDate).toISOString() : null,
      discoveredAt: raw.retrievedAt || new Date().toISOString(),
      retrievedAt: raw.retrievedAt || new Date().toISOString()
    };
  }
}

export default RssSource;
