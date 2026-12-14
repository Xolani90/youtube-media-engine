import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { createRun, persistFetchOutcome } from '../../src/discovery/p1/discoveryStore.js';
import {
  fetchFeedDocument, createRequestPacer, P1_USER_AGENT, P1_MAX_FEEDS_PER_RUN,
} from '../../src/discovery/p1/feedAcquisition.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';
import { deriveCandidateClaims, mapClaimType } from '../../src/discovery/p1/claimDerivation.js';
import { loadSourceClassificationConfig } from '../../src/discovery/p1/sourceClassification.js';
import { loadCredibilityConfig } from '../../src/discovery/p1/credibility.js';
import { loadP1FeedConfig, runP1Discovery } from '../../src/discovery/p1/runP1Discovery.js';
import { assertNotProductionEligible, finalizeComplete, reconcileIncompleteRuns } from '../../src/discovery/p1/discoveryBrief.js';
import { evaluateR4 } from '../../src/discovery/p1/discoveryGates.js';

/**
 * Owner-decision reconciliation coverage (OD-1/OD-2/OD-6/OD-12), exercised on
 * disposable DBs with stubbed transport. Every config/attestor here is a
 * synthetic test fixture and is never shipped or used for live requests.
 */

function tempDb(label) {
  return path.join(os.tmpdir(), `ame-p1d-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}
async function fresh(label) {
  const dbPath = tempDb(label);
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  return { storage, dbPath };
}
function cleanup(storage, dbPath) {
  try { storage.close(); } catch { /* ignore */ }
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(p, { force: true });
}
const tmpDirs = [];
function writeJson(obj) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-p1d-cfg-'));
  tmpDirs.push(dir);
  const file = path.join(dir, 'config.json');
  fs.writeFileSync(file, JSON.stringify(obj), 'utf8');
  return file;
}
process.on('exit', () => {
  for (const dir of tmpDirs) { try { fs.rmSync(dir, { recursive: true, force: true }); } catch { /* ignore */ } }
});

const RSS = (items) => `<?xml version="1.0"?><rss version="2.0"><channel>${items.map((i) => `<item><title>${i.title}</title><link>${i.link}</link><description>${i.description ?? ''}</description><pubDate>${i.pubDate ?? 'Mon, 01 Dec 2025 00:00:00 GMT'}</pubDate><guid>${i.guid}</guid></item>`).join('')}</channel></rss>`;
const ROBOTS_ALLOW = 'User-agent: *\nAllow: /\n';

function stubFetch(routes) {
  const calls = [];
  const fetchImpl = markTestTransport(async (url) => {
    calls.push(String(url));
    const route = routes[String(url)];
    if (!route) throw new Error(`unexpected fetch ${url}`);
    return new Response(route.body ?? '', { status: route.status ?? 200, headers: route.headers ?? { 'content-type': 'application/rss+xml' } });
  });
  fetchImpl.calls = calls;
  return fetchImpl;
}

function successOutcome(feedUrl, items) {
  return {
    extraction_status: 'SUCCESS', http_status: 200, bytes_received: 100, final_feed_url: feedUrl,
    redirect_count: 0, feed_format: 'RSS', items,
  };
}
function item(title, n, extra = {}) {
  return { title, link: `https://a.example/${n}`, guid: `g${n}`, description: 'solar policy', ...extra };
}

const CLASSIFICATION_FIXTURE = {
  configId: 'SYNTHETIC-CLASSIFICATION-FIXTURE',
  attestor: 'Synthetic Test Attestor (fixture, not a real attestation)',
  rules: [{ ruleId: 'GOV-RULE-1', sourceType: 'GOV_REPORT', hosts: ['gov.example'] }],
};
const CREDIBILITY_FIXTURE = {
  rubricId: 'SYNTHETIC-RUBRIC-FIXTURE',
  attestor: 'Synthetic Test Attestor (fixture, not a real attestation)',
  rules: [{ host: 'a.example', credibilityScore: 6, evidenceReference: 'SYNTHETIC-EVIDENCE-1', rubricAnchor: 'Anchor A' }],
};
const CREDIBILITY_COMPLETE_FIXTURE = {
  ...CREDIBILITY_FIXTURE,
  rules: [
    { host: 'a.example', credibilityScore: 6, evidenceReference: 'SYNTHETIC-EVIDENCE-1', rubricAnchor: 'Anchor A' },
    { host: 'b.example', credibilityScore: 5, evidenceReference: 'SYNTHETIC-EVIDENCE-2', rubricAnchor: 'Anchor B' },
  ],
};

test('OD-12: exact-host allowlist validates non-RSS, evidence = configId#ruleId, attestor recorded', async () => {
  const { storage, dbPath } = await fresh('od12-valid');
  try {
    const cfg = loadSourceClassificationConfig(writeJson(CLASSIFICATION_FIXTURE));
    const { runId } = createRun(storage, { topic: 'policy' });
    persistFetchOutcome(storage, runId,
      { feedUrl: 'https://gov.example/feed', publisher: 'Gov', sourceTypeDeclared: 'GOV_REPORT' },
      successOutcome('https://gov.example/feed', [item('Policy published', 1)]),
      { classificationConfig: cfg });
    const row = storage.get('SELECT * FROM p1_discovery_items WHERE run_id = ?', [runId]);
    assert.equal(row.source_type_declared, 'GOV_REPORT', 'declaration preserved');
    assert.equal(row.source_type_validated, 'GOV_REPORT');
    assert.equal(row.classification_validation_status, 'VALIDATED');
    assert.equal(row.classification_evidence_reference, `${CLASSIFICATION_FIXTURE.configId}#GOV-RULE-1`);
    assert.equal(row.classification_attestor, CLASSIFICATION_FIXTURE.attestor);
    assert.equal(row.source_identity_status, 'RESOLVED');
    const identity = storage.get('SELECT * FROM p1_source_identities WHERE run_id = ?', [runId]);
    assert.equal(identity.host, 'gov.example');
    assert.equal(identity.validated_type, 'GOV_REPORT');
    assert.equal(identity.identity_status, 'RESOLVED');
  } finally { cleanup(storage, dbPath); }
});

test('OD-12: redirect revalidation uses the final serving host, not the configured host', async () => {
  const { storage, dbPath } = await fresh('od12-redirect');
  try {
    const cfg = loadSourceClassificationConfig(writeJson(CLASSIFICATION_FIXTURE));
    // Configured host a.example redirects to allowlisted gov.example: validate
    // against the host that actually served the feed.
    const { runId } = createRun(storage, { topic: 'policy' });
    persistFetchOutcome(storage, runId,
      { feedUrl: 'https://a.example/feed', publisher: 'Gov', sourceTypeDeclared: 'GOV_REPORT' },
      { ...successOutcome('https://gov.example/feed', [item('Policy published', 1)]), redirect_count: 1 },
      { classificationConfig: cfg });
    const row = storage.get('SELECT * FROM p1_discovery_items WHERE run_id = ?', [runId]);
    assert.equal(row.source_host, 'gov.example', 'identity host is the final serving host');
    assert.equal(row.source_type_validated, 'GOV_REPORT');
    assert.equal(row.classification_validation_status, 'VALIDATED');
    assert.equal(row.classification_evidence_reference, `${CLASSIFICATION_FIXTURE.configId}#GOV-RULE-1`);
    assert.equal(storage.get('SELECT host FROM p1_source_identities WHERE run_id = ?', [runId]).host, 'gov.example');

    // Configured host gov.example redirects to a non-allowlisted host: the
    // declaration must not survive on the old host's credit.
    const { runId: runId2 } = createRun(storage, { topic: 'policy' });
    persistFetchOutcome(storage, runId2,
      { feedUrl: 'https://gov.example/feed', publisher: 'Gov', sourceTypeDeclared: 'GOV_REPORT' },
      { ...successOutcome('https://news.example/feed', [item('Policy republished', 2)]), redirect_count: 1 },
      { classificationConfig: cfg });
    const row2 = storage.get('SELECT * FROM p1_discovery_items WHERE run_id = ?', [runId2]);
    assert.equal(row2.source_host, 'news.example');
    assert.equal(row2.source_type_declared, 'GOV_REPORT', 'declaration preserved');
    assert.equal(row2.source_type_validated, 'RSS_FEED');
    assert.equal(row2.classification_validation_status, 'UNVALIDATED');
  } finally { cleanup(storage, dbPath); }
});

test('OD-12: no allowlist rule => conservative RSS fallback; declaration + limitation preserved', async () => {
  const { storage, dbPath } = await fresh('od12-fallback');
  try {
    const cfg = loadSourceClassificationConfig(writeJson(CLASSIFICATION_FIXTURE));
    const { runId } = createRun(storage, { topic: 'policy' });
    persistFetchOutcome(storage, runId,
      { feedUrl: 'https://news.example/feed', sourceTypeDeclared: 'GOV_REPORT' },
      successOutcome('https://news.example/feed', [item('Undeclared host', 1)]),
      { classificationConfig: cfg });
    const row = storage.get('SELECT * FROM p1_discovery_items WHERE run_id = ?', [runId]);
    assert.equal(row.source_type_declared, 'GOV_REPORT');
    assert.equal(row.source_type_validated, 'RSS_FEED');
    assert.equal(row.classification_validation_status, 'UNVALIDATED');
    assert.equal(row.classification_evidence_reference, null);
    assert.match(row.classification_limitation, /exact-host allowlist/);
    assert.equal(row.source_identity_status, 'RESOLVED');
  } finally { cleanup(storage, dbPath); }
});

test('OD-12: declaration conflicting with the allowlist becomes an UNRESOLVED identity; fallback stays RSS', async () => {
  const { storage, dbPath } = await fresh('od12-conflict');
  try {
    const cfg = loadSourceClassificationConfig(writeJson(CLASSIFICATION_FIXTURE));
    const { runId } = createRun(storage, { topic: 'policy' });
    persistFetchOutcome(storage, runId,
      { feedUrl: 'https://gov.example/feed', sourceTypeDeclared: 'GOV_REPORT' },
      successOutcome('https://gov.example/feed', [item('Valid gov item', 1)]),
      { classificationConfig: cfg });
    persistFetchOutcome(storage, runId,
      { feedUrl: 'https://gov.example/feed2', sourceTypeDeclared: 'UN_AGENCY' },
      successOutcome('https://gov.example/feed2', [item('Conflicting declaration', 2)]),
      { classificationConfig: cfg });
    const conflicting = storage.get(
      'SELECT * FROM p1_discovery_items WHERE run_id = ? ORDER BY rowid DESC LIMIT 1', [runId],
    );
    assert.equal(conflicting.source_type_validated, 'RSS_FEED');
    assert.equal(conflicting.classification_validation_status, 'VALIDATION_FAILED');
    assert.equal(conflicting.source_identity_status, 'UNRESOLVED');
    assert.match(conflicting.classification_limitation, /conflicts with the allowlist/);
    const latest = storage.get(
      'SELECT * FROM p1_source_identities WHERE run_id = ? ORDER BY rowid DESC LIMIT 1', [runId],
    );
    assert.equal(latest.identity_status, 'UNRESOLVED');
    // Once unresolved, the conservative identity is sticky (append-only history,
    // never rewritten by a later declaration).
    persistFetchOutcome(storage, runId,
      { feedUrl: 'https://gov.example/feed3', sourceTypeDeclared: 'GOV_REPORT' },
      successOutcome('https://gov.example/feed3', [item('Later declaration', 3)]),
      { classificationConfig: cfg });
    const later = storage.get(
      'SELECT * FROM p1_discovery_items WHERE run_id = ? ORDER BY rowid DESC LIMIT 1', [runId],
    );
    assert.equal(later.source_identity_status, 'UNRESOLVED');
    assert.equal(storage.get('SELECT COUNT(*) AS n FROM p1_source_identities WHERE run_id = ?', [runId]).n, 2,
      'no extra identity rows for repeated/sticky observations');
  } finally { cleanup(storage, dbPath); }
});

test('OD-12: config rejects wildcard hosts, missing attestor and host type conflicts', () => {
  assert.throws(() => loadSourceClassificationConfig(writeJson({
    configId: 'C', attestor: 'A', rules: [{ ruleId: 'R', sourceType: 'GOV_REPORT', hosts: ['*.gov.example'] }],
  })), /exact hostname/);
  assert.throws(() => loadSourceClassificationConfig(writeJson({
    configId: 'C', rules: [{ ruleId: 'R', sourceType: 'GOV_REPORT', hosts: ['gov.example'] }],
  })), /attestor/);
  assert.throws(() => loadSourceClassificationConfig(writeJson({
    configId: 'C', attestor: 'A', rules: [
      { ruleId: 'R1', sourceType: 'GOV_REPORT', hosts: ['gov.example'] },
      { ruleId: 'R2', sourceType: 'UN_AGENCY', hosts: ['gov.example'] },
    ],
  })), /conflict/);
});

test('OD-1: operator-declared score carries full provenance; unmatched sources stay explicitly unassessed', async () => {
  const { storage, dbPath } = await fresh('od1');
  try {
    const cfg = loadCredibilityConfig(writeJson(CREDIBILITY_FIXTURE));
    const { runId } = createRun(storage, { topic: 'policy' });
    persistFetchOutcome(storage, runId,
      { feedUrl: 'https://a.example/feed', publisher: 'A' },
      successOutcome('https://a.example/feed', [item('Assessed item', 1, { pubDate: 'Mon, 01 Jan 2007 00:00:00 GMT' })]),
      { credibilityConfig: cfg });
    persistFetchOutcome(storage, runId,
      { feedUrl: 'https://b.example/feed', publisher: 'B' },
      successOutcome('https://b.example/feed', [item('Unassessed item', 2)]),
      { credibilityConfig: cfg });
    const [assessed, unassessed] = storage.all('SELECT * FROM p1_discovery_items WHERE run_id = ? ORDER BY rowid', [runId]);
    assert.equal(assessed.credibility_score, 6);
    assert.equal(assessed.credibility_source, 'OPERATOR_DECLARED');
    assert.equal(assessed.credibility_attestor, CREDIBILITY_FIXTURE.attestor);
    assert.equal(assessed.credibility_evidence_reference, 'SYNTHETIC-EVIDENCE-1');
    assert.equal(assessed.credibility_rubric_id, CREDIBILITY_FIXTURE.rubricId);
    assert.match(assessed.credibility_config_digest, /^[0-9a-f]{64}$/);
    assert.equal(assessed.credibility_score, 6, 'an old publication date never reduces the operator score');
    assert.equal(unassessed.credibility_score, 1);
    assert.equal(unassessed.credibility_source, 'UNASSESSED');
    assert.equal(unassessed.credibility_attestor, null);
    assert.equal(unassessed.credibility_evidence_reference, null);
    assert.equal(unassessed.credibility_rubric_id, null);
  } finally { cleanup(storage, dbPath); }
});

test('OD-1: config rejects out-of-range/duplicate/ambiguous credibility rules', () => {
  const base = { rubricId: 'R', attestor: 'A' };
  assert.throws(() => loadCredibilityConfig(writeJson({ ...base, rules: [{ host: 'a.example', credibilityScore: 11, evidenceReference: 'E', rubricAnchor: 'X' }] })), /1-10/);
  assert.throws(() => loadCredibilityConfig(writeJson({ ...base, rules: [{ host: 'a.example', credibilityScore: 1.5, evidenceReference: 'E', rubricAnchor: 'X' }] })), /1-10/);
  assert.throws(() => loadCredibilityConfig(writeJson({ ...base, rules: [{ host: 'a.example', credibilityScore: 4, evidenceReference: 'E', rubricAnchor: 'X' }, { host: 'a.example', credibilityScore: 5, evidenceReference: 'E2', rubricAnchor: 'X' }] })), /duplicate host/);
  assert.throws(() => loadCredibilityConfig(writeJson({ ...base, rules: [{ host: 'a.example', publisher: 'P', credibilityScore: 4, evidenceReference: 'E', rubricAnchor: 'X' }] })), /exactly one/);
  assert.throws(() => loadCredibilityConfig(writeJson({ ...base, rules: [{ host: 'a.example', credibilityScore: 4, evidenceReference: '', rubricAnchor: 'X' }] })), /evidenceReference/);
});

test('OD-2: one deterministic claim per usable headline, cue mapping, confidence NULL, no SUPPORTED', async () => {
  const { storage, dbPath } = await fresh('od2');
  try {
    const { runId } = createRun(storage, { topic: 'jobs' });
    persistFetchOutcome(storage, runId, { feedUrl: 'https://a.example/feed' }, successOutcome('https://a.example/feed', [
      { title: 'Government will cut taxes next year', link: 'https://a.example/1', guid: 'g1', description: 'taxes' },
      { title: 'Approximately 5 million jobs added', link: 'https://a.example/2', guid: 'g2', description: 'jobs' },
      { title: 'Editorial: we should act now', link: 'https://a.example/3', guid: 'g3', description: 'jobs' },
      { title: 'Analysts predict approximately 5 million jobs', link: 'https://a.example/4', guid: 'g4', description: 'jobs' },
      { title: 'Plain factual headline', link: 'https://a.example/5', guid: 'g5', description: 'jobs' },
    ]));
    const result = deriveCandidateClaims(storage, runId);
    assert.equal(result.created, 5);
    const claims = storage.all('SELECT * FROM p1_candidate_claims WHERE run_id = ? ORDER BY rowid', [runId]);
    assert.deepEqual(claims.map((c) => c.claim_type), ['PREDICTION', 'ESTIMATE', 'OPINION', 'FACTUAL', 'FACTUAL']);
    assert.ok(claims.every((c) => c.confidence === null));
    assert.ok(claims.every((c) => c.discovery_assessment === 'UNASSESSED'));
    assert.ok(claims.every((c) => c.importance === 5));
    assert.equal(storage.get('SELECT COUNT(*) AS n FROM p1_claim_headline_links WHERE claim_id IN (SELECT claim_id FROM p1_candidate_claims WHERE run_id = ?)', [runId]).n, 5);
    const replay = deriveCandidateClaims(storage, runId);
    assert.equal(replay.created, 0);
    assert.equal(replay.idempotentReplay, true);
    assert.equal(mapClaimType('Analysts predict approximately 5 million jobs'), 'FACTUAL', 'ambiguous cues stay FACTUAL');
  } finally { cleanup(storage, dbPath); }
});

test('OD-2: SAME_ITEM duplicates yield one claim; syndicated provenance yields REQUIRES_VERIFICATION', async () => {
  const { storage, dbPath } = await fresh('od2-rel');
  try {
    const { runId } = createRun(storage, { topic: 'solar policy' });
    persistFetchOutcome(storage, runId, { feedUrl: 'https://a.example/feed', publisher: 'A' }, successOutcome('https://a.example/feed', [
      { title: 'Solar policy expands', link: 'https://a.example/1', guid: 'g1', description: 'solar policy grid update' },
    ]));
    persistFetchOutcome(storage, runId, { feedUrl: 'https://b.example/feed', publisher: 'B' }, successOutcome('https://b.example/feed', [
      { title: 'Solar policy expands', link: 'https://b.example/1', guid: 'g1', description: 'solar policy grid update' },
      { title: 'Solar policy expands', link: 'https://c.example/1', guid: 'g9', description: 'solar policy grid analysis' },
    ]));
    const rows = storage.all('SELECT relationship FROM p1_discovery_items WHERE run_id = ? ORDER BY rowid', [runId]);
    assert.deepEqual(rows.map((r) => r.relationship), ['UNKNOWN', 'SAME_ITEM', 'SYNDICATED_OR_REPUBLISHED']);
    const result = deriveCandidateClaims(storage, runId);
    assert.equal(result.created, 2, 'SAME_ITEM duplicate is not a second claim');
    const claims = storage.all('SELECT * FROM p1_candidate_claims WHERE run_id = ? ORDER BY rowid', [runId]);
    assert.equal(claims[0].discovery_assessment, 'UNASSESSED');
    assert.equal(claims[1].discovery_assessment, 'REQUIRES_VERIFICATION');
    assert.ok(claims.every((c) => c.discovery_assessment !== 'SUPPORTED'));
  } finally { cleanup(storage, dbPath); }
});

test('C-2: same-source headlines count once; only a validated authoritative source is exempt', async () => {
  const { storage, dbPath } = await fresh('c2-sources');
  try {
    const classification = loadSourceClassificationConfig(writeJson(CLASSIFICATION_FIXTURE));
    // One RSS feed with two headlines => one source, R4 source_count FAIL.
    const runOne = createRun(storage, { topic: 'solar policy' }).runId;
    persistFetchOutcome(storage, runOne, { feedUrl: 'https://a.example/feed', publisher: 'A' },
      successOutcome('https://a.example/feed', [item('Solar policy one', 1), item('Solar policy two', 2)]));
    deriveCandidateClaims(storage, runOne);
    const single = evaluateR4(storage, runOne);
    assert.equal(single.result, 'FAIL');
    assert.equal(single.reason, 'insufficient_research:source_count');
    assert.equal(single.source_count, 1);
    assert.equal(single.item_count, 2);

    // One validated GOV source with credibility >= 7 is the single-source exemption.
    const runGov = createRun(storage, { topic: 'solar policy' }).runId;
    const cred = loadCredibilityConfig(writeJson({
      rubricId: 'SYNTHETIC-RUBRIC-FIXTURE',
      attestor: 'Synthetic Test Attestor (fixture)',
      rules: [{ host: 'gov.example', credibilityScore: 7, evidenceReference: 'SYNTHETIC-EVIDENCE-GOV', rubricAnchor: 'Anchor G' }],
    }));
    persistFetchOutcome(storage, runGov,
      { feedUrl: 'https://gov.example/feed', publisher: 'Gov', sourceTypeDeclared: 'GOV_REPORT' },
      successOutcome('https://gov.example/feed', [item('Solar policy published', 3)]),
      { classificationConfig: classification, credibilityConfig: cred });
    deriveCandidateClaims(storage, runGov);
    const gov = evaluateR4(storage, runGov);
    assert.equal(gov.result, 'PASS', JSON.stringify(gov));
    assert.equal(gov.source_count, 1);
    assert.equal(gov.max_credibility_score, 7);

    // The same exemption is unavailable to an unvalidated declared type.
    const runFallback = createRun(storage, { topic: 'solar policy' }).runId;
    persistFetchOutcome(storage, runFallback,
      { feedUrl: 'https://news.example/feed', sourceTypeDeclared: 'GOV_REPORT' },
      successOutcome('https://news.example/feed', [item('Solar policy news', 4)]),
      { classificationConfig: classification, credibilityConfig: cred });
    deriveCandidateClaims(storage, runFallback);
    assert.equal(evaluateR4(storage, runFallback).reason, 'insufficient_research:source_count');
  } finally { cleanup(storage, dbPath); }
});

test('OD-6: UA token, >=1s per-origin pacing, Crawl-delay honoring and >60s block', async () => {
  assert.equal(P1_USER_AGENT, 'AME-P1/1.0');
  let clock = 0;
  const sleeps = [];
  const pacer = createRequestPacer({
    now: () => clock,
    sleep: async (ms) => { sleeps.push(ms); clock += ms; },
  });
  await pacer.wait('https://a.example', 0);
  clock += 400;
  await pacer.wait('https://a.example', 0);
  clock += 2000;
  await pacer.wait('https://a.example', 0);
  await pacer.wait('https://a.example', 3000);
  await pacer.wait('https://b.example', 0);
  assert.deepEqual(sleeps, [600, 3000], '1s floor then Crawl-delay; other origins independent');

  const waits = [];
  const capturePacer = { wait: async (origin, delay) => { waits.push([origin, delay]); } };
  const ok = stubFetch({
    'https://h.example/robots.txt': { body: 'User-agent: *\nAllow: /\nCrawl-delay: 2\n' },
    'https://h.example/f': { body: RSS([{ title: 'T', link: 'https://h.example/1', guid: 'g' }]) },
  });
  let out = await fetchFeedDocument({ feedUrl: 'https://h.example/f' }, { fetchImpl: ok, robotsCache: new Map(), pacer: capturePacer });
  assert.equal(out.extraction_status, 'SUCCESS');
  assert.deepEqual(waits.at(-1), ['https://h.example', 2000], 'Crawl-delay passed to the pacer');

  const slow = stubFetch({
    'https://s.example/robots.txt': { body: 'User-agent: *\nCrawl-delay: 61\n' },
    'https://s.example/f': { body: RSS([{ title: 'T', link: 'https://s.example/1', guid: 'g' }]) },
  });
  out = await fetchFeedDocument({ feedUrl: 'https://s.example/f' }, { fetchImpl: slow, robotsCache: new Map(), pacer: capturePacer });
  assert.equal(out.extraction_status, 'ROBOTS_BLOCKED');
  assert.equal(out.detail, 'robots_crawl_delay_exceeds_limit');
  assert.equal(slow.calls.filter((u) => u.endsWith('/f')).length, 0, 'feed never requested');
});

test('OD-6: 20-feed run cap enforced in config loader and orchestrator', async () => {
  const feeds = Array.from({ length: 21 }, (_, i) => ({ id: `f${i}`, feedUrl: `https://h${i}.example/feed`, hosts: [`h${i}.example`] }));
  const cfgPath = writeJson({ feeds });
  assert.throws(() => loadP1FeedConfig(cfgPath), /at most 20/);
  const { storage, dbPath } = await fresh('od6-cap');
  try {
    await assert.rejects(
      () => runP1Discovery({ storage, topic: 'cap', feeds }),
      (err) => err instanceof RangeError && /at most 20/.test(err.message),
    );
    assert.equal(storage.get('SELECT COUNT(*) AS n FROM p1_research_runs').n, 0, 'cap is checked before any run row');
    assert.equal(P1_MAX_FEEDS_PER_RUN, 20);
  } finally { cleanup(storage, dbPath); }
});

test('OD-6: an HTTP-500 retry does not start after the 45s overall deadline', async () => {
  const start = Date.parse('2026-01-01T00:00:00Z');
  let calls = 0;
  const now = () => new Date(start + (calls++ === 0 ? 0 : 46000));
  const fetchImpl = stubFetch({
    'https://h.example/robots.txt': { body: ROBOTS_ALLOW },
    'https://h.example/f': { status: 500, body: 'err' },
  });
  const out = await fetchFeedDocument(
    { feedUrl: 'https://h.example/f' },
    { fetchImpl, robotsCache: new Map(), now, pacer: { wait: async () => {} } },
  );
  assert.equal(out.extraction_status, 'FEED_SERVER_ERROR');
  assert.equal(fetchImpl.calls.filter((u) => u.endsWith('/f')).length, 1, 'no retry attempt after the deadline');
});

test('OD-12/OD-1: valid classification survives unrelated failed fetches; identity facts are append-only', async () => {
  const { storage, dbPath } = await fresh('survive');
  try {
    const cfg = loadSourceClassificationConfig(writeJson(CLASSIFICATION_FIXTURE));
    const { runId } = createRun(storage, { topic: 'policy' });
    persistFetchOutcome(storage, runId,
      { feedUrl: 'https://gov.example/feed', sourceTypeDeclared: 'GOV_REPORT' },
      successOutcome('https://gov.example/feed', [item('Valid item', 1)]),
      { classificationConfig: cfg });
    persistFetchOutcome(storage, runId,
      { feedUrl: 'https://gov.example/other' },
      {
        extraction_status: 'NETWORK_ERROR', http_status: null, bytes_received: null, final_feed_url: null,
        redirect_count: 0, feed_format: null, items: [], detail: 'boom',
      },
      { classificationConfig: cfg });
    assert.equal(storage.get('SELECT COUNT(*) AS n FROM p1_source_identities WHERE run_id = ?', [runId]).n, 1,
      'failed fetch recorded no identity and did not erase the valid one');
    const identity = storage.get('SELECT * FROM p1_source_identities WHERE run_id = ?', [runId]);
    assert.equal(identity.identity_status, 'RESOLVED');
    assert.equal(identity.validated_type, 'GOV_REPORT');
    assert.equal(storage.get('SELECT classification_validation_status FROM p1_discovery_items WHERE run_id = ?', [runId]).classification_validation_status, 'VALIDATED');
    assert.throws(() => storage.run('UPDATE p1_source_identities SET host = ? WHERE identity_id = ?', ['evil.example', identity.identity_id]), /append-only/);
    assert.throws(() => storage.run('DELETE FROM p1_source_identities WHERE identity_id = ?', [identity.identity_id]), /cannot be deleted/);
    storage.run(`UPDATE p1_research_runs SET status = 'BLOCKED', final_discovery_status = 'BLOCKED', approval_status = 'INSUFFICIENT_EVIDENCE', failure_reason = 'test', completed_at = '2026-01-01T00:00:00Z' WHERE run_id = ?`, [runId]);
    assert.throws(() => storage.run(
      `INSERT INTO p1_source_identities (identity_id, run_id, host, declared_type, validated_type, validation_status, identity_status, created_at)
       VALUES ('late', ?, 'gov.example', 'RSS_FEED', 'RSS_FEED', 'VALIDATED', 'RESOLVED', '2026-01-01T00:00:00Z')`, [runId],
    ), /non-RUNNING/);
  } finally { cleanup(storage, dbPath); }
});

test('Q-3/Q-6: recovery marks RUNNING FAILED with audit; finalizes DISCOVERY_COMPLETE; never touches terminal runs', async () => {
  const { storage, dbPath } = await fresh('recovery');
  const briefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-p1d-recovery-'));
  try {
    const stuck = createRun(storage, { topic: 'crashed run' }).runId;
    // Genuinely completable facts (GJ-01: finalizeComplete recomputes gates):
    // two validated identities, attested credibility, derived claims.
    const finalizable = createRun(storage, { topic: 'solar policy' }).runId;
    const credComplete = loadCredibilityConfig(writeJson(CREDIBILITY_COMPLETE_FIXTURE));
    persistFetchOutcome(storage, finalizable, { feedUrl: 'https://a.example/feed' },
      successOutcome('https://a.example/feed', [item('Solar policy finalizable', 1)]),
      { credibilityConfig: credComplete });
    persistFetchOutcome(storage, finalizable, { feedUrl: 'https://b.example/feed' },
      successOutcome('https://b.example/feed', [item('Solar policy markets finalizable', 2)]),
      { credibilityConfig: credComplete });
    deriveCandidateClaims(storage, finalizable);
    storage.run(`UPDATE p1_research_runs SET status = 'DISCOVERY_COMPLETE', final_discovery_status = 'DISCOVERY_ONLY',
      approval_status = 'DISCOVERY_ONLY', gate_results_json = ? WHERE run_id = ?`,
      [JSON.stringify({ R1: { result: 'PASS' }, R2: { result: 'PASS' }, R3: { result: 'PASS' }, R4: { result: 'PASS' } }), finalizable]);
    const out = reconcileIncompleteRuns(storage, { briefDir });
    assert.deepEqual(out.completed, [finalizable]);
    assert.deepEqual(out.failed, [stuck]);
    const crashed = storage.get('SELECT * FROM p1_research_runs WHERE run_id = ?', [stuck]);
    assert.equal(crashed.status, 'FAILED');
    assert.match(crashed.failure_reason, /reconciliation_failed_or_incomplete_running/);
    assert.ok(storage.get('SELECT audit_id FROM p1_audit_records WHERE run_id = ?', [stuck]));
    assert.equal(storage.get('SELECT status FROM p1_research_runs WHERE run_id = ?', [finalizable]).status, 'COMPLETE');
    assert.ok(fs.existsSync(path.join(briefDir, `p1-discovery-brief-${finalizable}.json`)));
    const again = reconcileIncompleteRuns(storage, { briefDir });
    assert.deepEqual(again, { completed: [], failed: [] }, 'terminal runs are never touched');
  } finally { cleanup(storage, dbPath); fs.rmSync(briefDir, { recursive: true, force: true }); }
});

test('COMPLETE path: two validated sources + attested synthetic credibility -> R1-R4 PASS, DISCOVERY_ONLY brief', async () => {
  const { storage, dbPath } = await fresh('complete');
  const briefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-p1d-briefs-'));
  try {
    const credibility = loadCredibilityConfig(writeJson(CREDIBILITY_COMPLETE_FIXTURE));
    const fetchImpl = stubFetch({
      'https://a.example/robots.txt': { body: ROBOTS_ALLOW },
      'https://a.example/feed': {
        body: RSS([{ title: 'Solar policy expands', link: 'https://a.example/1', guid: 'g1', description: 'solar policy subsidy' }]),
      },
      'https://b.example/robots.txt': { body: ROBOTS_ALLOW },
      'https://b.example/feed': {
        body: RSS([{ title: 'Solar policy markets react', link: 'https://b.example/2', guid: 'g2', description: 'solar policy markets', pubDate: 'Tue, 02 Dec 2025 00:00:00 GMT' }]),
      },
    });
    const res = await runP1Discovery({
      storage, topic: 'solar policy', briefDir, fetchImpl, credibilityConfig: credibility,
      feeds: [
        { id: 'a', feedUrl: 'https://a.example/feed', hosts: ['a.example'], publisher: 'PubA' },
        { id: 'b', feedUrl: 'https://b.example/feed', hosts: ['b.example'], publisher: 'PubB' },
      ],
    });
    assert.equal(res.status, 'COMPLETE', JSON.stringify(res.gates));
    assert.deepEqual(['R1', 'R2', 'R3', 'R4'].map((g) => res.gates[g].result), ['PASS', 'PASS', 'PASS', 'PASS']);
    assert.equal(res.gates.R4.source_count, 2, 'two distinct sources (C-2)');
    assert.equal(res.gates.R4.max_credibility_score, 6);
    assert.ok(res.briefPath);
    const brief = JSON.parse(fs.readFileSync(res.briefPath, 'utf8'));
    assert.equal(brief.approval_status, 'DISCOVERY_ONLY');
    assert.equal(brief.final_discovery_status, 'DISCOVERY_ONLY');
    assert.equal(brief.production_eligibility, false);
    assert.equal(assertNotProductionEligible(brief), false, 'a genuine brief is never production eligible');
    assert.equal(brief.candidate_sources.length, 2);
    assert.ok(brief.candidate_sources.every((s) => s.credibility_source === 'OPERATOR_DECLARED' && s.credibility_score >= 5));
    assert.equal(brief.candidate_claims.length, 2);
    assert.ok(brief.candidate_claims.every((c) => c.confidence === null
      && ['UNASSESSED', 'REQUIRES_VERIFICATION'].includes(c.discovery_assessment)
      && c.discovery_assessment !== 'SUPPORTED'));
    assert.ok(brief.evidence_limitations.some((l) => /operator-declared/i.test(l)));
    assert.equal(storage.get('SELECT status FROM p1_research_runs WHERE run_id = ?', [res.runId]).status, 'COMPLETE');
    assert.equal(storage.get('SELECT COUNT(*) AS n FROM p1_audit_records WHERE run_id = ?', [res.runId]).n, 1);
  } finally { cleanup(storage, dbPath); fs.rmSync(briefDir, { recursive: true, force: true }); }
});

// --- Gate J probe regressions (independent audit attempt, 2026-12-08) ---

test('OD-6 robots: wildcard Disallow blocks; bare-prefix UA group does not hijack the * group', async () => {
  const feedBody = RSS([{ title: 'Solar policy', link: 'https://h.example/1', guid: 'g1' }]);
  // Wildcard Disallow /*.pdf must block /report.pdf (REP semantics).
  {
    const fetchImpl = stubFetch({
      'https://h.example/robots.txt': { body: 'User-agent: *\nDisallow: /*.pdf\n' },
      'https://h.example/report.pdf': { body: feedBody },
    });
    const out = await fetchFeedDocument({ feedUrl: 'https://h.example/report.pdf' }, { fetchImpl, robotsCache: new Map(), pacer: { wait: async () => {} } });
    assert.equal(out.extraction_status, 'ROBOTS_BLOCKED');
    assert.ok(!fetchImpl.calls.includes('https://h.example/report.pdf'), 'disallowed feed is never requested');
  }
  // A group for token 'a' (bare prefix of ame-p1/1.0) must not hijack; the
  // '*' group Disallow: / governs.
  {
    const fetchImpl = stubFetch({
      'https://h.example/robots.txt': { body: 'User-agent: a\nAllow: /\n\nUser-agent: *\nDisallow: /\n' },
      'https://h.example/feed': { body: feedBody },
    });
    const out = await fetchFeedDocument({ feedUrl: 'https://h.example/feed' }, { fetchImpl, robotsCache: new Map(), pacer: { wait: async () => {} } });
    assert.equal(out.extraction_status, 'ROBOTS_BLOCKED');
  }
  // Positive control: an exact AME-P1 group does govern.
  {
    const fetchImpl = stubFetch({
      'https://h.example/robots.txt': { body: 'User-agent: AME-P1\nDisallow: /feed\n\nUser-agent: *\nAllow: /\n' },
      'https://h.example/feed': { body: feedBody },
    });
    const out = await fetchFeedDocument({ feedUrl: 'https://h.example/feed' }, { fetchImpl, robotsCache: new Map(), pacer: { wait: async () => {} } });
    assert.equal(out.extraction_status, 'ROBOTS_BLOCKED');
  }
});

test('OD-6C hosts allowlist: feed host and redirect hosts must be configured hosts', async () => {
  const feedBody = RSS([{ title: 'Solar policy', link: 'https://allowed.example/1', guid: 'g1' }]);
  // Cross-host redirect outside hosts is not followed.
  {
    const fetchImpl = stubFetch({
      'https://allowed.example/robots.txt': { body: ROBOTS_ALLOW },
      'https://allowed.example/feed': { status: 302, body: '', headers: { location: 'https://evil.example/feed2' } },
      'https://evil.example/robots.txt': { body: ROBOTS_ALLOW },
      'https://evil.example/feed2': { body: feedBody },
    });
    const out = await fetchFeedDocument(
      { feedUrl: 'https://allowed.example/feed', hosts: ['allowed.example'] },
      { fetchImpl, robotsCache: new Map(), pacer: { wait: async () => {} } },
    );
    assert.equal(out.extraction_status, 'INVALID_PROTOCOL');
    assert.match(out.detail ?? '', /redirect_host_not_authorized/);
    assert.ok(!fetchImpl.calls.some((u) => u.includes('evil.example')), 'unauthorized redirect host is never requested');
  }
  // Redirect to a configured second host still succeeds.
  {
    const fetchImpl = stubFetch({
      'https://allowed.example/robots.txt': { body: ROBOTS_ALLOW },
      'https://allowed.example/feed': { status: 302, body: '', headers: { location: 'https://cdn.example/feed' } },
      'https://cdn.example/robots.txt': { body: ROBOTS_ALLOW },
      'https://cdn.example/feed': { body: feedBody },
    });
    const out = await fetchFeedDocument(
      { feedUrl: 'https://allowed.example/feed', hosts: ['allowed.example', 'cdn.example'] },
      { fetchImpl, robotsCache: new Map(), pacer: { wait: async () => {} } },
    );
    assert.equal(out.extraction_status, 'SUCCESS');
    assert.equal(out.final_feed_url, 'https://cdn.example/feed');
  }
  // Orchestrator: a feedUrl whose host is not in its configured hosts stores
  // no items and makes no request.
  const { storage, dbPath } = await fresh('hosts-orchestrator');
  const briefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-p1d-hosts-'));
  try {
    const fetchImpl = stubFetch({
      'https://allowed.example/robots.txt': { body: ROBOTS_ALLOW },
      'https://allowed.example/feed': { body: feedBody },
    });
    const res = await runP1Discovery({
      storage, topic: 'solar policy', briefDir, fetchImpl,
      feeds: [{ id: 'a', feedUrl: 'https://allowed.example/feed', hosts: ['different.example'], publisher: 'P' }],
    });
    assert.equal(storage.get('SELECT COUNT(*) AS n FROM p1_discovery_items WHERE run_id = ?', [res.runId]).n, 0);
    const fetchRow = storage.get('SELECT extraction_status FROM p1_feed_fetches WHERE run_id = ?', [res.runId]);
    assert.equal(fetchRow.extraction_status, 'INVALID_PROTOCOL');
    assert.deepEqual(fetchImpl.calls, [], 'no request is made for a non-allowlisted feed host');
  } finally { cleanup(storage, dbPath); fs.rmSync(briefDir, { recursive: true, force: true }); }
});

test('schema invariants: UNASSESSED score pinned to 1, one headline evidence per item, COMPLETE only from DISCOVERY_COMPLETE', async () => {
  const { storage, dbPath } = await fresh('schema-invariants');
  try {
    const { runId, feedFetchId } = (() => {
      const r = createRun(storage, { topic: 'solar policy' });
      const p = persistFetchOutcome(storage, r.runId, { feedUrl: 'https://a.example/feed' },
        successOutcome('https://a.example/feed', [item('Solar one', 1)]));
      return { runId: r.runId, feedFetchId: p.feedFetchId };
    })();
    assert.throws(() => storage.run(
      `INSERT INTO p1_discovery_items (item_id, run_id, feed_fetch_id, item_key, title, link_url, canonical_url, credibility_score, credibility_source, retrieved_at)
       VALUES ('fake-cred', ?, ?, 'k', 't', 'https://a.example/2', 'https://a.example/2', 9, 'UNASSESSED', '2026-01-01T00:00:00Z')`,
      [runId, feedFetchId],
    ), /CHECK constraint/);
    const itemId = storage.get('SELECT item_id FROM p1_discovery_items WHERE run_id = ?', [runId]).item_id;
    assert.throws(() => storage.run(
      `INSERT INTO p1_headline_evidence (headline_id, run_id, item_id, evidence_type, headline_text, created_at)
       VALUES ('second-evidence', ?, ?, 'headline_summary', 'Solar one', '2026-01-01T00:00:00Z')`,
      [runId, itemId],
    ), /UNIQUE constraint/);
    const derived = deriveCandidateClaims(storage, runId);
    assert.equal(derived.created, 1, 'exactly one claim per item (no duplicate-evidence claims)');
    assert.throws(() => storage.run(
      `UPDATE p1_research_runs SET status = 'COMPLETE', final_discovery_status = 'DISCOVERY_ONLY', approval_status = 'DISCOVERY_ONLY', completed_at = '2026-01-01T00:00:00Z' WHERE run_id = ?`,
      [runId],
    ), /COMPLETE only from DISCOVERY_COMPLETE/);
  } finally { cleanup(storage, dbPath); }
});

test('finalization failure: a run reconciled to FAILED carries a truthful FAILED audit (GJ-02)', async () => {
  const { storage, dbPath } = await fresh('finalize-failure-audit');
  const notADir = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'ame-p1d-notdir-')), 'not-a-dir');
  fs.writeFileSync(notADir, 'x');
  try {
    // Genuinely PASSing facts (two identities, attested credibility, claims)
    // so finalization reaches Phase B, which then fails on the bad briefDir.
    const { runId } = createRun(storage, { topic: 'solar policy' });
    const credComplete = loadCredibilityConfig(writeJson(CREDIBILITY_COMPLETE_FIXTURE));
    persistFetchOutcome(storage, runId, { feedUrl: 'https://a.example/feed' },
      successOutcome('https://a.example/feed', [item('Solar policy one', 1)]),
      { credibilityConfig: credComplete });
    persistFetchOutcome(storage, runId, { feedUrl: 'https://b.example/feed' },
      successOutcome('https://b.example/feed', [item('Solar policy two', 2)]),
      { credibilityConfig: credComplete });
    deriveCandidateClaims(storage, runId);
    storage.run(`UPDATE p1_research_runs SET status = 'DISCOVERY_COMPLETE', final_discovery_status = 'DISCOVERY_ONLY', approval_status = 'DISCOVERY_ONLY', gate_results_json = ? WHERE run_id = ?`,
      [JSON.stringify({ R1: { result: 'PASS' }, R2: { result: 'PASS' }, R3: { result: 'PASS' }, R4: { result: 'PASS' } }), runId]);
    assert.throws(() => finalizeComplete(storage, runId, { briefDir: notADir }), undefined, 'Phase B (brief write) fails');
    const outcome = reconcileIncompleteRuns(storage, { briefDir: notADir });
    assert.ok(outcome.failed.includes(runId));
    assert.equal(storage.get('SELECT status FROM p1_research_runs WHERE run_id = ?', [runId]).status, 'FAILED');
    // GJ-02: the Phase-A audit records DISCOVERY_COMPLETE (insert-time truth)
    // and reconciliation appends a truthful FAILED audit as the latest row;
    // no audit claims COMPLETE for a FAILED run.
    const audits = storage.all('SELECT audit_json FROM p1_audit_records WHERE run_id = ? ORDER BY rowid ASC', [runId])
      .map((r) => JSON.parse(r.audit_json));
    assert.equal(audits.length, 2, 'Phase-A audit plus appended FAILED reconciliation audit');
    assert.ok(audits.every((a) => a.status !== 'COMPLETE'), 'no audit claims COMPLETE for a FAILED run');
    assert.equal(audits[0].status, 'DISCOVERY_COMPLETE', 'Phase-A audit records the status at insert time');
    assert.equal(audits[audits.length - 1].status, 'FAILED', 'latest audit truthfully records the FAILED closure');
    assert.equal(audits[audits.length - 1].mode, 'blocked');
  } finally { cleanup(storage, dbPath); fs.rmSync(path.dirname(notADir), { recursive: true, force: true }); }
});

// --- C-2/A-1 source-identity regressions (final correction order §2) ---
// Approved unit: distinct validated SOURCE IDENTITY (per-item source_host
// snapshot, RESOLVED + VALIDATED) — not URL, feed, fetch, or headline count.

test('C-2/A-1 A+B+C: identity is the host snapshot — two feeds one host = 1, two hosts = 2, many headlines = 1', async () => {
  const { storage, dbPath } = await fresh('a1-identities');
  try {
    // A: two feeds, same validated source identity (same host).
    const credA = loadCredibilityConfig(writeJson({
      rubricId: 'SYNTHETIC-RUBRIC-FIXTURE', attestor: 'Synthetic Test Attestor (fixture)',
      rules: [{ host: 'publisher.com', credibilityScore: 6, evidenceReference: 'SYNTHETIC-EVIDENCE-P', rubricAnchor: 'Anchor P' }],
    }));
    const runA = createRun(storage, { topic: 'solar policy' }).runId;
    persistFetchOutcome(storage, runA, { feedUrl: 'https://publisher.com/news.xml', publisher: 'Publisher' },
      successOutcome('https://publisher.com/news.xml', [{ title: 'Solar policy expands', link: 'https://publisher.com/1', guid: 'pa1', description: 'solar policy' }]),
      { credibilityConfig: credA });
    persistFetchOutcome(storage, runA, { feedUrl: 'https://publisher.com/business.xml', publisher: 'Publisher' },
      successOutcome('https://publisher.com/business.xml', [{ title: 'Solar policy markets', link: 'https://publisher.com/2', guid: 'pa2', description: 'solar policy' }]),
      { credibilityConfig: credA });
    deriveCandidateClaims(storage, runA);
    const ra = evaluateR4(storage, runA);
    assert.equal(ra.distinct_source_identities, 1, 'A: two feeds on one host are one source identity');
    assert.equal(ra.source_count, 1);
    assert.equal(ra.result, 'FAIL');
    assert.equal(ra.reason, 'insufficient_research:source_count', 'A: ordinary topic needs >= 2 distinct identities');

    // B: two feeds, two independently validated identities (distinct hosts).
    const credB = loadCredibilityConfig(writeJson(CREDIBILITY_COMPLETE_FIXTURE));
    const runB = createRun(storage, { topic: 'solar policy' }).runId;
    persistFetchOutcome(storage, runB, { feedUrl: 'https://a.example/feed', publisher: 'A' },
      successOutcome('https://a.example/feed', [item('Solar policy expands', 1)]), { credibilityConfig: credB });
    persistFetchOutcome(storage, runB, { feedUrl: 'https://b.example/feed', publisher: 'B' },
      successOutcome('https://b.example/feed', [item('Solar policy markets', 2)]), { credibilityConfig: credB });
    deriveCandidateClaims(storage, runB);
    const rb = evaluateR4(storage, runB);
    assert.equal(rb.distinct_source_identities, 2, 'B: two validated hosts are two source identities');
    assert.equal(rb.result, 'PASS', JSON.stringify(rb));

    // C: multiple headlines from one feed are one identity, not one per headline.
    const runC = createRun(storage, { topic: 'solar policy' }).runId;
    persistFetchOutcome(storage, runC, { feedUrl: 'https://a.example/feed', publisher: 'A' },
      successOutcome('https://a.example/feed', [item('Solar policy one', 1), item('Solar policy two', 2), item('Solar policy three', 3)]));
    deriveCandidateClaims(storage, runC);
    const rc = evaluateR4(storage, runC);
    assert.equal(rc.item_count, 3);
    assert.equal(rc.distinct_source_identities, 1, 'C: headlines do not multiply identity');
    assert.equal(rc.reason, 'insufficient_research:source_count');
  } finally { cleanup(storage, dbPath); }
});

test('C-2/A-1 D+F: conflicting/unresolved identities and failed attempts add no valid identity', async () => {
  const { storage, dbPath } = await fresh('a1-conflicts');
  try {
    const classification = loadSourceClassificationConfig(writeJson(CLASSIFICATION_FIXTURE));
    const unFixture = loadSourceClassificationConfig(writeJson({
      configId: 'SYNTHETIC-UN-FIXTURE', attestor: 'Synthetic Test Attestor (fixture)',
      rules: [{ ruleId: 'UN-RULE-1', sourceType: 'UN_AGENCY', hosts: ['conflict.example'] }],
    }));
    // D: same host, conflicting declarations -> sticky UNRESOLVED, never an
    // additional independent source.
    const runD = createRun(storage, { topic: 'solar policy' }).runId;
    persistFetchOutcome(storage, runD, { feedUrl: 'https://conflict.example/feed', publisher: 'C', sourceTypeDeclared: 'GOV_REPORT' },
      successOutcome('https://conflict.example/feed', [item('Solar policy claimed', 1)]),
      { classificationConfig: unFixture });
    persistFetchOutcome(storage, runD, { feedUrl: 'https://conflict.example/other', publisher: 'C' },
      successOutcome('https://conflict.example/other', [item('Solar policy other', 2)]),
      { classificationConfig: unFixture });
    persistFetchOutcome(storage, runD, { feedUrl: 'https://a.example/feed', publisher: 'A' },
      successOutcome('https://a.example/feed', [item('Solar policy good', 3)]),
      { classificationConfig: unFixture });
    deriveCandidateClaims(storage, runD);
    const conflictRows = storage.all('SELECT source_identity_status FROM p1_discovery_items WHERE run_id = ? AND source_host = ?', [runD, 'conflict.example']);
    assert.ok(conflictRows.length === 2 && conflictRows.every((r) => r.source_identity_status === 'UNRESOLVED'));
    const rd = evaluateR4(storage, runD);
    assert.equal(rd.distinct_source_identities, 1, 'D: unresolved host contributes no identity; only a.example counts');
    assert.equal(rd.reason, 'insufficient_research:source_count');

    // F: a failed fetch and an unvalidated declaration create no additional
    // valid identity beyond the one validated source.
    const credF = loadCredibilityConfig(writeJson({
      rubricId: 'SYNTHETIC-RUBRIC-FIXTURE', attestor: 'Synthetic Test Attestor (fixture)',
      rules: [
        { host: 'a.example', credibilityScore: 6, evidenceReference: 'SYNTHETIC-EVIDENCE-1', rubricAnchor: 'Anchor A' },
        { host: 'news.example', credibilityScore: 9, evidenceReference: 'SYNTHETIC-EVIDENCE-N', rubricAnchor: 'Anchor N' },
      ],
    }));
    const runF = createRun(storage, { topic: 'solar policy' }).runId;
    persistFetchOutcome(storage, runF, { feedUrl: 'https://a.example/feed', publisher: 'A' },
      successOutcome('https://a.example/feed', [item('Solar policy good', 1)]),
      { classificationConfig: classification, credibilityConfig: credF });
    persistFetchOutcome(storage, runF, { feedUrl: 'https://failed.example/feed', publisher: 'F' },
      {
        extraction_status: 'NETWORK_ERROR', http_status: null, bytes_received: null,
        final_feed_url: 'https://failed.example/feed', redirect_count: 0, feed_format: null, items: [], detail: 'boom',
      },
      { classificationConfig: classification, credibilityConfig: credF });
    persistFetchOutcome(storage, runF, { feedUrl: 'https://news.example/feed', publisher: 'N', sourceTypeDeclared: 'GOV_REPORT' },
      successOutcome('https://news.example/feed', [item('Solar policy unvalidated', 2)]),
      { classificationConfig: classification, credibilityConfig: credF });
    deriveCandidateClaims(storage, runF);
    const rf = evaluateR4(storage, runF);
    assert.equal(rf.distinct_source_identities, 1, 'F: failed fetch + unvalidated declaration add no valid identity');
    assert.equal(rf.reason, 'insufficient_research:source_count');
  } finally { cleanup(storage, dbPath); }
});

test('C-2/A-1 E: historical identity snapshots are immune to later registry/config changes', async () => {
  const { storage, dbPath } = await fresh('a1-history');
  try {
    const cred = loadCredibilityConfig(writeJson({
      rubricId: 'SYNTHETIC-RUBRIC-FIXTURE', attestor: 'Synthetic Test Attestor (fixture)',
      rules: [{ host: 'gov.example', credibilityScore: 7, evidenceReference: 'SYNTHETIC-EVIDENCE-GOV', rubricAnchor: 'Anchor G' }],
    }));
    const cfgGov = loadSourceClassificationConfig(writeJson(CLASSIFICATION_FIXTURE));
    const { runId } = createRun(storage, { topic: 'solar policy' });
    persistFetchOutcome(storage, runId,
      { feedUrl: 'https://gov.example/feed', publisher: 'Gov', sourceTypeDeclared: 'GOV_REPORT' },
      successOutcome('https://gov.example/feed', [item('Solar policy published', 1)]),
      { classificationConfig: cfgGov, credibilityConfig: cred });
    deriveCandidateClaims(storage, runId);
    const before = evaluateR4(storage, runId);
    assert.equal(before.result, 'PASS', JSON.stringify(before));

    // Later registry change: same host now mapped to UN_AGENCY, then removed
    // entirely. Neither may rewrite the completed run's snapshot inputs.
    loadSourceClassificationConfig(writeJson({
      configId: 'SYNTHETIC-CLASSIFICATION-V2', attestor: 'Synthetic Test Attestor (fixture)',
      rules: [{ ruleId: 'UN-RULE-9', sourceType: 'UN_AGENCY', hosts: ['gov.example'] }],
    }));
    loadSourceClassificationConfig(writeJson({ rules: [] }));
    const after = evaluateR4(storage, runId);
    assert.deepEqual(after, before, 'E: R4 inputs are the immutable snapshots, not the current registry');
    const row = storage.get('SELECT source_type_validated, classification_validation_status, source_identity_status FROM p1_discovery_items WHERE run_id = ?', [runId]);
    assert.deepEqual(
      [row.source_type_validated, row.classification_validation_status, row.source_identity_status],
      ['GOV_REPORT', 'VALIDATED', 'RESOLVED'],
    );
  } finally { cleanup(storage, dbPath); }
});

test('C-2/A-1 G: single-source exemption only for validated GOV/UN with credibility >= 7', async () => {
  const { storage, dbPath } = await fresh('a1-exemption');
  try {
    const classification = loadSourceClassificationConfig(writeJson(CLASSIFICATION_FIXTURE));
    const credFor = (score) => loadCredibilityConfig(writeJson({
      rubricId: 'SYNTHETIC-RUBRIC-FIXTURE', attestor: 'Synthetic Test Attestor (fixture)',
      rules: [{ host: 'gov.example', credibilityScore: score, evidenceReference: 'SYNTHETIC-EVIDENCE-GOV', rubricAnchor: 'Anchor G' }],
    }));
    // Qualifying: validated GOV_REPORT, credibility 7 -> exemption applies.
    const runQual = createRun(storage, { topic: 'solar policy' }).runId;
    persistFetchOutcome(storage, runQual,
      { feedUrl: 'https://gov.example/feed', publisher: 'Gov', sourceTypeDeclared: 'GOV_REPORT' },
      successOutcome('https://gov.example/feed', [item('Solar policy published', 1)]),
      { classificationConfig: classification, credibilityConfig: credFor(7) });
    deriveCandidateClaims(storage, runQual);
    const rq = evaluateR4(storage, runQual);
    assert.equal(rq.distinct_source_identities, 1);
    assert.equal(rq.result, 'PASS', JSON.stringify(rq));

    // Non-qualifying: validated GOV_REPORT but credibility 6 -> no exemption.
    const runLow = createRun(storage, { topic: 'solar policy' }).runId;
    persistFetchOutcome(storage, runLow,
      { feedUrl: 'https://gov.example/feed', publisher: 'Gov', sourceTypeDeclared: 'GOV_REPORT' },
      successOutcome('https://gov.example/feed', [item('Solar policy published', 1)]),
      { classificationConfig: classification, credibilityConfig: credFor(6) });
    deriveCandidateClaims(storage, runLow);
    assert.equal(evaluateR4(storage, runLow).reason, 'insufficient_research:source_count');

    // Non-qualifying: validated RSS (not GOV/UN), credibility 9 -> no exemption.
    const credRss = loadCredibilityConfig(writeJson({
      rubricId: 'SYNTHETIC-RUBRIC-FIXTURE', attestor: 'Synthetic Test Attestor (fixture)',
      rules: [{ host: 'a.example', credibilityScore: 9, evidenceReference: 'SYNTHETIC-EVIDENCE-R', rubricAnchor: 'Anchor R' }],
    }));
    const runRss = createRun(storage, { topic: 'solar policy' }).runId;
    persistFetchOutcome(storage, runRss,
      { feedUrl: 'https://a.example/feed', publisher: 'A' },
      successOutcome('https://a.example/feed', [item('Solar policy rss', 1)]),
      { classificationConfig: classification, credibilityConfig: credRss });
    deriveCandidateClaims(storage, runRss);
    const rr = evaluateR4(storage, runRss);
    assert.equal(rr.distinct_source_identities, 1);
    assert.equal(rr.reason, 'insufficient_research:source_count');
  } finally { cleanup(storage, dbPath); }
});

// --- Gate J (second audit) regressions GJ-01/08/10/11/12/13 ---

test('GJ-01: DISCOVERY_COMPLETE requires evaluated PASS results; finalizeComplete recomputes gates', async () => {
  const { storage, dbPath } = await fresh('gj01');
  const briefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-p1d-gj01-'));
  try {
    const { runId } = createRun(storage, { topic: 'solar policy' });
    persistFetchOutcome(storage, runId, { feedUrl: 'https://a.example/feed' },
      successOutcome('https://a.example/feed', [item('Solar policy one', 1)]));
    // Step 1 of the two-step bypass (no gate results recorded) is rejected.
    assert.throws(() => storage.run(
      `UPDATE p1_research_runs SET status = 'DISCOVERY_COMPLETE', final_discovery_status = 'DISCOVERY_ONLY', approval_status = 'DISCOVERY_ONLY' WHERE run_id = ?`, [runId],
    ), /evaluated PASS gate results/);
    // Even with asserted PASS JSON, finalizeComplete recomputes from facts
    // (this run has no claims and one identity -> R3/R4 fail) and refuses.
    storage.run(`UPDATE p1_research_runs SET status = 'DISCOVERY_COMPLETE', final_discovery_status = 'DISCOVERY_ONLY',
      approval_status = 'DISCOVERY_ONLY', gate_results_json = ? WHERE run_id = ?`,
      [JSON.stringify({ R1: { result: 'PASS' }, R2: { result: 'PASS' }, R3: { result: 'PASS' }, R4: { result: 'PASS' } }), runId]);
    assert.throws(() => finalizeComplete(storage, runId, { briefDir }), /recomputation/);
    assert.equal(storage.get('SELECT status FROM p1_research_runs WHERE run_id = ?', [runId]).status, 'DISCOVERY_COMPLETE');
    assert.equal(fs.existsSync(path.join(briefDir, `p1-discovery-brief-${runId}.json`)), false, 'no brief minted for a non-PASS run');
    // Naive direct COMPLETE from DISCOVERY_COMPLETE without recorded PASS
    // results is likewise rejected at the schema level.
    storage.run('UPDATE p1_research_runs SET gate_results_json = NULL WHERE run_id = ?', [runId]);
    assert.throws(() => storage.run(
      `UPDATE p1_research_runs SET status = 'COMPLETE', completed_at = '2026-01-01T00:00:00Z' WHERE run_id = ?`, [runId],
    ), /evaluated PASS gate results/);
  } finally { cleanup(storage, dbPath); fs.rmSync(briefDir, { recursive: true, force: true }); }
});

test('GJ-08: orchestrator fails closed when a feed omits the hosts allowlist', async () => {
  const { storage, dbPath } = await fresh('gj08');
  const briefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-p1d-gj08-'));
  try {
    const fetchImpl = stubFetch({
      'https://allowed.example/robots.txt': { body: ROBOTS_ALLOW },
      'https://allowed.example/feed': { body: RSS([{ title: 'Solar policy', link: 'https://allowed.example/1', guid: 'g1' }]) },
    });
    await assert.rejects(
      () => runP1Discovery({
        storage, topic: 'solar policy', briefDir, fetchImpl,
        feeds: [{ id: 'a', feedUrl: 'https://allowed.example/feed', publisher: 'P' }],
      }),
      /hosts.*mandatory/,
    );
    assert.equal(storage.get('SELECT COUNT(*) AS n FROM p1_research_runs', [])?.n ?? 0, 0, 'no run row created');
    assert.deepEqual(fetchImpl.calls, [], 'no request made');
  } finally { cleanup(storage, dbPath); fs.rmSync(briefDir, { recursive: true, force: true }); }
});

test('GJ-10: www and apex spellings of one publisher are a single source identity', async () => {
  const { storage, dbPath } = await fresh('gj10');
  try {
    const cred = loadCredibilityConfig(writeJson({
      rubricId: 'SYNTHETIC-RUBRIC-FIXTURE', attestor: 'Synthetic Test Attestor (fixture)',
      rules: [{ host: 'wire.example', credibilityScore: 6, evidenceReference: 'SYNTHETIC-EVIDENCE-W', rubricAnchor: 'Anchor W' }],
    }));
    const { runId } = createRun(storage, { topic: 'solar policy' });
    persistFetchOutcome(storage, runId, { feedUrl: 'https://www.wire.example/feed', publisher: 'Wire' },
      successOutcome('https://www.wire.example/feed', [{ title: 'Solar policy expands', link: 'https://www.wire.example/1', guid: 'w1', description: 'solar policy' }]),
      { credibilityConfig: cred });
    persistFetchOutcome(storage, runId, { feedUrl: 'https://wire.example/feed', publisher: 'Wire' },
      successOutcome('https://wire.example/feed', [{ title: 'Solar policy markets', link: 'https://wire.example/1', guid: 'w2', description: 'solar policy' }]),
      { credibilityConfig: cred });
    deriveCandidateClaims(storage, runId);
    const hosts = storage.all('SELECT DISTINCT source_host FROM p1_discovery_items WHERE run_id = ?', [runId]).map((r) => r.source_host);
    assert.deepEqual(hosts, ['wire.example'], 'snapshots canonicalize www away');
    const r = evaluateR4(storage, runId);
    assert.equal(r.distinct_source_identities, 1, 'one publisher under two spellings is one identity');
    assert.equal(r.reason, 'insufficient_research:source_count');
  } finally { cleanup(storage, dbPath); }
});

test('GJ-11: literal private/loopback feed and redirect hosts are SSRF-blocked on the P1 path', async () => {
  const feedBody = RSS([{ title: 'Solar policy', link: 'https://allowed.example/1', guid: 'g1' }]);
  for (const url of ['http://127.0.0.1/feed', 'http://169.254.169.254/feed', 'http://localhost/feed']) {
    const host = new URL(url).hostname;
    const fetchImpl = stubFetch({
      [`${url.replace('/feed', '/robots.txt')}`]: { body: ROBOTS_ALLOW },
      [url]: { body: feedBody },
    });
    const out = await fetchFeedDocument(
      { feedUrl: url, hosts: [host] },
      { fetchImpl, robotsCache: new Map(), pacer: { wait: async () => {} } },
    );
    assert.equal(out.extraction_status, 'INVALID_PROTOCOL', url);
    assert.match(out.detail ?? '', /ssrf_blocked_host/, url);
    assert.deepEqual(fetchImpl.calls, [], `${url} is never requested`);
  }
  // Redirect to a literal private host is blocked even if hosts lists it.
  const fetchImpl = stubFetch({
    'https://allowed.example/robots.txt': { body: ROBOTS_ALLOW },
    'https://allowed.example/feed': { status: 302, body: '', headers: { location: 'http://127.0.0.1/feed2' } },
    'http://127.0.0.1/robots.txt': { body: ROBOTS_ALLOW },
    'http://127.0.0.1/feed2': { body: feedBody },
  });
  const out = await fetchFeedDocument(
    { feedUrl: 'https://allowed.example/feed', hosts: ['allowed.example', '127.0.0.1'] },
    { fetchImpl, robotsCache: new Map(), pacer: { wait: async () => {} } },
  );
  assert.equal(out.extraction_status, 'INVALID_PROTOCOL');
  assert.match(out.detail ?? '', /ssrf_blocked_redirect_host/);
  assert.ok(!fetchImpl.calls.some((u) => u.includes('127.0.0.1')), 'loopback redirect target never requested');
});

test('GJ-12: robots.txt redirects obey the hosts allowlist', async () => {
  const feedBody = RSS([{ title: 'Solar policy', link: 'https://allowed.example/1', guid: 'g1' }]);
  const mkFetch = () => stubFetch({
    'https://allowed.example/robots.txt': { status: 302, body: '', headers: { location: 'https://evil.example/robots.txt' } },
    'https://evil.example/robots.txt': { body: ROBOTS_ALLOW },
    'https://allowed.example/feed': { body: feedBody },
    'https://evil.example/feed': { body: feedBody },
  });
  // Outside hosts: blocked, evil robots policy never fetched or used.
  {
    const fetchImpl = mkFetch();
    const out = await fetchFeedDocument(
      { feedUrl: 'https://allowed.example/feed', hosts: ['allowed.example'] },
      { fetchImpl, robotsCache: new Map(), pacer: { wait: async () => {} } },
    );
    assert.equal(out.extraction_status, 'ROBOTS_BLOCKED');
    assert.equal(out.detail, 'robots_redirect_host_not_authorized');
    assert.ok(!fetchImpl.calls.some((u) => u.includes('evil.example')));
  }
  // Inside hosts: robots redirect followed, feed succeeds.
  {
    const fetchImpl = mkFetch();
    const out = await fetchFeedDocument(
      { feedUrl: 'https://allowed.example/feed', hosts: ['allowed.example', 'evil.example'] },
      { fetchImpl, robotsCache: new Map(), pacer: { wait: async () => {} } },
    );
    assert.equal(out.extraction_status, 'SUCCESS');
  }
});

test('GJ-13: whitespace source_host rejected; forged host snapshot bound out of the identity count', async () => {
  const { storage, dbPath } = await fresh('gj13');
  try {
    const { runId } = createRun(storage, { topic: 'solar policy' });
    const { feedFetchId } = persistFetchOutcome(storage, runId, { feedUrl: 'https://a.example/feed', publisher: 'A' },
      successOutcome('https://a.example/feed', [item('Solar policy one', 1)]));
    // Whitespace-only snapshot host is schema-rejected.
    assert.throws(() => storage.run(
      `INSERT INTO p1_discovery_items (item_id, run_id, feed_fetch_id, item_key, title, link_url, canonical_url, source_host, retrieved_at)
       VALUES ('ws-host', ?, ?, 'k-ws', 't', 'https://a.example/2', 'https://a.example/2', ' ', '2026-01-01T00:00:00Z')`,
      [runId, feedFetchId],
    ), /CHECK constraint/);
    // A forged second identity (host that never served the fetch) does not count.
    storage.run(
      `INSERT INTO p1_discovery_items (item_id, run_id, feed_fetch_id, item_key, title, link_url, canonical_url,
         source_type_validated, classification_validation_status, source_host, source_identity_status,
         credibility_score, credibility_source, credibility_attestor, credibility_evidence_reference, credibility_rubric_id, retrieved_at)
       VALUES ('forged-host', ?, ?, 'k-fg', 't', 'https://evil.example/1', 'https://evil.example/1',
         'RSS_FEED', 'VALIDATED', 'evil.example', 'RESOLVED',
         5, 'OPERATOR_DECLARED', 'Forged Attestor', 'FORGED-EVIDENCE', 'FORGED-RUBRIC', '2026-01-01T00:00:00Z')`,
      [runId, feedFetchId],
    );
    deriveCandidateClaims(storage, runId);
    const r = evaluateR4(storage, runId);
    assert.equal(r.distinct_source_identities, 1, 'forged host snapshot does not manufacture a second identity');
    assert.equal(r.reason, 'insufficient_research:source_count');
    // A forged authoritative (GOV/cred-9) snapshot on the same genuine fetch
    // must not trigger the single-source exemption either (GJ-13 residual).
    storage.run(
      `INSERT INTO p1_discovery_items (item_id, run_id, feed_fetch_id, item_key, title, link_url, canonical_url,
         source_type_validated, classification_validation_status, classification_evidence_reference, source_host, source_identity_status,
         credibility_score, credibility_source, credibility_attestor, credibility_evidence_reference, credibility_rubric_id, retrieved_at)
       VALUES ('forged-gov', ?, ?, 'k-fgov', 't', 'https://gov.example/1', 'https://gov.example/1',
         'GOV_REPORT', 'VALIDATED', 'FORGED#RULE', 'gov.example', 'RESOLVED',
         9, 'OPERATOR_DECLARED', 'Forged Attestor', 'FORGED-EVIDENCE', 'FORGED-RUBRIC', '2026-01-01T00:00:00Z')`,
      [runId, feedFetchId],
    );
    const r2 = evaluateR4(storage, runId);
    assert.equal(r2.distinct_source_identities, 1, 'forged GOV snapshot adds no identity');
    assert.equal(r2.result, 'FAIL', 'forged authoritative snapshot cannot exempt the run');
    assert.equal(r2.reason, 'insufficient_research:source_count');
  } finally { cleanup(storage, dbPath); }
});

test('GJ-13 residual: forged snapshot cannot lift diversity or credibility maxima', async () => {
  const { storage, dbPath } = await fresh('gj13-diversity');
  try {
    const cred = loadCredibilityConfig(writeJson({
      rubricId: 'SYNTHETIC-RUBRIC-FIXTURE', attestor: 'Synthetic Test Attestor (fixture)',
      rules: [
        { host: 'a.example', credibilityScore: 6, evidenceReference: 'SYNTHETIC-EVIDENCE-1', rubricAnchor: 'Anchor A' },
        { host: 'b.example', credibilityScore: 6, evidenceReference: 'SYNTHETIC-EVIDENCE-2', rubricAnchor: 'Anchor B' },
      ],
    }));
    const { runId } = createRun(storage, { topic: 'solar policy' });
    const { feedFetchId } = persistFetchOutcome(storage, runId, { feedUrl: 'https://a.example/feed', publisher: 'A' },
      successOutcome('https://a.example/feed', [item('Solar policy one', 1), item('Solar policy two', 2)]),
      { credibilityConfig: cred });
    persistFetchOutcome(storage, runId, { feedUrl: 'https://b.example/feed', publisher: 'B' },
      successOutcome('https://b.example/feed', [item('Solar policy three', 3)]),
      { credibilityConfig: cred });
    deriveCandidateClaims(storage, runId);
    // Forged VALIDATED GOV snapshot (cred 9) attached to the genuine a.example
    // fetch: must not lift diversity (bound types stay {RSS_FEED}) or maxima.
    storage.run(
      `INSERT INTO p1_discovery_items (item_id, run_id, feed_fetch_id, item_key, title, link_url, canonical_url,
         source_type_validated, classification_validation_status, classification_evidence_reference, source_host, source_identity_status,
         credibility_score, credibility_source, credibility_attestor, credibility_evidence_reference, credibility_rubric_id, retrieved_at)
       VALUES ('forged-div', ?, ?, 'k-fdiv', 't', 'https://gov.example/1', 'https://gov.example/1',
         'GOV_REPORT', 'VALIDATED', 'FORGED#RULE', 'gov.example', 'RESOLVED',
         9, 'OPERATOR_DECLARED', 'Forged Attestor', 'FORGED-EVIDENCE', 'FORGED-RUBRIC', '2026-01-01T00:00:00Z')`,
      [runId, feedFetchId],
    );
    const r = evaluateR4(storage, runId);
    assert.equal(r.distinct_source_identities, 2, 'two genuine identities');
    assert.equal(r.max_credibility_score, 6, 'forged cred-9 snapshot excluded from maxima');
    assert.equal(r.distinct_source_types, 1, 'forged GOV type excluded from diversity');
    assert.equal(r.result, 'FAIL');
    assert.equal(r.reason, 'insufficient_research:source_diversity');
  } finally { cleanup(storage, dbPath); }
});
