import dns from 'node:dns';
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';

export const SSRF_BLOCKED = 'SSRF_BLOCKED';

function ssrfError(message) {
  const e = new Error(message);
  e.code = SSRF_BLOCKED;
  return e;
}

/**
 * Shared SSRF guard for AME's direct HTTP fetch paths (P1 feed acquisition,
 * research article retrieval, publisher-feed retrieval, RSS discovery).
 *
 * One authoritative implementation of IP parsing and non-public address
 * classification. Rules:
 *   - literal private/loopback/link-local/reserved IP hosts — including
 *     numeric/alt forms, IPv4-mapped and NAT64-embedded IPv6 — and
 *     `localhost` names are blocked;
 *   - the real (default) fetch goes through a pinned connection whose
 *     lookup revalidates every resolved address and pins the exact
 *     validated address dialled (TLS SNI/hostname preserved;
 *     rejectUnauthorized is never disabled);
 *   - any other transport must be branded: `createPinnedTransport()` for a
 *     deliberately pinned transport, or `markTestTransport()` for an
 *     explicitly declared test double (which still gets the literal-host
 *     checks but never claims pinning). An unrecognised implementation —
 *     wrapper, bound function, proxy, monkeypatch — fails closed with
 *     `SSRF_UNSAFE_TRANSPORT` instead of silently losing validation.
 *
 * Classification policy for special-purpose address space (recorded in
 * AME_SECURITY_AND_RECOVERY_READINESS.md):
 *   - IPv4: benchmark (198.18/15), TEST-NET (192.0.2/24, 198.51.100/24,
 *     203.0.113/24), IETF protocol assignments (192.0.0/24), deprecated
 *     6to4 relay anycast (192.88.99/24), multicast and reserved (>=224/4)
 *     are blocked. None is a legitimate publisher/feed endpoint.
 *   - IPv6: IPv4-compatible/unspecified (::/96), link-local, ULA,
 *     multicast, 6to4 (2002::/16), Teredo (2001:0::/32), documentation
 *     (2001:db8::/32, 3fff::/20), benchmarking (2001:2::/48), discard
 *     (100::/64) and SRv6 SIDs (5f00::/16) are blocked. 6to4/Teredo are
 *     blocked wholesale because they tunnel to an embedded IPv4 address
 *     the network path alone decides; no legitimate publisher feed uses
 *     them.
 *
 * This protects against application-reachable attacker-influenced URLs;
 * it is not a defence against a writer who already controls the
 * database/config files (trusted operator surface).
 */
export function parseNumericIpv4(host) {
  const parsePart = (p) => {
    if (/^0x[0-9a-f]+$/i.test(p)) return parseInt(p, 16);
    if (/^0[0-7]+$/.test(p) && p.length > 1) return parseInt(p, 8);
    if (/^\d+$/.test(p)) return Number(p);
    return NaN;
  };
  if (/^\d+$/.test(host)) {
    const n = Number(host);
    if (n > 4294967295) return null;
    return [(n >>> 24) & 255, (n >>> 16) & 255, (n >>> 8) & 255, n & 255].join('.');
  }
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const nums = parts.map(parsePart);
  if (nums.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) return null;
  return nums.join('.');
}

export function isPrivateIpv4(ip) {
  const [a, b, c] = ip.split('.').map(Number);
  return a === 0 || a === 10 || a === 127
    || (a === 172 && b >= 16 && b <= 31)
    || (a === 192 && b === 168)
    || (a === 169 && b === 254)
    || (a === 100 && b >= 64 && b <= 127)
    // 192.0.0.0/24 IETF protocol assignments, 192.0.2.0/24 TEST-NET-1,
    // 192.88.99.0/24 deprecated 6to4 relay anycast.
    || (a === 192 && b === 0 && (c === 0 || c === 2))
    || (a === 192 && b === 88 && c === 99)
    // 198.18.0.0/15 benchmarking, 198.51.100.0/24 TEST-NET-2.
    || (a === 198 && (b === 18 || b === 19))
    || (a === 198 && b === 51 && c === 100)
    // 203.0.113.0/24 TEST-NET-3; 224.0.0.0/4 multicast and 240.0.0.0/4 reserved.
    || (a === 203 && b === 0 && c === 113)
    || a >= 224;
}

/**
 * Parse any valid IPv6 spelling (compressed, expanded, mixed case, or with a
 * dotted-quad suffix) into eight numeric 16-bit groups. Returns null for
 * anything `net.isIPv6` does not accept, so malformed input fails closed
 * without a fallback to text matching.
 */
function parseIpv6Groups(input) {
  let s = typeof input === 'string' ? input.trim().toLowerCase() : '';
  if (s.startsWith('[') && s.endsWith(']')) s = s.slice(1, -1);
  // Strip an RFC 6874 zone identifier (%eth0 / %25eth0) so a zoned literal
  // classifies by its address: zoned link-local/loopback must fail closed
  // here, not read as "not an IP". (Production URL parsing already rejects
  // zones; this closes the latent direct-classifier gap, found by
  // differential fuzzing against ipaddr.js, which accepts zones.)
  const pct = s.indexOf('%');
  if (pct !== -1) s = s.slice(0, pct);
  if (s === '' || !net.isIPv6(s)) return null;
  if (s.includes('.')) {
    const dotted = s.match(/^(.*:)(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/);
    if (!dotted) return null;
    const octets = dotted.slice(2, 6).map(Number);
    if (octets.some((n) => n > 255)) return null;
    const hi = ((octets[0] << 8) | octets[1]).toString(16);
    const lo = ((octets[2] << 8) | octets[3]).toString(16);
    s = `${dotted[1]}${hi}:${lo}`;
  }
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const parseHalf = (part) => (part === ''
    ? []
    : part.split(':').map((g) => (/^[0-9a-f]{1,4}$/.test(g) ? parseInt(g, 16) : NaN)));
  const left = parseHalf(halves[0]);
  const right = halves.length === 2 ? parseHalf(halves[1]) : [];
  if (left.some(Number.isNaN) || right.some(Number.isNaN)) return null;
  if (halves.length === 1) return left.length === 8 ? left : null;
  const missing = 8 - left.length - right.length;
  if (missing < 1) return null;
  return [...left, ...new Array(missing).fill(0), ...right];
}

/** RFC 5952-style lowercase, zero-compressed IPv6 text. */
function formatIpv6Groups(groups) {
  const hex = groups.map((g) => g.toString(16));
  let bestStart = -1;
  let bestLength = 0;
  for (let i = 0; i < 8; i++) {
    if (groups[i] !== 0) continue;
    let j = i;
    while (j < 8 && groups[j] === 0) j++;
    if (j - i > bestLength) { bestStart = i; bestLength = j - i; }
    i = j - 1;
  }
  if (bestLength < 2) return hex.join(':');
  return `${hex.slice(0, bestStart).join(':')}::${hex.slice(bestStart + bestLength).join(':')}`;
}

/**
 * Canonicalise an IP literal so equivalent spellings of the same address
 * classify identically. IPv4 (including numeric/hex/octal forms) becomes
 * dotted decimal; IPv6 becomes lowercase zero-compressed text. Returns null
 * for anything that is not a valid IP literal.
 */
export function canonicalIpString(ip) {
  if (typeof ip !== 'string') return null;
  const s = ip.trim().toLowerCase();
  if (s === '') return null;
  if (net.isIPv4(s)) return s;
  const alt = parseNumericIpv4(s);
  if (alt) return alt;
  const groups = parseIpv6Groups(s);
  if (groups) return formatIpv6Groups(groups);
  return null;
}

function ipv4FromGroups(hi, lo) {
  return [hi >> 8 & 255, hi & 255, lo >> 8 & 255, lo & 255].join('.');
}

export function isPrivateIp(ip) {
  const canon = canonicalIpString(ip);
  if (!canon) return false;
  if (net.isIPv4(canon)) return isPrivateIpv4(canon);
  const g = parseIpv6Groups(canon);
  if (!g) return false;

  // IPv4-mapped ::ffff:a.b.c.d (groups 0..4 zero, group 5 0xffff) and
  // IPv4-translated ::ffff:0:0:a.b.c.d (groups 0..2 zero, group 3 0xffff,
  // groups 4..5 zero). Both are judged by the embedded IPv4, so a public
  // embedded address remains usable while a private one is refused.
  const mapped = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[4] === 0 && g[5] === 0xffff;
  const translated = g[0] === 0 && g[1] === 0 && g[2] === 0 && g[3] === 0xffff && g[4] === 0 && g[5] === 0;
  if (mapped || translated) return isPrivateIpv4(ipv4FromGroups(g[6], g[7]));

  // NAT64 well-known prefix 64:ff9b::/96 embeds IPv4 in the last 32 bits.
  // The local-use prefix 64:ff9b:1::/48 and every other non-global range are
  // refused by the global-unicast gate below.
  if (g[0] === 0x0064 && g[1] === 0xff9b && g[2] === 0 && g[3] === 0 && g[4] === 0 && g[5] === 0) {
    return isPrivateIpv4(ipv4FromGroups(g[6], g[7]));
  }

  // Only 2000::/3 is global unicast. Everything else — unspecified (::),
  // loopback (::1), IPv4-compatible (::/96), link-local (fe80::/10),
  // ULA (fc00::/7), multicast (ff00::/8), discard (100::/64), SRv6
  // (5f00::/16), NAT64 local-use, and reserved space — is not a legitimate
  // publisher/feed destination and fails closed here.
  if ((g[0] & 0xe000) !== 0x2000) return true;

  // IETF protocol assignments 2001::/23 (includes Teredo 2001::/32,
  // benchmarking 2001:2::/48, and ORCHID identifier ranges), 6to4
  // 2002::/16 (embeds an IPv4 address; blocked wholesale), documentation
  // 2001:db8::/32 and 3fff::/20.
  if (g[0] === 0x2001 && g[1] <= 0x01ff) return true;
  if (g[0] === 0x2001 && g[1] === 0x0db8) return true;
  if (g[0] === 0x2002) return true;
  if (g[0] === 0x3fff && (g[1] & 0xf000) === 0) return true;
  return false;
}

/** Returns the offending host when a URL's literal host is SSRF-blocked, else null. */
export function blockedLiteralHost(urlString) {
  let host;
  try {
    host = new URL(urlString).hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  } catch {
    return null;
  }
  if (host === 'localhost' || host.endsWith('.localhost')) return host;
  const literal = net.isIP(host) ? host : parseNumericIpv4(host);
  if (literal && isPrivateIp(literal)) return host;
  return null;
}

/**
 * Resolve a hostname once and return every reported address. Supports both
 * Node's callback `dns.lookup` and promise-returning injected lookups, and
 * can be bounded by an AbortSignal (the per-feed/per-request deadline).
 */
function lookupAll(hostname, dnsLookup, signal) {
  return new Promise((resolve, reject) => {
    let settled = false;
    let onAbort = null;
    const cleanup = () => { if (onAbort) signal?.removeEventListener?.('abort', onAbort); };
    const finish = (err, addresses) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) { reject(err); return; }
      resolve((Array.isArray(addresses) ? addresses : [addresses]).filter((r) => r && r.address));
    };
    // Register the abort listener before starting the lookup so a
    // synchronous injected resolver cannot leave a dangling listener.
    if (signal) {
      onAbort = () => {
        const e = new Error('Feed DNS lookup aborted (timeout)');
        e.name = 'AbortError';
        finish(e);
      };
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
    }
    let ret;
    try {
      ret = dnsLookup(hostname, { all: true }, finish);
    } catch (e) {
      finish(e);
      return;
    }
    if (ret && typeof ret.then === 'function') ret.then((addresses) => finish(null, addresses), finish);
  });
}

/**
 * Pre-flight host validation (defence in depth, mirrors the old RssSource
 * pre-check): reject blocked literals and, unless DNS is skipped or private
 * hosts are explicitly allowed, reject any hostname with at least one
 * non-public resolution. The connect-time pinned lookup revalidates, so a
 * resolution that changes between pre-check and connect is still blocked.
 */
export async function validateHostResolution(urlString, {
  dnsLookup = dns.lookup,
  signal,
  allowPrivateHosts = false,
  skipDns = false,
} = {}) {
  const url = new URL(urlString);
  const host = url.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (!allowPrivateHosts && (host === 'localhost' || host.endsWith('.localhost'))) {
    throw ssrfError(`Blocked loopback feed host: ${host}`);
  }
  const literal = net.isIP(host) ? host : parseNumericIpv4(host);
  if (!allowPrivateHosts && literal && isPrivateIp(literal)) {
    throw ssrfError(`Blocked private/loopback feed host: ${host}`);
  }
  if (allowPrivateHosts || literal || skipDns || host === '') return { host, records: null };
  const records = await lookupAll(host, dnsLookup, signal);
  if (!allowPrivateHosts && records.some((r) => isPrivateIp(r.address))) {
    throw ssrfError(`Blocked feed host resolving to a private address: ${host}`);
  }
  return { host, records };
}

/**
 * Build the custom `lookup` used by pinned connections. It rejects the
 * connection when ANY resolved address is non-public (unless explicitly
 * allowed) and hands Node exactly the validated address(es), closing the
 * DNS-rebinding TOCTOU window.
 */
export function makePinnedLookup({ dnsLookup = dns.lookup, allowPrivateHosts = false } = {}) {
  return (hostname, options, callback) => {
    if (typeof options === 'function') { callback = options; options = {}; }
    lookupAll(hostname, dnsLookup)
      .then((list) => {
        if (list.length === 0) { callback(new Error(`DNS lookup returned no addresses for ${hostname}`)); return; }
        if (!allowPrivateHosts && list.some((r) => isPrivateIp(r.address))) {
          callback(ssrfError(`Blocked feed host resolving to a private address: ${hostname}`));
          return;
        }
        if (options && options.all) callback(null, list);
        else callback(null, list[0].address, list[0].family);
      })
      .catch(callback);
  };
}

/**
 * Real-network fetch with connection pinning: the socket dials exactly a
 * validated public address; TLS verifies against the original hostname
 * (servername preserved; rejectUnauthorized never disabled). Redirects are
 * NOT followed here (manual handling stays with the caller, which
 * revalidates every hop).
 *
 * `dnsLookup`, `allowPrivateHosts` and `ca` are injection seams: production
 * callers never set them. `allowPrivateHosts` exists for loopback fixtures
 * and is always opt-in; the default fails closed.
 *
 * Method/body (R-2): callers may send GET (default), PUT or POST with an
 * in-memory Buffer/Uint8Array/string body — the exact shapes provider
 * session uploads already construct. Stream bodies are refused rather than
 * half-supported: no pinned caller needs them, and a silently mishandled
 * stream would be worse than a loud refusal. Redirects remain manual for
 * every method (a 308 returned by a resumable-upload endpoint reaches the
 * caller as a response, never as an automatic re-send).
 */
const PINNED_METHODS = new Set(['GET', 'HEAD', 'PUT', 'POST', 'DELETE']);
export function pinnedFetch(urlString, {
  signal,
  headers,
  method = 'GET',
  body,
  dnsLookup = dns.lookup,
  allowPrivateHosts = false,
  ca,
} = {}) {
  let url;
  try { url = new URL(urlString); } catch (e) { return Promise.reject(e); }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    return Promise.reject(new Error(`Unsupported protocol ${url.protocol}: ${urlString}`));
  }
  const verb = String(method).toUpperCase();
  if (!PINNED_METHODS.has(verb)) {
    return Promise.reject(new Error(`Unsupported method ${method}: pinned transport allows GET/HEAD/PUT/POST/DELETE only`));
  }
  if (body !== undefined && body !== null && !Buffer.isBuffer(body) && !(body instanceof Uint8Array) && typeof body !== 'string' && !(body instanceof URLSearchParams)) {
    return Promise.reject(new TypeError('pinnedFetch body must be a Buffer, Uint8Array, string or URLSearchParams (stream bodies are not supported)'));
  }
  if ((verb === 'GET' || verb === 'HEAD') && body !== undefined && body !== null && body !== '') {
    return Promise.reject(new Error(`pinnedFetch ${verb} requests must not carry a body`));
  }
  // Defence in depth: Node's net layer bypasses a custom `lookup` for
  // IP-literal hosts, so the pinned lookup alone never fires for e.g.
  // http://127.0.0.1/. Callers already run literal checks, but the
  // primitive must be safe standalone.
  if (!allowPrivateHosts) {
    const blockedHost = blockedLiteralHost(urlString);
    if (blockedHost) return Promise.reject(ssrfError(`Blocked feed host resolving to a private address: ${blockedHost}`));
  }
  const lookup = makePinnedLookup({ dnsLookup, allowPrivateHosts });
  return new Promise((resolve, reject) => {
    let settled = false;
    const settleResolve = (v) => { if (!settled) { settled = true; resolve(v); } };
    const settleReject = (e) => { if (!settled) { settled = true; reject(e); } };
    const transport = url.protocol === 'https:' ? https : http;
    const bareHost = url.hostname.replace(/^\[|\]$/g, '');
    const isIpLiteral = net.isIP(bareHost) !== 0;
    const req = transport.request({
      protocol: url.protocol,
      hostname: bareHost,
      port: url.port || undefined,
      path: `${url.pathname}${url.search}`,
      method: verb,
      // SNI uses the original hostname for named hosts; identity
      // verification still uses the original host for IP literals.
      ...(url.protocol === 'https:' && !isIpLiteral ? { servername: bareHost } : {}),
      lookup,
      signal,
      headers: headers ?? {},
      ...(ca ? { ca } : {}),
    }, (res) => {
      const noBody = res.statusCode === 204 || res.statusCode === 205 || res.statusCode === 304;
      const body = noBody ? null : new ReadableStream({
        start(controller) {
          res.on('data', (chunk) => { try { controller.enqueue(chunk); } catch { /* cancelled */ } });
          res.on('end', () => { try { controller.close(); } catch { /* cancelled */ } });
          res.on('error', (e) => { try { controller.error(e); } catch { /* cancelled */ } });
        },
        cancel() { res.destroy(); },
      });
      if (noBody) res.resume();
      const hdrs = new Headers();
      for (const [k, v] of Object.entries(res.headers)) {
        if (Array.isArray(v)) { for (const one of v) hdrs.append(k, one); }
        else if (v !== undefined) hdrs.set(k, v);
      }
      settleResolve(new Response(body, { status: res.statusCode, headers: hdrs }));
    });
    req.on('error', settleReject);
    const wireBody = body instanceof URLSearchParams ? body.toString() : body;
    if (wireBody !== undefined && wireBody !== null && wireBody !== '') req.end(wireBody);
    else req.end();
  });
}

/**
 * Transport contract (F-2).
 *
 * A production network path may use exactly two things:
 *   - the real `globalThis.fetch`, which this module replaces with the pinned
 *     transport; or
 *   - a transport deliberately created by `createPinnedTransport()`.
 *
 * Anything else is an injected double. Doubles remain usable, but only after
 * the caller explicitly declares them with `markTestTransport()`; they never
 * claim DNS pinning and are never silently substituted for the real fetch.
 * An unrecognised implementation fails closed instead of falling back to an
 * unpinned request, so a wrapper, bound function or proxy cannot quietly
 * remove validation.
 */
// Brands live in module-private WeakSets, never as properties on the
// function: a property brand (even a Symbol.for one) can be forged by any
// code that knows the key, and `.bind()`/Proxy wrappers would silently
// inherit or strip it unpredictably. WeakSet membership can only be granted
// by the factory/marking functions below, and a wrapped/bound/proxied
// function is a different identity that correctly fails closed.
const PINNED_TRANSPORTS = new WeakSet();
const TEST_TRANSPORTS = new WeakSet();

export function createPinnedTransport(pinnedOptions = {}) {
  const transport = (urlString, options = {}) => pinnedFetch(urlString, { ...options, ...pinnedOptions });
  PINNED_TRANSPORTS.add(transport);
  return transport;
}

export function isPinnedTransport(fetchImpl) {
  return typeof fetchImpl === 'function' && PINNED_TRANSPORTS.has(fetchImpl);
}

/**
 * Explicitly declare an injected fetch as a test/controlled double. The
 * declaration is an opt-out of the *pinning claim*, never of the caller's
 * literal-host checks; it exists so test doubles stay usable without
 * pretending to provide production transport security.
 */
export function markTestTransport(fetchImpl) {
  if (typeof fetchImpl !== 'function') {
    throw new TypeError('markTestTransport requires a function');
  }
  TEST_TRANSPORTS.add(fetchImpl);
  return fetchImpl;
}

export function isTestTransport(fetchImpl) {
  return typeof fetchImpl === 'function' && TEST_TRANSPORTS.has(fetchImpl);
}

/**
 * Provider-issued session/upload URLs (resumable-upload endpoints returned
 * in API responses/headers, e.g. TikTok upload_url, YouTube sessionUrl,
 * Facebook upload_url). These are fetched with PUT/POST bodies the caller
 * constructs, so the GET-only pinned transport cannot be substituted;
 * instead the destination is validated before every fetch: HTTPS only, no
 * embedded credentials, no non-default port, no IP literals, no
 * localhost/local names, and no blocked literal host (private/loopback/
 * link-local/metadata in any numeric form). No hostname allowlist is
 * applied — session hosts are provider-specific and not offline-verifiable;
 * the provider TLS channel remains the trust anchor for the hostname.
 * Adapters fetch session URLs through resolveSafeFetch (PUT/POST bodies
 * supported by pinnedFetch), so DNS resolution is pinned and revalidated
 * at connect time exactly like GET paths; redirects stay manual.
 */
export function isSafeProviderSessionUrl(raw) {
  let u;
  try { u = new URL(raw); } catch { return false; }
  if (u.protocol !== 'https:') return false;
  if (u.username !== '' || u.password !== '') return false;
  if (u.port !== '') return false;
  const host = u.hostname.toLowerCase();
  if (net.isIP(host.replace(/^\[|\]$/g, '')) !== 0) return false;
  if (host === 'localhost' || host.endsWith('.localhost')) return false;
  if (blockedLiteralHost(u.href)) return false;
  return true;
}

/** Returns a pinned transport for the real fetch, or an explicitly declared
 *  test double; any other implementation fails closed. */
export function resolveSafeFetch(fetchImpl, pinnedOptions = {}) {
  // Branded transports win over the global-fetch identity check: a brand can
  // only be granted by createPinnedTransport()/markTestTransport() in this
  // process, so an explicitly declared transport that also happens to be
  // installed as globalThis.fetch (the test-stub preload pattern) resolves
  // to itself. An UNBRANDED global fetch still resolves to the pinned
  // transport, and any other unbranded implementation still fails closed.
  if (isPinnedTransport(fetchImpl) || isTestTransport(fetchImpl)) return fetchImpl;
  if (fetchImpl === undefined || fetchImpl === null || fetchImpl === globalThis.fetch) {
    return createPinnedTransport(pinnedOptions);
  }
  const e = new Error(
    'Refusing to use an unpinned fetch transport on a production network path. ' +
    'Pass the real global fetch, a transport created by createPinnedTransport(), ' +
    'or an explicitly declared test double (markTestTransport()).'
  );
  e.code = 'SSRF_UNSAFE_TRANSPORT';
  throw e;
}
