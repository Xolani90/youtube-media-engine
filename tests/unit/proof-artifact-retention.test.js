import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  retainProofArtifacts, sha256File, ffprobeVideo, validateProbe, isSameOrInside,
  closeStorageSafely, selectMediaArtifactForRetention, verifyManifest, deriveSafety, shouldRemoveTempDir,
  isRetentionVerified, removeDisposableDir, RETENTION_EXIT_CODE, CLEANUP_EXIT_CODE
} from '../../scripts/lib/retainProofArtifacts.js';

const sha = (buf) => crypto.createHash('sha256').update(buf).digest('hex');
const okProbe = async () => ({ streams: ['video', 'audio'], duration: 1.5 });
let n = 0;
const bases = [];
after(() => { for (const b of bases) fs.rmSync(b, { recursive: true, force: true }); });

function setup() {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'ret-test-'));
  bases.push(base);
  const temp = path.join(base, 'tmp');
  const keep = path.join(base, 'keep');
  fs.mkdirSync(temp);
  fs.writeFileSync(path.join(temp, 'a.mp4'), 'video-bytes');
  fs.writeFileSync(path.join(temp, 'n.wav'), 'audio-bytes');
  fs.writeFileSync(path.join(temp, 'fresh.db'), 'db-bytes');
  const files = () => [
    { label: 'artifact', path: path.join(temp, 'a.mp4'), video: true, required: true, expectedSha256: sha('video-bytes'), requireExpectedSha256: true },
    { label: 'narration', path: path.join(temp, 'n.wav'), required: true },
    { label: 'fresh-db', path: path.join(temp, 'fresh.db'), required: true, requireInsideTempDir: true, sidecarSuffixes: ['-wal', '-shm'] }
  ];
  const run = (over = {}) => retainProofArtifacts({
    runId: `run-${++n}`, tempDir: temp, retentionRoot: keep, files: files(), storageClose: { closed: true },
    deps: { probe: okProbe, getHead: async () => 'a'.repeat(40), now: () => new Date('2026-11-03T00:00:00Z') }, ...over
  });
  return { base, temp, keep, files, run };
}
const entry = (r, label) => r.entries.find((e) => e.label === label);

test('all required artifacts verified => safeToClean, manifest has provenance and separate checksum fields', async () => {
  const s = setup();
  const r = await s.run({ runId: 'ok-run' });
  assert.equal(r.safeToClean, true, JSON.stringify(r.failures));
  const m = JSON.parse(fs.readFileSync(path.join(r.dir, 'manifest.json'), 'utf8'));
  assert.equal(m.runId, 'ok-run');
  assert.equal(m.timestamp, '2026-11-03T00:00:00.000Z');
  assert.equal(m.repositoryHead, 'a'.repeat(40));
  assert.equal(m.entries.length, 3);
  const a = m.entries.find((e) => e.label === 'artifact');
  assert.equal(a.status, 'VERIFIED');
  assert.equal(a.sourceSha256, sha('video-bytes'));
  assert.equal(a.expectedSha256, sha('video-bytes'));
  assert.equal(a.retainedSha256, sha('video-bytes'));
  assert.equal(a.sourceRetainedMatch, true);
  assert.equal(a.expectedChecksumMatch, true);
  assert.equal(a.expectedChecksumStatus, 'VERIFIED');
  assert.equal(a.sourceBytes, 11); assert.equal(a.retainedBytes, 11);
  assert.ok(a.source.endsWith('a.mp4') && a.retained.endsWith('artifact.mp4'));
  assert.equal(fs.readFileSync(path.join(r.dir, 'artifact.mp4'), 'utf8'), 'video-bytes');
  assert.ok(!isSameOrInside(r.dir, s.temp));
});

test('missing required database blocks cleanup', async () => {
  const s = setup(); fs.rmSync(path.join(s.temp, 'fresh.db'));
  const r = await s.run();
  assert.equal(r.safeToClean, false);
  assert.equal(entry(r, 'fresh-db').status, 'SOURCE_MISSING');
});

test('missing required narration blocks cleanup (narration is mandatory: media_artifacts.narration_path NOT NULL)', async () => {
  const s = setup(); fs.rmSync(path.join(s.temp, 'n.wav'));
  const r = await s.run();
  assert.equal(r.safeToClean, false);
  assert.equal(entry(r, 'narration').status, 'SOURCE_MISSING');
});

test('missing expected checksum is reported UNAVAILABLE (not a verified match)', async () => {
  const s = setup();
  const r = await s.run();
  const d = entry(r, 'fresh-db');
  assert.equal(d.expectedSha256, null);
  assert.equal(d.expectedChecksumMatch, null);
  assert.equal(d.expectedChecksumStatus, 'UNAVAILABLE');
  assert.equal(d.status, 'VERIFIED');           // allowed: no recorded checksum exists for the db
  assert.equal(d.sourceRetainedMatch, true);    // ...but source/retained comparison still ran
});

test('expected checksum REQUIRED but unavailable blocks cleanup', async () => {
  const s = setup();
  const files = s.files(); delete files[0].expectedSha256;
  const r = await s.run({ files });
  assert.equal(r.safeToClean, false);
  assert.equal(entry(r, 'artifact').expectedChecksumStatus, 'UNAVAILABLE');
  assert.match(entry(r, 'artifact').failureReason, /expected_checksum_unavailable/);
});

test('expected checksum mismatch blocks cleanup', async () => {
  const s = setup();
  const files = s.files(); files[0].expectedSha256 = sha('something else');
  const r = await s.run({ files });
  assert.equal(r.safeToClean, false);
  const a = entry(r, 'artifact');
  assert.equal(a.expectedChecksumMatch, false);
  assert.equal(a.expectedChecksumStatus, 'MISMATCH');
  assert.equal(a.sourceRetainedMatch, true);
});

test('malformed expected checksum is a mismatch, not a pass', async () => {
  const s = setup();
  const files = s.files(); files[0].expectedSha256 = 'deadbeef';
  const r = await s.run({ files });
  assert.equal(r.safeToClean, false);
  assert.equal(entry(r, 'artifact').expectedChecksumStatus, 'MISMATCH');
});

test('source/retained checksum mismatch blocks cleanup', async () => {
  const s = setup();
  const copyFile = async (src, dst) => { fs.writeFileSync(dst, 'corrupted!!'); };   // same size, different bytes
  const r = await s.run({ deps: { probe: okProbe, copyFile } });
  assert.equal(r.safeToClean, false);
  const a = entry(r, 'artifact');
  assert.equal(a.sourceRetainedMatch, false);
  assert.notEqual(a.sourceSha256, a.retainedSha256);
});

test('source/retained mismatch alone (no recorded checksum available) blocks cleanup', async () => {
  const s = setup();
  const copyFile = async (src, dst) => { if (src.endsWith('n.wav')) fs.writeFileSync(dst, 'AUDIO-BYTES'); else fs.copyFileSync(src, dst); };
  const r = await s.run({ deps: { probe: okProbe, copyFile } });
  assert.equal(r.safeToClean, false);
  const nrt = entry(r, 'narration');
  assert.equal(nrt.expectedChecksumStatus, 'UNAVAILABLE');
  assert.equal(nrt.sourceRetainedMatch, false);
  assert.match(nrt.failureReason, /source_retained_checksum_mismatch/);
});

test('copy failure blocks cleanup', async () => {
  const s = setup();
  const copyFile = async () => { throw new Error('ENOSPC: no space left'); };
  const r = await s.run({ deps: { probe: okProbe, copyFile } });
  assert.equal(r.safeToClean, false);
  assert.equal(entry(r, 'artifact').status, 'COPY_FAILED');
});

test('partial failure (one artifact copy fails) never yields safeToClean', async () => {
  const s = setup();
  let calls = 0;
  const copyFile = async (src, dst) => { if (++calls === 3) throw new Error('boom'); fs.copyFileSync(src, dst); };
  const r = await s.run({ deps: { probe: okProbe, copyFile } });
  assert.equal(r.safeToClean, false);
  assert.equal(r.entries.filter((e) => e.status === 'VERIFIED').length, 2);
});

test('ffprobe failure blocks cleanup', async () => {
  const s = setup();
  for (const probe of [async () => ({ streams: [], duration: NaN, error: 'ffprobe: not found' }), async () => { throw new Error('spawn ENOENT'); }]) {
    const r = await s.run({ deps: { probe } });
    assert.equal(r.safeToClean, false);
    assert.match(entry(r, 'artifact').failureReason, /ffprobe_failed/);
  }
});

test('ffprobe timeout blocks cleanup and does not throw', async () => {
  const s = setup();
  const r = await s.run({ deps: { probe: async () => ({ streams: [], duration: NaN, timedOut: true }) } });
  assert.equal(r.safeToClean, false);
  assert.match(entry(r, 'artifact').failureReason, /probe_timeout/);
  assert.equal(entry(r, 'artifact').ffprobe.timedOut, true);
});

test('default ffprobe passes a bounded timeout and maps a kill to timedOut', async () => {
  let seen;
  const timedOutExec = (cmd, args, opts, cb) => { seen = opts; const e = new Error('Command failed'); e.killed = true; e.signal = 'SIGKILL'; cb(e, '', ''); };
  const p = await ffprobeVideo('x.mp4', { timeoutMs: 1234, execFileImpl: timedOutExec });
  assert.equal(seen.timeout, 1234);
  assert.equal(seen.killSignal, 'SIGKILL');
  assert.equal(p.timedOut, true);
  assert.equal(validateProbe(p).ok, false);
  const thrown = await ffprobeVideo('x.mp4', { execFileImpl: () => { throw new Error('ENOENT'); } });
  assert.equal(validateProbe(thrown).ok, false);
  const good = await ffprobeVideo('x.mp4', { execFileImpl: (c, a, o, cb) => cb(null, JSON.stringify({ streams: [{ codec_type: 'video' }, { codec_type: 'audio' }], format: { duration: '3.2' } })) });
  assert.deepEqual(validateProbe(good), { ok: true });
});

test('probe validation: needs video + audio + positive finite duration', () => {
  assert.equal(validateProbe({ streams: ['video'], duration: 1 }).reason, 'no_audio_stream');
  assert.equal(validateProbe({ streams: ['audio'], duration: 1 }).reason, 'no_video_stream');
  for (const d of [0, -1, NaN, Infinity, undefined, '1.5']) assert.equal(validateProbe({ streams: ['video', 'audio'], duration: d }).reason, 'invalid_duration', String(d));
  assert.equal(validateProbe({ streams: ['video', 'audio'], duration: 0.01 }).ok, true);
});

test('retained video with zero duration blocks cleanup', async () => {
  const s = setup();
  const r = await s.run({ deps: { probe: async () => ({ streams: ['video', 'audio'], duration: 0 }) } });
  assert.equal(r.safeToClean, false);
  assert.match(entry(r, 'artifact').failureReason, /invalid_duration/);
});

test('invalid runId is rejected before any path is built', async () => {
  const s = setup();
  for (const bad of ['', '..', '../escape', 'a/b', 'a\\b', '.hidden', 'x'.repeat(200), 'a..b', null, undefined, 42, 'a b']) {
    const r = await s.run({ runId: bad });
    assert.equal(r.safeToClean, false, String(bad));
    assert.equal(r.reason, 'invalid_run_id', String(bad));
  }
  assert.equal(fs.existsSync(s.keep), false, 'nothing may be created for a rejected runId');
});

test('invalid or duplicate labels are rejected', async () => {
  const s = setup();
  for (const bad of ['', '../x', 'a/b', 'a.b', '.x', 'x'.repeat(100), null]) {
    const files = s.files(); files[1].label = bad;
    const r = await s.run({ files });
    assert.equal(r.safeToClean, false, String(bad));
    assert.equal(r.reason, 'invalid_label', String(bad));
  }
  const dup = s.files(); dup[1].label = 'ARTIFACT';
  assert.equal((await s.run({ files: dup })).reason, 'duplicate_label');
  assert.equal(fs.existsSync(s.keep), false);
});

test('retention dir inside temp dir is refused', async () => {
  const s = setup();
  const r = await s.run({ retentionRoot: path.join(s.temp, 'keep') });
  assert.equal(r.safeToClean, false); assert.equal(r.reason, 'retention_dir_inside_temp_dir');
  assert.equal(fs.existsSync(path.join(s.temp, 'keep')), false);
});

test('symlink pointing into temp dir is rejected as retention path', async (t) => {
  const s = setup();
  const link = path.join(s.base, 'link-to-temp');
  try { fs.symlinkSync(s.temp, link, 'dir'); } catch (e) { t.skip(`symlinks unsupported here: ${e.code}`); return; }
  const r1 = await s.run({ retentionRoot: path.join(link, 'keep') });   // path through the link
  assert.equal(r1.safeToClean, false); assert.equal(r1.reason, 'retention_dir_inside_temp_dir');
  const r2 = await s.run({ retentionRoot: link });                      // the link itself
  assert.equal(r2.safeToClean, false); assert.equal(r2.reason, 'retention_dir_inside_temp_dir');
  assert.equal(fs.existsSync(path.join(s.temp, 'keep')), false);
  assert.deepEqual(fs.readdirSync(s.temp).sort(), ['a.mp4', 'fresh.db', 'n.wav']);
});

test('temp dir reached through a symlink is still recognised', async (t) => {
  const s = setup();
  const link = path.join(s.base, 'tmp-alias');
  try { fs.symlinkSync(s.temp, link, 'dir'); } catch (e) { t.skip(`symlinks unsupported here: ${e.code}`); return; }
  const r = await s.run({ tempDir: link, retentionRoot: path.join(s.temp, 'keep') });
  assert.equal(r.safeToClean, false); assert.equal(r.reason, 'retention_dir_inside_temp_dir');
});

test('existing retention destination (even a planted symlink) is refused, never overwritten', async (t) => {
  const s = setup();
  fs.mkdirSync(s.keep);
  const outside = path.join(s.base, 'outside'); fs.mkdirSync(outside);
  try { fs.symlinkSync(outside, path.join(s.keep, 'planted'), 'dir'); } catch (e) { t.skip(`symlinks unsupported here: ${e.code}`); return; }
  const r = await s.run({ runId: 'planted' });
  assert.equal(r.safeToClean, false); assert.equal(r.reason, 'retention_dest_exists');
  assert.deepEqual(fs.readdirSync(outside), []);
  fs.mkdirSync(path.join(s.keep, 'prior')); fs.writeFileSync(path.join(s.keep, 'prior', 'manifest.json'), 'old evidence');
  assert.equal((await s.run({ runId: 'prior' })).reason, 'retention_dest_exists');
  assert.equal(fs.readFileSync(path.join(s.keep, 'prior', 'manifest.json'), 'utf8'), 'old evidence');
});

test('symlinked source is not accepted as an artifact', async (t) => {
  const s = setup();
  const real = path.join(s.base, 'real.wav'); fs.writeFileSync(real, 'x');
  fs.rmSync(path.join(s.temp, 'n.wav'));
  try { fs.symlinkSync(real, path.join(s.temp, 'n.wav')); } catch (e) { t.skip(`symlinks unsupported here: ${e.code}`); return; }
  const r = await s.run();
  assert.equal(r.safeToClean, false);
  assert.equal(entry(r, 'narration').status, 'SOURCE_INVALID');
});

test('empty required source blocks cleanup', async () => {
  const s = setup(); fs.writeFileSync(path.join(s.temp, 'fresh.db'), '');
  const r = await s.run();
  assert.equal(r.safeToClean, false);
  assert.equal(entry(r, 'fresh-db').status, 'SOURCE_INVALID');
});

test('manifest-write failure blocks cleanup', async () => {
  const s = setup();
  const writeFile = async () => { throw new Error('EIO: manifest write failed'); };
  const r = await s.run({ deps: { probe: okProbe, writeFile } });
  assert.equal(r.safeToClean, false);
  assert.ok(r.failures.some((f) => f.startsWith('manifest_write_failed')));
  assert.equal(fs.existsSync(path.join(r.dir, 'manifest.json')), false);
});

test('unexpected internal error never throws and is not safe', async () => {
  const s = setup();
  const r = await s.run({ deps: { probe: okProbe, now: () => { throw new Error('clock exploded'); } } });
  assert.equal(r.safeToClean, false);
  assert.match(r.reason, /unexpected_error/);
});

test('HEAD unavailable is recorded explicitly, and does not by itself block', async () => {
  const s = setup();
  const r = await s.run({ deps: { probe: okProbe, getHead: async () => null } });
  assert.equal(r.safeToClean, true);
  const m = JSON.parse(fs.readFileSync(r.manifestPath, 'utf8'));
  assert.equal(m.repositoryHead, null); assert.equal(m.repositoryHeadStatus, 'UNAVAILABLE');
});

test('declaring no required artifact is refused', async () => {
  const s = setup();
  const files = s.files().map((f) => ({ ...f, required: false }));
  assert.equal((await s.run({ files })).reason, 'no_required_artifacts_declared');
});

test('sha256File streams a multi-chunk file and matches crypto', async () => {
  const s = setup();
  const big = path.join(s.base, 'big.bin');
  const buf = crypto.randomBytes(300 * 1024); fs.writeFileSync(big, buf);
  assert.equal(await sha256File(big), sha(buf));
  await assert.rejects(() => sha256File(path.join(s.base, 'nope.bin')));
});

// ======================================================================= Issue 1: close status
const readManifest = (r) => JSON.parse(fs.readFileSync(r.manifestPath, 'utf8'));

test('successful close: recorded in manifest and safe', async () => {
  const s = setup();
  const r = await s.run({ storageClose: { closed: true } });
  assert.equal(r.safeToClean, true, JSON.stringify(r.failures));
  const m = readManifest(r);
  assert.deepEqual(m.storageClose, { status: 'CLOSED', error: null });
  assert.equal(m.safeToCleanAtWriteTime, true);
  assert.equal(shouldRemoveTempDir({ retention: r }), true);
});

test('failed close: evidence still retained, manifest records FAILED and never claims safe', async () => {
  const s = setup();
  const r = await s.run({ storageClose: { closed: false, error: 'SQLITE_BUSY: database is locked' } });
  assert.equal(r.safeToClean, false);
  const m = readManifest(r);
  assert.deepEqual(m.storageClose, { status: 'FAILED', error: 'SQLITE_BUSY: database is locked' });
  assert.equal(m.safeToCleanAtWriteTime, false);
  assert.ok(m.failures.some((f) => f.startsWith('storage_close_failed')));
  assert.equal(m.entries.length, 3);
  assert.ok(m.entries.every((e) => e.status === 'VERIFIED'), 'available evidence is still retained and verified for diagnosis');
  assert.equal(fs.readFileSync(path.join(r.dir, 'fresh-db.db'), 'utf8'), 'db-bytes');
  assert.equal(shouldRemoveTempDir({ retention: r }), false);
});

test('missing/invalid close status: UNAVAILABLE, unsafe, manifest says so', async () => {
  for (const bad of [undefined, null, {}, { closed: 'yes' }, { closed: 1 }, 'closed', []]) {
    const s = setup();
    const r = await s.run({ storageClose: bad });
    assert.equal(r.safeToClean, false, JSON.stringify(bad));
    const m = readManifest(r);
    assert.equal(m.storageClose.status, 'UNAVAILABLE', JSON.stringify(bad));
    assert.equal(m.safeToCleanAtWriteTime, false);
    assert.ok(m.failures.includes('storage_close_status_unavailable'));
    assert.equal(shouldRemoveTempDir({ retention: r }), false);
  }
});

test('closeStorageSafely reports success, a thrown close, and a missing close method', () => {
  let closed = 0;
  assert.deepEqual(closeStorageSafely({ close() { closed++; } }), { closed: true });
  assert.equal(closed, 1);
  assert.deepEqual(closeStorageSafely({ close() { throw new Error('SQLITE_BUSY\nsecond line'); } }), { closed: false, error: 'SQLITE_BUSY' });
  assert.equal(closeStorageSafely({}).closed, false);
  assert.equal(closeStorageSafely(null).closed, false);
});

test('shouldRemoveTempDir: only a fully clean retention result allows deletion', () => {
  const good = { safeToClean: true, storageClose: { status: 'CLOSED' }, failures: [] };
  assert.equal(shouldRemoveTempDir({ retention: good }), true);
  assert.equal(shouldRemoveTempDir({ retention: good, keepTmp: true }), false);
  assert.equal(shouldRemoveTempDir({ retention: null }), false);
  assert.equal(shouldRemoveTempDir({}), false);
  assert.equal(shouldRemoveTempDir({ retention: { ...good, safeToClean: false } }), false);
  assert.equal(shouldRemoveTempDir({ retention: { ...good, safeToClean: 'true' } }), false);
  assert.equal(shouldRemoveTempDir({ retention: { ...good, storageClose: { status: 'FAILED' } } }), false);
  assert.equal(shouldRemoveTempDir({ retention: { ...good, storageClose: undefined } }), false);
  assert.equal(shouldRemoveTempDir({ retention: { ...good, failures: ['x'] } }), false);
  assert.equal(shouldRemoveTempDir({ retention: { ...good, failures: undefined } }), false);
});

test('selectMediaArtifactForRetention requires exactly one media_artifacts row', () => {
  const fake = (n, row) => ({ get: (sql) => (/COUNT/.test(sql) ? { n } : row) });
  assert.deepEqual(selectMediaArtifactForRetention(fake(1, { id: 'm1' })), { row: { id: 'm1' }, reason: null });
  assert.equal(selectMediaArtifactForRetention(fake(0)).row, null);
  assert.match(selectMediaArtifactForRetention(fake(0)).reason, /rows=0/);
  assert.equal(selectMediaArtifactForRetention(fake(2, { id: 'm1' })).row, null);
  assert.match(selectMediaArtifactForRetention(fake(2)).reason, /rows=2/);
  const broken = selectMediaArtifactForRetention({ get() { throw new Error('no such table'); } });
  assert.equal(broken.row, null); assert.match(broken.reason, /query_failed/);
});

test('required source outside the temp dir (wrong run) blocks cleanup', async () => {
  const s = setup();
  const elsewhere = path.join(s.base, 'other-run.wav'); fs.writeFileSync(elsewhere, 'other audio');
  const files = s.files(); files[1] = { label: 'narration', path: elsewhere, required: true, requireInsideTempDir: true };
  const r = await s.run({ files });
  assert.equal(r.safeToClean, false);
  assert.match(entry(r, 'narration').failureReason, /source_outside_temp_dir/);
});

// ======================================================================= Issue 2: sidecars fail closed
test('absent sidecars are recorded as ABSENT for both -wal and -shm and do not block', async () => {
  const s = setup();
  const r = await s.run();
  assert.equal(r.safeToClean, true);
  const sc = readManifest(r).entries.find((e) => e.label === 'fresh-db').sidecars;
  assert.deepEqual(sc.map((x) => [x.suffix, x.status]), [['-wal', 'ABSENT'], ['-shm', 'ABSENT']]);
});

test('empty sidecars are recorded as PRESENT_EMPTY and do not block', async () => {
  const s = setup();
  fs.writeFileSync(path.join(s.temp, 'fresh.db-wal'), ''); fs.writeFileSync(path.join(s.temp, 'fresh.db-shm'), '');
  const r = await s.run();
  assert.equal(r.safeToClean, true, JSON.stringify(r.failures));
  const sc = readManifest(r).entries.find((e) => e.label === 'fresh-db').sidecars;
  assert.deepEqual(sc.map((x) => [x.suffix, x.status, x.bytes]), [['-wal', 'PRESENT_EMPTY', 0], ['-shm', 'PRESENT_EMPTY', 0]]);
});

test('non-empty WAL blocks cleanup and is recorded PRESENT_NONEMPTY', async () => {
  const s = setup(); fs.writeFileSync(path.join(s.temp, 'fresh.db-wal'), 'pending frames');
  const r = await s.run();
  assert.equal(r.safeToClean, false);
  const e = entry(r, 'fresh-db');
  assert.match(e.failureReason, /unflushed_sidecar_present: -wal/);
  assert.deepEqual(readManifest(r).entries.find((x) => x.label === 'fresh-db').sidecars.map((x) => x.status), ['PRESENT_NONEMPTY', 'ABSENT']);
});

test('non-empty SHM blocks cleanup', async () => {
  const s = setup(); fs.writeFileSync(path.join(s.temp, 'fresh.db-shm'), 'shared memory');
  const r = await s.run();
  assert.equal(r.safeToClean, false);
  assert.match(entry(r, 'fresh-db').failureReason, /unflushed_sidecar_present: -shm/);
});

test('injected EACCES during sidecar inspection blocks cleanup and is recorded', async () => {
  const s = setup();
  const lstat = async (p) => {
    if (p.endsWith('-wal')) { const e = new Error('EACCES: permission denied'); e.code = 'EACCES'; throw e; }
    return fs.promises.lstat(p);
  };
  const r = await s.run({ deps: { probe: okProbe, lstat } });
  assert.equal(r.safeToClean, false);
  const sc = readManifest(r).entries.find((x) => x.label === 'fresh-db').sidecars;
  assert.equal(sc[0].status, 'INSPECTION_ERROR'); assert.match(sc[0].error, /EACCES/);
  assert.equal(sc[1].status, 'ABSENT');
  assert.match(entry(r, 'fresh-db').failureReason, /sidecar_inspection_failed: -wal/);
});

test('only ENOENT means absent: ENOTDIR/EIO/code-less errors and non-regular sidecars block', async () => {
  for (const code of ['ENOTDIR', 'EIO', 'EPERM', undefined]) {
    const s = setup();
    const lstat = async (p) => {
      if (p.endsWith('-shm')) { const e = new Error('inspection failed'); if (code) e.code = code; throw e; }
      return fs.promises.lstat(p);
    };
    const r = await s.run({ deps: { probe: okProbe, lstat } });
    assert.equal(r.safeToClean, false, String(code));
    assert.equal(readManifest(r).entries.find((x) => x.label === 'fresh-db').sidecars[1].status, 'INSPECTION_ERROR', String(code));
  }
  const s = setup(); fs.mkdirSync(path.join(s.temp, 'fresh.db-wal'));   // a directory where a WAL file should be
  const r = await s.run();
  assert.equal(r.safeToClean, false);
  assert.equal(readManifest(r).entries.find((x) => x.label === 'fresh-db').sidecars[0].status, 'INSPECTION_ERROR');
});

// ======================================================================= Issue 3: manifest verification
const tamper = (text, fn) => { const m = JSON.parse(text); fn(m); return JSON.stringify(m, null, 2); };
const goodRun = async (over) => { const s = setup(); const r = await s.run(over); return { s, r, text: fs.readFileSync(r.manifestPath, 'utf8') }; };

test('verifyManifest accepts the intended manifest and rejects every kind of tampering', async () => {
  const { text } = await goodRun();
  const intended = JSON.parse(text);
  assert.deepEqual(verifyManifest(intended, text), { ok: true, problems: [] });
  const art = (m) => m.entries.find((e) => e.label === 'artifact');
  const cases = {
    'altered retained checksum': (m) => { art(m).retainedSha256 = 'f'.repeat(64); },
    'altered source checksum': (m) => { art(m).sourceSha256 = '0'.repeat(64); },
    'altered expected checksum': (m) => { art(m).expectedSha256 = '1'.repeat(64); },
    'missing entry': (m) => { m.entries.pop(); },
    'missing required entry label': (m) => { m.entries = m.entries.filter((e) => e.label !== 'narration'); },
    'changed verification status': (m) => { art(m).status = 'COPY_FAILED'; },
    'changed checksum status': (m) => { art(m).expectedChecksumStatus = 'UNAVAILABLE'; },
    'changed required flag': (m) => { m.entries[1].required = false; },
    'changed byte size': (m) => { art(m).retainedBytes += 1; },
    'changed ffprobe result': (m) => { art(m).ffprobe.duration = 999; },
    'changed ffprobeOk': (m) => { art(m).ffprobeOk = false; },
    'changed sidecar result': (m) => { m.entries[2].sidecars[0].status = 'PRESENT_NONEMPTY'; },
    'changed repository provenance': (m) => { m.repositoryHead = 'b'.repeat(40); },
    'changed runId': (m) => { m.runId = 'someone-else'; },
    'changed retained path': (m) => { art(m).retained = '/elsewhere/artifact.mp4'; },
    'corrupted safety field (safe -> unsafe)': (m) => { m.safeToCleanAtWriteTime = false; },
    'corrupted close status': (m) => { m.storageClose.status = 'FAILED'; },
    'extra injected field': (m) => { m.extra = true; }
  };
  for (const [name, fn] of Object.entries(cases)) {
    const v = verifyManifest(intended, tamper(text, fn));
    assert.equal(v.ok, false, name);
  }
  assert.equal(verifyManifest(intended, text.slice(0, text.length - 20)).ok, false, 'truncated');
  assert.equal(verifyManifest(intended, 'not json').ok, false, 'garbage');
  assert.equal(verifyManifest(intended, text + '\n').ok, false, 'trailing bytes change the serialization');
});

test('safety field claiming safe while content is unsafe is detected even if the rest is untouched', async () => {
  const { text } = await goodRun({ storageClose: { closed: false, error: 'busy' } });
  const intended = JSON.parse(text);
  assert.equal(intended.safeToCleanAtWriteTime, false);
  const forged = tamper(text, (m) => { m.safeToCleanAtWriteTime = true; });
  const v = verifyManifest(JSON.parse(forged), forged);   // even if the "intended" object were forged identically
  assert.equal(v.ok, false);
  assert.match(v.problems.join(' '), /safety_field_inconsistent_with_content/);
  assert.equal(deriveSafety(JSON.parse(forged)).safe, false);
});

test('manifest readback altered on disk => safeToClean=false (checksum / missing entry / status / safety fields)', async () => {
  const mutations = {
    checksum: (m) => { m.entries[0].retainedSha256 = 'a'.repeat(64); },
    missingEntry: (m) => { m.entries.splice(1, 1); },
    status: (m) => { m.entries[0].status = 'FAILED'; },
    safety: (m) => { m.safeToCleanAtWriteTime = false; },
    closeStatus: (m) => { m.storageClose = { status: 'FAILED', error: 'x' }; }
  };
  for (const [name, fn] of Object.entries(mutations)) {
    const s = setup();
    const readFile = async (p) => tamper(await fs.promises.readFile(p, 'utf8'), fn);
    const r = await s.run({ deps: { probe: okProbe, readFile } });
    assert.equal(r.safeToClean, false, name);
    assert.ok(r.failures.some((f) => f.startsWith('manifest_verification_failed')), `${name}: ${JSON.stringify(r.failures)}`);
    assert.equal(shouldRemoveTempDir({ retention: r }), false, name);
  }
});

test('manifest readback failing to read blocks cleanup', async () => {
  const s = setup();
  const r = await s.run({ deps: { probe: okProbe, readFile: async () => { throw new Error('EIO'); } } });
  assert.equal(r.safeToClean, false);
  assert.ok(r.failures.some((f) => f.startsWith('manifest_write_failed')));
});

test('retained file changing after the manifest was written blocks cleanup (final re-hash)', async () => {
  const s = setup();
  const seen = new Map();
  const hashFile = async (p) => {
    const k = (seen.get(p) ?? 0) + 1; seen.set(p, k);
    const h = await sha256File(p);
    return p.endsWith('artifact.mp4') && k === 2 ? 'c'.repeat(64) : h;   // 2nd hash of the retained file = final re-hash
  };
  const r = await s.run({ deps: { probe: okProbe, hashFile } });
  assert.equal(r.safeToClean, false);
  assert.ok(r.failures.some((f) => f.startsWith('retained_file_changed_after_manifest')), JSON.stringify(r.failures));
});

test('a manifest-write failure after a failed close still reports unsafe and never throws', async () => {
  const s = setup();
  const r = await s.run({ storageClose: { closed: false, error: 'busy' }, deps: { probe: okProbe, writeFile: async () => { throw new Error('EIO'); } } });
  assert.equal(r.safeToClean, false);
  assert.equal(shouldRemoveTempDir({ retention: r }), false);
});

// Static wiring check (NOT runtime coverage; the runtime behavior is in tests/integration/proof-finalize.test.js).
// The proof script cannot be imported without starting the live proof, so this only guards the call site.
test('proof script wiring (static): delegates the whole finalization lifecycle to finalizeProofRun', () => {
  const src = fs.readFileSync(new URL('../../scripts/prove-fresh-autonomous-to-media.js', import.meta.url), 'utf8');
  assert.match(src, /from '\.\/lib\/finalizeProofRun\.js'/);
  assert.match(src, /await finalizeProofRun\(/);
  assert.match(src, /selectMediaArtifactForRetention\(storage\)/);
  assert.match(src, /process\.exitCode = combineExitCodes\(process\.exitCode, fin\.exitCode\)/);
  assert.match(src, /main\(\)\.catch\(\(e\) => \{ reportUnexpectedError\(e, \{ proc: process, err \}\); \}\)/);
  assert.doesNotMatch(src, /rmSync|removeDisposableDir|retainProofArtifacts\(|\bstorage\.close\(\)/, 'lifecycle lives only in finalizeProofRun');
  assert.doesNotMatch(src, /process\.exitCode = 1\b/, 'the outer handler must not overwrite exit codes');
  assert.doesNotMatch(src, /real media artifact PROVEN/, 'the success line is emitted only by finalizeProofRun');
});

test('deriveSafety rejects on close status alone (no failures recorded) and on any other single weakness', async () => {
  const { text } = await goodRun();
  const m = JSON.parse(text);
  assert.deepEqual(deriveSafety(m), { safe: true, reasons: [] });
  const one = (fn) => { const c = JSON.parse(text); fn(c); return deriveSafety(c); };
  assert.match(one((c) => { c.storageClose = { status: 'FAILED', error: 'x' }; }).reasons.join(), /storage_close_failed/);
  assert.match(one((c) => { c.storageClose = { status: 'UNAVAILABLE', error: 'x' }; }).reasons.join(), /storage_close_unavailable/);
  assert.match(one((c) => { delete c.storageClose; }).reasons.join(), /storage_close_missing/);
  assert.equal(one((c) => { c.entries[2].sidecars[1].status = 'INSPECTION_ERROR'; }).safe, false);
  assert.equal(one((c) => { c.entries[2].sidecars[0].status = 'PRESENT_NONEMPTY'; }).safe, false);
  assert.equal(one((c) => { c.entries[0].ffprobeOk = false; }).safe, false);
  assert.equal(one((c) => { c.entries[0].expectedChecksumStatus = 'UNAVAILABLE'; c.entries[0].expectedChecksumMatch = null; }).safe, false, 'required expected checksum cannot be unavailable');
  assert.equal(one((c) => { c.entries[1].retainedSha256 = 'e'.repeat(64); }).safe, false);
  assert.equal(one((c) => { c.entries = c.entries.map((e) => ({ ...e, required: false })); }).safe, false);
  assert.equal(one((c) => { c.failures = ['x']; }).safe, false);
});

// ======================================================================= exit codes & cleanup reporting
test('isRetentionVerified is true only for a fully clean result', () => {
  const good = { safeToClean: true, storageClose: { status: 'CLOSED' }, failures: [] };
  assert.equal(isRetentionVerified(good), true);
  for (const bad of [null, undefined, {}, { ...good, safeToClean: false }, { ...good, safeToClean: 'true' },
    { ...good, storageClose: { status: 'FAILED' } }, { ...good, storageClose: undefined }, { ...good, failures: ['x'] }, { ...good, failures: undefined }]) {
    assert.equal(isRetentionVerified(bad), false, JSON.stringify(bad));
  }
  assert.notEqual(RETENTION_EXIT_CODE, CLEANUP_EXIT_CODE);
  assert.ok(![0, 1, 2].includes(RETENTION_EXIT_CODE) && ![0, 1, 2].includes(CLEANUP_EXIT_CODE), 'must not collide with the script\'s existing exit codes 1 and 2');
});

test('every retention failure mode yields an unverified result (=> non-zero proof exit code)', async () => {
  const s = setup();
  fs.rmSync(path.join(s.temp, 'fresh.db'));
  assert.equal(isRetentionVerified(await s.run()), false);                                  // missing required db
  assert.equal(isRetentionVerified(await setup().run({ storageClose: { closed: false } })), false);   // failed close
  assert.equal(isRetentionVerified(await setup().run({ runId: '../x' })), false);                 // early rejection (no storageClose on result)
  assert.equal(isRetentionVerified(await setup().run({ deps: { probe: okProbe, writeFile: async () => { throw new Error('EIO'); } } })), false);
  assert.equal(isRetentionVerified(await setup().run()), true);
});

test('removeDisposableDir removes a real directory and reports success', () => {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'rm-test-')); fs.writeFileSync(path.join(d, 'f'), 'x');
  assert.deepEqual(removeDisposableDir(d), { removed: true, error: null });
  assert.equal(fs.existsSync(d), false);
});

test('removeDisposableDir reports (never throws or swallows) a removal failure such as EBUSY', () => {
  const r = removeDisposableDir('/some/dir', () => { throw new Error('EBUSY: resource busy or locked\n    at rmSync'); });
  assert.deepEqual(r, { removed: false, error: 'EBUSY: resource busy or locked' });
});
