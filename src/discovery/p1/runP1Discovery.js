import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parsePublisherUrl } from '../../publisherFeeds/urlMatch.js';
import { createRun, persistFetchOutcome } from './discoveryStore.js';
import { fetchFeedDocument, createRequestPacer, P1_MAX_FEEDS_PER_RUN } from './feedAcquisition.js';
import { evaluateGatesAndTransition } from './discoveryGates.js';
import { finalizeComplete, reconcileIncompleteRuns } from './discoveryBrief.js';
import { deriveCandidateClaims } from './claimDerivation.js';
import { loadSourceClassificationConfig } from './sourceClassification.js';
import { loadCredibilityConfig } from './credibility.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const P1_FEEDS_CONFIG_URL = path.join(__dirname, '..', '..', '..', 'config', 'p1_discovery_feeds.json');

/**
 * Load operator P1 feed configuration (PLAN4 Stage 2 format):
 * {feeds:[{id, feedUrl, hosts, publisher, sourceTypeDeclared?}]}
 * Validated with the same rules as loadPublisherFeedConfig plus the
 * optional declared source type vocabulary and the OD-6 cap of 20 feeds
 * per run. Throws on any problem.
 */
export function loadP1FeedConfig(configPath = P1_FEEDS_CONFIG_URL) {
  let config;
  try {
    config = JSON.parse(fs.readFileSync(configPath, 'utf8'));
  } catch (e) {
    throw new Error(`p1 feed config unreadable or not valid JSON: ${e.message}`);
  }
  if (!config || typeof config !== 'object' || !Array.isArray(config.feeds)) {
    throw new Error('p1 feed config invalid: "feeds" must be an array');
  }
  if (config.feeds.length > P1_MAX_FEEDS_PER_RUN) {
    throw new Error(`p1 feed config invalid: at most ${P1_MAX_FEEDS_PER_RUN} feeds per run (got ${config.feeds.length})`);
  }
  config.feeds.forEach((f, i) => {
    const bad = (why) => { throw new Error(`p1 feed config invalid: feeds[${i}] ${why}`); };
    if (!f || typeof f !== 'object') bad('must be an object');
    if (typeof f.id !== 'string' || f.id === '') bad('needs a non-empty string "id"');
    if (typeof f.feedUrl !== 'string' || parsePublisherUrl(f.feedUrl) === null) bad('needs a valid http(s) "feedUrl" without userinfo or a non-default port');
    if (!Array.isArray(f.hosts) || f.hosts.length === 0 || f.hosts.some((h) => typeof h !== 'string' || h === '')) bad('needs a non-empty "hosts" array of strings');
    if (f.publisher !== undefined && typeof f.publisher !== 'string') bad('"publisher" must be a string when present');
    if (f.sourceTypeDeclared !== undefined && !['RSS_FEED', 'GOV_REPORT', 'UN_AGENCY'].includes(f.sourceTypeDeclared)) bad('"sourceTypeDeclared" must be RSS_FEED, GOV_REPORT or UN_AGENCY');
  });
  return config;
}

/**
 * P1 orchestrator (Stages 2–6 glue): sequential paced acquisition →
 * persistence (classification/credibility snapshots) → Stage 4 deterministic
 * claim derivation → gates/lifecycle → brief finalization. It imports no
 * script/media/publication module (structural invariant, §11.3).
 *
 * Configs are injected in tests; production loads the operator files. The
 * shipped files are empty, so no source is validated beyond RSS and every
 * score is the explicit UNASSESSED default — which R4 treats as below its
 * minimum credible-source threshold. A genuine COMPLETE run therefore
 * requires operator-supplied, attested configuration; headline-only
 * discovery never becomes RESEARCH_BACKED.
 */
export async function runP1Discovery({
  storage,
  topic,
  feeds,
  fetchImpl = fetch,
  briefDir,
  now = () => new Date(),
  pacer,
  classificationConfig,
  credibilityConfig,
} = {}) {
  if (!storage) throw new TypeError('runP1Discovery: storage is required');
  if (typeof topic !== 'string' || topic.trim() === '') {
    return { synthetic: true, runId: null, status: null };
  }
  const feedList = feeds ?? [];
  if (!Array.isArray(feedList)) throw new TypeError('runP1Discovery: feeds must be an array');
  if (feedList.length > P1_MAX_FEEDS_PER_RUN) {
    throw new RangeError(`runP1Discovery: at most ${P1_MAX_FEEDS_PER_RUN} feeds per run (got ${feedList.length})`);
  }
  // GJ-08: the hosts allowlist is mandatory in the programmatic API too —
  // fail closed before any run row exists when it is absent/invalid, exactly
  // as loadP1FeedConfig enforces for the file-config path.
  feedList.forEach((f, i) => {
    if (!f || typeof f !== 'object') throw new TypeError(`runP1Discovery: feeds[${i}] must be an object`);
    if (typeof f.feedUrl !== 'string' || parsePublisherUrl(f.feedUrl) === null) {
      throw new TypeError(`runP1Discovery: feeds[${i}] needs a valid http(s) "feedUrl" without userinfo or a non-default port`);
    }
    if (!Array.isArray(f.hosts) || f.hosts.length === 0 || f.hosts.some((h) => typeof h !== 'string' || h === '')) {
      throw new TypeError(`runP1Discovery: feeds[${i}] needs a non-empty "hosts" array of strings (hosts allowlist is mandatory)`);
    }
  });
  if (briefDir) reconcileIncompleteRuns(storage, { briefDir, now: now() });
  const classification = classificationConfig ?? loadSourceClassificationConfig();
  const credibility = credibilityConfig ?? loadCredibilityConfig();
  const requestPacer = pacer ?? createRequestPacer({ now });
  const { runId } = createRun(storage, { topic, now: now() });
  const robotsCache = new Map();
  for (const feed of feedList) {
    const outcome = await fetchFeedDocument(
      { feedUrl: feed.feedUrl, hosts: feed.hosts ?? null, publisher: feed.publisher ?? null, sourceTypeDeclared: feed.sourceTypeDeclared ?? null },
      { fetchImpl, robotsCache, now, pacer: requestPacer },
    );
    persistFetchOutcome(storage, runId, {
      feedUrl: feed.feedUrl, publisher: feed.publisher ?? null,
      sourceTypeDeclared: feed.sourceTypeDeclared ?? null,
    }, outcome, { now: now(), classificationConfig: classification, credibilityConfig: credibility });
  }
  const derivation = deriveCandidateClaims(storage, runId, { now: now() });
  const gated = evaluateGatesAndTransition(storage, runId, { now: now() });
  let briefPath = null;
  if (gated.status === 'DISCOVERY_COMPLETE') {
    if (!briefDir) throw new TypeError('runP1Discovery: briefDir is required to finalize a DISCOVERY_COMPLETE run');
    briefPath = finalizeComplete(storage, runId, { briefDir, now: now() }).briefPath ?? null;
    return {
      synthetic: false, runId, status: 'COMPLETE', gates: gated.gates, briefPath,
      claimsDerived: derivation.created,
    };
  }
  return {
    synthetic: false, runId, status: gated.status, gates: gated.gates, briefPath: null,
    claimsDerived: derivation.created,
  };
}
