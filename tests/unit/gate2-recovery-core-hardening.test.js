import { describe, test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { evaluateGate2 } from '../../src/compliance/evaluator.js';
import { runFinalCompliance } from '../../src/compliance/pipeline.js';
import { recoverGate2Review, RECOVERY_OUTCOME } from '../../src/compliance/recovery.js';
import { validateLinkBasis, BASIS_FAILURE } from '../../src/compliance/provenanceBasis.js';
import {
  withGate2Fixture, addDecisionLog, insertClaim, insertSource, insertResearchProject, uuid, nowISO
} from '../helpers/gate2-rule-fixture.js';

/**
 * Regression tests for defects found reviewing the Gate 2 recovery core
 * (ADR-0032 amendments A1/A2):
 *  - basis-stamped links skipped the research-project scope check that legacy
 *    links are held to;
 *  - INSERT OR REPLACE / DELETE could silently replace or drop a basis link;
 *  - INSERT OR REPLACE (or DELETE + re-INSERT) on content_versions left an
 *    open Gate 2 NEEDS_REVIEW without a recorded recovery.
 * Plus migration 0034/0035 upgrade from a database at 0033.
 */

const QUOTE = 'API pricing begins at two dollars per million tokens.';
const CONTENT = `Intro. ${QUOTE} Outro.`;
const sha = (t) => crypto.createHash('sha256').update(t, 'utf8').digest('hex');
const gc5 = (fx) => evaluateGate2(fx.storage, fx.contentVersionId).ruleResults.find((r) => r.rule_id === 'GC-005');

function keyClaim(fx, sourceProjectId = fx.researchProjectId) {
  const claimId = insertClaim(fx.storage, fx.researchProjectId);
  const sourceId = insertSource(fx.storage, sourceProjectId);
  fx.storage.run('UPDATE sources SET content = ? WHERE id = ?', [CONTENT, sourceId]);
  fx.storage.run('UPDATE content_briefs SET key_claims = ? WHERE id = ?', [JSON.stringify([claimId]), fx.contentBriefId]);
  return { claimId, sourceId };
}
const extracted = (fx, sourceId) => addDecisionLog(fx.storage, { subjectType: 'source', subjectId: sourceId, stage: 'CLAIM_EXTRACTION', decision: 'EXTRACTED' });
function verification(fx, claimId, sourceId) {
  const id = uuid();
  fx.storage.run(
    `INSERT INTO decision_log (id, run_id, subject_type, subject_id, decision, reason, config_snapshot, created_at, stage)
     VALUES (?, NULL, 'claim', ?, 'SUPPORTS', 'quote_validated', ?, ?, 'EVIDENCE_VERIFICATION')`,
    [id, claimId, JSON.stringify({ sourceId, quote: QUOTE, quoteAccepted: true }), nowISO()]
  );
  return id;
}
function link(fx, { claimId, sourceId, role = 'corroborating', basis = null, decisionId = null, verb = 'INSERT', id = uuid() }) {
  fx.storage.run(
    `${verb} INTO claim_sources (id, claim_id, source_id, role, created_at, basis, basis_decision_id, source_content_sha256)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, claimId, sourceId, role, nowISO(), basis, decisionId, basis ? sha(CONTENT) : null]
  );
  return id;
}

describe('basis-stamped links are held to the research-project scope', () => {
  test('EXTRACTION link to a source in another research project -> REVIEW SOURCE_OUTSIDE_RESEARCH_PROJECT', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = keyClaim(fx, insertResearchProject(fx.storage));
      link(fx, { claimId, sourceId, role: 'primary', basis: 'EXTRACTION', decisionId: extracted(fx, sourceId) });
      const r = gc5(fx);
      assert.equal(r.result, 'REVIEW');
      assert.ok(r.reason.includes(`LINK_BASIS_INVALID_${claimId}_${sourceId}_SOURCE_OUTSIDE_RESEARCH_PROJECT`), r.reason);
    });
  });

  test('EVIDENCE_VERIFICATION link to a source in another research project -> REVIEW SOURCE_OUTSIDE_RESEARCH_PROJECT', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = keyClaim(fx, insertResearchProject(fx.storage));
      link(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, claimId, sourceId) });
      const r = gc5(fx);
      assert.equal(r.result, 'REVIEW');
      assert.ok(r.reason.includes('SOURCE_OUTSIDE_RESEARCH_PROJECT'), r.reason);
    });
  });

  test('the same in-project link still PASSes; the validator only scopes when given a project', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = keyClaim(fx);
      link(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, claimId, sourceId) });
      assert.equal(gc5(fx).result, 'PASS');
      const row = fx.storage.get('SELECT * FROM claim_sources WHERE claim_id = ?', [claimId]);
      assert.equal(validateLinkBasis(fx.storage, row, { researchProjectId: uuid() }).code, BASIS_FAILURE.SOURCE_OUTSIDE_RESEARCH_PROJECT);
      assert.equal(validateLinkBasis(fx.storage, row).ok, true);
    });
  });
});

describe('basis-stamped links cannot be replaced or deleted', () => {
  test('INSERT OR REPLACE cannot clear a basis link or stamp a legacy one; legacy-on-legacy is unchanged', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = keyClaim(fx);
      const d = verification(fx, claimId, sourceId);
      link(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: d });
      assert.throws(() => link(fx, { claimId, sourceId, verb: 'INSERT OR REPLACE' }), /UNIQUE constraint failed: claim_sources basis links are write-once/);
      assert.deepEqual(
        fx.storage.all('SELECT basis, basis_decision_id FROM claim_sources WHERE claim_id = ?', [claimId]),
        [{ basis: 'EVIDENCE_VERIFICATION', basis_decision_id: d }]
      );

      const legacy = link(fx, { claimId, sourceId, role: 'primary' });
      assert.throws(() => link(fx, { claimId, sourceId, role: 'primary', basis: 'EXTRACTION', decisionId: extracted(fx, sourceId), verb: 'INSERT OR REPLACE' }), /write-once/);
      assert.throws(() => link(fx, { claimId: insertClaim(fx.storage, fx.researchProjectId), sourceId, basis: 'EXTRACTION', decisionId: uuid(), verb: 'INSERT OR REPLACE', id: legacy }), /write-once/, 'conflict on the primary key is caught too');
      link(fx, { claimId, sourceId, role: 'primary', verb: 'INSERT OR REPLACE' });
      assert.equal(fx.storage.get("SELECT COUNT(*) n FROM claim_sources WHERE claim_id = ? AND role = 'primary' AND basis IS NULL", [claimId]).n, 1);
    });
  });

  test('a plain duplicate INSERT is still reported as a UNIQUE failure (research treats it as ALREADY_LINKED)', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = keyClaim(fx);
      link(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, claimId, sourceId) });
      assert.throws(() => link(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, claimId, sourceId) }), /UNIQUE constraint failed/);
    });
  });

  test('deleting a basis link is refused (so an invalid sibling cannot be dropped to flip GC-005); legacy delete unchanged', async () => {
    await withGate2Fixture((fx) => {
      const { claimId, sourceId } = keyClaim(fx);
      link(fx, { claimId, sourceId, basis: 'EVIDENCE_VERIFICATION', decisionId: verification(fx, claimId, sourceId) });
      const other = insertSource(fx.storage, fx.researchProjectId);
      const bad = link(fx, { claimId, sourceId: other, role: 'primary', basis: 'EXTRACTION', decisionId: uuid() });
      assert.equal(gc5(fx).result, 'REVIEW');
      assert.throws(() => fx.storage.run('DELETE FROM claim_sources WHERE id = ?', [bad]), /cannot be deleted/);
      assert.equal(gc5(fx).result, 'REVIEW');
      const legacy = link(fx, { claimId, sourceId: other, role: 'contradicting' });
      fx.storage.run('DELETE FROM claim_sources WHERE id = ?', [legacy]);
    });
  });
});

describe('Gate 2 NEEDS_REVIEW cannot be left by re-inserting the content_versions row', () => {
  const stateOf = (fx) => fx.storage.get('SELECT state FROM content_versions WHERE id = ?', [fx.contentVersionId]).state;
  function inReview(fx) {
    fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['  ', fx.contentBriefId]);
    assert.equal(runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId }).outcome, 'REVIEW');
    assert.equal(stateOf(fx), 'NEEDS_REVIEW');
  }
  function reinsert(fx, state, verb) {
    const row = { ...fx.storage.get('SELECT * FROM content_versions WHERE id = ?', [fx.contentVersionId]), state };
    const cols = Object.keys(row);
    fx.storage.run(`${verb} INTO content_versions (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => row[c]));
  }

  test('INSERT OR REPLACE to any other state is refused while the Gate 2 review is open', async () => {
    await withGate2Fixture((fx) => {
      inReview(fx);
      for (const target of ['FINAL_COMPLIANCE', 'PUBLISHED', 'BLOCKED', 'PRODUCED']) {
        assert.throws(() => reinsert(fx, target, 'INSERT OR REPLACE'), /recorded Gate 2 recovery/, target);
      }
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
    });
  });

  test('DELETE + re-INSERT with foreign keys off is refused too', async () => {
    await withGate2Fixture((fx) => {
      inReview(fx);
      const row = fx.storage.get('SELECT * FROM content_versions WHERE id = ?', [fx.contentVersionId]);
      fx.storage.db.pragma('foreign_keys = OFF');
      try {
        fx.storage.run('DELETE FROM content_versions WHERE id = ?', [fx.contentVersionId]);
        const cols = Object.keys(row);
        assert.throws(
          () => fx.storage.run(`INSERT INTO content_versions (${cols.join(', ')}) VALUES (${cols.map(() => '?').join(', ')})`, cols.map((c) => (c === 'state' ? 'FINAL_COMPLIANCE' : row[c]))),
          /recorded Gate 2 recovery/
        );
      } finally {
        fx.storage.db.pragma('foreign_keys = ON');
      }
    });
  });

  test('not trapped: Quality Gate origin, and a Gate 2 review that was properly recovered', async () => {
    await withGate2Fixture((fx) => {
      fx.storage.run("UPDATE content_versions SET state = 'NEEDS_REVIEW' WHERE id = ?", [fx.contentVersionId]);
      reinsert(fx, 'BLOCKED', 'INSERT OR REPLACE');
      assert.equal(stateOf(fx), 'BLOCKED', 'no Gate 2 record: unchanged pre-0035 behaviour');
    });
    await withGate2Fixture((fx) => {
      inReview(fx);
      fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['You will understand the topic', fx.contentBriefId]);
      assert.equal(recoverGate2Review({ storage: fx.storage, contentVersionId: fx.contentVersionId, initiatedBy: 'reviewer', reason: 'fixed' }).outcome, RECOVERY_OUTCOME.RECOVERED);
      reinsert(fx, 'FINAL_COMPLIANCE', 'INSERT OR REPLACE');
      assert.equal(stateOf(fx), 'FINAL_COMPLIANCE');
    });
  });
});

describe('migrations 0034, 0035 and 0036 on a database upgraded from 0033', () => {
  test('applies only 0034-0036, keeps legacy links NULL-basis and locked, and a re-run is a no-op', async () => {
    const dbPath = path.join(os.tmpdir(), `gate2-upgrade-${Date.now()}-${Math.random()}.db`);
    const realReaddir = fs.readdirSync;
    const ids = (s) => s.all('SELECT id FROM schema_migrations ORDER BY id').map((r) => r.id);
    let storage;
    try {
      fs.readdirSync = function (dir, ...rest) {
        const out = realReaddir.call(this, dir, ...rest);
        return String(dir).endsWith(path.join('db', 'migrations')) ? out.filter((f) => f < '0034') : out;
      };
      storage = new SqliteStorageDriver({ dbPath });
      await storage.migrate();
      fs.readdirSync = realReaddir;
      assert.equal(ids(storage).at(-1), '0033_analytics_audience_snapshots.sql');

      const now = nowISO();
      const [opp, rp, claim, source, linkId] = [uuid(), uuid(), uuid(), uuid(), uuid()];
      storage.run("INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'T', 'rss', ?, 'NEW')", [opp, now]);
      storage.run("INSERT INTO research_projects (id, opportunity_id, status, created_at) VALUES (?, ?, 'RESEARCH_COMPLETE', ?)", [rp, opp, now]);
      storage.run("INSERT INTO claims (id, research_project_id, claim, claim_type, created_at) VALUES (?, ?, 'c', 'FACT', ?)", [claim, rp, now]);
      storage.run("INSERT INTO sources (id, research_project_id, url, content, retrieved_at) VALUES (?, ?, 'https://x.test', 'body', ?)", [source, rp, now]);
      storage.run("INSERT INTO claim_sources (id, claim_id, source_id, role, created_at) VALUES (?, ?, ?, 'primary', ?)", [linkId, claim, source, now]);
      const before = ids(storage).length;

      await storage.migrate();
      assert.deepEqual(ids(storage).slice(before), ['0034_claim_sources_basis.sql', '0035_gate2_review_recoveries.sql', '0036_gate2_evaluation_records_and_dispositions.sql', '0037_publication_attempt_ownership.sql', '0038_publication_snapshots_and_attempt_history.sql', '0039_cost_accounting.sql', '0040_provider_calls_guards.sql', '0041_p1_discovery_runs_feeds_audit.sql', '0042_p1_discovery_items_headline_evidence.sql', '0043_p1_candidate_claims_headline_links.sql', '0044_p1_lifecycle_guards.sql']);
      const objects = storage.all("SELECT name FROM sqlite_master WHERE name IN ('gate2_review_dispositions', 'gate2_compliance_records_evaluation_required', 'content_versions_gate2_disposition_terminal', 'content_versions_gate2_disposition_insert_guard') ORDER BY name").map((r) => r.name);
      assert.equal(objects.length, 4, `0036 objects present: ${objects}`);
      assert.match(storage.get("SELECT sql FROM sqlite_master WHERE name = 'content_versions_needs_review_exit_guard'").sql, /gate2_review_dispositions/, 'the 0035 exit guard was replaced by the 0036 version');
      assert.ok(storage.all('PRAGMA table_info(gate2_compliance_records)').some((c) => c.name === 'evaluation_digest'));
      assert.deepEqual(
        storage.get('SELECT role, basis, basis_decision_id, source_content_sha256 FROM claim_sources WHERE id = ?', [linkId]),
        { role: 'primary', basis: null, basis_decision_id: null, source_content_sha256: null }
      );
      assert.throws(() => storage.run("UPDATE claim_sources SET basis = 'EXTRACTION', basis_decision_id = 'd', source_content_sha256 = ? WHERE id = ?", [sha('body'), linkId]), /write-once/);
      assert.deepEqual(storage.all('PRAGMA foreign_key_check'), []);

      const after = ids(storage).length;
      await storage.migrate();
      assert.equal(ids(storage).length, after);
    } finally {
      fs.readdirSync = realReaddir;
      storage?.close();
      for (const s of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${s}`, { force: true });
    }
  });
});
