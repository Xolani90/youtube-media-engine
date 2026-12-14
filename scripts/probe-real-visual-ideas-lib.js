// Library seam for scripts/probe-real-visual-ideas.js, extracted so the
// Pixabay hit-count probe can be regression-tested offline without executing
// the script (which runs real LLM calls on import).
import { resolveSafeFetch } from '../src/network/ssrfGuard.js';

/**
 * One Pixabay search hit-count probe on the fixed API host: pinned transport,
 * manual redirects (a 3xx surfaces as `HTTP <status>`, never followed with
 * the API key in the query string), same return contract as the script used.
 */
export async function pixabayHits(query, { fetchImpl = fetch, apiKey } = {}) {
  const key = apiKey ?? process.env.PIXABAY_API_KEY;
  if (!key) return { status: 'skipped (PIXABAY_API_KEY not set)' };
  const url = new URL('https://pixabay.com/api/');
  url.searchParams.set('key', key);
  url.searchParams.set('q', query);
  url.searchParams.set('per_page', '3');
  const res = await resolveSafeFetch(fetchImpl)(url, { redirect: 'manual' });
  if (!res.ok) return { status: `HTTP ${res.status}` };
  const body = await res.json();
  return { status: 'HTTP 200', total: body.total };
}
