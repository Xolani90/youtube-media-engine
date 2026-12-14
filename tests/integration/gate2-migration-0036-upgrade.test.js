import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { evaluateGate2 } from '../../src/compliance/evaluator.js';
import { loadGate2Policy } from '../../src/compliance/policy.js';
import { runFinalCompliance } from '../../src/compliance/pipeline.js';
import { verifyGate2Pass } from '../../src/compliance/verify.js';
import { disposeGate2Review, DISPOSITION_OUTCOME } from '../../src/compliance/disposition.js';
import { recoverGate2Review, RECOVERY_OUTCOME } from '../../src/compliance/recovery.js';
import { runPublicationWithQc as runPublication } from '../helpers/publication-qc.js';
import { PublicationProvider } from '../../src/publication/PublicationProvider.js';
import { PUBLICATION_RESULT_STATUS } from '../../src/publication/constants.js';
import { config } from '../../src/config/index.js';
import { createGate2Fixture, uuid, nowISO } from '../helpers/gate2-rule-fixture.js';

/**
 * Migration 0036 on a database that already holds Gate 2 data written at
 * 0035 (legacy rows: no evaluation record). Disposable fixture databases only.
 */

const MIGRATION_0036 = '0036_gate2_evaluation_records_and_dispositions.sql';
const MIGRATION_0038 = '0044_p1_lifecycle_guards.sql'; // latest migration (update deliberately when one is added)
const ids = (s) => s.all('SELECT id FROM schema_migrations ORDER BY id').map((r) => r.id);
const stateOf = (fx) => fx.storage.get('SELECT state FROM content_versions WHERE id = ?', [fx.contentVersionId]).state;

/** A full Gate 2 fixture whose database stops at 0035; returns it plus an upgrade() that applies 0036. */
async function fixtureAt0035() {
  const realReaddir = fs.readdirSync;
  fs.readdirSync = function (dir, ...rest) {
    const out = realReaddir.call(this, dir, ...rest);
    return String(dir).endsWith(path.join('db', 'migrations')) ? out.filter((f) => f < '0036') : out;
  };
  let fx;
  try {
    fx = await createGate2Fixture();
  } finally {
    fs.readdirSync = realReaddir;
  }
  assert.equal(ids(fx.storage).at(-1), '0035_gate2_review_recoveries.sql');
  return fx;
}

/** A gate2_compliance_records row exactly as 0019-0035 code wrote it (no evaluation columns exist yet). */
function insertLegacyRecord(fx, decision) {
  const ev = evaluateGate2(fx.storage, fx.contentVersionId);
  const policy = loadGate2Policy();
  const b = ev.binding;
  const id = uuid();
  fx.storage.run(
    `INSERT INTO gate2_compliance_records
      (id, content_version_id, decision, policy_version, rule_ids_json, rule_results_json,
       bound_content_script_id, bound_script_id, bound_script_version, bound_production_script_id,
       bound_media_artifact_id, bound_artifact_checksum, bound_working_title, bound_viewer_promise,
       bound_metadata_json, evidence_json, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    [id, fx.contentVersionId, decision, policy.version, JSON.stringify(policy.ruleIds), JSON.stringify(ev.ruleResults),
      b.contentScriptId, b.scriptId, b.scriptVersion, b.productionScriptId, b.mediaArtifactId, b.artifactChecksum,
      b.workingTitle, b.viewerPromise, b.metadataJson, JSON.stringify(ev.evidence), nowISO()]
  );
  return id;
}

class Adapter extends PublicationProvider {
  constructor() { super(); this.calls = 0; }
  get id() { return 'youtube'; }
  async publish() { this.calls += 1; return { status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'youtube', providerItemId: 'VID', providerUrl: 'https://youtu.be/VID' }; }
}
async function publish(fx) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g2mig-auth-'));
  const file = path.join(dir, 'authorized.json');
  fs.writeFileSync(file, JSON.stringify([`publish:youtube:${fx.contentVersionId}`]));
  const saved = { p: config.authorizedExternalActionsPath, m: config.runMode, a: config.autonomousEnabled };
  Object.assign(config, { authorizedExternalActionsPath: file, runMode: 'LIVE', autonomousEnabled: true });
  const adapter = new Adapter();
  try {
    return { out: await runPublication({ storage: fx.storage, contentBriefId: fx.contentBriefId, adapter }), adapter };
  } finally {
    Object.assign(config, { authorizedExternalActionsPath: saved.p, runMode: saved.m, autonomousEnabled: saved.a });
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

test('0035 -> 0036 with an existing legacy PASS: data preserved, the legacy PASS stops authorizing, Gate 2 re-issues a verifiable PASS', async () => {
  const fx = await fixtureAt0035();
  try {
    const legacyId = insertLegacyRecord(fx, 'PASS');
    fx.storage.run("UPDATE content_versions SET state = 'FINAL_COMPLIANCE' WHERE id = ?", [fx.contentVersionId]);
    const tablesBefore = Object.fromEntries(['gate2_compliance_records', 'content_versions', 'media_artifacts', 'decision_log', 'gate2_review_recoveries']
      .map((t) => [t, fx.storage.get(`SELECT COUNT(*) n FROM ${t}`).n]));
    const legacyBefore = fx.storage.get('SELECT * FROM gate2_compliance_records WHERE id = ?', [legacyId]);

    await fx.storage.migrate();
    const appliedAfterUpgrade = ids(fx.storage);
    assert.ok(appliedAfterUpgrade.includes(MIGRATION_0036), '0036 applied');
    assert.equal(appliedAfterUpgrade.at(-1), MIGRATION_0038);
    for (const [t, n] of Object.entries(tablesBefore)) assert.equal(fx.storage.get(`SELECT COUNT(*) n FROM ${t}`).n, n, `${t} rows preserved`);
    const legacyAfter = fx.storage.get('SELECT * FROM gate2_compliance_records WHERE id = ?', [legacyId]);
    for (const k of Object.keys(legacyBefore)) assert.deepEqual(legacyAfter[k], legacyBefore[k], `legacy column ${k} unchanged`);
    assert.equal(legacyAfter.evaluation_json, null);
    assert.equal(legacyAfter.evaluation_digest, null);
    assert.equal(stateOf(fx), 'FINAL_COMPLIANCE');
    assert.deepEqual(fx.storage.all('PRAGMA foreign_key_check'), []);
    assert.equal(fx.storage.get('PRAGMA integrity_check').integrity_check, 'ok');

    // The legacy PASS is not authorizing at the real publication boundary.
    assert.equal(verifyGate2Pass(fx.storage, fx.contentVersionId).reason, 'EVALUATION_RECORD_ABSENT');
    const refused = await publish(fx);
    assert.equal(refused.out.outcome, 'GATE2_NOT_AUTHORIZING');
    assert.equal(refused.out.reason, 'EVALUATION_RECORD_ABSENT');
    assert.equal(refused.adapter.calls, 0);

    // The Gate 2 stage re-evaluates the FINAL_COMPLIANCE item and appends a record-bearing PASS; it then publishes.
    assert.equal(runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId }).outcome, 'PASS');
    const ok = await publish(fx);
    assert.equal(ok.out.outcome, 'PUBLISHED');
    assert.equal(ok.adapter.calls, 1);

    // Repeat migration run: no-op.
    const n = ids(fx.storage).length;
    await fx.storage.migrate();
    assert.equal(ids(fx.storage).length, n);
  } finally {
    fx.cleanup();
  }
});

test('0035 -> 0036 with an open legacy Gate 2 REVIEW: still locked after upgrade, then disposable or recoverable', async () => {
  for (const path_ of ['dispose', 'recover']) {
    const fx = await fixtureAt0035();
    try {
      fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['  ', fx.contentBriefId]);
      insertLegacyRecord(fx, 'REVIEW');
      fx.storage.run("UPDATE content_versions SET state = 'NEEDS_REVIEW' WHERE id = ?", [fx.contentVersionId]);
      assert.throws(() => fx.storage.run("UPDATE content_versions SET state = 'BLOCKED' WHERE id = ?", [fx.contentVersionId]), /recorded Gate 2 recovery/, 'locked at 0035');

      await fx.storage.migrate();
      const appliedAfterUpgrade = ids(fx.storage);
    assert.ok(appliedAfterUpgrade.includes(MIGRATION_0036), '0036 applied');
    assert.equal(appliedAfterUpgrade.at(-1), MIGRATION_0038);
      for (const s of ['FINAL_COMPLIANCE', 'BLOCKED', 'REJECTED']) {
        assert.throws(() => fx.storage.run('UPDATE content_versions SET state = ? WHERE id = ?', [s, fx.contentVersionId]), /recorded Gate 2 recovery or disposition/, `still locked after upgrade: ${s}`);
      }
      if (path_ === 'dispose') {
        assert.equal(disposeGate2Review({ storage: fx.storage, contentVersionId: fx.contentVersionId, disposition: 'BLOCKED', initiatedBy: 'reviewer', reason: 'legacy item closed' }).outcome, DISPOSITION_OUTCOME.DISPOSED);
        assert.equal(stateOf(fx), 'BLOCKED');
      } else {
        fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['You will understand the topic', fx.contentBriefId]);
        const out = recoverGate2Review({ storage: fx.storage, contentVersionId: fx.contentVersionId, initiatedBy: 'reviewer', reason: 'fixed' });
        assert.equal(out.outcome, RECOVERY_OUTCOME.RECOVERED);
        assert.equal(JSON.parse(out.record.evaluation_json).evaluation_sequence, 2, 'sequence counts the legacy record');
        assert.equal(verifyGate2Pass(fx.storage, fx.contentVersionId).authorizing, true);
      }
    } finally {
      fx.cleanup();
    }
  }
});
