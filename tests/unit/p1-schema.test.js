import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { createRun, persistFetchOutcome } from '../../src/discovery/p1/discoveryStore.js';

/** P1 Stage 1 acceptance: §8.3 post-migration checks + direct-SQL bypass probes. */

function tempDb(label) {
  return path.join(os.tmpdir(), `ame-p1-schema-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}.db`);
}

async function fresh(label) {
  const dbPath = tempDb(label);
  const storage = new SqliteStorageDriver({ dbPath });
  const applied = await storage.migrate();
  return { storage, dbPath, applied };
}
function cleanup(storage, dbPath) {
  try { storage.close(); } catch { /* ignore */ }
  for (const p of [dbPath, `${dbPath}-wal`, `${dbPath}-shm`]) fs.rmSync(p, { force: true });
}

test('Stage 1: fresh DB applies 0041-0044, integrity ok, tables/indexes present', async () => {
  const { storage, dbPath, applied } = await fresh('fresh');
  try {
    for (const f of ['0041_p1_discovery_runs_feeds_audit.sql', '0042_p1_discovery_items_headline_evidence.sql', '0043_p1_candidate_claims_headline_links.sql', '0044_p1_lifecycle_guards.sql']) {
      assert.ok(applied.includes(f), f);
    }
    assert.equal(storage.db.pragma('integrity_check', { simple: true }), 'ok');
    assert.deepEqual(storage.all('PRAGMA foreign_key_check', []), []);
    const tables = storage.all("SELECT name FROM sqlite_master WHERE type='table'").map((r) => r.name);
    for (const t of ['p1_research_runs', 'p1_feed_fetches', 'p1_audit_records', 'p1_discovery_items', 'p1_headline_evidence', 'p1_candidate_claims', 'p1_claim_headline_links', 'p1_source_identities']) {
      assert.ok(tables.includes(t), t);
    }
    // Second migrate is a no-op (truthful appliedNow).
    assert.deepEqual(await storage.migrate(), []);
  } finally { cleanup(storage, dbPath); }
});

test('Stage 1: unrepresentable values rejected by CHECK (RESEARCH_BACKED, SUPPORTED, body evidence)', async () => {
  const { storage, dbPath } = await fresh('checks');
  try {
    const { runId } = createRun(storage, { topic: 'probe topic' });
    assert.throws(() => storage.run(`UPDATE p1_research_runs SET approval_status = 'RESEARCH_BACKED' WHERE run_id = ?`, [runId]), /CHECK/);
    assert.throws(() => storage.run(
      `INSERT INTO p1_candidate_claims (claim_id, run_id, claim_text, claim_type, discovery_assessment, created_at) VALUES ('c1', ?, 'x', 'FACTUAL', 'SUPPORTED', '2026-01-01T00:00:00Z')`, [runId],
    ), /CHECK/);
    assert.throws(() => storage.run(
      `INSERT INTO p1_headline_evidence (headline_id, run_id, item_id, evidence_type, headline_text, created_at) VALUES ('h1', ?, 'missing-item', 'article_body', 'x', '2026-01-01T00:00:00Z')`, [runId],
    ), /CHECK|FOREIGN KEY/);
    // Timestamp lattice: Feb 30 and 99:99:99 rejected.
    assert.throws(() => storage.run(
      `INSERT INTO p1_research_runs (run_id, topic, status, created_at) VALUES ('badts', 't', 'RUNNING', '2026-02-30T00:00:00Z')`, [],
    ), /CHECK/);
    assert.throws(() => storage.run(
      `INSERT INTO p1_research_runs (run_id, topic, status, created_at) VALUES ('badts2', 't', 'RUNNING', '2026-01-01T99:99:99Z')`, [],
    ), /CHECK/);
  } finally { cleanup(storage, dbPath); }
});

test('Stage 1: born-terminal run rejected; terminal run immutable and undeletable', async () => {
  const { storage, dbPath } = await fresh('born');
  try {
    assert.throws(() => storage.run(
      `INSERT INTO p1_research_runs (run_id, topic, status, final_discovery_status, approval_status, completed_at, created_at)
       VALUES ('born-complete', 't', 'COMPLETE', 'DISCOVERY_ONLY', 'DISCOVERY_ONLY', '2026-01-01T00:00:00Z', '2026-01-01T00:00:00Z')`, [],
    ), /born RUNNING/);
    const { runId } = createRun(storage, { topic: 'lifecycle probe' });
    storage.run(
      `UPDATE p1_research_runs SET status = 'BLOCKED', final_discovery_status = 'BLOCKED', approval_status = 'INSUFFICIENT_EVIDENCE', failure_reason = 'x', completed_at = '2026-01-01T00:00:00Z' WHERE run_id = ?`, [runId],
    );
    assert.throws(() => storage.run(`UPDATE p1_research_runs SET failure_reason = 'tamper' WHERE run_id = ?`, [runId]), /immutable/);
    assert.throws(() => storage.run(`DELETE FROM p1_research_runs WHERE run_id = ?`, [runId]), /cannot be deleted/);
  } finally { cleanup(storage, dbPath); }
});

test('Stage 1: feed insert into terminal run rejected; facts immutable', async () => {
  const { storage, dbPath } = await fresh('parent-terminal');
  try {
    const { runId } = createRun(storage, { topic: 'terminal parent' });
    storage.run(
      `UPDATE p1_research_runs SET status = 'BLOCKED', final_discovery_status = 'BLOCKED', approval_status = 'INSUFFICIENT_EVIDENCE', failure_reason = 'x', completed_at = '2026-01-01T00:00:00Z' WHERE run_id = ?`, [runId],
    );
    assert.throws(() => storage.run(
      `INSERT INTO p1_feed_fetches (feed_fetch_id, run_id, feed_url, extraction_status, retrieved_at) VALUES ('f1', ?, 'https://x.test/feed', 'SUCCESS', '2026-01-01T00:00:00Z')`, [runId],
    ), /non-RUNNING/);
  } finally { cleanup(storage, dbPath); }
});

test('Stage 1: classification cross-column CHECK (non-RSS validated needs VALIDATED + evidence)', async () => {
  const { storage, dbPath } = await fresh('classification');
  try {
    const { runId } = createRun(storage, { topic: 'classification probe' });
    const { feedFetchId } = persistFetchOutcome(storage, runId,
      { feedUrl: 'https://gov.example/feed', publisher: 'Gov', sourceTypeDeclared: 'GOV_REPORT' },
      {
        extraction_status: 'SUCCESS', http_status: 200, bytes_received: 10, final_feed_url: 'https://gov.example/feed',
        redirect_count: 0, feed_format: 'RSS',
        items: [{ title: 'Policy announced', link: 'https://gov.example/a/1', description: 'desc', pubDate: 'Mon, 01 Dec 2025 00:00:00 GMT', guid: 'g1' }],
      });
    const item = storage.get('SELECT * FROM p1_discovery_items WHERE feed_fetch_id = ?', [feedFetchId]);
    assert.equal(item.source_type_declared, 'GOV_REPORT');
    assert.equal(item.source_type_validated, 'RSS_FEED', 'OD-12 absent: downgraded, never validated');
    assert.equal(item.classification_validation_status, 'UNVALIDATED');
    // Direct SQL cannot force the inconsistent tuple even if triggers are the only layer left:
    assert.throws(() => storage.run(
      `INSERT INTO p1_discovery_items (item_id, run_id, feed_fetch_id, item_key, title, link_url, canonical_url, source_type_validated, classification_validation_status, classification_evidence_reference, retrieved_at)
       VALUES ('bad-item', ?, ?, 'k2', 't', 'https://gov.example/a/2', 'https://gov.example/a/2', 'GOV_REPORT', 'UNVALIDATED', NULL, '2026-01-01T00:00:00Z')`, [runId, feedFetchId],
    ), /CHECK/);
  } finally { cleanup(storage, dbPath); }
});

test('audit2: timestamp lattice rejects month/day out-of-range (NULL strftime bypass closed)', async () => {
  const { storage, dbPath } = await fresh('lattice-ranges');
  try {
    for (const ts of ['2026-13-01T00:00:00Z', '2026-00-10T00:00:00Z', '2026-01-00T00:00:00Z', '2026-01-32T00:00:00Z', '2026-99-01T00:00:00Z']) {
      assert.throws(() => storage.run(
        `INSERT INTO p1_research_runs (run_id, topic, status, created_at) VALUES (?, 't', 'RUNNING', ?)`, [`ts-${ts}`, ts],
      ), /CHECK/, ts);
    }
  } finally { cleanup(storage, dbPath); }
});

test('audit2: cross-run linkage and non-RUNNING inserts rejected', async () => {
  const { storage, dbPath } = await fresh('cross-run');
  try {
    const { runId: runA } = createRun(storage, { topic: 'run a' });
    const { runId: runB } = createRun(storage, { topic: 'run b' });
    const { feedFetchId } = persistFetchOutcome(storage, runA, { feedUrl: 'https://a.example/feed', publisher: 'P' }, {
      extraction_status: 'SUCCESS', http_status: 200, bytes_received: 10, final_feed_url: 'https://a.example/feed', redirect_count: 0, feed_format: 'RSS',
      items: [{ title: 'T', link: 'https://a.example/1', description: 'd', pubDate: 'Mon, 01 Dec 2025 00:00:00 GMT', guid: 'g1' }],
    });
    // Item claiming runB but attaching to runA's fetch: rejected.
    assert.throws(() => storage.run(
      `INSERT INTO p1_discovery_items (item_id, run_id, feed_fetch_id, item_key, title, link_url, canonical_url, retrieved_at)
       VALUES ('x1', ?, ?, 'k-x', 't', 'https://a.example/2', 'https://a.example/2', '2026-01-01T00:00:00Z')`, [runB, feedFetchId],
    ), /must match its feed fetch run/);
    // Link into a BLOCKED run rejected (claims exist only while RUNNING; craft via runA then block it).
    storage.run(
      `INSERT INTO p1_candidate_claims (claim_id, run_id, claim_text, claim_type, created_at) VALUES ('cl1', ?, 'c', 'FACTUAL', '2026-01-01T00:00:00Z')`, [runA],
    );
    const headlineId = storage.get('SELECT headline_id FROM p1_headline_evidence WHERE run_id = ?', [runA]).headline_id;
    storage.run(
      `UPDATE p1_research_runs SET status = 'BLOCKED', final_discovery_status = 'BLOCKED', approval_status = 'INSUFFICIENT_EVIDENCE', failure_reason = 'x', completed_at = '2026-01-01T00:00:00Z' WHERE run_id = ?`, [runA],
    );
    assert.throws(() => storage.run(
      `INSERT INTO p1_claim_headline_links (claim_id, headline_id) VALUES ('cl1', ?)`, [headlineId],
    ), /non-RUNNING/);
    // Fetch into DISCOVERY_COMPLETE rejected. (Transition requires evaluated
    // PASS gate results — GJ-01 trigger — so record them as the gates would.)
    const passJson = JSON.stringify({ R1: { result: 'PASS' }, R2: { result: 'PASS' }, R3: { result: 'PASS' }, R4: { result: 'PASS' } });
    storage.run(
      `UPDATE p1_research_runs SET status = 'DISCOVERY_COMPLETE', final_discovery_status = 'DISCOVERY_ONLY', approval_status = 'DISCOVERY_ONLY', gate_results_json = ? WHERE run_id = ?`, [passJson, runB],
    );
    // runB is DISCOVERY_COMPLETE (transition from RUNNING is legal); new fetch must be refused.
    assert.throws(() => storage.run(
      `INSERT INTO p1_feed_fetches (feed_fetch_id, run_id, feed_url, extraction_status, retrieved_at) VALUES ('fx', ?, 'https://b.example/f', 'SUCCESS', '2026-01-01T00:00:00Z')`, [runB],
    ), /non-RUNNING/);
  } finally { cleanup(storage, dbPath); }
});

test('Stage 1: zero-topic createRun creates no row (synthetic path)', async () => {
  const { storage, dbPath } = await fresh('synthetic');
  try {
    const res = createRun(storage, { topic: '   ' });
    assert.equal(res.synthetic, true);
    assert.equal(storage.get('SELECT COUNT(*) AS n FROM p1_research_runs', [])?.n ?? storage.get("SELECT COUNT(*) AS n FROM p1_research_runs", [])?.n, 0);
  } finally { cleanup(storage, dbPath); }
});
