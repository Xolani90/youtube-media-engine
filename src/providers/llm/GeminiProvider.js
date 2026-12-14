import { LLMProvider } from './LLMProvider.js';
import { recordLlm429, recordRetrySleep } from '../../diagnostics/runWorkloadDiagnostics.js';
import { traceAsync, traceEvent } from '../../diagnostics/trace.js';
import { recordProviderRateLimit } from './providerHealth.js';
import { resolveSafeFetch } from '../../network/ssrfGuard.js';

// Non-2xx diagnostics and bounded 429 retry, adapted
// to the Gemini API's error shape (`{ error: { code, message, status,
// details } }`). Gemini does not send a standard Retry-After header; its
// actual retry guidance instead arrives inside the JSON error body, either
// as a `type.googleapis.com/google.rpc.RetryInfo` detail entry (e.g.
// `{ retryDelay: "6.203550290s" }`) or, failing that, embedded in the
// message text ("...Please retry in 6.203550290s."). Both are parsed below;
// the Retry-After header is still checked first for forward-compatibility,
// but in practice it is not what Gemini returns.

// Bounds how much of a non-JSON error body is retained on the thrown error,
// so an unexpectedly huge provider response can't bloat the exception.
const MAX_NON_JSON_ERROR_BODY_LENGTH = 2000;

// Bounded 429 retry: exactly one retry (two attempts total) for a
// rate-limited request. Transient 5xx / timeout / network failures have their
// own, separate bounded retry budget below; every other non-2xx status
// (400/401/403/404, ...) remains immediately non-retryable.
const MAX_ATTEMPTS_ON_429 = 2;

// Bounded transient-failure retry (separate budget from the 429 one above).
// Retried: HTTP 500/502/503/504, and request timeout / abort / network
// interruption (fetch itself throwing). Not retried: every other status
// (400/401/403/404/...), which are deterministic client/config errors.
// Worst case waits: 5xx -> 1s + 2s (2 retries); timeout/abort/network -> 1s
// (1 retry only, because each attempt may burn the full request timeout).
const TRANSIENT_STATUSES = new Set([500, 502, 503, 504]);
const MAX_RETRIES_ON_TRANSIENT_STATUS = 2;
const MAX_RETRIES_ON_NETWORK_FAILURE = 1;
const TRANSIENT_BACKOFF_BASE_MS = 1000;
// A Retry-After larger than this is not honored by waiting (it would make a
// GitHub Actions step impractical); the request is failed instead.
const MAX_TRANSIENT_RETRY_DELAY_MS = 30000;

// Used only when a 429 response has no usable retry-delay value from any
// source (header, RetryInfo detail, or message text).
const FALLBACK_RETRY_DELAY_MS = 2000;

// Bounds a single request attempt so a stalled (never-responding) fetch
// can't block complete() -- and therefore the sequential callers above it
// (e.g. Research claim extraction) and LLMRouter's failover -- forever.
// Applied per attempt (each 429 retry gets its own fresh timeout), same
// AbortController pattern already used by retrieveSource()/RssSource.js
// and by other fetch callers. Not a retry on its own: a timeout still throws, exactly
// like any other fetch failure.
//
// Provider-specific constant. Originally 30000ms. GitHub Actions run
// 36219518358 showed a legitimate Gemini claim-extraction call
// (promptChars=8888) aborted at exactly that 30s mark with no non-2xx response ever
// received -- i.e. Gemini was still working, not hung, when the timeout
// fired. Raised to 60000ms so a real, larger research prompt has room to
// complete.
//
// Run 36221741079 then showed the same pattern recur at the new ceiling: a
// real 19109-char claim-extraction prompt (more than double the 8888-char
// case above) was aborted at exactly 60001ms, again with no non-2xx
// response ever received. This is the same request-still-in-flight
// failure mode as before, just at a larger prompt size, and there is no
// per-caller way to scope the timeout to claim extraction specifically:
// GeminiProvider.complete() is invoked uniformly by every caller
// (Discovery, Research claim extraction, contradiction detection) through
// the shared LLMProvider/LLMRouter contract, which does not thread a
// per-call timeout override through `request` today (see router.js) --
// doing so would mean changing that shared contract and every provider,
// which is a larger change than the actual evidence calls for. Raised
// again to 120000ms, the same doubling this constant already went through
// once, so a real prompt more than double the size of the one that
// justified 60000ms still has comfortable headroom. A request that is
// genuinely hung is still bounded, just at a larger, explicit ceiling.
// This does not change Gemini's 429 retry count, retry-delay sourcing, or
// cooldown logic below.
const GEMINI_REQUEST_TIMEOUT_MS = 120000;

// Global request-start pacing floor, added after a real GitHub Actions run
// hit Gemini's confirmed free-tier limit of 15 requests/minute for
// gemini-3.5-flash-lite (generate_content_free_tier_requests, HTTP 429
// RESOURCE_EXHAUSTED). INVARIANT: every actual outbound Gemini HTTP attempt
// -- first attempts AND retries (429, 5xx, timeout/network), from any
// GeminiProvider instance sharing the pacing state, and from concurrent
// callers -- starts at least MIN_REQUEST_INTERVAL_MS after the previous
// one. 4.5s targets ~13.3 requests/minute, under the 15/min limit with a
// safety margin. This is an ADDITIONAL constraint on request starts: the
// existing retry delays (Retry-After / RetryInfo, 1s network backoff,
// exponential 5xx backoff) and retry counts are unchanged and still run
// first; the pacing gate then runs again before the retry attempt.
const MIN_REQUEST_INTERVAL_MS = 4500;

/**
 * Parses a numeric-seconds value (as used by both the Retry-After header's
 * numeric-seconds form and Gemini's RetryInfo `retryDelay` field, e.g. "6"
 * or "6.203550290s"). Trailing non-digit units (like the "s" suffix
 * RetryInfo always includes) are stripped before parsing. An unparseable
 * or missing value returns null so the caller can fall through to the next
 * source.
 */
function parseSecondsToMs(value) {
  if (value === null || value === undefined || value === '') {
    return null;
  }
  const seconds = Number.parseFloat(String(value));
  if (Number.isFinite(seconds) && seconds >= 0) {
    return seconds * 1000;
  }
  return null;
}

/**
 * Extracts Gemini's own retry-delay guidance from an already-parsed JSON
 * error body: first from a `google.rpc.RetryInfo` detail entry (the
 * structured, documented source), then as a fallback from the "Please
 * retry in <N>s." text Gemini also includes in `error.message`. Returns
 * milliseconds, or null if neither source yields a usable value.
 */
function extractGeminiRetryDelayMs(providerBody) {
  const details = providerBody?.error?.details;
  if (Array.isArray(details)) {
    const retryInfo = details.find((d) => d?.['@type']?.includes('RetryInfo') && d?.retryDelay);
    const fromDetail = parseSecondsToMs(retryInfo?.retryDelay);
    if (fromDetail !== null) return fromDetail;
  }

  const message = providerBody?.error?.message;
  if (typeof message === 'string') {
    const match = message.match(/retry in\s+([\d.]+)\s*s/i);
    if (match) {
      const fromMessage = parseSecondsToMs(match[1]);
      if (fromMessage !== null) return fromMessage;
    }
  }

  return null;
}

/**
 * True for a fetch() rejection that is a timeout/abort/network interruption
 * (our own AbortController timeout, a DNS/socket failure, a reset), as
 * opposed to a programming error. Safe to retry: generateContent has no
 * side effects.
 */
function isTransientNetworkError(err) {
  if (!err) return false;
  // Our own request timeout (see geminiTimeoutReason). A bare AbortError is a cancellation, not a timeout:
  // retrying a cancelled request would defeat the cancellation, so it is surfaced unchanged.
  if (err.name === 'TimeoutError') return true;
  if (err instanceof TypeError) return true; // undici: "fetch failed"
  const code = err.code ?? err.cause?.code;
  return typeof code === 'string' && /^(ECONNRESET|ECONNREFUSED|ETIMEDOUT|EAI_AGAIN|ENOTFOUND|EPIPE|UND_ERR_)/.test(code);
}

/** The reason this adapter aborts a request with when GEMINI_REQUEST_TIMEOUT_MS elapses. */
export function geminiTimeoutReason() {
  return new DOMException(`Gemini request timed out after ${GEMINI_REQUEST_TIMEOUT_MS} ms`, 'TimeoutError');
}

/** Exponential backoff: 1s, 2s, 4s... for retry number `retryNumber` (1-based). */
function transientBackoffMs(retryNumber) {
  return TRANSIENT_BACKOFF_BASE_MS * 2 ** (retryNumber - 1);
}

/**
 * Reads and parses a non-2xx Gemini response body exactly once. Returns
 * `{ providerBody, providerMessage, retryDelayMs }` -- the parsed JSON
 * body (or a bounded plain-text excerpt if the body wasn't JSON), the
 * human-readable provider message if present, and Gemini's own retry
 * delay in milliseconds if either source in extractGeminiRetryDelayMs()
 * yielded one.
 */
async function readGeminiErrorBody(res) {
  let bodyText = '';
  try {
    bodyText = await res.text();
  } catch {
    bodyText = '';
  }

  let providerBody;
  let providerMessage = null;
  let retryDelayMs = null;
  try {
    const parsed = JSON.parse(bodyText);
    providerBody = parsed;
    if (typeof parsed?.error?.message === 'string') {
      providerMessage = parsed.error.message;
    }
    retryDelayMs = extractGeminiRetryDelayMs(parsed);
  } catch {
    providerBody = bodyText.length > MAX_NON_JSON_ERROR_BODY_LENGTH
      ? `${bodyText.slice(0, MAX_NON_JSON_ERROR_BODY_LENGTH)}...(truncated)`
      : bodyText;
  }

  return { providerBody, providerMessage, retryDelayMs };
}

/**
 * Builds the Error thrown by complete() for a non-2xx Gemini response, from
 * an already-read body (see readGeminiErrorBody -- the body is read at
 * most once per attempt, whether or not that attempt is retried).
 */
function buildGeminiRequestError(res, { providerBody, providerMessage }) {
  const error = new Error(
    `GeminiProvider request failed with HTTP ${res.status}${providerMessage ? `: ${providerMessage}` : ''}`
  );
  error.status = res.status;
  error.retryAfter = res.headers?.get?.('retry-after') ?? null;
  error.providerBody = providerBody;
  return error;
}

/**
 * Real implementation of the 'gemini-free' provider id (see candidates.js /
 * REGISTRY and ADR-0001's LLMProvider abstraction). Google's Gemini
 * Developer API (generativelanguage.googleapis.com), using a
 * model. Gemini is the sole production LLM provider.
 *
 * Uses a fetchImpl-injection pattern so tests never make a real network call
 * and never need a real key.
 *
 * Contract (LLMProvider): complete() returns exactly
 * { text, model, requestId, inputTokens, outputTokens, estimatedCost, isPaid }
 * or throws. healthCheck() returns a boolean, never throws (the router
 * relies on this to fall through to the next provider in priority order).
 *
 * On a non-2xx response, the thrown Error carries error.status (number),
 * error.retryAfter (string|null, from the Retry-After header -- normally
 * absent for Gemini; see module docstring), and error.providerBody (the
 * parsed JSON error body, or a bounded text excerpt if the body wasn't
 * JSON), in addition to a human-readable error.message. A 429 specifically
 * is retried once (see MAX_ATTEMPTS_ON_429), waiting for whichever of these
 * yields a value first: the Retry-After header, Gemini's own RetryInfo
 * detail, the "Please retry in Ns" text in its message, or otherwise
 * FALLBACK_RETRY_DELAY_MS. HTTP 500/502/503/504 are retried up to twice with
 * 1s/2s backoff (Retry-After honored, capped at 30s), and a timeout / abort /
 * network interruption is retried once. Every other non-2xx status
 * (400/401/403/404, ...) remains immediately non-retryable. This is transport-layer resilience only: it does not
 * change provider selection (LLMRouter is untouched), request semantics,
 * or the success/error contract shapes documented above.
 */
/**
 * Mutable pacing state SHARED between GeminiProvider instances (LLMRouter
 * builds a fresh provider per router.complete() call, so state held on the
 * instance would be discarded after every request; the production registry
 * factory in candidates.js passes `sharedPacingState`). A provider
 * constructed without one gets its own private state (unit tests).
 *
 * - lastRequestStartedAt: monotonic reading (nowImpl, default
 *   performance.now()) taken at the moment the most recent outbound attempt
 *   was handed to fetch. null until the first attempt.
 * - tail: FIFO chain. A caller replaces it synchronously on entry (before any
 *   await), so concurrent callers pass the gate strictly one at a time, in
 *   arrival order, each seeing its predecessor's stamped start time.
 */
export function createPacingState() {
  return { lastRequestStartedAt: null, tail: null };
}

/** Process-wide pacing state used by the production registry factory. */
export const sharedPacingState = createPacingState();

export class GeminiProvider extends LLMProvider {
  /**
   * @param {object} [opts]
   * @param {typeof fetch} [opts.fetchImpl] - injectable for tests; defaults to global fetch.
   * @param {() => string|undefined} [opts.apiKeyProvider] - defaults to reading GEMINI_FREE_API_KEY from process.env.
   * @param {string} [opts.model] - defaults to 'gemini-3.5-flash-lite'. gemini-2.5-flash-lite was the
   *   original choice but returns HTTP 404 "no longer available to new users" for keys created after
   *   its cutoff (confirmed against this project's key via the scheduled workflow's first real run);
   *   Google's own error body names gemini-3.5-flash-lite as the replacement, which is what's used here.
   * @param {(ms: number) => Promise<void>} [opts.sleepImpl] - injectable delay for the 429 retry and the pacing floor, so tests never wait in real time.
   * @param {(ms: number) => Promise<void>|null} [opts.pacingSleepImpl] - injectable delay used ONLY by the pacing gate; defaults to sleepImpl. Lets tests observe retry delays and pacing waits independently.
   * @param {() => number} [opts.nowImpl] - injectable MONOTONIC clock (ms) for the pacing floor; defaults to performance.now() (never Date.now(): wall-clock steps must not affect pacing). An injected clock must advance when an injected sleepImpl resolves, as real time does; the gate re-checks the clock after every wait and keeps waiting until the interval has truly elapsed.
   * @param {{lastRequestStartedAt: number|null, tail: Promise|null}} [opts.pacingState] - pacing state; defaults to a private one per instance. Pass `sharedPacingState` so instances created per call by the router pace against each other.
   */
  constructor({
    fetchImpl = fetch,
    apiKeyProvider = () => process.env.GEMINI_FREE_API_KEY,
    model = 'gemini-3.5-flash-lite',
    sleepImpl = (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
    pacingSleepImpl = null,
    nowImpl = () => performance.now(),
    pacingState = createPacingState()
  } = {}) {
    super();
    this._fetch = fetchImpl;
    this._apiKeyProvider = apiKeyProvider;
    this._model = model;
    this._sleep = sleepImpl;
    this._pacingSleep = pacingSleepImpl ?? sleepImpl;
    this._now = nowImpl;
    // Pacing state; shared across instances when the caller passes one.
    this._pacing = pacingState;
  }

  /**
   * Pacing gate. Called before EVERY outbound HTTP attempt. Resolves to a
   * ticket once at least MIN_REQUEST_INTERVAL_MS has elapsed since the
   * previous attempt's recorded start. The ticket still HOLDS the FIFO slot:
   * the caller must call `ticket.markStart()` immediately before invoking
   * fetch (which stamps the start time and lets the next caller proceed) and
   * `ticket.release()` in a finally block (a no-op once started) so that an
   * attempt that never reaches fetch cannot block the queue.
   *
   * Properties relied on for the invariant:
   * - Joining is synchronous: the tail swap happens before the first await,
   *   so two callers can never reserve the same slot.
   * - A successor only inspects lastRequestStartedAt after the predecessor
   *   has stamped it (the predecessor releases the chain inside markStart).
   * - After every sleep the elapsed time is re-read from the clock and the
   *   wait repeats until it has truly passed; timers are never trusted to
   *   fire on time.
   * - The stamp is taken after the final check, so it can only be later
   *   than the instant the interval was verified.
   */
  async _acquirePacingSlot() {
    const state = this._pacing;
    const previous = state.tail;
    let releaseTail;
    state.tail = new Promise((resolve) => { releaseTail = resolve; });
    let released = false;
    const ticket = {
      markStart: () => {
        if (released) return;
        state.lastRequestStartedAt = this._now();
        released = true;
        releaseTail();
      },
      release: () => {
        if (released) return;
        released = true;
        releaseTail();
      }
    };
    try {
      if (previous) await previous;
      for (;;) {
        const last = state.lastRequestStartedAt;
        const remaining = last === null ? 0 : last + MIN_REQUEST_INTERVAL_MS - this._now();
        if (!(remaining > 0)) break;
        await this._pacingSleep(Math.ceil(remaining));
      }
    } catch (err) {
      ticket.release();
      throw err;
    }
    return ticket;
  }

  get id() {
    return 'gemini-free';
  }

  get isPaid() {
    return false;
  }

  /** True only when an API key is present. Never makes a network call. */
  async healthCheck() {
    return Boolean(this._apiKeyProvider());
  }

  async complete({ prompt, system, maxTokens } = {}) {
    const apiKey = this._apiKeyProvider();
    if (!apiKey) {
      throw new Error('GeminiProvider.complete() called with no GEMINI_FREE_API_KEY configured.');
    }

    const body = {
      contents: [{ role: 'user', parts: [{ text: prompt ?? '' }] }],
      ...(system ? { system_instruction: { parts: [{ text: system }] } } : {}),
      ...(maxTokens ? { generationConfig: { maxOutputTokens: maxTokens } } : {})
    };

    const url = `https://generativelanguage.googleapis.com/v1beta/models/${encodeURIComponent(this._model)}:generateContent`;

    // Serialized once; every attempt reuses it (identical bytes per attempt).
    const bodyJson = JSON.stringify(body);

    // R-4: the real global fetch becomes the DNS-pinned transport and any
    // other implementation must be explicitly branded (unbranded transports
    // fail closed here, before any pacing slot or fetch). Manual redirects
    // mean a 3xx surfaces to the deterministic-error path below -- the
    // x-goog-api-key header and JSON body are never re-sent elsewhere.
    const doFetch = resolveSafeFetch(this._fetch);

    let res;
    let timer;
    // Independent, bounded retry budgets. The 429 budget is unchanged
    // (MAX_ATTEMPTS_ON_429 - 1 retries); transient 5xx and
    // timeout/abort/network failures each have their own small budget.
    let retries429 = 0;
    let retriesStatus = 0;
    let retriesNetwork = 0;
    for (let attempt = 1; ; attempt++) {
      // Global pacing gate: runs before EVERY attempt, retries included.
      // Any retry delay (below, from the previous iteration) has already
      // elapsed by now; this only adds whatever extra wait the 4.5s
      // request-start floor still requires.
      const ticket = await this._acquirePacingSlot();
      // The try opens immediately after the slot is acquired, so ANY throw
      // between here and fetch still frees the FIFO slot in the finally.
      timer = undefined;
      try {
        const controller = new AbortController();
        // Abort WITH a named reason: fetch then rejects with exactly this TimeoutError (verified on Node
        // v22.23.3), so our own timeout is distinguishable from a cancellation, which rejects with a bare
        // AbortError ("This operation was aborted", code 20) -- the shape a reasonless abort() also produced.
        timer = setTimeout(() => controller.abort(geminiTimeoutReason()), GEMINI_REQUEST_TIMEOUT_MS);
        const init = {
          method: 'POST',
          redirect: 'manual',
          headers: {
            'Content-Type': 'application/json',
            'x-goog-api-key': apiKey
          },
          body: bodyJson,
          signal: controller.signal
        };
        res = await traceAsync('llm.http.request', { provider: 'gemini-free', model: this._model, attempt }, () => {
          // Request-start boundary: the start is stamped on the line
          // immediately before fetch is invoked. The only work between the
          // stamp and the call is one function return (no I/O, no
          // serialization, no await), i.e. well under a millisecond; the
          // 500ms margin of 4500ms over Gemini's nominal 4000ms interval
          // dwarfs it.
          ticket.markStart();
          return doFetch(url, init);
        }, (r) => ({ status: r?.status }));
      } catch (err) {
        // Timeout / abort / network interruption: no response was received.
        clearTimeout(timer);
        if (isTransientNetworkError(err) && retriesNetwork < MAX_RETRIES_ON_NETWORK_FAILURE) {
          retriesNetwork++;
          const delayMs = transientBackoffMs(retriesNetwork);
          recordRetrySleep(delayMs); // diagnostics only
          await traceAsync('llm.retry.sleep', { provider: 'gemini-free', delayMs, reason: 'network' }, () => this._sleep(delayMs));
          clearTimeout(timer);
          continue;
        }
        throw err;
      } finally {
        // Keep the timer active for body consumption below; only release the pacing slot here.
        ticket.release(); // no-op once markStart() ran; frees the slot if fetch was never reached
      }

      if (res.ok) break;

      // The body is read at most once per attempt (never again below),
      // whether this attempt is the final failure or a retryable one.
      const errorBody = await traceAsync('llm.http.errorBody', { provider: 'gemini-free', status: res.status }, () => readGeminiErrorBody(res));

      // Transient server errors: bounded exponential backoff, honoring
      // Retry-After when present (but never waiting longer than
      // MAX_TRANSIENT_RETRY_DELAY_MS -- then the request fails instead).
      if (TRANSIENT_STATUSES.has(res.status)) {
        if (retriesStatus < MAX_RETRIES_ON_TRANSIENT_STATUS) {
          const retryAfterMs = parseSecondsToMs(res.headers?.get?.('retry-after'));
          const delayMs = retryAfterMs ?? transientBackoffMs(retriesStatus + 1);
          if (delayMs <= MAX_TRANSIENT_RETRY_DELAY_MS) {
            retriesStatus++;
            recordRetrySleep(delayMs); // diagnostics only
            await traceAsync('llm.retry.sleep', { provider: 'gemini-free', delayMs, reason: `http_${res.status}` }, () => this._sleep(delayMs));
            clearTimeout(timer);
            continue;
          }
        }
        clearTimeout(timer);
        throw buildGeminiRequestError(res, errorBody);
      }

      // Every other non-2xx status except 429 (400/401/403/404, etc.) throws
      // immediately -- deterministic client/config errors are never
      // retried. Provider cooldown/health-memory is scoped to 429 only.
      if (res.status !== 429) {
        clearTimeout(timer);
        throw buildGeminiRequestError(res, errorBody);
      }

      recordLlm429(); // diagnostics only
      // Delay-source order and fallback unchanged; computed once per 429
      // response so both branches below can use the same value.
      const delayMs = parseSecondsToMs(res.headers?.get?.('retry-after'))
        ?? errorBody.retryDelayMs
        ?? FALLBACK_RETRY_DELAY_MS;

      // A server-requested wait beyond the cap (e.g. a daily-quota reset, which
      // Gemini reports as hours) is never slept on: record the cooldown and fail
      // fast so the caller sees the 429 instead of the run idling.
      if (delayMs > MAX_TRANSIENT_RETRY_DELAY_MS) {
        recordProviderRateLimit('gemini-free', delayMs);
        traceEvent('llm.provider.cooldown.recorded', { provider: 'gemini-free', cooldownMs: delayMs, reason: 'retry_delay_exceeds_cap' });
        clearTimeout(timer);
        throw buildGeminiRequestError(res, errorBody);
      }

      // An exhausted 429 retry records a cooldown (the same delay the retry
      // itself would have slept for) before throwing, so LLMRouter can skip
      // this provider on the next, independent complete() call.
      if (retries429 + 1 >= MAX_ATTEMPTS_ON_429) {
        recordProviderRateLimit('gemini-free', delayMs);
        traceEvent('llm.provider.cooldown.recorded', { provider: 'gemini-free', cooldownMs: delayMs });
        clearTimeout(timer);
        throw buildGeminiRequestError(res, errorBody);
      }

      retries429++;
      recordRetrySleep(delayMs); // diagnostics only
      await traceAsync('llm.retry.sleep', { provider: 'gemini-free', delayMs }, () => this._sleep(delayMs));
      clearTimeout(timer);
    }

    let data;
    try {
      data = await traceAsync('llm.http.body', { provider: 'gemini-free' }, () => res.json());
    } finally {
      clearTimeout(timer);
    }
    const parts = data?.candidates?.[0]?.content?.parts;
    const text = Array.isArray(parts) ? parts.map((p) => p?.text ?? '').join('') : '';
    // Observability: Gemini's `candidates[0].finishReason` (e.g. 'STOP',
    // 'MAX_TOKENS'), added to the result only when present so the result
    // shape is otherwise unchanged.
    const finishReason = data?.candidates?.[0]?.finishReason;
    if (!text) {
      const emptyErr = new Error('GeminiProvider received a response with no usable completion text.');
      // Machine-readable, so callers (research claim extraction) can tell an
      // empty completion from a transport failure and see why it ended.
      emptyErr.code = 'EMPTY_COMPLETION';
      emptyErr.finishReason = typeof finishReason === 'string' ? finishReason : null;
      throw emptyErr;
    }

    return {
      text,
      model: data.modelVersion ?? this._model,
      requestId: data.responseId ?? null,
      inputTokens: data.usageMetadata?.promptTokenCount ?? null,
      outputTokens: data.usageMetadata?.candidatesTokenCount ?? null,
      estimatedCost: 0,
      isPaid: false,
      ...(typeof finishReason === 'string' ? { finishReason } : {})
    };
  }
}

export default GeminiProvider;