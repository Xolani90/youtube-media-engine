// Provider-free runtime tests of the REAL finalizeProofRun() used by scripts/prove-fresh-autonomous-to-media.js.
// No autonomous pipeline, no providers, no network. Real fs + a real disposable SQLite DB; ffprobe is injected
// via retainDeps.probe (the helper's real probe contract is covered in tests/unit/proof-artifact-retention.test.js).
import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import Database from 'better-sqlite3';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { selectMediaArtifactForRetention } from '../../scripts/lib/retainProofArtifacts.js';
import {
  finalizeProofRun, combineExitCodes, reportUnexpectedError, resolveExitCode, EXIT_PRECEDENCE, FAILURE_CLASS, SUCCESS_LINE,
  EXIT_OK, PIPELINE_EXIT_CODE, RETENTION_EXIT_CODE, CLEANUP_EXIT_CODE, FINALIZATION_ERROR_EXIT_CODE
} from '../../scripts/lib/finalizeProofRun.js';

const sha = (b) => crypto.createHash('sha256').update(b).digest('hex');
const okProbe = async () => ({ streams: ['video', 'audio'], duration: 1.5 });
const bases = [];
after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });

async function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'fin-test-'));
  bases.push(base);
  const dir = path.join(base, 'ame-fresh-chain-AbC123');
  fs.mkdirSync(dir);
  const storage = new SqliteStorageDriver({ dbPath: path.join(dir, 'fresh.db') });
  await storage.migrate();
  const mp4 = path.join(dir, 'a.mp4'); const wav = path.join(dir, 'n.wav');
  fs.writeFileSync(mp4, 'synthetic-video'); fs.writeFileSync(wav, 'synthetic-audio');
  const lines = [];
  const base_ = {
    storage, dir, retentionRoot: path.join(base, 'keep'), pipelineOk: true, keepTmp: false,
    retentionSource: { artifact_path: mp4, artifact_checksum: sha('synthetic-video'), narration_path: wav },
    dependencies: { retainDeps: { probe: okProbe, getHead: async () => 'b'.repeat(40) } },
    log: (l) => lines.push(l)
  };
  return { base, dir, storage, mp4, wav, lines, args: (o = {}) => ({ ...base_, ...o, dependencies: { ...base_.dependencies, ...(o.dependencies ?? {}) } }) };
}
const joined = (s) => s.lines.join('\n');

test('success: close, retain, verify, remove temp dir, exit 0, success line only at the end', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args());
  assert.equal(r.exitCode, 0); assert.equal(r.status, 'PROVEN'); assert.equal(r.success, true);
  assert.equal(r.storageClose.closed, true); assert.equal(r.retentionVerified, true);
  assert.equal(r.cleanupEligible, true); assert.equal(r.tempDirRemoved, true);
  assert.equal(fs.existsSync(s.dir), false);
  assert.equal(r.evidence.retainedAvailable, true);
  assert.ok(fs.readdirSync(r.evidence.retainedDir).includes('manifest.json'));
  assert.equal(s.lines.at(-1), SUCCESS_LINE);
  assert.equal(s.lines.filter((l) => l.includes('PROVEN')).length, 1);
});

test('retention failure: checksum mismatch keeps temp dir, non-zero, no success line', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ retentionSource: { artifact_path: s.mp4, artifact_checksum: sha('other'), narration_path: s.wav } }));
  assert.equal(r.exitCode, RETENTION_EXIT_CODE); assert.equal(r.status, 'NOT_PRESERVED');
  assert.equal(r.retentionVerified, false); assert.equal(r.cleanupAttempted, false);
  assert.ok(fs.existsSync(s.dir) && fs.existsSync(s.mp4));
  assert.ok(!joined(s).includes(SUCCESS_LINE));
});

test('retention failure: missing required artifact (no retention source) keeps temp dir', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ retentionSource: null }));
  assert.equal(r.exitCode, RETENTION_EXIT_CODE); assert.ok(fs.existsSync(s.dir)); assert.ok(!joined(s).includes(SUCCESS_LINE));
});

test('retention failure: manifest write failure keeps temp dir', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ dependencies: { retainDeps: { probe: okProbe, writeFile: async () => { throw new Error('EIO'); } } } }));
  assert.equal(r.exitCode, RETENTION_EXIT_CODE); assert.ok(fs.existsSync(s.dir));
});

test('retention failure: non-empty WAL sidecar blocks cleanup (storage deliberately not closed)', async () => {
  const s = await setup();
  fs.writeFileSync(path.join(s.dir, 'fresh.db-wal'), 'unflushed');
  const r = await finalizeProofRun(s.args({ dependencies: { closeStorage: () => ({ closed: true }) } }));
  assert.equal(r.retentionVerified, false); assert.equal(r.exitCode, RETENTION_EXIT_CODE);
  assert.ok(fs.existsSync(s.dir));
  s.storage.close();
});

test('database close failure: recorded, evidence kept, exit 3', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ dependencies: { closeStorage: () => { throw new Error('busy'); } } }));
  assert.equal(r.storageClose.closed, false); assert.match(r.storageClose.error, /busy/);
  assert.equal(r.retentionVerified, false); assert.equal(r.exitCode, RETENTION_EXIT_CODE);
  assert.ok(fs.existsSync(s.dir)); assert.ok(!joined(s).includes(SUCCESS_LINE));
  s.storage.close();
});

test('a retainer that falsely certifies a failed close is still rejected (defense in depth)', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ dependencies: {
    closeStorage: () => ({ closed: false, error: 'x' }),
    retain: async () => ({ safeToClean: true, storageClose: { status: 'CLOSED' }, failures: [], dir: '/x' })
  } }));
  assert.equal(r.retentionVerified, false); assert.equal(r.exitCode, RETENTION_EXIT_CODE); assert.ok(fs.existsSync(s.dir));
  s.storage.close();
});

test('cleanup failure: evidence retained, removal attempted once, exit 4, accurate log', async () => {
  const s = await setup();
  let calls = 0;
  const r = await finalizeProofRun(s.args({ dependencies: { removeDir: () => { calls++; return { removed: false, error: 'EBUSY' }; } } }));
  assert.equal(calls, 1); assert.equal(r.exitCode, CLEANUP_EXIT_CODE); assert.equal(r.status, 'CLEANUP_FAILED');
  assert.equal(r.retentionVerified, true); assert.equal(r.tempDirRemoved, false);
  assert.match(joined(s), /CLEANUP FAILED[^\n]*EBUSY[^\n]*evidence IS retained/);
  assert.ok(!joined(s).includes(SUCCESS_LINE));
  assert.ok(fs.existsSync(r.evidence.retainedDir));
});

test('cleanup removeDir that throws is caught and reported as exit 4', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ dependencies: { removeDir: () => { throw new Error('EPERM'); } } }));
  assert.equal(r.exitCode, CLEANUP_EXIT_CODE); assert.match(r.cleanupError, /EPERM/);
});

test('unexpected exception in retention: unverified, exit 3, nothing deleted, no success', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ dependencies: { retain: async () => { throw new Error('boom'); } } }));
  assert.equal(r.exitCode, RETENTION_EXIT_CODE); assert.equal(r.retentionError, 'boom');
  assert.ok(fs.existsSync(s.dir)); assert.ok(!joined(s).includes(SUCCESS_LINE));
  assert.match(joined(s), /Retention failed: boom/);
});

test('invalid dir: storage is still closed exactly once, retention and cleanup never run, exit 5', async () => {
  for (const bad of [undefined, '', 42]) {
    const s = await setup();
    let closes = 0; let retains = 0; let removes = 0;
    const r = await finalizeProofRun(s.args({ dir: bad, dependencies: {
      closeStorage: (st) => { closes++; st.close(); return { closed: true }; },
      retain: async () => { retains++; return null; },
      removeDir: () => { removes++; return { removed: true }; }
    } }));
    assert.equal(closes, 1); assert.equal(retains, 0); assert.equal(removes, 0);
    assert.equal(r.storageClose.closed, true);
    assert.equal(r.exitCode, FINALIZATION_ERROR_EXIT_CODE); assert.equal(r.status, 'FINALIZATION_ERROR');
    assert.equal(r.cleanupAttempted, false); assert.equal(r.tempDirRemoved, false);
    assert.ok(!joined(s).includes(SUCCESS_LINE)); assert.ok(fs.existsSync(s.mp4));
    // the real handle really is closed: further use must throw
    assert.throws(() => s.storage.get('SELECT 1'));
  }
});

test('invalid dir with the real default closer: the SQLite handle is closed', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ dir: null, dependencies: {} }));
  assert.equal(r.storageClose.closed, true); assert.equal(r.exitCode, FINALIZATION_ERROR_EXIT_CODE);
  assert.throws(() => s.storage.get('SELECT 1'));
});

test('invalid dir AND close failure: both recorded, close failure logged, exit 5, nothing runs', async () => {
  const s = await setup();
  let retains = 0;
  const r = await finalizeProofRun(s.args({ dir: undefined, dependencies: { closeStorage: () => { throw new Error('locked'); }, retain: async () => { retains++; } } }));
  assert.equal(retains, 0); assert.equal(r.storageClose.closed, false); assert.match(r.storageClose.error, /locked/);
  assert.equal(r.exitCode, FINALIZATION_ERROR_EXIT_CODE);
  assert.ok(r.failureClasses.includes(FAILURE_CLASS.FINALIZATION_ERROR) && r.failureClasses.includes(FAILURE_CLASS.RETENTION_UNVERIFIED));
  assert.match(joined(s), /STORAGE CLOSE FAILED: locked/); assert.match(joined(s), /FINALIZATION ERROR: finalize_requires_dir/);
  s.storage.close();
});

test('close failure is logged on the normal path too', async () => {
  const s = await setup();
  await finalizeProofRun(s.args({ dependencies: { closeStorage: () => ({ closed: false, error: 'busy' }) } }));
  assert.match(joined(s), /STORAGE CLOSE FAILED: busy/);
  s.storage.close();
});

test('throwing log sink cannot alter the outcome', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ log: () => { throw new Error('log'); } }));
  assert.equal(r.exitCode, 0);
});

test('pipeline failure + good retention: exit 1, evidence retained, temp dir removed, not PROVEN', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ pipelineOk: false, pipelineFailureReason: 'asset checksum' }));
  assert.equal(r.exitCode, PIPELINE_EXIT_CODE); assert.equal(r.status, 'PIPELINE_FAILED');
  assert.equal(r.retentionVerified, true); assert.equal(r.success, false);
  assert.match(joined(s), /NOT PROVEN -- pipeline assertions FAILED \(asset checksum\)/);
  assert.ok(!joined(s).includes(SUCCESS_LINE));
});

test('pipelineOk must be exactly true', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ pipelineOk: 'yes' }));
  assert.equal(r.exitCode, PIPELINE_EXIT_CODE);
});

test('KEEP_TMP: retention verified, temp dir kept, exit 0 when pipeline passed', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ keepTmp: true }));
  assert.equal(r.exitCode, 0); assert.equal(r.retentionVerified, true);
  assert.equal(r.cleanupEligible, false); assert.equal(r.cleanupAttempted, false);
  assert.ok(fs.existsSync(s.dir)); assert.match(joined(s), /KEEP_TMP=1/);
});

test('precedence: 5 > 3 > 1 > 2 > 4; zero and junk are ignored; never lowers severity', () => {
  assert.deepEqual([...EXIT_PRECEDENCE], [5, 3, 1, 2, 4]);
  assert.equal(combineExitCodes(), 0);
  assert.equal(combineExitCodes(undefined, 0, 'x', null), 0);
  assert.equal(combineExitCodes(1, 4), 1);
  assert.equal(combineExitCodes(4, 1), 1);
  assert.equal(combineExitCodes(3, 4), 3);
  assert.equal(combineExitCodes(1, 3), 3);
  assert.equal(combineExitCodes(3, 5), 5);
  assert.equal(combineExitCodes(undefined, 3), 3);
  assert.equal(combineExitCodes(3, 1), 3);   // the outer handler's overwrite case
  assert.equal(combineExitCodes(77, 4), 77); // unknown non-zero ranks like a plain failure
  const C = FAILURE_CLASS;
  assert.equal(resolveExitCode([]), 0);
  assert.equal(resolveExitCode([C.CLEANUP_FAILED]), 4);
  assert.equal(resolveExitCode([C.CLEANUP_FAILED, C.PIPELINE_FAILED]), 1);
  assert.equal(resolveExitCode([C.PIPELINE_FAILED, C.RETENTION_UNVERIFIED]), 3);
  assert.equal(resolveExitCode([C.RETENTION_UNVERIFIED, C.FINALIZATION_ERROR]), 5);
});

test('combined failures: pipeline + retention failure => exit 3 and every class listed', async () => {
  const s = await setup();
  const r = await finalizeProofRun(s.args({ pipelineOk: false, dependencies: { retain: async () => { throw new Error('x'); } } }));
  assert.equal(r.exitCode, RETENTION_EXIT_CODE);
  assert.deepEqual(r.failureClasses, [FAILURE_CLASS.RETENTION_UNVERIFIED, FAILURE_CLASS.PIPELINE_FAILED]);
  assert.match(joined(s), /Failure classes \(all that applied\): retention_unverified, pipeline_failed/);
});

// ---- outer error handler (extracted pure function the script's main().catch() calls) ----
const run = (code, e = new Error('kaboom\nsecond line')) => {
  const proc = { exitCode: code }; const errs = [];
  const r = reportUnexpectedError(e, { proc, err: (l) => errs.push(l) });
  return { r, proc, errs };
};

test('outer handler: unexpected rejection with no prior code => 1 and reported (first line only)', () => {
  const { r, proc, errs } = run(undefined);
  assert.equal(r, 1); assert.equal(proc.exitCode, 1); assert.deepEqual(errs, ['UNEXPECTED: kaboom']);
});

test('outer handler: never lowers a more severe finalization code (3, 5) and never turns failure into success', () => {
  for (const [prior, expected] of [[3, 3], [5, 5], [1, 1], [4, 1], [2, 1], [0, 1], [undefined, 1]]) {
    const { proc } = run(prior);
    assert.equal(proc.exitCode, expected, `prior=${prior}`);
    assert.notEqual(proc.exitCode, 0);
  }
});

test('outer handler: non-Error rejections and a throwing error sink still yield non-zero', () => {
  assert.equal(run(undefined, 'plain string').proc.exitCode, 1);
  assert.equal(run(undefined, null).proc.exitCode, 1);
  const proc = { exitCode: 3 };
  assert.equal(reportUnexpectedError(new Error('x'), { proc, err: () => { throw new Error('sink'); } }), 3);
});

test('end to end of the exit-code merge: finalizer result 3 then outer rejection stays 3', async () => {
  const s = await setup();
  const fin = await finalizeProofRun(s.args({ retentionSource: null }));
  const proc = { exitCode: combineExitCodes(undefined, fin.exitCode) };
  reportUnexpectedError(new Error('late'), { proc, err: () => {} });
  assert.equal(proc.exitCode, RETENTION_EXIT_CODE);
});

// ---- real-schema coverage (audit v5): a REAL media_artifacts row, not a hand-built retentionSource ----------------
// Foreign keys are switched off ONLY to insert the row without building the whole production chain; the table, its
// column names and its UNIQUE(content_version_id) index are the real migrated schema.
function insertMediaRow(storage, { id, cv, mp4, wav }) {
  storage.db.pragma('foreign_keys = OFF');
  try {
    storage.run(
      `INSERT INTO media_artifacts (id, production_id, content_version_id, render_spec_json, render_spec_checksum, narration_path,
         narration_duration_seconds, artifact_path, artifact_checksum, duration_seconds, width, height, video_codec, audio_codec, created_at)
       VALUES (?, ?, ?, '{}', 'x', ?, 1.5, ?, ?, 1.5, 1280, 720, 'h264', 'aac', ?)`,
      [id, `prod-${id}`, cv, wav, mp4, sha(fs.readFileSync(mp4)), new Date().toISOString()]
    );
  } finally { storage.db.pragma('foreign_keys = ON'); }
}

test('real schema: a selected media_artifacts row drives retention end to end; the retained DB is a readable, consistent snapshot', async () => {
  const s = await setup();
  insertMediaRow(s.storage, { id: 'm1', cv: 'cv1', mp4: s.mp4, wav: s.wav });
  const sel = selectMediaArtifactForRetention(s.storage);
  assert.equal(sel.reason, null); assert.equal(sel.row.id, 'm1');
  const r = await finalizeProofRun(s.args({ retentionSource: sel.row }));
  assert.equal(r.exitCode, 0, joined(s)); assert.equal(r.retentionVerified, true); assert.equal(r.tempDirRemoved, true);
  const kept = fs.readdirSync(r.evidence.retainedDir);
  assert.deepEqual(kept.filter((f) => /-wal$|-shm$/.test(f)), [], 'no WAL/SHM sidecars in the retained evidence');
  // Inspect a COPY so the retained evidence itself is never touched by a reader.
  const copy = path.join(s.base, 'readback.db');
  fs.copyFileSync(path.join(r.evidence.retainedDir, 'fresh-db.db'), copy);
  const ro = new Database(copy, { readonly: true, fileMustExist: true });
  try {
    assert.equal(ro.pragma('integrity_check', { simple: true }), 'ok');
    assert.equal(ro.prepare('SELECT COUNT(*) AS n FROM media_artifacts').get().n, 1);
    assert.equal(ro.prepare('SELECT artifact_checksum AS c FROM media_artifacts').get().c, sha('synthetic-video'));
  } finally { ro.close(); }
});

test('real schema permits two media_artifacts rows (one per content_version): selection fails closed, exit 3, nothing deleted, no success', async () => {
  const s = await setup();
  const mp4b = path.join(s.dir, 'b.mp4'); const wavb = path.join(s.dir, 'b.wav');
  fs.writeFileSync(mp4b, 'synthetic-video-2'); fs.writeFileSync(wavb, 'synthetic-audio-2');
  insertMediaRow(s.storage, { id: 'm1', cv: 'cv1', mp4: s.mp4, wav: s.wav });
  insertMediaRow(s.storage, { id: 'm2', cv: 'cv2', mp4: mp4b, wav: wavb });
  const sel = selectMediaArtifactForRetention(s.storage);
  assert.equal(sel.row, null); assert.match(sel.reason, /rows=2/);
  const r = await finalizeProofRun(s.args({ retentionSource: sel.row }));
  assert.equal(r.exitCode, RETENTION_EXIT_CODE); assert.equal(r.status, 'NOT_PRESERVED'); assert.equal(r.success, false);
  assert.equal(r.tempDirRemoved, false); assert.equal(fs.existsSync(s.dir), true);
  assert.equal(r.cleanupAttempted, false);
  assert.equal(s.lines.includes(SUCCESS_LINE), false);
});
