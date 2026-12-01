// Fail-safe retention of proof artifacts BEFORE the disposable temp dir is removed.
//
// Contract: `safeToClean` is true ONLY when every required artifact was copied OUTSIDE the temp
// dir, independently re-hashed (streaming SHA-256), checked against the recorded checksum where one
// exists, probed (video files), and a manifest.json was written and read back. Any other outcome
// - including unexpected exceptions - yields safeToClean=false. The function never throws.
//
// Pure fs + injectable dependencies, so it is deterministic under test (no ffmpeg/network needed).
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile } from 'node:child_process';
import { isDeepStrictEqual } from 'node:util';

export const DEFAULT_PROBE_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 5_000;
const RUN_ID_RE = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const LABEL_RE = /^[A-Za-z0-9][A-Za-z0-9-]{0,63}$/;
const EXT_RE = /^\.[A-Za-z0-9]{1,8}$/;
const SHA256_RE = /^[0-9a-f]{64}$/;
const GIT_HEAD_RE = /^[0-9a-f]{40}$/;

/** Streaming SHA-256 (bounded memory; never reads the whole file into a buffer). */
export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const hash = crypto.createHash('sha256');
    const stream = fs.createReadStream(file);
    stream.on('error', reject);
    stream.on('data', (chunk) => hash.update(chunk));
    stream.on('end', () => resolve(hash.digest('hex')));
  });
}

/**
 * Default probe: real ffprobe with a bounded timeout. Resolves (never rejects) with
 * { streams: string[], duration: number, timedOut: boolean, error?: string }.
 * `execFileImpl` is injectable for tests.
 */
export function ffprobeVideo(file, { timeoutMs = DEFAULT_PROBE_TIMEOUT_MS, execFileImpl = execFile } = {}) {
  return new Promise((resolve) => {
    try {
      execFileImpl(
        'ffprobe',
        ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file],
        { timeout: timeoutMs, killSignal: 'SIGKILL', maxBuffer: 16 * 1024 * 1024, windowsHide: true },
        (error, stdout) => {
          if (error) {
            const timedOut = Boolean(error.killed) || error.code === 'ETIMEDOUT' || Boolean(error.signal);
            resolve({ streams: [], duration: NaN, timedOut, error: timedOut ? `ffprobe timed out after ${timeoutMs}ms` : String(error.message).split('\n')[0] });
            return;
          }
          try {
            const j = JSON.parse(String(stdout));
            resolve({
              streams: (j.streams ?? []).map((s) => s.codec_type),
              duration: j.format?.duration === undefined ? NaN : Number(j.format.duration),
              timedOut: false
            });
          } catch (e) {
            resolve({ streams: [], duration: NaN, timedOut: false, error: `ffprobe output unparsable: ${e.message}` });
          }
        }
      );
    } catch (e) {
      resolve({ streams: [], duration: NaN, timedOut: false, error: String(e.message).split('\n')[0] });
    }
  });
}

/** Independent validation of a probe result: video + audio stream and positive finite duration. */
export function validateProbe(p) {
  if (!p || typeof p !== 'object') return { ok: false, reason: 'probe_returned_nothing' };
  if (p.timedOut) return { ok: false, reason: 'probe_timeout' };
  if (p.error) return { ok: false, reason: `probe_error: ${p.error}` };
  const streams = Array.isArray(p.streams) ? p.streams : [];
  if (!streams.includes('video')) return { ok: false, reason: 'no_video_stream' };
  if (!streams.includes('audio')) return { ok: false, reason: 'no_audio_stream' };
  if (typeof p.duration !== 'number' || !Number.isFinite(p.duration) || p.duration <= 0) return { ok: false, reason: 'invalid_duration' };
  return { ok: true };
}

/** Best-effort repository HEAD. Returns a 40-hex sha or null; never throws. */
export function gitHead(repoRoot) {
  return new Promise((resolve) => {
    try {
      execFile('git', ['rev-parse', 'HEAD'], { cwd: repoRoot, timeout: GIT_TIMEOUT_MS, windowsHide: true }, (error, stdout) => {
        const head = error ? '' : String(stdout).trim();
        resolve(GIT_HEAD_RE.test(head) ? head : null);
      });
    } catch { resolve(null); }
  });
}

const isWin = process.platform === 'win32';
const norm = (p) => (isWin ? p.toLowerCase() : p);
/** true if `child` is `parent` or lies inside it (lexical, on already-resolved paths). */
export function isSameOrInside(child, parent) {
  const rel = path.relative(norm(parent), norm(child));
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
}

/** realpath of the deepest existing ancestor + the not-yet-existing remainder (resolves symlinks). */
async function realpathOfPlanned(p) {
  const rest = [];
  let cur = path.resolve(p);
  for (;;) {
    try {
      const real = await fs.promises.realpath(cur);
      return rest.length ? path.join(real, ...rest.reverse()) : real;
    } catch (e) {
      if (e.code !== 'ENOENT') throw e;
      const parent = path.dirname(cur);
      if (parent === cur) throw e;
      rest.push(path.basename(cur));
      cur = parent;
    }
  }
}


/**
 * Close a storage handle and report the outcome explicitly. better-sqlite3's close() is synchronous
 * (SqliteStorageDriver.close() -> db.close()), so no await is needed; it can throw, which we capture.
 * Returns { closed: true } or { closed: false, error }.
 */
export function closeStorageSafely(storage) {
  try {
    if (!storage || typeof storage.close !== 'function') return { closed: false, error: 'storage_has_no_close_method' };
    storage.close();
    return { closed: true };
  } catch (e) {
    return { closed: false, error: String(e && e.message ? e.message : e).split('\n')[0] };
  }
}

/**
 * The proof DB is fresh, so exactly one media_artifacts row identifies the artifact of THIS run.
 * Zero rows (nothing rendered) or several rows (ambiguous) => no retention source, which blocks cleanup.
 */
export function selectMediaArtifactForRetention(storage) {
  try {
    const n = storage.get('SELECT COUNT(*) AS n FROM media_artifacts').n;
    if (n !== 1) return { row: null, reason: `media_artifacts_rows=${n}_expected_exactly_1` };
    return { row: storage.get('SELECT * FROM media_artifacts'), reason: null };
  } catch (e) {
    return { row: null, reason: `media_artifacts_query_failed: ${String(e.message).split('\n')[0]}` };
  }
}

const normalizeClose = (c) => {
  if (c && typeof c === 'object' && typeof c.closed === 'boolean') {
    return c.closed ? { status: 'CLOSED', error: null } : { status: 'FAILED', error: c.error ? String(c.error) : 'unspecified' };
  }
  return { status: 'UNAVAILABLE', error: 'storage_close_status_not_provided_or_invalid' };
};

/** Inspect one sidecar. ONLY ENOENT means absent; every other outcome is explicit and (unless empty) blocking. */
async function inspectSidecar(lstat, file, suffix) {
  const sidecar = file + suffix;
  try {
    const st = await lstat(sidecar);
    if (st.isSymbolicLink() || !st.isFile()) return { suffix, path: sidecar, status: 'INSPECTION_ERROR', bytes: null, error: 'sidecar_not_a_regular_file' };
    return { suffix, path: sidecar, status: st.size === 0 ? 'PRESENT_EMPTY' : 'PRESENT_NONEMPTY', bytes: st.size, error: null };
  } catch (e) {
    if (e && e.code === 'ENOENT') return { suffix, path: sidecar, status: 'ABSENT', bytes: null, error: null };
    return { suffix, path: sidecar, status: 'INSPECTION_ERROR', bytes: null, error: `${e && e.code ? e.code : 'ERR'}: ${e && e.message ? e.message : e}` };
  }
}

/** Safety decision derived ONLY from manifest content (used to build it and to re-verify it on readback). */
export function deriveSafety(m) {
  const reasons = [];
  if (!m || typeof m !== 'object') return { safe: false, reasons: ['manifest_not_an_object'] };
  if (m.storageClose?.status !== 'CLOSED') reasons.push(`storage_close_${String(m.storageClose?.status ?? 'missing').toLowerCase()}`);
  const entries = Array.isArray(m.entries) ? m.entries : [];
  if (entries.length === 0) reasons.push('no_entries');
  if (!entries.some((e) => e.required)) reasons.push('no_required_entries');
  for (const e of entries) {
    const label = e?.label ?? '?';
    const ok = e && e.status === 'VERIFIED'
      && e.sourceRetainedMatch === true
      && typeof e.sourceSha256 === 'string' && e.sourceSha256 === e.retainedSha256
      && e.sourceBytes === e.retainedBytes && e.sourceBytes > 0
      && (e.expectedChecksumStatus === 'VERIFIED' ? e.expectedChecksumMatch === true && e.expectedSha256 === e.retainedSha256
        : e.expectedChecksumStatus === 'UNAVAILABLE' && e.expectedChecksumMatch === null && !e.requireExpectedSha256)
      && (e.video ? e.ffprobeOk === true : true)
      && (e.sidecars ?? []).every((x) => x.status === 'ABSENT' || x.status === 'PRESENT_EMPTY');
    if (e?.status === 'SOURCE_ABSENT_OPTIONAL' && !e.required) continue;
    if (!ok) reasons.push(`entry_not_verified: ${label}`);
  }
  if (Array.isArray(m.failures) && m.failures.length) reasons.push('failures_recorded');
  return { safe: reasons.length === 0, reasons };
}

/** Recursive diff; returns the list of JSON paths whose values differ. */
function diffPaths(a, b, at = '$') {
  if (isDeepStrictEqual(a, b)) return [];
  const bothObj = a && b && typeof a === 'object' && typeof b === 'object' && Array.isArray(a) === Array.isArray(b);
  if (!bothObj) return [at];
  const out = [];
  for (const k of new Set([...Object.keys(a), ...Object.keys(b)])) out.push(...diffPaths(a[k], b[k], `${at}.${k}`));
  return out.length ? out : [at];
}

/**
 * Verify manifest text read back from disk against the manifest we intended to write:
 *  (1) exact serialized-text equality, (2) structural diff of every field (labels, required flags, checksums,
 *  statuses, sizes, ffprobe, sidecars, provenance, safety), (3) the safety fields re-derived from content.
 * Returns { ok, problems[] }.
 */
export function verifyManifest(intended, text) {
  const problems = [];
  const serialized = JSON.stringify(intended, null, 2);
  let parsed;
  try { parsed = JSON.parse(text); } catch (e) { return { ok: false, problems: [`manifest_unparsable: ${e.message}`] }; }
  if (text !== serialized) problems.push('serialized_text_differs');
  const diffs = diffPaths(JSON.parse(serialized), parsed);
  if (diffs.length) problems.push(`fields_differ: ${diffs.slice(0, 10).join(', ')}${diffs.length > 10 ? ` (+${diffs.length - 10} more)` : ''}`);
  const d = deriveSafety(parsed);
  if (parsed.safeToCleanAtWriteTime !== d.safe) problems.push(`safety_field_inconsistent_with_content: claims ${parsed.safeToCleanAtWriteTime}, content derives ${d.safe}`);
  return { ok: problems.length === 0, problems };
}

/** Exit codes the proof script uses to make an unpreserved proof impossible to mistake for success. */
export const RETENTION_EXIT_CODE = 3;
export const CLEANUP_EXIT_CODE = 4;

/**
 * True only for a fully verified retention result. Defense in depth: besides safeToClean it re-checks the
 * close status and the failure list on the result object. null/undefined/malformed => false.
 */
export function isRetentionVerified(retention) {
  return Boolean(retention)
    && retention.safeToClean === true
    && retention.storageClose?.status === 'CLOSED'
    && Array.isArray(retention.failures) && retention.failures.length === 0;
}

/** The ONLY gate for deleting the disposable dir: verified retention AND no KEEP_TMP. Anything else => keep. */
export function shouldRemoveTempDir({ keepTmp = false, retention } = {}) {
  return !keepTmp && isRetentionVerified(retention);
}

/** Delete the disposable dir, REPORTING failure instead of throwing or swallowing it. `rm` is injectable. */
export function removeDisposableDir(dir, rm = (d) => fs.rmSync(d, { recursive: true, force: true })) {
  try { rm(dir); return { removed: true, error: null }; }
  catch (e) { return { removed: false, error: String(e && e.message ? e.message : e).split('\n')[0] }; }
}

const fail = (reason, extra = {}) => ({ safeToClean: false, reason, entries: [], failures: [reason], ...extra });

/**
 * @param {object} o
 * @param {string} o.runId         [A-Za-z0-9._-], must not start with '.'
 * @param {string} o.tempDir       the disposable directory that will be deleted afterwards
 * @param {string} o.retentionRoot durable directory; must resolve (symlinks included) outside tempDir
 * @param {Array}  o.files         { label, path, required, video, expectedSha256, requireExpectedSha256, sidecarSuffixes }
 * @param {{closed:boolean,error?:string}} o.storageClose  REQUIRED result of closing the SQLite handle (see closeStorageSafely)
 * @param {string} [o.repoRoot]    used only to record `git rev-parse HEAD` as provenance
 * @param {object} [o.deps]        test injection: { probe, copyFile, writeFile, getHead, now }
 */
export async function retainProofArtifacts({ runId, tempDir, retentionRoot, files, storageClose, repoRoot, probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS, deps = {} }) {
  try {
    return await retain({ runId, tempDir, retentionRoot, files, storageClose, repoRoot, probeTimeoutMs, deps });
  } catch (e) {
    return fail(`unexpected_error: ${e && e.message ? e.message : String(e)}`);
  }
}

async function retain({ runId, tempDir, retentionRoot, files, storageClose, repoRoot, probeTimeoutMs, deps }) {
  const probe = deps.probe ?? ((f) => ffprobeVideo(f, { timeoutMs: probeTimeoutMs }));
  const copyFile = deps.copyFile ?? ((src, dst) => fs.promises.copyFile(src, dst, fs.constants.COPYFILE_EXCL));
  const writeFile = deps.writeFile ?? ((p, data) => fs.promises.writeFile(p, data, { flag: 'wx' }));
  const getHead = deps.getHead ?? (repoRoot ? () => gitHead(repoRoot) : async () => null);
  const now = deps.now ?? (() => new Date());
  const lstat = deps.lstat ?? ((p) => fs.promises.lstat(p));            // used ONLY for sidecar inspection
  const readFile = deps.readFile ?? ((p) => fs.promises.readFile(p, 'utf8'));
  const hashFile = deps.hashFile ?? sha256File;

  // ---- 1. validate identifiers BEFORE any destination path is constructed
  if (typeof runId !== 'string' || !RUN_ID_RE.test(runId) || runId.includes('..')) return fail('invalid_run_id');
  if (!Array.isArray(files) || files.length === 0) return fail('no_files_declared');
  const seen = new Set();
  for (const f of files) {
    if (!f || typeof f.label !== 'string' || !LABEL_RE.test(f.label)) return fail('invalid_label');
    const key = f.label.toLowerCase();
    if (seen.has(key)) return fail('duplicate_label');
    seen.add(key);
    if (f.path != null && typeof f.path === 'string' && path.extname(f.path) && !EXT_RE.test(path.extname(f.path))) return fail('invalid_extension');
  }
  if (!files.some((f) => f.required)) return fail('no_required_artifacts_declared');
  if (typeof tempDir !== 'string' || typeof retentionRoot !== 'string' || !tempDir || !retentionRoot) return fail('invalid_directories');

  // ---- 2. destination must resolve OUTSIDE the temp dir, symlinks included
  let realTemp;
  try { realTemp = await fs.promises.realpath(path.resolve(tempDir)); } catch (e) { return fail(`temp_dir_unreadable: ${e.message}`); }
  const plannedRoot = await realpathOfPlanned(retentionRoot);
  if (isSameOrInside(plannedRoot, realTemp) || isSameOrInside(realTemp, plannedRoot)) return fail('retention_dir_inside_temp_dir');

  try { await fs.promises.mkdir(plannedRoot, { recursive: true }); } catch (e) { return fail(`cannot_create_retention_root: ${e.message}`); }
  const realRoot = await fs.promises.realpath(plannedRoot);
  if (isSameOrInside(realRoot, realTemp) || isSameOrInside(realTemp, realRoot)) return fail('retention_dir_inside_temp_dir');

  // Non-recursive mkdir: refuses to reuse an existing path (and never follows a pre-planted symlink),
  // so earlier evidence is never overwritten.
  const dest = path.join(realRoot, runId);
  try { await fs.promises.mkdir(dest); } catch (e) { return fail(e.code === 'EEXIST' ? 'retention_dest_exists' : `cannot_create_retention_dir: ${e.message}`); }
  const destStat = await fs.promises.lstat(dest);
  const realDest = await fs.promises.realpath(dest);
  if (destStat.isSymbolicLink() || !destStat.isDirectory() || path.dirname(realDest) !== realRoot || isSameOrInside(realDest, realTemp)) {
    return fail('retention_dest_invalid', { dir: dest });
  }

  // ---- 3. copy + independently verify every declared artifact
  const entries = [];
  const failures = [];
  for (const f of files) {
    const required = Boolean(f.required);
    const entry = {
      label: f.label, required, video: Boolean(f.video), requireExpectedSha256: Boolean(f.requireExpectedSha256), source: f.path ?? null, retained: null, status: null,
      sourceBytes: null, retainedBytes: null,
      sourceSha256: null, expectedSha256: null, retainedSha256: null,
      sidecars: [], ffprobeOk: null, ffprobe: null,
      sourceRetainedMatch: null, expectedChecksumMatch: null, expectedChecksumStatus: 'UNAVAILABLE',
      failureReason: null
    };
    const block = (status, reason) => { entry.status = status; entry.failureReason = reason; failures.push(`${f.label}: ${reason}`); };
    entries.push(entry);

    let srcStat = null;
    if (f.path) { try { srcStat = await fs.promises.lstat(f.path); } catch { srcStat = null; } }
    if (!srcStat) {
      if (required) block('SOURCE_MISSING', 'required_source_missing');
      else { entry.status = 'SOURCE_ABSENT_OPTIONAL'; }
      continue;
    }
    if (srcStat.isSymbolicLink() || !srcStat.isFile()) { block('SOURCE_INVALID', 'source_not_a_regular_file'); continue; }
    if (srcStat.size === 0) { block('SOURCE_INVALID', 'source_is_empty'); continue; }
    entry.sourceBytes = srcStat.size;
    // Source must be inside the disposable dir of THIS run (realpath, symlinks resolved) when requested.
    const sideReasons = [];
    if (f.requireInsideTempDir) {
      let realSrc = null;
      try { realSrc = await fs.promises.realpath(f.path); } catch { /* handled below */ }
      if (!realSrc || !isSameOrInside(realSrc, realTemp)) sideReasons.push('source_outside_temp_dir');
    }
    // Sidecars fail closed: only ENOENT is "absent"; empty is recorded; non-empty or uninspectable blocks.
    for (const suffix of f.sidecarSuffixes ?? []) {
      const sc = await inspectSidecar(lstat, f.path, suffix);
      entry.sidecars.push(sc);
      if (sc.status === 'PRESENT_NONEMPTY') sideReasons.push(`unflushed_sidecar_present: ${suffix}`);
      else if (sc.status === 'INSPECTION_ERROR') sideReasons.push(`sidecar_inspection_failed: ${suffix}: ${sc.error}`);
    }

    // expected (recorded) checksum: absent => UNAVAILABLE (never counted as a verified match)
    if (f.expectedSha256 != null && f.expectedSha256 !== '') {
      const exp = String(f.expectedSha256).toLowerCase();
      entry.expectedSha256 = exp;
    }

    const target = path.join(realDest, `${f.label}${path.extname(f.path)}`);
    entry.retained = target;
    try {
      entry.sourceSha256 = await hashFile(f.path);
      await copyFile(f.path, target);
      const dstStat = await fs.promises.lstat(target);
      if (dstStat.isSymbolicLink() || !dstStat.isFile()) throw new Error('retained_path_not_a_regular_file');
      entry.retainedBytes = dstStat.size;
      entry.retainedSha256 = await hashFile(target);
    } catch (e) { entry.error = e.message; block('COPY_FAILED', `copy_failed: ${e.message}`); continue; }

    entry.sourceRetainedMatch = entry.sourceSha256 === entry.retainedSha256 && entry.sourceBytes === entry.retainedBytes;
    if (entry.expectedSha256 === null) {
      entry.expectedChecksumStatus = 'UNAVAILABLE';
      entry.expectedChecksumMatch = null;
    } else {
      entry.expectedChecksumMatch = SHA256_RE.test(entry.expectedSha256) && entry.expectedSha256 === entry.retainedSha256;
      entry.expectedChecksumStatus = entry.expectedChecksumMatch ? 'VERIFIED' : 'MISMATCH';
    }

    const reasons = [];
    if (!entry.sourceRetainedMatch) reasons.push('source_retained_checksum_mismatch');
    if (entry.expectedChecksumStatus === 'MISMATCH') reasons.push('expected_checksum_mismatch');
    if (entry.expectedChecksumStatus === 'UNAVAILABLE' && f.requireExpectedSha256) reasons.push('expected_checksum_unavailable');
    reasons.push(...sideReasons);
    if (f.video) {
      let p;
      try { p = await probe(target); } catch (e) { p = { error: String(e && e.message ? e.message : e) }; }
      const v = validateProbe(p);
      entry.ffprobe = { streams: p?.streams ?? [], duration: Number.isFinite(p?.duration) ? p.duration : null, timedOut: Boolean(p?.timedOut), error: p?.error ?? null };
      entry.ffprobeOk = v.ok;
      if (!v.ok) reasons.push(`ffprobe_failed: ${v.reason}`);
    }
    if (reasons.length) block('VERIFICATION_FAILED', reasons.join('; '));
    else entry.status = 'VERIFIED';
  }

  // ---- 4. manifest with provenance. The safety decision is derived from the manifest's OWN content
  // (close status included), so a manifest can never claim "safe" while a precondition failed.
  const closeResult = normalizeClose(storageClose);
  if (closeResult.status === 'FAILED') failures.push(`storage_close_failed: ${closeResult.error}`);
  if (closeResult.status === 'UNAVAILABLE') failures.push('storage_close_status_unavailable');

  let head = null;
  try { head = (await getHead()) ?? null; } catch { head = null; }
  const manifest = {
    schemaVersion: 2,
    runId,
    timestamp: now().toISOString(),
    repositoryHead: head,
    repositoryHeadStatus: head ? 'RECORDED' : 'UNAVAILABLE',
    tempDir: realTemp,
    retentionDir: realDest,
    storageClose: closeResult,
    allRequiredVerified: entries.filter((e) => e.required).every((e) => e.status === 'VERIFIED'),
    safeToCleanAtWriteTime: false,   // set below from content; final readback verification is separate
    failures,
    entries
  };
  manifest.safeToCleanAtWriteTime = deriveSafety(manifest).safe;
  let safe = manifest.safeToCleanAtWriteTime;

  const manifestPath = path.join(realDest, 'manifest.json');
  try {
    const tmp = `${manifestPath}.tmp`;
    await writeFile(tmp, JSON.stringify(manifest, null, 2));
    await fs.promises.rename(tmp, manifestPath);
    const v = verifyManifest(manifest, await readFile(manifestPath));
    if (!v.ok) throw new Error(`manifest_verification_failed: ${v.problems.join(' | ')}`);
    // Final independent check: every retained file on disk still matches the checksum the manifest certifies.
    for (const e of entries.filter((x) => x.status === 'VERIFIED')) {
      const again = await hashFile(e.retained);
      if (again !== e.retainedSha256) throw new Error(`retained_file_changed_after_manifest: ${e.label}`);
    }
  } catch (e) {
    safe = false;
    failures.push(String(e.message).startsWith('manifest_verification_failed') || String(e.message).startsWith('retained_file_changed') ? e.message : `manifest_write_failed: ${e.message}`);
  }
  return { safeToClean: safe, dir: realDest, manifestPath, entries, failures, storageClose: closeResult, reason: safe ? undefined : (failures[0] ?? 'not_safe') };
}
