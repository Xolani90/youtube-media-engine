import crypto from 'node:crypto';
import { classifyDeclaredType } from './sourceClassification.js';
import { resolveCredibility } from './credibility.js';

const UNRESOLVED_LIMITATION = 'source identity unresolved: conflicting validated types observed for this host in this run; conservative RSS fallback';

/**
 * Canonical source-host form for identity snapshots and counting: lowercase,
 * trimmed, brackets/trailing dot removed, and a leading `www.` removed —
 * the same host rule `parsePublisherUrl`/`isAuthorizedHost` apply, so
 * `www.publisher.example` and `publisher.example` are ONE source identity
 * (GJ-10). Returns '' for empty/invalid input.
 */
export function normalizeSourceHost(host) {
  return String(host ?? '')
    .trim()
    .toLowerCase()
    .replace(/^\[|\]$/g, '')
    .replace(/\.$/, '')
    .replace(/^www\./, '');
}

function hostOfFeedUrl(feedUrl) {
  try {
    return normalizeSourceHost(new URL(feedUrl).hostname);
  } catch {
    return '';
  }
}

/**
 * Append-only identity history (OD-12). Failed fetches never call this, so a
 * valid classification survives unrelated later failures. A host may not end
 * up with two different VALIDATED types: the second observation appends an
 * UNRESOLVED row and items fall back to RSS. Unvalidated fallbacks carry no
 * identity claim, so a later properly validated type may supersede them.
 */
function recordSourceIdentity(storage, runId, host, declared, classification, nowIso) {
  const latest = storage.get(
    'SELECT * FROM p1_source_identities WHERE run_id = ? AND host = ? ORDER BY rowid DESC LIMIT 1',
    [runId, host],
  );
  const insert = (snapshot, identityStatus) => {
    storage.run(
      `INSERT INTO p1_source_identities
         (identity_id, run_id, host, declared_type, validated_type, validation_status,
          evidence_reference, attestor, config_id, identity_status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        crypto.randomUUID(), runId, host, declared, snapshot.validated, snapshot.status,
        snapshot.evidenceRef ?? null, snapshot.attestor ?? null, snapshot.configId ?? null,
        identityStatus, nowIso,
      ],
    );
  };
  if (latest && latest.identity_status === 'UNRESOLVED') {
    return {
      validated: 'RSS_FEED', status: 'VALIDATION_FAILED', evidenceRef: null, attestor: null,
      limitation: UNRESOLVED_LIMITATION, identityStatus: 'UNRESOLVED', configId: latest.config_id,
    };
  }
  // A declaration that conflicts with the allowlist is not silently
  // downgraded to a resolved RSS identity: the host's identity is recorded
  // UNRESOLVED and the conservative RSS fallback is used for the item.
  if (classification.status === 'VALIDATION_FAILED') {
    insert(classification, 'UNRESOLVED');
    return { ...classification, identityStatus: 'UNRESOLVED' };
  }
  if (latest
    && latest.validation_status === 'VALIDATED'
    && classification.status === 'VALIDATED'
    && latest.validated_type !== classification.validated) {
    const unresolved = {
      validated: 'RSS_FEED', status: 'VALIDATION_FAILED', evidenceRef: null, attestor: null,
      limitation: UNRESOLVED_LIMITATION, identityStatus: 'UNRESOLVED', configId: classification.configId ?? null,
    };
    insert(unresolved, 'UNRESOLVED');
    return unresolved;
  }
  if (latest && latest.validated_type === classification.validated
    && latest.validation_status === classification.status
    && latest.evidence_reference === (classification.evidenceRef ?? null)) {
    return { ...classification, identityStatus: 'RESOLVED' };
  }
  insert(classification, 'RESOLVED');
  return { ...classification, identityStatus: 'RESOLVED' };
}

/**
 * P1 Stage 3 store — the ONLY writer of p1_* tables (PLAN4 §8.2/Stage 3).
 * Run/fetch/item/evidence rows are insert-time facts: classification,
 * relationship and topic relevance are computed here at insert and the
 * rows are immutable thereafter (migration 0044 triggers).
 * Credibility defaults to 1 = UNASSESSED placeholder until the owner
 * rubric (OD-1) exists; it is never presented as an assessment.
 */

export function p1NowIso(date = new Date()) {
  return date.toISOString().slice(0, 19) + 'Z';
}

export function toP1Timestamp(value) {
  if (value === null || value === undefined) return null;
  const ms = Date.parse(value);
  if (!Number.isFinite(ms)) return null;
  return p1NowIso(new Date(ms));
}

function runTxn(storage, fn) {
  if (typeof storage.transactionImmediate === 'function') return storage.transactionImmediate(fn);
  if (typeof storage.transaction === 'function') return storage.transaction(fn);
  return fn();
}

const STOPWORDS = new Set([
  'a', 'an', 'the', 'and', 'or', 'of', 'to', 'in', 'on', 'for', 'with', 'as', 'by', 'at', 'from',
  'is', 'are', 'was', 'were', 'be', 'been', 'being', 'it', 'its', 'this', 'that', 'these', 'those',
  'after', 'before', 'over', 'under', 'about', 'into', 'out', 'up', 'down', 'new', 'says', 'say',
  'said', 'will', 'would', 'can', 'could', 'has', 'have', 'had', 'not', 'no', 'yes',
]);

export function tokenize(text) {
  if (!text) return [];
  return String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter(Boolean);
}

/** §10.4: distinct normalized topic tokens present in title+description, cap 10. */
export function scoreTopicMatch(topic, title, description) {
  const topicTokens = [...new Set(tokenize(topic).filter((t) => !STOPWORDS.has(t)))];
  const present = new Set([...tokenize(title), ...tokenize(description)]);
  const matched = topicTokens.filter((t) => present.has(t)).sort();
  return { score: Math.min(10, matched.length), matched };
}

function normalizeTitle(title) {
  return String(title ?? '').toLowerCase().replace(/\s+/g, ' ').trim();
}

function normalizeLink(link) {
  try {
    const u = new URL(link);
    return `${u.protocol}//${u.hostname.toLowerCase()}${u.pathname.replace(/\/+$/, '') || '/'}`;
  } catch {
    return String(link ?? '').trim().toLowerCase();
  }
}

function distinctiveTokens(text) {
  return new Set(tokenize(text).filter((t) => !STOPWORDS.has(t) && t.length >= 4));
}

/**
 * §9.4 relationship classification of `candidate` against prior items of
 * the same run (already-inserted rows + earlier items in this batch).
 * prior: [{item_id, feed_fetch_id, publisher, item_key(guid or null),
 *          link_url, title, description_text, published_at}]
 */
export function classifyRelationship(candidate, priors) {
  const candTitle = normalizeTitle(candidate.title);
  const candLink = normalizeLink(candidate.link_url);
  let syndicatedMatch = null;
  let sharedMatch = null;
  for (const prior of priors) {
    const sameFetch = prior.feed_fetch_id === candidate.feed_fetch_id;
    const guidEqual = Boolean(candidate.guid && prior.guid && candidate.guid === prior.guid);
    const linkEqual = normalizeLink(prior.link_url) === candLink;
    const titleEqual = normalizeTitle(prior.title) === candTitle;
    if (!sameFetch && titleEqual && (guidEqual || linkEqual)) {
      return { relationship: 'SAME_ITEM', duplicateOf: prior.item_id };
    }
    if (!sameFetch && titleEqual && !syndicatedMatch) {
      const candDesc = distinctiveTokens(candidate.description_text);
      const priorDesc = distinctiveTokens(prior.description_text);
      if ([...candDesc].some((t) => priorDesc.has(t))) syndicatedMatch = prior;
    }
    if (!sharedMatch && candidate.published_at && prior.published_at && candidate.published_at === prior.published_at) {
      const candTokens = new Set([...distinctiveTokens(candidate.title), ...distinctiveTokens(candidate.description_text)]);
      const priorTokens = new Set([...distinctiveTokens(prior.title), ...distinctiveTokens(prior.description_text)]);
      const shared = [...candTokens].filter((t) => priorTokens.has(t));
      const candTitleTokens = distinctiveTokens(candidate.title);
      const priorTitleTokens = distinctiveTokens(prior.title);
      const subset = (a, b) => a.size > 0 && [...a].every((t) => b.has(t));
      if (shared.length >= 2 || (candTitleTokens.size > 0 && subset(candTitleTokens, priorTokens)) || (priorTitleTokens.size > 0 && subset(priorTitleTokens, candTokens))) {
        sharedMatch = prior;
      }
    }
  }
  if (syndicatedMatch) return { relationship: 'SYNDICATED_OR_REPUBLISHED', duplicateOf: syndicatedMatch.item_id };
  if (sharedMatch) return { relationship: 'SHARED_UNDERLYING_REPORT', duplicateOf: null };
  const priorDifferentFetch = priors.find((p) => p.feed_fetch_id !== candidate.feed_fetch_id);
  if (priorDifferentFetch && candidate.publisher && priorDifferentFetch.publisher && priorDifferentFetch.publisher !== candidate.publisher) {
    // Requires checking ALL priors share publisher-or-same-fetch for the
    // strict rule; if any prior is same-publisher diff-fetch, weakest signal lost.
    const anySamePublisherDiffFetch = priors.some((p) => p.feed_fetch_id !== candidate.feed_fetch_id && p.publisher && p.publisher === candidate.publisher);
    if (!anySamePublisherDiffFetch) return { relationship: 'POTENTIALLY_INDEPENDENT', duplicateOf: null };
  }
  return { relationship: 'UNKNOWN', duplicateOf: null };
}

export function createRun(storage, { topic, runId = crypto.randomUUID(), simulationMode = 0, now = new Date() } = {}) {
  if (typeof topic !== 'string' || topic.trim() === '') {
    // §9.3: synthetic/no-topic requests create NO P1 row.
    return { synthetic: true, runId: null };
  }
  return runTxn(storage, () => {
    storage.run(
      `INSERT INTO p1_research_runs (run_id, topic, simulation_mode, status, final_discovery_status, approval_status, created_at)
       VALUES (?, ?, ?, 'RUNNING', NULL, NULL, ?)`,
      [runId, topic, simulationMode ? 1 : 0, p1NowIso(now)],
    );
    return { synthetic: false, runId };
  });
}

/**
 * Persist one fetch outcome + its items/evidence atomically.
 * outcome: Stage-2 contract {extraction_status, http_status, bytes_received,
 *   final_feed_url, redirect_count, feed_format, items, detail, timeout_phase}
 * feedConfig: {feedUrl, publisher, sourceTypeDeclared}
 * Only SUCCESS/EMPTY_FEED outcomes carry items; other statuses store the
 * fetch row alone (failed fetch commits only its fetch row).
 */
export function persistFetchOutcome(storage, runId, feedConfig, outcome, {
  now = new Date(), classificationConfig = null, credibilityConfig = null,
} = {}) {
  const feedFetchId = crypto.randomUUID();
  const retrievedAt = p1NowIso(now);
  const configuredHost = hostOfFeedUrl(feedConfig.feedUrl);
  // OD-12 (owner-ratified): "redirect revalidation" -- the identity that
  // matters is the host that actually served the feed. Re-derive it from the
  // final URL when acquisition followed a redirect; fall back to the
  // configured host only when no valid final host is available.
  const finalHost = hostOfFeedUrl(outcome.final_feed_url ?? '');
  const feedHost = finalHost || configuredHost;
  const runRow = storage.get('SELECT topic, status FROM p1_research_runs WHERE run_id = ?', [runId]);
  if (!runRow) throw new Error(`persistFetchOutcome: run not found: ${runId}`);
  const topic = runRow.topic;
  return runTxn(storage, () => {
    storage.run(
      `INSERT INTO p1_feed_fetches
         (feed_fetch_id, run_id, feed_url, final_feed_url, feed_publisher, feed_format, extraction_status,
          feed_source_type_declared, http_status, bytes_received, extraction_notes, retrieved_at, redirect_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      [
        feedFetchId, runId, feedConfig.feedUrl, outcome.final_feed_url ?? null,
        feedConfig.publisher ?? null, outcome.feed_format ?? null, outcome.extraction_status,
        feedConfig.sourceTypeDeclared ?? null, outcome.http_status ?? null, outcome.bytes_received ?? null,
        outcome.detail ?? null, retrievedAt, outcome.redirect_count ?? 0,
      ],
    );
    const inserted = [];
    const usableItems = outcome.items ?? [];
    if (outcome.extraction_status !== 'SUCCESS' && outcome.extraction_status !== 'EMPTY_FEED') {
      return { feedFetchId, insertedItems: 0 };
    }
    // Identity is resolved once per successful feed that actually carries
    // items; empty/failed fetches create no identity claim.
    const declared = feedConfig.sourceTypeDeclared ?? 'RSS_FEED';
    const identity = usableItems.length === 0
      ? null
      : recordSourceIdentity(storage, runId, feedHost, declared,
        classifyDeclaredType(classificationConfig, feedHost, declared), retrievedAt);
    const credibility = identity
      ? resolveCredibility(credibilityConfig, {
        host: feedHost, publisher: feedConfig.publisher ?? null, sourceTypeValidated: identity.validated,
      })
      : null;
    // Include priors for relationship classification.
    const priors = storage.all(
      `SELECT i.item_id, i.feed_fetch_id, i.publisher, i.link_url, i.title, i.description_text, i.published_at,
              (SELECT item_key FROM p1_discovery_items WHERE item_id = i.item_id) AS item_key
       FROM p1_discovery_items i WHERE i.run_id = ? ORDER BY i.rowid ASC`, [runId],
    ).map((r) => ({ ...r, guid: r.item_key && assembliesGuid(r) ? r.item_key : null }));
    const seenKeys = new Set();
    const batchPriors = [...priors];
    for (const raw of usableItems) {
      const guid = typeof raw.guid === 'string' && raw.guid.trim() !== '' ? raw.guid.trim() : null;
      const link = typeof raw.link === 'string' ? raw.link.trim() : '';
      if (!link) continue; // parser guarantees; defensive skip keeps txn valid
      const itemKey = guid ?? link;
      if (seenKeys.has(itemKey)) continue; // within-fetch dedup: first wins
      seenKeys.add(itemKey);
      const itemId = crypto.randomUUID();
      const { score, matched } = scoreTopicMatch(topic, raw.title, raw.description);
      const publishedAt = toP1Timestamp(raw.pubDate);
      const candidate = {
        feed_fetch_id: feedFetchId, publisher: feedConfig.publisher ?? null,
        title: raw.title ?? '', description_text: raw.description ?? null,
        link_url: link, guid, published_at: publishedAt,
      };
      const { relationship, duplicateOf } = classifyRelationship(candidate, batchPriors);
      storage.run(
        `INSERT INTO p1_discovery_items
           (item_id, run_id, feed_fetch_id, item_key, title, description_text, link_url, canonical_url, publisher,
            source_type_declared, source_type_validated, classification_validation_status, classification_evidence_reference,
            classification_attestor, classification_limitation, source_host, source_identity_status,
            credibility_score, credibility_source, credibility_attestor, credibility_evidence_reference,
            credibility_rubric_id, credibility_config_digest,
            published_at_raw, published_at, topic_match_score,
            matching_key_phrases_json, relationship, duplicate_of_item_id, retrieved_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        [
          itemId, runId, feedFetchId, itemKey, raw.title ?? '', raw.description ?? null, link, link,
          feedConfig.publisher ?? null, declared, identity.validated, identity.status,
          identity.evidenceRef ?? null, identity.attestor ?? null, identity.limitation ?? null,
          feedHost, identity.identityStatus,
          credibility.score, credibility.source, credibility.attestor ?? null,
          credibility.evidenceRef ?? null, credibility.rubricId ?? null, credibility.digest ?? null,
          raw.pubDate ?? null, publishedAt, score, JSON.stringify(matched), relationship, duplicateOf, retrievedAt,
        ],
      );
      storage.run(
        `INSERT INTO p1_headline_evidence
           (headline_id, run_id, item_id, evidence_type, headline_text, description_text, passage_length, created_at)
         VALUES (?, ?, ?, 'headline_summary', ?, ?, ?, ?)`,
        [
          crypto.randomUUID(), runId, itemId, raw.title ?? '', raw.description ?? null,
          (raw.title ?? '').length + (raw.description ?? '').length, retrievedAt,
        ],
      );
      batchPriors.push({ item_id: itemId, feed_fetch_id: feedFetchId, publisher: candidate.publisher, link_url: link, title: candidate.title, description_text: candidate.description_text, published_at: publishedAt, guid });
      inserted.push(itemId);
    }
    return { feedFetchId, insertedItems: inserted.length };
  });
}

function assembliesGuid(row) {
  // Prior rows' item_key is guid-or-link; relationship GUID equality is
  // only decidable when the key is not itself the link.
  return row.item_key !== row.link_url;
}
