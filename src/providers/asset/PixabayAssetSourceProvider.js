import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import net from 'node:net';
import { AssetSourceProvider, ASSET_FAILURE_KIND, assetAcquisitionFailure } from './AssetSourceProvider.js';
import { resolveSafeFetch, blockedLiteralHost } from '../../network/ssrfGuard.js';

// Pixabay rejects a search term longer than 100 characters with HTTP 400
// (measured live: 100 chars -> 200, 101 chars -> 400). The provider returns
// null on any non-OK response, so an over-long query would otherwise surface
// only as a silent "no asset" (it is now reported as a BAD_REQUEST failure).
export const PIXABAY_MAX_QUERY_LENGTH = 100;
// With a candidate screen the provider asks for a wider pool and picks the best-matching accepted hit; without one it keeps the minimal request.
const SCREENED_PER_PAGE = 20;

// PIXABAY-DOWNLOAD-001 hardening: download URLs come from the API response
// (untrusted input). Only HTTPS URLs on the two Pixabay asset hosts this
// integration actually uses are fetched — the bare host for /get/ links and
// the CDN host for photo/video files (both present throughout this repo's
// fixtures and the provider's own sample hits). Exact-match set, never a
// suffix: a tampered response must not be able to widen the permitted host
// set, and lookalikes (pixabay.com.evil.example, evilpixabay.com) fail.
// The ceiling/timeout mirror the sibling Pexels provider; both are
// overridable for tests. Downloads go through the shared pinned transport
// (resolveSafeFetch) with manual, per-hop-revalidated redirects.
export const PIXABAY_MAX_DOWNLOAD_BYTES = 150 * 1024 * 1024;
const DEFAULT_DOWNLOAD_TIMEOUT_MS = 60_000;
// R-A2 search bounds (mirrors Pexels): search JSON is streamed under an
// actual-byte ceiling and one overall timeout; Content-Length is never trusted.
export const PIXABAY_MAX_SEARCH_BYTES = 2 * 1024 * 1024;
const DEFAULT_SEARCH_TIMEOUT_MS = 15_000;
const SEARCH_ERROR_DETAIL_BYTES = 64 * 1024;
const MAX_DOWNLOAD_REDIRECTS = 3;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
export const PIXABAY_DOWNLOAD_HOSTS = Object.freeze(new Set(['pixabay.com', 'cdn.pixabay.com']));

export function isAllowedPixabayDownloadUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username !== '' || u.password !== '') return false;
  if (u.port !== '') return false;
  const host = u.hostname.toLowerCase();
  if (net.isIP(host.replace(/^\[|\]$/g, '')) !== 0) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (blockedLiteralHost(u.href)) return false;
  return PIXABAY_DOWNLOAD_HOSTS.has(host);
}

/**
 * Collapses whitespace and bounds the query to PIXABAY_MAX_QUERY_LENGTH,
 * cutting at the last word boundary that fits (hard cut only when a single
 * token exceeds the limit). Pure and deterministic.
 */
export function boundPixabayQuery(query) {
  const q = query.replace(/\s+/g, ' ').trim();
  if (q.length <= PIXABAY_MAX_QUERY_LENGTH) return q;
  const head = q.slice(0, PIXABAY_MAX_QUERY_LENGTH);
  if (q[PIXABAY_MAX_QUERY_LENGTH] === ' ') return head.trim();
  const lastSpace = head.lastIndexOf(' ');
  return (lastSpace > 0 ? head.slice(0, lastSpace) : head).trim();
}

/**
 * Concrete 'pixabay' AssetSourceProvider (Milestone C). One provider,
 * one job: acquire ONE real visual asset (image or video_clip) from the
 * Pixabay REST API and return it in the shape AssetSourceProvider
 * defines, mirroring the fetchImpl-injection pattern already used by
 * GeminiProvider (src/providers/llm/GeminiProvider.js) and YouTubeAdapter
 * (src/publication/youtube/YouTubeAdapter.js) so tests never need a
 * real key or the network.
 *
 * Scope discipline: this class does asset ACQUISITION only. It never
 * calls AssetProvenanceRepository.recordAsset()/recordUsage() itself --
 * persistence is a later provisioning stage's job (see
 * AssetSourceProvider's own docstring). It is not wired into the
 * runner, Media Production, or Quality Gate.
 *
 * Verified against Pixabay's current primary documentation at
 * implementation time (pixabay.com/api/docs/ and the Content License
 * summary/full text, pixabay.com/service/license-summary/ and
 * pixabay.com/service/license/):
 *   - Search endpoints: GET https://pixabay.com/api/ (images) and
 *     GET https://pixabay.com/api/videos/ (video). Both require `key`.
 *   - Rate limit: 100 requests / 60s per key, enforced by Pixabay
 *     (X-RateLimit-* response headers; HTTP 429 "API rate limit
 *     exceeded" once exceeded). Results must be cached 24h by the
 *     consumer; systematic mass downloads are explicitly disallowed.
 *     This provider makes exactly one search request per
 *     acquireVisualAsset() call, performs no internal retry loop, and
 *     is a single-content acquisition provider, not a bulk downloader
 *     -- caching/dedup across calls is left to the (not-yet-built)
 *     provisioning stage, per this milestone's boundary.
 *   - Hotlinking: permanent hotlinking of Pixabay image/video URLs is
 *     not allowed; content intended for use must be downloaded to the
 *     consumer's own server. This provider always downloads the asset
 *     to a local file and returns that local path as `location` --
 *     never a Pixabay URL.
 *   - Full-resolution fields (fullHDURL/imageURL/vectorURL) are only
 *     present for accounts approved for "full API access"; this
 *     provider does not assume that approval and instead prefers
 *     largeImageURL (uncapped by that approval, standard on every
 *     account) for images, and videos.medium (falling back down
 *     through small/tiny, then up to large) for video, so acquisition
 *     works on a plain, unapproved API key.
 *   - License: the current Pixabay Content License is a single,
 *     royalty-free license for commercial and non-commercial use;
 *     attribution is NOT required (merely appreciated), but resale or
 *     distribution of Content "as is" on a standalone basis is
 *     prohibited, as is depicting identifiable people in specific
 *     prohibited ways. This provider records that current license text
 *     verbatim in `usageRestrictions`/`provenanceNotes` rather than
 *     assuming any older CC0-era Pixabay licensing history, and sets
 *     `attributionRequired: false` to match the current terms -- but
 *     see VERIFICATION below.
 *
 * VERIFICATION: per this milestone's explicit instruction, this
 * provider NEVER sets verificationStatus to VERIFIED. There is no
 * established AME policy yet confirming that "Pixabay's stated license
 * terms, read programmatically off their docs" is sufficient for an
 * asset to be marked VERIFIED across this system. Every asset this
 * provider returns is `verificationStatus: 'UNVERIFIED'`, with the
 * license information it found preserved in the other provenance
 * fields for a human or a later, explicitly authorized policy to act
 * on.
 */
export class PixabayAssetSourceProvider extends AssetSourceProvider {
  /**
   * @param {object} [opts]
   * @param {typeof fetch} [opts.fetchImpl] - injectable for tests; defaults to global fetch. Used for both the search request and the asset download.
   * @param {() => string|undefined} [opts.apiKeyProvider] - defaults to reading PIXABAY_API_KEY from process.env.
   * @param {string} [opts.downloadDir] - local directory downloaded assets are written to. Defaults to a subdirectory of os.tmpdir().
   * @param {typeof fs} [opts.fsImpl] - injectable filesystem module for tests; defaults to node:fs.
   * @param {number} [opts.downloadTimeoutMs] - download deadline (headers + body). Defaults to 60s.
   * @param {number} [opts.maxDownloadBytes] - hard streaming size ceiling. Defaults to 150 MiB.
   * @param {number} [opts.searchTimeoutMs] - search deadline (headers + body). Defaults to 15s.
   * @param {number} [opts.maxSearchBytes] - search response streaming ceiling. Defaults to 2 MiB.
   */
  constructor({
    fetchImpl = fetch,
    apiKeyProvider = () => process.env.PIXABAY_API_KEY?.trim(),
    downloadDir = path.join(os.tmpdir(), 'ame-pixabay-assets'),
    fsImpl = fs,
    downloadTimeoutMs = DEFAULT_DOWNLOAD_TIMEOUT_MS,
    maxDownloadBytes = PIXABAY_MAX_DOWNLOAD_BYTES,
    searchTimeoutMs = DEFAULT_SEARCH_TIMEOUT_MS,
    maxSearchBytes = PIXABAY_MAX_SEARCH_BYTES
  } = {}) {
    super();
    this._fetch = fetchImpl;
    this._apiKeyProvider = apiKeyProvider;
    this._downloadDir = downloadDir;
    this._fs = fsImpl;
    this._downloadTimeoutMs = downloadTimeoutMs;
    this._maxDownloadBytes = maxDownloadBytes;
    this._searchTimeoutMs = searchTimeoutMs;
    this._maxSearchBytes = maxSearchBytes;
  }

  get id() {
    return 'pixabay';
  }

  /** True only when an API key is configured. Never makes a network call. */
  async healthCheck() {
    return Boolean(this._apiKeyProvider());
  }

  /**
   * Returns the acquired asset, or a structured failure
   * ({ failure: { kind, provider, query, status, hitCount, retryable, cause } },
   * see assetAcquisitionFailure) -- never a bare null. In particular a
   * successful search with zero hits (EMPTY_RESULT) is distinct from every
   * way Pixabay could fail to answer (HTTP 400/401/403/429/5xx, transport
   * failure, malformed body) and from a download failure after a good
   * search. The API key is never placed in a failure.
   */
  async acquireVisualAsset({ query, assetTypes, screenHit } = {}) {
    if (!query || typeof query !== 'string' || !query.trim()) {
      throw new Error('PixabayAssetSourceProvider.acquireVisualAsset requires a non-empty query');
    }

    const apiKey = this._apiKeyProvider();
    const secrets = [apiKey];
    const boundedQuery = boundPixabayQuery(query);
    const fail = (kind, extra = {}) =>
      assetAcquisitionFailure({ kind, provider: this.id, query: boundedQuery, secrets, ...extra });

    const requestedTypes =
      Array.isArray(assetTypes) && assetTypes.length > 0 ? assetTypes : ['image', 'video_clip'];
    const assetType = requestedTypes.find((t) => t === 'image' || t === 'video_clip');
    if (!assetType) {
      // Neither requested type is something Pixabay can provide.
      return fail(ASSET_FAILURE_KIND.UNSUPPORTED_ASSET_TYPE, { cause: `requested=${requestedTypes.join(',')}` });
    }

    if (!apiKey) {
      // An absent key is a configuration failure, not "no results". Nothing
      // is sent to Pixabay.
      return fail(ASSET_FAILURE_KIND.MISSING_API_KEY);
    }

    const searchUrl =
      assetType === 'image'
        ? this._buildImageSearchUrl(apiKey, boundedQuery, screenHit ? SCREENED_PER_PAGE : 3)
        : this._buildVideoSearchUrl(apiKey, boundedQuery, screenHit ? SCREENED_PER_PAGE : 3);

    // R-A2: search goes through the shared pinned transport with manual
    // redirects and one timeout covering headers + body. An unbranded
    // transport is refused before any request is made.
    let doSearchFetch;
    try {
      doSearchFetch = resolveSafeFetch(this._fetch);
    } catch (err) {
      return fail(ASSET_FAILURE_KIND.NETWORK_FAILURE, { cause: `search transport refused: ${err?.message ?? String(err)}` });
    }

    let res;
    try {
      res = await doSearchFetch(searchUrl, {
        signal: AbortSignal.timeout(this._searchTimeoutMs),
        redirect: 'manual',
      });
    } catch (err) {
      // Transport-level failure reaching Pixabay (timeout, DNS, connection).
      return fail(ASSET_FAILURE_KIND.NETWORK_FAILURE, { cause: `${err?.name ?? 'Error'}: ${err?.message ?? String(err)}${err?.cause ? ` (cause: ${err.cause.code ?? err.cause.message ?? String(err.cause)})` : ''}` });
    }

    if (!res.ok) {
      // HTTP error: never a fabricated result, never retried here, and never
      // an empty result.
      const status = res.status;
      let kind;
      if (status === 401 || status === 403) kind = ASSET_FAILURE_KIND.AUTH_FAILURE;
      else if (status === 429) kind = ASSET_FAILURE_KIND.RATE_LIMIT;
      else if (status >= 500) kind = ASSET_FAILURE_KIND.PROVIDER_SERVER_FAILURE;
      else kind = ASSET_FAILURE_KIND.BAD_REQUEST; // 400 and any other 4xx
      return fail(kind, { status, providerMessage: await this._readErrorBody(res) });
    }

    let data;
    try {
      const text = await this._readBoundedText(res, this._maxSearchBytes);
      data = JSON.parse(text);
    } catch (err) {
      if (err?.code === 'PIXABAY_SEARCH_TOO_LARGE') {
        return fail(ASSET_FAILURE_KIND.MALFORMED_RESPONSE, { status: res.status, cause: err.message });
      }
      return fail(ASSET_FAILURE_KIND.MALFORMED_RESPONSE, { status: res.status, cause: 'response body is not valid JSON' });
    }

    if (!data || !Array.isArray(data.hits)) {
      return fail(ASSET_FAILURE_KIND.MALFORMED_RESPONSE, { status: res.status, cause: 'response has no hits array' });
    }

    if (data.hits.length === 0) {
      // The ONLY case that means "Pixabay answered and has nothing".
      return fail(ASSET_FAILURE_KIND.EMPTY_RESULT, { status: res.status, hitCount: 0 });
    }

    // Optional deterministic screen (src/asset-provisioning/candidateGate.js): the search already
    // returned up to per_page hits in ONE request, so the first hit that passes is the only one
    // downloaded. Without a screen the behaviour is unchanged: hits[0] only. A screen that throws
    // rejects the hit (fail closed). The screen can reject, never promote; rights stay UNVERIFIED.
    const screen = typeof screenHit === 'function' ? screenHit : null;
    const rejected = [];
    let hit = null;
    let candidate = null;
    const pool = screen ? data.hits : data.hits.slice(0, 1);
    // With a screen that can score, take the best-matching accepted hit (ties keep Pixabay's own order);
    // without one, the first accepted hit as before.
    const scoreHit = screen && typeof screen.score === 'function' ? screen.score : null;
    let bestScore = -Infinity;
    for (const h of pool) {
      const c = assetType === 'image' ? this._selectImageCandidate(h) : this._selectVideoCandidate(h);
      if (!c) { rejected.push({ id: h?.id ?? null, reason: 'no_usable_download_url' }); continue; }
      if (screen) {
        let verdict;
        try {
          verdict = screen({ id: h.id ?? null, pageURL: h.pageURL ?? null, tags: h.tags ?? '', user: h.user ?? null });
        } catch {
          verdict = { accept: false, reason: 'screen_threw' };
        }
        if (!verdict || verdict.accept !== true) { rejected.push({ id: h.id ?? null, reason: verdict?.reason ?? 'rejected' }); continue; }
      }
      if (!scoreHit) { hit = h; candidate = c; break; }
      let sc = 0;
      try { sc = Number(scoreHit({ tags: h.tags ?? '' })) || 0; } catch { sc = 0; }
      if (sc > bestScore) { bestScore = sc; hit = h; candidate = c; }
    }
    if (!candidate) {
      return fail(ASSET_FAILURE_KIND.EMPTY_RESULT, {
        status: res.status,
        hitCount: data.hits.length,
        cause: screen
          ? `no_hit_passed_screen: ${rejected.map((r) => `${r.id}:${r.reason}`).join('|')}`.slice(0, 200)
          : 'first hit has no usable download URL'
      });
    }

    const download = await this._downloadAsset(candidate.url, assetType);
    if (download.failure) {
      return fail(ASSET_FAILURE_KIND.DOWNLOAD_FAILURE, {
        status: download.status ?? null,
        hitCount: data.hits.length,
        cause: download.failure
      });
    }

    return {
      assetType,
      location: download.location,
      checksum: download.checksum,
      origin: candidate.pageURL ?? null,
      license: PIXABAY_LICENSE_NAME,
      attributionRequired: false,
      attributionText: hit.user ? `Image/video by ${hit.user} on Pixabay` : null,
      usageRestrictions: PIXABAY_USAGE_RESTRICTIONS,
      provenanceNotes: this._buildProvenanceNotes({ hit, assetType, candidate, query: boundedQuery, rejected: screen ? rejected : null }),
      verificationStatus: 'UNVERIFIED'
    };
  }

  /**
   * Read a response body as UTF-8 text under an actual-byte ceiling.
   * Streaming preferred (production pinned fetch always provides a body
   * stream); text() fallback for stream-less doubles, still length-checked;
   * json()-only doubles are serialized with a length check. Throws a coded
   * PIXABAY_SEARCH_TOO_LARGE error on overflow.
   */
  async _readBoundedText(res, maxBytes) {
    const tooLarge = () => {
      const e = new Error(`Pixabay search response exceeds ${maxBytes} byte limit`);
      e.code = 'PIXABAY_SEARCH_TOO_LARGE';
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
    // No stream: prefer json() over text() — several test doubles define
    // text() as a lossy String(body) alongside a correct json(), while
    // production Responses always take the stream path above. Text-only
    // doubles (XML helpers) fall through to text().
    if (typeof res.json === 'function') {
      const body = await res.json();
      const text = typeof body === 'string' ? body : JSON.stringify(body);
      if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge();
      return text;
    }
    if (typeof res.text === 'function') {
      const text = await res.text();
      if (Buffer.byteLength(text, 'utf8') > maxBytes) throw tooLarge();
      return text;
    }
    throw new Error('response body could not be read');
  }

  /** Short, best-effort excerpt of a non-OK response body (Pixabay explains 400s in plain text), bounded-read. */
  async _readErrorBody(res) {
    try {
      return (await this._readBoundedText(res, SEARCH_ERROR_DETAIL_BYTES)).slice(0, 200);
    } catch {
      // Body is optional diagnostic detail only.
    }
    return null;
  }

  _buildImageSearchUrl(apiKey, query, perPage = 3) {
    const params = new URLSearchParams({
      key: apiKey,
      q: query,
      image_type: 'photo',
      safesearch: 'true',
      per_page: String(perPage)
    });
    return `https://pixabay.com/api/?${params.toString()}`;
  }

  _buildVideoSearchUrl(apiKey, query, perPage = 3) {
    const params = new URLSearchParams({
      key: apiKey,
      q: query,
      safesearch: 'true',
      per_page: String(perPage)
    });
    return `https://pixabay.com/api/videos/?${params.toString()}`;
  }

  /**
   * Prefers largeImageURL (available on every account) over the
   * approval-gated fullHDURL/imageURL fields; falls back to
   * webformatURL if largeImageURL is somehow absent.
   */
  _selectImageCandidate(hit) {
    const url = [hit.largeImageURL, hit.webformatURL]
      .find((u) => typeof u === 'string' && isAllowedPixabayDownloadUrl(u)) ?? null;
    if (!url) return null;
    return { url, pageURL: hit.pageURL ?? null };
  }

  /** Prefers medium, then falls back through small/tiny/large. Only allowlisted HTTPS rendition URLs are candidates. */
  _selectVideoCandidate(hit) {
    const videos = hit.videos ?? {};
    const rendition =
      [videos.medium, videos.small, videos.tiny, videos.large]
        .find((v) => v && typeof v.url === 'string' && isAllowedPixabayDownloadUrl(v.url)) ?? null;
    if (!rendition) return null;
    return { url: rendition.url, pageURL: hit.pageURL ?? null };
  }

  /**
   * Stream a response body to a temp file under the hard byte ceiling,
   * hashing incrementally (R-A1: no whole-body buffering — peak memory is
   * one chunk, not ~2x the asset size). Streaming is preferred
   * (production pinned fetch always provides a body stream); whole-body
   * fallbacks exist only for injected test doubles without a stream and
   * are still length-checked before anything is written. On success the
   * temp file is atomically renamed to finalPath (same directory) and
   * { checksum, bytes } returned; on any failure the temp file is removed
   * and a coded error thrown (TOO_LARGE / WRITE_FAILED / READ_FAILED or a
   * plain read error). An empty body yields { empty: true } with no file.
   */
  async _streamBodyToTempFile(res, finalPath) {
    const tempPath = path.join(this._downloadDir, `.download-${crypto.randomUUID()}.part`);
    let fd;
    try {
      this._fs.mkdirSync(this._downloadDir, { recursive: true });
      fd = this._fs.openSync(tempPath, 'wx');
    } catch {
      try { this._fs.rmSync(tempPath, { force: true }); } catch { /* best effort */ }
      const e = new Error('downloaded asset could not be written to disk');
      e.code = 'WRITE_FAILED';
      throw e;
    }
    const hash = crypto.createHash('sha256');
    let total = 0;
    const fail = async (code, message) => {
      const e = new Error(message);
      e.code = code;
      throw e;
    };
    const cleanupTemp = () => {
      try { this._fs.closeSync(fd); } catch { /* ignore */ }
      try { this._fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
    };
    const writeChunk = (buf) => {
      try {
        let written = 0;
        while (written < buf.length) {
          written += this._fs.writeSync(fd, buf, written, buf.length - written);
        }
      } catch {
        const e = new Error('downloaded asset could not be written to disk');
        e.code = 'WRITE_FAILED';
        throw e;
      }
      hash.update(buf);
      total += buf.length;
    };
    try {
      if (res.body && typeof res.body.getReader === 'function') {
        const reader = res.body.getReader();
        try {
          for (;;) {
            const { done, value } = await reader.read();
            if (done) break;
            const chunk = Buffer.from(value);
            if (total + chunk.length > this._maxDownloadBytes) {
              try { await reader.cancel(); } catch { /* discard */ }
              await fail('TOO_LARGE', 'downloaded body exceeds the size ceiling');
            }
            writeChunk(chunk);
          }
        } finally {
          try { reader.releaseLock?.(); } catch { /* ignore */ }
        }
      } else if (typeof res.arrayBuffer === 'function') {
        const buffer = Buffer.from(await res.arrayBuffer());
        if (buffer.length > this._maxDownloadBytes) await fail('TOO_LARGE', 'downloaded body exceeds the size ceiling');
        if (buffer.length > 0) writeChunk(buffer);
      } else if (typeof res.text === 'function') {
        const buffer = Buffer.from(await res.text(), 'utf8');
        if (buffer.length > this._maxDownloadBytes) await fail('TOO_LARGE', 'downloaded body exceeds the size ceiling');
        if (buffer.length > 0) writeChunk(buffer);
      } else {
        await fail('READ_FAILED', 'download body could not be read');
      }
    } catch (err) {
      cleanupTemp();
      if (err?.code === 'TOO_LARGE' || err?.code === 'READ_FAILED') throw err;
      if (err?.message === 'downloaded body exceeds the size ceiling') {
        const e = new Error(err.message);
        e.code = 'TOO_LARGE';
        throw e;
      }
      throw err;
    }
    try {
      this._fs.closeSync(fd);
    } catch {
      try { this._fs.rmSync(tempPath, { force: true }); } catch { /* best effort */ }
      const e = new Error('downloaded asset could not be written to disk');
      e.code = 'WRITE_FAILED';
      throw e;
    }
    if (total === 0) {
      try { this._fs.rmSync(tempPath, { force: true }); } catch { /* ignore */ }
      return { empty: true };
    }
    try {
      this._fs.renameSync(tempPath, finalPath);
    } catch {
      try { this._fs.rmSync(tempPath, { force: true }); } catch { /* best effort */ }
      const e = new Error('downloaded asset could not be written to disk');
      e.code = 'WRITE_FAILED';
      throw e;
    }
    return { checksum: hash.digest('hex'), bytes: total };
  }

  /**
   * Returns { location, checksum } or { failure: '<reason>', status? } -- never null.
   * The URL is re-validated here (defence in depth beyond candidate
   * selection), fetched only through the shared safe transport
   * (resolveSafeFetch: real fetch becomes the DNS-pinned transport;
   * unbranded custom transports fail closed as a failure result), with
   * manual redirects re-validated per hop, a bounded timeout covering
   * headers + body, and a streaming byte ceiling. The body streams to a
   * temp file under the ceiling with incremental hashing and is atomically
   * promoted only on complete success; any failure removes the temp file.
   */
  async _downloadAsset(url, assetType) {
    if (!isAllowedPixabayDownloadUrl(url)) {
      return { failure: 'download URL is not an allowed Pixabay HTTPS host' };
    }
    let doFetch;
    try {
      doFetch = resolveSafeFetch(this._fetch);
    } catch (err) {
      return { failure: `download transport refused: ${err?.message ?? String(err)}` };
    }

    const ext = assetType === 'image' ? 'jpg' : 'mp4';
    const filePath = path.join(
      this._downloadDir,
      `pixabay-${crypto.randomUUID()}.${ext}`
    );

    let streamed;
    let current = url;
    for (let hop = 0; ; hop++) {
      let res;
      try {
        res = await doFetch(current, {
          signal: AbortSignal.timeout(this._downloadTimeoutMs),
          redirect: 'manual',
        });
      } catch (err) {
        return { failure: `download request failed: ${err?.name ?? 'Error'}: ${err?.message ?? String(err)}` };
      }
      if (REDIRECT_STATUSES.has(res.status)) {
        const location = typeof res.headers?.get === 'function' ? res.headers.get('location') : null;
        try { await res.body?.cancel?.(); } catch { /* discard */ }
        if (!location || hop >= MAX_DOWNLOAD_REDIRECTS) {
          return { failure: `download returned HTTP ${res.status}`, status: res.status };
        }
        let next;
        try {
          next = new URL(location, current);
        } catch {
          return { failure: 'download redirect location was invalid', status: res.status };
        }
        if (!isAllowedPixabayDownloadUrl(next.href)) {
          return { failure: 'download redirect to an unapproved host', status: res.status };
        }
        current = next.href;
        continue;
      }
      if (!res.ok) {
        return { failure: `download returned HTTP ${res.status}`, status: res.status };
      }
      try {
        streamed = await this._streamBodyToTempFile(res, filePath);
      } catch (err) {
        if (err?.code === 'TOO_LARGE') {
          return { failure: 'downloaded body exceeds the size ceiling', status: res.status };
        }
        if (err?.code === 'WRITE_FAILED') {
          return { failure: 'downloaded asset could not be written to disk' };
        }
        return { failure: 'download body could not be read', status: res.status };
      }
      break;
    }

    if (streamed?.empty) {
      // Never leave an empty/corrupt file behind, and never return one.
      // (_streamBodyToTempFile already removed the temp file.)
      return { failure: 'downloaded body was empty' };
    }

    let stat;
    try {
      stat = this._fs.statSync(filePath);
    } catch {
      this._safeCleanup(filePath);
      return { failure: 'downloaded asset could not be stat-ed after write' };
    }
    if (!stat || stat.size === 0) {
      this._safeCleanup(filePath);
      return { failure: 'downloaded asset is empty on disk' };
    }

    return { location: filePath, checksum: streamed.checksum };
  }

  _safeCleanup(filePath) {
    try {
      this._fs.rmSync(filePath, { force: true });
    } catch {
      // Best-effort cleanup only; nothing further to do if this fails.
    }
  }

  _buildProvenanceNotes({ hit, assetType, candidate, query = null, rejected = null }) {
    const parts = [
      `provider=pixabay`,
      `pixabayId=${hit.id ?? 'unknown'}`,
      `assetType=${assetType}`
    ];
    if (candidate.pageURL) parts.push(`sourceUrl=${candidate.pageURL}`);
    parts.push(`license=${PIXABAY_LICENSE_NAME}`);
    // Search evidence (only when a screen ran, so unscreened notes are byte-identical to before):
    // makes "which query / tags / rejected hits led to this asset" recoverable from the DB.
    if (rejected) {
      parts.push(`query=${query}`);
      if (hit.tags) parts.push(`tags=${String(hit.tags).slice(0, 120)}`);
      if (rejected.length) parts.push(`screenRejected=${rejected.map((r) => `${r.id}:${r.reason}`).join('|').slice(0, 200)}`);
    }
    return parts.join('; ');
  }
}

/**
 * Current Pixabay Content License name/summary, as verified against
 * pixabay.com/service/license-summary/ and pixabay.com/service/license/
 * at implementation time. Recorded as a fixed string (not inferred from
 * older CC0-era history) per this milestone's licensing instructions.
 */
const PIXABAY_LICENSE_NAME = 'Pixabay Content License';

const PIXABAY_USAGE_RESTRICTIONS =
  'Free for commercial and non-commercial use; attribution not required. ' +
  'May NOT be resold or redistributed on a standalone basis (unmodified, ' +
  'no added creative effort); may not be used to depict identifiable ' +
  'people in an offensive/pornographic/obscene/defamatory way or to ' +
  'imply an endorsement; recognisable trademarks/logos/brands in Content ' +
  'may carry additional rights Pixabay does not warrant. Permanent ' +
  'hotlinking of Pixabay URLs is not allowed -- this asset has already ' +
  'been downloaded locally in compliance with that requirement.';

export default PixabayAssetSourceProvider;
