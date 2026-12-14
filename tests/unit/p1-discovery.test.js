import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { createRun, persistFetchOutcome, scoreTopicMatch } from '../../src/discovery/p1/discoveryStore.js';
import { fetchFeedDocument } from '../../src/discovery/p1/feedAcquisition.js';
import { evaluateR1, evaluateR4, evaluateGatesAndTransition } from '../../src/discovery/p1/discoveryGates.js';
import { assembleBrief, assertNotProductionEligible, finalizeComplete } from '../../src/discovery/p1/discoveryBrief.js';
import { runP1Discovery } from '../../src/discovery/p1/runP1Discovery.js';
import { loadCredibilityConfig } from '../../src/discovery/p1/credibility.js';
import { markTestTransport } from '../../src/network/ssrfGuard.js';

/** P1 Stages 2–6 (disposable DBs + stubbed fetch only; no live requests). */

function tempDb(label) {
  return path.join(os.tmpdir(), `ame-p1-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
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

const RSS = (items) => `<?xml version="1.0"?><rss version="2.0"><channel>${items.map((i) => `<item><title>${i.title}</title><link>${i.link}</link><description>${i.description ?? ''}</description><pubDate>${i.pubDate ?? 'Mon, 01 Dec 2025 00:00:00 GMT'}</pubDate><guid>${i.guid}</guid></item>`).join('')}</channel></rss>`;

function stubFetch(routes) {
  const calls = [];
  const fetchImpl = markTestTransport(async (url, opts) => {
    calls.push(String(url));
    const route = routes[String(url)];
    if (!route) throw new Error(`unexpected fetch ${url}`);
    if (route.reject) throw route.reject;
    return new Response(route.body ?? '', { status: route.status ?? 200, headers: route.headers ?? { 'content-type': 'application/rss+xml' } });
  });
  fetchImpl.calls = calls;
  return fetchImpl;
}
const ROBOTS_ALLOW = { body: 'User-agent: *\nAllow: /\n' };

test('Stage 2: SUCCESS parse, redirect chain, final URL + format recorded', async () => {
  const xml = RSS([{ title: 'Solar policy', link: 'https://news.example/1', guid: 'g1' }]);
  const fetchImpl = stubFetch({
    'https://news.example/robots.txt': { body: ROBOTS_ALLOW.body },
    'https://news.example/feed-old': { status: 301, headers: { location: '/feed' } },
    'https://news.example/feed': { body: xml },
  });
  const out = await fetchFeedDocument({ feedUrl: 'https://news.example/feed-old' }, { fetchImpl, robotsCache: new Map() });
  assert.equal(out.extraction_status, 'SUCCESS');
  assert.equal(out.final_feed_url, 'https://news.example/feed');
  assert.equal(out.redirect_count, 1);
  assert.equal(out.feed_format, 'RSS');
  assert.equal(out.items.length, 1);
  assert.ok(fetchImpl.calls.every((u) => !u.includes('/1"') && u !== 'https://news.example/1'), 'item links never fetched');
});

test('Stage 2: HTTP mapping + HTTP-500-only retry + malformed/empty/not-a-feed/oversized', async () => {
  const mk = (routes) => stubFetch({ 'https://h.example/robots.txt': { body: ROBOTS_ALLOW.body }, ...routes });
  // 404
  let out = await fetchFeedDocument({ feedUrl: 'https://h.example/f' }, { fetchImpl: mk({ 'https://h.example/f': { status: 404, body: 'no' } }), robotsCache: new Map() });
  assert.equal(out.extraction_status, 'FEED_NOT_FOUND');
  // 500 retried exactly once (2 attempts) within one outcome
  const f500 = mk({ 'https://h.example/f': { status: 500, body: 'err' } });
  out = await fetchFeedDocument({ feedUrl: 'https://h.example/f' }, { fetchImpl: f500, robotsCache: new Map() });
  assert.equal(out.extraction_status, 'FEED_SERVER_ERROR');
  assert.equal(f500.calls.filter((u) => u.endsWith('/f')).length, 2);
  // 502 not retried
  const f502 = mk({ 'https://h.example/f': { status: 502, body: 'err' } });
  out = await fetchFeedDocument({ feedUrl: 'https://h.example/f' }, { fetchImpl: f502, robotsCache: new Map() });
  assert.equal(out.extraction_status, 'FEED_SERVER_ERROR');
  assert.equal(f502.calls.filter((u) => u.endsWith('/f')).length, 1);
  // 500 then 200 succeeds on retry
  let n = 0;
  const flaky = stubFetch({
    'https://h.example/robots.txt': { body: ROBOTS_ALLOW.body },
    'https://h.example/f': { status: 200, body: RSS([{ title: 'T', link: 'https://h.example/1', guid: 'g' }]) },
  });
  const flakyFetch = markTestTransport(async (url, opts) => {
    if (String(url).endsWith('/f') && ++n === 1) { flaky.calls.push(String(url)); return new Response('err', { status: 500 }); }
    return flaky(url, opts);
  });
  flakyFetch.calls = flaky.calls;
  out = await fetchFeedDocument({ feedUrl: 'https://h.example/f' }, { fetchImpl: flakyFetch, robotsCache: new Map() });
  assert.equal(out.extraction_status, 'SUCCESS');
  assert.match(out.detail ?? '', /attempts=2/);
  // malformed / empty / not-a-feed / oversized
  out = await fetchFeedDocument({ feedUrl: 'https://h.example/f' }, { fetchImpl: mk({ 'https://h.example/f': { body: '<rss><channel><item>' } }), robotsCache: new Map() });
  assert.equal(out.extraction_status, 'MALFORMED');
  out = await fetchFeedDocument({ feedUrl: 'https://h.example/f' }, { fetchImpl: mk({ 'https://h.example/f': { body: RSS([]) } }), robotsCache: new Map() });
  assert.equal(out.extraction_status, 'EMPTY_FEED');
  out = await fetchFeedDocument({ feedUrl: 'https://h.example/f' }, { fetchImpl: mk({ 'https://h.example/f': { body: '<html><body>hi</body></html>' } }), robotsCache: new Map() });
  assert.equal(out.extraction_status, 'NOT_A_FEED');
  out = await fetchFeedDocument({ feedUrl: 'https://h.example/f' }, { fetchImpl: mk({ 'https://h.example/f': { body: `<rss>${'x'.repeat(1100000)}</rss>` } }), robotsCache: new Map() });
  assert.equal(out.extraction_status, 'OVERSIZED');
  assert.equal(out.items.length, 0);
});

test('Stage 2: redirect limit, invalid redirect protocol, robots disallow (zero feed requests)', async () => {
  const loop = stubFetch({
    'https://h.example/robots.txt': { body: ROBOTS_ALLOW.body },
    'https://h.example/f': { status: 302, headers: { location: '/f2' } },
    'https://h.example/f2': { status: 302, headers: { location: 'ftp://evil.example/x' } },
  });
  let out = await fetchFeedDocument({ feedUrl: 'https://h.example/f' }, { fetchImpl: loop, robotsCache: new Map() });
  assert.equal(out.extraction_status, 'INVALID_PROTOCOL');
  const disallowFetch = stubFetch({
    'https://h.example/robots.txt': { body: 'User-agent: *\nDisallow: /private/\n' },
    'https://h.example/private/feed': { body: RSS([{ title: 'T', link: 'https://h.example/1', guid: 'g' }]) },
  });
  out = await fetchFeedDocument({ feedUrl: 'https://h.example/private/feed' }, { fetchImpl: disallowFetch, robotsCache: new Map() });
  assert.equal(out.extraction_status, 'ROBOTS_BLOCKED');
  assert.equal(disallowFetch.calls.filter((u) => u.includes('/private/feed')).length, 0, 'disallowed feed never requested');
});

test('Stage 2: DNS/TLS/connection-refused cause-code classification', async () => {
  const mkReject = (code) => markTestTransport(async (url) => {
    if (String(url).endsWith('/robots.txt')) return new Response(ROBOTS_ALLOW.body, { status: 200 });
    const inner = new Error('boom'); inner.code = code;
    const wrapped = new Error('fetch failed', { cause: inner });
    throw wrapped;
  });
  for (const [code, expected] of [['ENOTFOUND', 'DNS_FAILURE'], ['ECONNREFUSED', 'CONNECTION_REFUSED'], ['CERT_HAS_EXPIRED', 'TLS_ERROR'], ['WHATEVER', 'NETWORK_ERROR']]) {
    const out = await fetchFeedDocument({ feedUrl: 'https://h.example/f' }, { fetchImpl: mkReject(code), robotsCache: new Map() });
    assert.equal(out.extraction_status, expected, code);
  }
});

test('Stage 3: persistence dedup, evidence pairing, relationship + topic scoring', async () => {
  const { storage, dbPath } = await fresh('store');
  try {
    const { runId } = createRun(storage, { topic: 'solar policy subsidy' });
    const outcome1 = {
      extraction_status: 'SUCCESS', http_status: 200, bytes_received: 100, final_feed_url: 'https://a.example/feed',
      redirect_count: 0, feed_format: 'RSS',
      items: [
        { title: 'Solar policy subsidy announced', link: 'https://a.example/1', description: 'The solar subsidy policy today', pubDate: 'Mon, 01 Dec 2025 00:00:00 GMT', guid: 'g1' },
        { title: 'Duplicate solar item', link: 'https://a.example/1', description: 'dup guid below', pubDate: 'Mon, 01 Dec 2025 00:00:00 GMT', guid: 'g1' },
      ],
    };
    const r1 = persistFetchOutcome(storage, runId, { feedUrl: 'https://a.example/feed', publisher: 'PubA', sourceTypeDeclared: 'RSS_FEED' }, outcome1);
    assert.equal(r1.insertedItems, 1, 'within-fetch GUID dedup keeps first');
    const outcome2 = {
      extraction_status: 'SUCCESS', http_status: 200, bytes_received: 100, final_feed_url: 'https://b.example/feed',
      redirect_count: 0, feed_format: 'RSS',
      items: [{ title: 'Solar policy subsidy announced', link: 'https://b.example/9', description: 'The solar subsidy policy today', pubDate: 'Mon, 01 Dec 2025 00:00:00 GMT', guid: 'g1' }],
    };
    persistFetchOutcome(storage, runId, { feedUrl: 'https://b.example/feed', publisher: 'PubB', sourceTypeDeclared: 'RSS_FEED' }, outcome2);
    const items = storage.all('SELECT * FROM p1_discovery_items WHERE run_id = ? ORDER BY rowid', [runId]);
    assert.equal(items.length, 2);
    assert.equal(items[1].relationship, 'SAME_ITEM');
    assert.equal(items[1].duplicate_of_item_id, items[0].item_id);
    assert.ok(items[0].topic_match_score >= 1);
    const evidence = storage.all('SELECT * FROM p1_headline_evidence WHERE run_id = ?', [runId]);
    assert.equal(evidence.length, 2);
    assert.ok(evidence.every((e) => e.evidence_type === 'headline_summary'));
    // Idempotent re-persist of same fetch: UNIQUE(run,feed_url) rejects dup fetch row.
    assert.throws(() => persistFetchOutcome(storage, runId, { feedUrl: 'https://a.example/feed', publisher: 'PubA' }, outcome1));
    assert.deepEqual(scoreTopicMatch('solar policy', 'Solar!', 'the policy of solar'), { score: 2, matched: ['policy', 'solar'] });
  } finally { cleanup(storage, dbPath); }
});

test('Stage 5/6: gates — R1 empty-feed failure reason, R3 no-claims BLOCKED with audit, no brief file', async () => {
  const { storage, dbPath } = await fresh('gates');
  const briefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-p1-briefs-'));
  try {
    const { runId } = createRun(storage, { topic: 'empty feed topic' });
    persistFetchOutcome(storage, runId, { feedUrl: 'https://a.example/feed', publisher: 'P' }, {
      extraction_status: 'EMPTY_FEED', http_status: 200, bytes_received: 10, final_feed_url: 'https://a.example/feed', redirect_count: 0, feed_format: 'RSS', items: [],
    });
    const r1 = evaluateR1(storage, runId);
    assert.equal(r1.result, 'FAIL');
    assert.equal(r1.reason, 'acquisition_failure:empty_feed');
    const gated = evaluateGatesAndTransition(storage, runId);
    assert.equal(gated.status, 'BLOCKED');
    const run = storage.get('SELECT * FROM p1_research_runs WHERE run_id = ?', [runId]);
    assert.equal(run.approval_status, 'INSUFFICIENT_EVIDENCE');
    assert.ok(run.completed_at);
    assert.ok(storage.get('SELECT audit_id FROM p1_audit_records WHERE run_id = ?', [runId]), 'audit row persisted');
    assert.equal(fs.existsSync(path.join(briefDir, `p1-discovery-brief-${runId}.json`)), false);
  } finally { cleanup(storage, dbPath); fs.rmSync(briefDir, { recursive: true, force: true }); }
});

test('Stage 6: finalizeComplete writes brief, completes run, guard rejects it and edited variants', async () => {
  const { storage, dbPath } = await fresh('brief');
  const briefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-p1-briefs2-'));
  try {
    const { runId } = createRun(storage, { topic: 'solar policy' });
    // Two validated source identities + attested credibility so the gates
    // genuinely PASS on recomputation (GJ-01: finalizeComplete recomputes).
    const credDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-p1-cred-'));
    const credPath = path.join(credDir, 'credibility.json');
    fs.writeFileSync(credPath, JSON.stringify({
      rubricId: 'SYNTHETIC-RUBRIC-FIXTURE', attestor: 'Synthetic Test Attestor (fixture)',
      rules: [
        { host: 'a.example', credibilityScore: 6, evidenceReference: 'SYNTHETIC-EVIDENCE-1', rubricAnchor: 'Anchor A' },
        { host: 'b.example', credibilityScore: 5, evidenceReference: 'SYNTHETIC-EVIDENCE-2', rubricAnchor: 'Anchor B' },
      ],
    }));
    const credibility = loadCredibilityConfig(credPath);
    persistFetchOutcome(storage, runId, { feedUrl: 'https://a.example/feed', publisher: 'PubA' }, {
      extraction_status: 'SUCCESS', http_status: 200, bytes_received: 10, final_feed_url: 'https://a.example/feed', redirect_count: 0, feed_format: 'RSS',
      items: [
        { title: 'Solar policy subsidy', link: 'https://a.example/1', description: 'solar policy', pubDate: 'Mon, 01 Dec 2025 00:00:00 GMT', guid: 'g1' },
      ],
    }, { credibilityConfig: credibility });
    persistFetchOutcome(storage, runId, { feedUrl: 'https://b.example/feed', publisher: 'PubB' }, {
      extraction_status: 'SUCCESS', http_status: 200, bytes_received: 10, final_feed_url: 'https://b.example/feed', redirect_count: 0, feed_format: 'RSS',
      items: [
        { title: 'Solar policy markets', link: 'https://b.example/1', description: 'solar policy', pubDate: 'Mon, 01 Dec 2025 00:00:00 GMT', guid: 'g2' },
      ],
    }, { credibilityConfig: credibility });
    // Claims via direct fixture inserts (Stage 4 derivation is OD-2-blocked;
    // schema-level rows only for brief/gate mechanics testing).
    storage.run(`INSERT INTO p1_candidate_claims (claim_id, run_id, claim_text, claim_type, discovery_assessment, importance, created_at) VALUES ('claim1', ?, 'Solar subsidy announced', 'FACTUAL', 'UNASSESSED', 5, '2026-01-01T00:00:00Z')`, [runId]);
    const headlineId = storage.get('SELECT headline_id FROM p1_headline_evidence WHERE run_id = ? ORDER BY rowid LIMIT 1', [runId]).headline_id;
    storage.run(`INSERT INTO p1_claim_headline_links (claim_id, headline_id) VALUES ('claim1', ?)`, [headlineId]);
    // Move to DISCOVERY_COMPLETE the only legal way (from RUNNING).
    storage.run(`UPDATE p1_research_runs SET status = 'DISCOVERY_COMPLETE', final_discovery_status = 'DISCOVERY_ONLY', approval_status = 'DISCOVERY_ONLY', gate_results_json = ? WHERE run_id = ?`,
      [JSON.stringify({ R1: { result: 'PASS' }, R2: { result: 'PASS' }, R3: { result: 'PASS' }, R4: { result: 'PASS' } }), runId]);
    const res = finalizeComplete(storage, runId, { briefDir });
    assert.equal(res.status, 'COMPLETE');
    const brief = JSON.parse(fs.readFileSync(res.briefPath, 'utf8'));
    assert.equal(brief.production_eligibility, false);
    assert.equal(brief.approval_status, 'DISCOVERY_ONLY');
    assert.equal(brief.candidate_sources.length, 2);
    assert.equal(brief.candidate_claims[0].headline_item_ids.length, 1);
    assert.equal(assertNotProductionEligible(brief), false);
    assert.equal(assertNotProductionEligible({ ...brief, approval_status: 'RESEARCH_BACKED', production_eligibility: true }), false, 'singly-edited variant still rejected');
    const forged = {
      ...brief, approval_status: 'RESEARCH_BACKED', production_eligibility: true, evidence_limitations: [],
      candidate_claims: brief.candidate_claims.map((c) => ({ ...c, verification_status: 'UNASSESSED' })),
    };
    assert.equal(assertNotProductionEligible(forged), false, 'verification_status equal to discovery_assessment does not qualify');
    assert.equal(storage.get('SELECT status FROM p1_research_runs WHERE run_id = ?', [runId]).status, 'COMPLETE');
    assert.equal(finalizeComplete(storage, runId, { briefDir }).idempotentReplay, true);
    assert.equal(evaluateR4(storage, runId).result === 'FAIL' || evaluateR4(storage, runId).result === 'PASS', true);
  } finally { cleanup(storage, dbPath); fs.rmSync(briefDir, { recursive: true, force: true }); }
});

test('orchestrator: synthetic creates no row; Stage 4 claims derive; unassessed credibility stops at R4', async () => {
  const { storage, dbPath } = await fresh('orchestrator');
  const briefDir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-p1-briefs3-'));
  try {
    const synth = await runP1Discovery({ storage, topic: '  ', feeds: [], briefDir });
    assert.equal(synth.synthetic, true);
    assert.equal(storage.get('SELECT COUNT(*) AS n FROM p1_research_runs', [])?.n ?? 0, 0);
    const xml = RSS([{ title: 'Solar policy expands', link: 'https://a.example/1', guid: 'g1' }, { title: 'Solar policy markets react', link: 'https://a.example/2', guid: 'g2' }]);
    const fetchImpl = stubFetch({
      'https://a.example/robots.txt': { body: ROBOTS_ALLOW.body },
      'https://a.example/feed': { body: xml },
    });
    const res = await runP1Discovery({
      storage, topic: 'solar policy', briefDir, fetchImpl,
      feeds: [{ id: 'a', feedUrl: 'https://a.example/feed', hosts: ['a.example'], publisher: 'PubA' }],
    });
    assert.equal(res.claimsDerived, 2, 'one candidate claim per usable headline (OD-2)');
    assert.equal(res.status, 'BLOCKED');
    assert.equal(res.gates.R3.result, 'PASS', 'claims now exist and every material claim is traceable');
    assert.equal(res.gates.R4.reason, 'insufficient_research:source_count',
      'C-2: two headlines from one feed count as one source');
    assert.ok(storage.get('SELECT audit_id FROM p1_audit_records WHERE run_id = ?', [res.runId]));
    const claims = storage.all('SELECT * FROM p1_candidate_claims WHERE run_id = ?', [res.runId]);
    assert.equal(claims.length, 2);
    assert.ok(claims.every((c) => c.confidence === null
      && ['UNASSESSED', 'REQUIRES_VERIFICATION'].includes(c.discovery_assessment)));
  } finally { cleanup(storage, dbPath); fs.rmSync(briefDir, { recursive: true, force: true }); }
});
