/**
 * Test-only plumbing for the R-1 "real socket" publication-adapter tests.
 *
 * Why this exists: those tests need a REAL TLS socket (real server, real
 * redirect statuses, real resumable-PUT bodies) but they used to bind
 * 127.0.0.1:443. Ubuntu CI runners are unprivileged and cannot bind ports
 * below 1024 (`listen EACCES: permission denied 127.0.0.1:443`), which failed
 * the test and then hung the whole file until the 30-minute file timeout.
 *
 * The fix keeps the production URL shape: provider session URLs are validated
 * by `isSafeProviderSessionUrl()`, which deliberately rejects any explicit
 * port, so the tests must keep dialling `https://<provider-host>/...` with no
 * port. The loopback listener therefore moves to an OS-assigned unprivileged
 * port and this transport remaps ONLY the TCP port at the dial boundary — the
 * same boundary where a stub DNS lookup already remaps the address. Scheme,
 * host, path, query, headers, body, SNI and certificate verification are all
 * untouched, so the adapter code path under test is exactly the production
 * one.
 *
 * IP-literal and localhost targets are NEVER remapped. Those are the "secret"
 * servers the redirect assertions watch, and leaving them alone keeps
 * "redirect was never followed" observable (a followed redirect must still
 * reach — and be counted by — the real secret listener).
 */
import net from 'node:net';
import { createPinnedTransport, markTestTransport } from '../../src/network/ssrfGuard.js';

/**
 * Binds `server` to an OS-assigned (ephemeral) unprivileged port on
 * 127.0.0.1 and resolves with the port actually assigned.
 *
 * Port 0 lets the kernel pick a free port, so parallel test files can never
 * collide on a fixed number (and never need the EADDRINUSE retry dance).
 *
 * @param {import('node:net').Server} server
 * @returns {Promise<number>} the assigned port, from `server.address()`
 */
export async function listenOnAssignedLoopbackPort(server) {
  await new Promise((resolve, reject) => {
    const onError = (err) => reject(err);
    server.once('error', onError);
    server.listen(0, '127.0.0.1', () => {
      server.removeListener('error', onError);
      resolve();
    });
  });
  const address = server.address();
  if (!address || typeof address === 'string') {
    throw new Error('loopback listener did not report a TCP address');
  }
  if (address.address !== '127.0.0.1') {
    throw new Error(`loopback listener bound ${address.address}, expected 127.0.0.1`);
  }
  if (address.port === 443) {
    throw new Error('loopback listener was assigned the privileged port 443');
  }
  return address.port;
}

/**
 * Pure URL remap used by {@link createLoopbackSessionTransport}: rewrites the
 * TCP port of a named-host HTTPS URL to the assigned loopback port.
 *
 * Returns the input unchanged when the URL is not something the fixture
 * serves: non-HTTPS, already carries an explicit port, or targets an IP
 * literal / localhost / *.localhost (the redirect "secret" listeners).
 *
 * @param {string|URL} rawUrl
 * @param {number} port
 * @returns {string}
 */
export function remapProviderUrlToLoopbackPort(rawUrl, port) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new TypeError(`assigned loopback port must be a TCP port number, got ${port}`);
  }
  const raw = String(rawUrl);
  let u;
  try {
    u = new URL(raw);
  } catch {
    return raw;
  }
  if (u.protocol !== 'https:') return raw;
  if (u.port !== '') return raw;
  const host = u.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) !== 0) return raw;
  if (host === 'localhost' || host.endsWith('.localhost')) return raw;
  u.port = String(port);
  return u.href;
}

/**
 * Builds the pinned test transport the R-1 tests inject into an adapter, with
 * every named-host HTTPS dial redirected to the assigned loopback port.
 *
 * The delegate is the real `createPinnedTransport()` (so DNS is pinned, TLS is
 * verified against the provider hostname and redirects stay manual). This
 * wrapper only rewrites the port, and is declared with `markTestTransport()`
 * so `resolveSafeFetch()` accepts the wrapper while still treating it as an
 * explicitly declared test transport rather than a production pinning claim.
 *
 * @param {{ port: number } & Record<string, unknown>} options
 * @returns {(urlString: string, init?: object) => Promise<Response>}
 */
export function createLoopbackSessionTransport({ port, ...pinnedOptions } = {}) {
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new TypeError(`createLoopbackSessionTransport requires the assigned port, got ${port}`);
  }
  const pinned = createPinnedTransport(pinnedOptions);
  return markTestTransport((urlString, init) => pinned(remapProviderUrlToLoopbackPort(urlString, port), init));
}
