// Library seam for scripts/eval-scene-relevance-fetch.js (v1), extracted so the
// transport behaviour can be regression-tested offline without executing the
// script (which is a manual, opt-in eval harness requiring a real key).
// The v2 frozen protocol (eval-scene-relevance-v2-fetch.js) is untouched.
import { isAllowedPixabayDownloadUrl } from '../src/providers/asset/PixabayAssetSourceProvider.js';
import { resolveSafeFetch } from '../src/network/ssrfGuard.js';

export const EVAL_V1_MAX_IMAGE_BYTES = 25 * 1024 * 1024;
const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);

/** Pixabay search on the fixed API host: pinned transport, manual redirects. */
export async function pixabaySearch(url, { fetchImpl = fetch } = {}) {
  return resolveSafeFetch(fetchImpl)(url, { redirect: 'manual' });
}

/**
 * Download one candidate image: the initial URL and every redirect hop must
 * be on the provider's exact download-host allowlist (pixabay.com /
 * cdn.pixabay.com over HTTPS, no credentials/ports/IP literals), redirects
 * are manual (max 3 hops), and the decoded body must fit the byte ceiling.
 * Throws on any refusal; the calling script records a per-candidate failure.
 */
export async function fetchImageBounded(url, {
  fetchImpl = fetch,
  maxBytes = EVAL_V1_MAX_IMAGE_BYTES,
  maxRedirects = 3,
} = {}) {
  if (!isAllowedPixabayDownloadUrl(url)) {
    throw new Error('image URL is not on an approved Pixabay download host');
  }
  const doFetch = resolveSafeFetch(fetchImpl);
  let current = url;
  for (let hop = 0; ; hop++) {
    const r = await doFetch(current, { redirect: 'manual' });
    if (REDIRECT_STATUSES.has(r.status)) {
      try { await r.body?.cancel?.(); } catch { /* discard */ }
      const location = r.headers?.get?.('location');
      if (!location || hop >= maxRedirects) throw new Error(`HTTP ${r.status}`);
      const next = new URL(location, current);
      if (!isAllowedPixabayDownloadUrl(next.href)) {
        throw new Error('image redirect to an unapproved host');
      }
      current = next.href;
      continue;
    }
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const buf = Buffer.from(await r.arrayBuffer());
    if (buf.length > maxBytes) throw new Error('image exceeds the size ceiling');
    return buf;
  }
}
