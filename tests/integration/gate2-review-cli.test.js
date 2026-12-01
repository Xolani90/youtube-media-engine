import { describe, test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { runFinalCompliance } from '../../src/compliance/pipeline.js';
import { verifyGate2Pass } from '../../src/compliance/verify.js';
import { withGate2Fixture } from '../helpers/gate2-rule-fixture.js';

/**
 * Subprocess tests for the two Gate 2 review CLIs:
 *   scripts/dispose-gate2-review.js (reject/block, ADR-0032 A3)
 *   scripts/recover-gate2-review.js (recovery, ADR-0032 A2)
 * Every database is a disposable temp file passed via SQLITE_PATH.
 *
 * Isolation from the developer's local .env (same approach as
 * publisher-feeds-cli-entrypoint.test.js): src/config/index.js loads
 * <repo>/.env on import, which could point SQLITE_PATH at a real database.
 * The child gets only PATH, the explicit disposable SQLITE_PATH, and a
 * --import shim that makes loadEnvFile a no-op. The real .env is never read,
 * moved or modified.
 */

const root = path.resolve(fileURLToPath(new URL('../..', import.meta.url)));
const DISPOSE = path.join(root, 'scripts/dispose-gate2-review.js');
const RECOVER = path.join(root, 'scripts/recover-gate2-review.js');
const isolationDir = fs.mkdtempSync(path.join(os.tmpdir(), 'g2cli-iso-'));
const noEnvShim = path.join(isolationDir, 'no-env-file.mjs');
fs.writeFileSync(noEnvShim, 'process.loadEnvFile = () => {};\n');
after(() => fs.rmSync(isolationDir, { recursive: true, force: true }));

function cli(script, args, dbPath) {
  const env = { PATH: process.env.PATH, NODE_OPTIONS: `--import ${pathToFileURL(noEnvShim).href}`, SQLITE_PATH: dbPath };
  const r = spawnSync(process.execPath, [script, ...args], { cwd: root, encoding: 'utf8', env, timeout: 60000 });
  return { code: r.status, out: r.stdout, err: r.stderr };
}
const disposeArgs = (cv, { disposition = 'REJECTED', by = 'reviewer', reason = 'not fit to publish' } = {}) =>
  ['--content-version', cv, '--disposition', disposition, '--by', by, '--reason', reason];
const recoverArgs = (cv) => ['--content-version', cv, '--by', 'reviewer', '--reason', 'metadata fixed'];

const dbOf = (fx) => path.join(fx.dir, 'test.db');
const stateOf = (fx) => fx.storage.get('SELECT state FROM content_versions WHERE id = ?', [fx.contentVersionId]).state;
function inGate2Review(fx) {
  fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['  ', fx.contentBriefId]);
  assert.equal(runFinalCompliance({ storage: fx.storage, contentBriefId: fx.contentBriefId }).outcome, 'REVIEW');
  assert.equal(stateOf(fx), 'NEEDS_REVIEW');
}
const qualityGateReview = (fx) => fx.storage.run("UPDATE content_versions SET state = 'NEEDS_REVIEW' WHERE id = ?", [fx.contentVersionId]);
const fixIssue = (fx) => fx.storage.run('UPDATE content_briefs SET viewer_promise = ? WHERE id = ?', ['You will understand the topic', fx.contentBriefId]);
const count = (fx, table) => fx.storage.get(`SELECT COUNT(*) n FROM ${table} WHERE content_version_id = ?`, [fx.contentVersionId]).n;

/** A migrated disposable database that stops before `firstExcluded` (e.g. '0036'). */
async function dbBefore(firstExcluded) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'g2cli-old-'));
  const dbPath = path.join(dir, 'old.db');
  const realReaddir = fs.readdirSync;
  fs.readdirSync = function (d, ...rest) {
    const out = realReaddir.call(this, d, ...rest);
    return String(d).endsWith(path.join('db', 'migrations')) ? out.filter((f) => f < firstExcluded) : out;
  };
  try {
    const s = new SqliteStorageDriver({ dbPath });
    await s.migrate();
    s.close();
  } finally {
    fs.readdirSync = realReaddir;
  }
  return { dbPath, cleanup: () => fs.rmSync(dir, { recursive: true, force: true }) };
}

describe('scripts/dispose-gate2-review.js', () => {
  test('1. usage error (missing --reason) -> exit 2, nothing changed', async () => {
    await withGate2Fixture((fx) => {
      inGate2Review(fx);
      const r = cli(DISPOSE, disposeArgs(fx.contentVersionId).slice(0, 6), dbOf(fx));
      assert.equal(r.code, 2, r.err);
      assert.match(r.err, /usage: node scripts\/dispose-gate2-review\.js/);
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
      assert.equal(count(fx, 'gate2_review_dispositions'), 0);
    });
  });

  test('2. database without migration 0036 -> exit 2; a missing database is not created', async () => {
    const old = await dbBefore('0036');
    try {
      const r = cli(DISPOSE, disposeArgs('any-id'), old.dbPath);
      assert.equal(r.code, 2, r.err);
      assert.match(r.err, /does not have migration 0036_gate2_evaluation_records_and_dispositions\.sql/);
    } finally {
      old.cleanup();
    }
    const missing = path.join(isolationDir, 'no-such.db');
    const r2 = cli(DISPOSE, disposeArgs('any-id'), missing);
    assert.equal(r2.code, 2);
    assert.match(r2.err, /does not exist/);
    assert.equal(fs.existsSync(missing), false, 'no database file was created');
  });

  for (const disposition of ['REJECTED', 'BLOCKED']) {
    test(`3. open Gate 2 review -> ${disposition}, exit 0, ledger row, terminal`, async () => {
      await withGate2Fixture((fx) => {
        inGate2Review(fx);
        const r = cli(DISPOSE, disposeArgs(fx.contentVersionId, { disposition }), dbOf(fx));
        assert.equal(r.code, 0, r.err);
        assert.match(r.out, /outcome: DISPOSED/);
        assert.match(r.out, new RegExp(`state: NEEDS_REVIEW -> ${disposition}`));
        assert.equal(stateOf(fx), disposition);
        const row = fx.storage.get('SELECT * FROM gate2_review_dispositions WHERE content_version_id = ?', [fx.contentVersionId]);
        assert.equal(row.target_state, disposition);
        assert.equal(row.initiated_by, 'reviewer');
        assert.equal(row.reason, 'not fit to publish');
        assert.throws(() => fx.storage.run("UPDATE content_versions SET state = 'FINAL_COMPLIANCE' WHERE id = ?", [fx.contentVersionId]), /terminal/);
      });
    });
  }

  test('4. Quality Gate review -> exit 1 NOT_A_GATE2_REVIEW, nothing changed', async () => {
    await withGate2Fixture((fx) => {
      qualityGateReview(fx);
      const r = cli(DISPOSE, disposeArgs(fx.contentVersionId), dbOf(fx));
      assert.equal(r.code, 1, r.err);
      assert.match(r.out, /outcome: NOT_A_GATE2_REVIEW \(no_gate2_record\)/);
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
      assert.equal(count(fx, 'gate2_review_dispositions'), 0);
    });
  });

  test('5. invalid disposition value -> exit 2, nothing changed', async () => {
    await withGate2Fixture((fx) => {
      inGate2Review(fx);
      for (const bad of ['FINAL_COMPLIANCE', 'rejected', 'PUBLISHED']) {
        const r = cli(DISPOSE, disposeArgs(fx.contentVersionId, { disposition: bad }), dbOf(fx));
        assert.equal(r.code, 2, `${bad}: ${r.err}`);
        assert.match(r.err, /invalid --disposition/);
      }
      const blank = cli(DISPOSE, disposeArgs(fx.contentVersionId, { by: '   ' }), dbOf(fx));
      assert.equal(blank.code, 2, 'a blank --by is an invalid request');
      assert.match(blank.out, /outcome: INVALID_REQUEST/);
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
      assert.equal(count(fx, 'gate2_review_dispositions'), 0);
    });
  });

  test('6. second run on an already-disposed item -> exit 1 ALREADY_DISPOSED, ledger unchanged', async () => {
    await withGate2Fixture((fx) => {
      inGate2Review(fx);
      assert.equal(cli(DISPOSE, disposeArgs(fx.contentVersionId), dbOf(fx)).code, 0);
      const r = cli(DISPOSE, disposeArgs(fx.contentVersionId, { disposition: 'BLOCKED' }), dbOf(fx));
      assert.equal(r.code, 1, r.err);
      assert.match(r.out, /outcome: ALREADY_DISPOSED/);
      assert.equal(stateOf(fx), 'REJECTED');
      assert.equal(count(fx, 'gate2_review_dispositions'), 1);
    });
  });

  test('unknown content version -> exit 1 CONTENT_VERSION_NOT_FOUND', async () => {
    await withGate2Fixture((fx) => {
      const r = cli(DISPOSE, disposeArgs('00000000-0000-0000-0000-000000000000'), dbOf(fx));
      assert.equal(r.code, 1, r.err);
      assert.match(r.out, /outcome: CONTENT_VERSION_NOT_FOUND/);
    });
  });
});

describe('scripts/recover-gate2-review.js', () => {
  test('usage error -> exit 2', async () => {
    await withGate2Fixture((fx) => {
      const r = cli(RECOVER, ['--content-version', fx.contentVersionId], dbOf(fx));
      assert.equal(r.code, 2, r.err);
      assert.match(r.err, /usage: node scripts\/recover-gate2-review\.js/);
    });
  });

  test('database without migration 0035 -> exit 2', async () => {
    const old = await dbBefore('0035');
    try {
      const r = cli(RECOVER, recoverArgs('any-id'), old.dbPath);
      assert.equal(r.code, 2, r.err);
      assert.match(r.err, /no gate2_review_recoveries table/);
    } finally {
      old.cleanup();
    }
  });

  test('missing database -> exit 2 and no database file is created (defect fixed: it used to create an empty one)', () => {
    const missing = path.join(isolationDir, 'recover-typo.db');
    const r = cli(RECOVER, recoverArgs('any-id'), missing);
    assert.equal(r.code, 2, r.err);
    assert.match(r.err, /does not exist/);
    for (const suffix of ['', '-wal', '-shm']) assert.equal(fs.existsSync(`${missing}${suffix}`), false, `no ${suffix || 'db'} file created`);
  });

  test('issue not fixed -> exit 1 UNRESOLVED, per-rule results printed, state and records unchanged', async () => {
    await withGate2Fixture((fx) => {
      inGate2Review(fx);
      const records = count(fx, 'gate2_compliance_records');
      const r = cli(RECOVER, recoverArgs(fx.contentVersionId), dbOf(fx));
      assert.equal(r.code, 1, r.err);
      assert.match(r.out, /outcome: UNRESOLVED \(OVERALL_REVIEW\)/);
      assert.match(r.out, /GC-003: REVIEW -- METADATA_MISSING_OR_BLANK_VIEWER_PROMISE/);
      assert.equal(stateOf(fx), 'NEEDS_REVIEW');
      assert.equal(count(fx, 'gate2_compliance_records'), records);
      assert.equal(fx.storage.get("SELECT outcome FROM gate2_review_recoveries WHERE content_version_id = ?", [fx.contentVersionId]).outcome, 'UNRESOLVED');
    });
  });

  test('issue fixed -> exit 0 RECOVERED, FINAL_COMPLIANCE, and the new PASS verifies', async () => {
    await withGate2Fixture((fx) => {
      inGate2Review(fx);
      fixIssue(fx);
      const r = cli(RECOVER, recoverArgs(fx.contentVersionId), dbOf(fx));
      assert.equal(r.code, 0, r.err);
      assert.match(r.out, /outcome: RECOVERED/);
      assert.match(r.out, /GC-001: PASS/);
      assert.equal(stateOf(fx), 'FINAL_COMPLIANCE');
      assert.equal(verifyGate2Pass(fx.storage, fx.contentVersionId).authorizing, true);
    });
  });

  test('Quality Gate review -> exit 1 NOT_A_GATE2_REVIEW; disposed item -> exit 1 NOT_IN_NEEDS_REVIEW', async () => {
    await withGate2Fixture((fx) => {
      qualityGateReview(fx);
      const r = cli(RECOVER, recoverArgs(fx.contentVersionId), dbOf(fx));
      assert.equal(r.code, 1, r.err);
      assert.match(r.out, /outcome: NOT_A_GATE2_REVIEW/);
    });
    await withGate2Fixture((fx) => {
      inGate2Review(fx);
      assert.equal(cli(DISPOSE, disposeArgs(fx.contentVersionId), dbOf(fx)).code, 0);
      fixIssue(fx);
      const r = cli(RECOVER, recoverArgs(fx.contentVersionId), dbOf(fx));
      assert.equal(r.code, 1, r.err);
      assert.match(r.out, /outcome: NOT_IN_NEEDS_REVIEW \(state_REJECTED\)/);
      assert.equal(stateOf(fx), 'REJECTED');
    });
  });
});
