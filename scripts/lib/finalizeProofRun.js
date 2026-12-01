// Finalization lifecycle of scripts/prove-fresh-autonomous-to-media.js, extracted so it can be executed (not just
// inspected) by provider-free tests. The proof script calls finalizeProofRun() from its `finally` block; there is no
// parallel test-only implementation.
//
// Lifecycle (in order):
//   1. close the storage handle (first, before input validation, exactly once) and capture the result (a throw becomes { closed: false, error })
//   2. retainProofArtifacts() -> copy + verify evidence OUTSIDE the temp dir (a throw becomes "unverified")
//   3. evaluate the retention result (close status is re-checked here as defense in depth)
//   4. decide whether the temp dir may be removed (verified retention AND no KEEP_TMP)
//   5. remove it only when permitted; a removal failure is reported, never swallowed
//   6. classify every failure, resolve ONE exit code by the precedence policy below, print the final status
//
// This module imports only the retention helper: no src/ code, no providers, no network.
//
// EXIT-CODE PRECEDENCE POLICY (highest severity first). One process exit code can carry only one class, so the
// most severe class wins; the final status block ALWAYS lists every class that applied, so nothing is hidden.
//   5  FINALIZATION_ERROR  unexpected fault inside finalization itself; the state of the evidence is not known
//   3  RETENTION_EXIT_CODE evidence was not retained and verified (the temp dir is kept)
//   1  PIPELINE            pipeline assertions failed, or the pipeline threw
//   2  PREREQUISITE        missing prerequisite (no run was made; finalization never runs)
//   4  CLEANUP_EXIT_CODE   proof passed AND evidence is retained and verified; only the temp dir could not be removed
// Rationale: cleanup (4) is the mildest class and must never mask a failed pipeline; unverified retention (3)
// outranks a plain pipeline failure because exit 1 alone cannot tell the operator that the evidence is not archived;
// an unknown fault (5) outranks everything. Exit 0 requires: pipeline passed, retention verified, cleanup resolved.
import fs from 'node:fs';
import path from 'node:path';
import {
  retainProofArtifacts, closeStorageSafely, shouldRemoveTempDir, isRetentionVerified, removeDisposableDir,
  RETENTION_EXIT_CODE, CLEANUP_EXIT_CODE
} from './retainProofArtifacts.js';

export const EXIT_OK = 0;
export const PIPELINE_EXIT_CODE = 1;
export const PREREQUISITE_EXIT_CODE = 2;
export const FINALIZATION_ERROR_EXIT_CODE = 5;
export { RETENTION_EXIT_CODE, CLEANUP_EXIT_CODE };

/** Highest severity first. */
export const EXIT_PRECEDENCE = Object.freeze([FINALIZATION_ERROR_EXIT_CODE, RETENTION_EXIT_CODE, PIPELINE_EXIT_CODE, PREREQUISITE_EXIT_CODE, CLEANUP_EXIT_CODE]);

export const FAILURE_CLASS = Object.freeze({
  FINALIZATION_ERROR: 'finalization_error',
  RETENTION_UNVERIFIED: 'retention_unverified',
  PIPELINE_FAILED: 'pipeline_failed',
  CLEANUP_FAILED: 'cleanup_failed'
});
const CLASS_EXIT = Object.freeze({
  [FAILURE_CLASS.FINALIZATION_ERROR]: FINALIZATION_ERROR_EXIT_CODE,
  [FAILURE_CLASS.RETENTION_UNVERIFIED]: RETENTION_EXIT_CODE,
  [FAILURE_CLASS.PIPELINE_FAILED]: PIPELINE_EXIT_CODE,
  [FAILURE_CLASS.CLEANUP_FAILED]: CLEANUP_EXIT_CODE
});

/** The ONLY line that means "fully proven". It is emitted after retention is verified, and only on exit code 0. */
export const SUCCESS_LINE = 'RESULT: fresh autonomous run -> real media artifact PROVEN (evidence retained and verified)';

const severity = (code) => {
  const i = EXIT_PRECEDENCE.indexOf(code);
  return i === -1 ? EXIT_PRECEDENCE.indexOf(PIPELINE_EXIT_CODE) : i;   // unknown non-zero codes rank like a plain failure
};

/**
 * Merge exit codes by the precedence policy. Zero/undefined/non-numeric inputs are "no failure"; the most severe
 * non-zero code wins; ties keep the earlier argument. Never returns a lower-severity code than any input.
 * This is what the script's outer error handler uses instead of overwriting process.exitCode.
 */
export function combineExitCodes(...codes) {
  let best = EXIT_OK;
  for (const raw of codes) {
    const c = Number(raw);
    if (!Number.isInteger(c) || c === EXIT_OK) continue;
    if (best === EXIT_OK || severity(c) < severity(best)) best = c;
  }
  return best;
}

/** Exit code for a set of failure classes (empty set => 0). */
export function resolveExitCode(classes) {
  return combineExitCodes(...[...classes].map((c) => CLASS_EXIT[c] ?? PIPELINE_EXIT_CODE));
}

/**
 * Outer (last-resort) error handling of the proof script, extracted as a pure, testable function. An unexpected
 * rejection is reported and merged into the exit code by the precedence policy: it can raise the code to a plain
 * failure but can NEVER replace a more severe one (3/5) or turn any non-zero code into success.
 * @param {*} error
 * @param {{ proc: { exitCode?: number }, err?: (line:string)=>void }} o
 * @returns {number} the resulting (non-zero) exit code, also stored on proc.exitCode
 */
export function reportUnexpectedError(error, { proc, err = console.error } = {}) {
  try { err(`UNEXPECTED: ${String(error && error.message ? error.message : error).split('\n')[0]}`); } catch { /* reporting must not change the exit code */ }
  const code = combineExitCodes(proc?.exitCode, PIPELINE_EXIT_CODE);
  if (proc) proc.exitCode = code;
  return code;
}

const firstLine = (e) => String(e && e.message ? e.message : e).split('\n')[0];

/**
 * @param {object} o
 * @param {object}  o.storage          the SQLite storage handle (closed here, exactly once)
 * @param {string}  o.dir              the disposable temp dir of this run (holds fresh.db, MP4, narration)
 * @param {object}  [o.retentionSource] media_artifacts row (artifact_path, artifact_checksum, narration_path) or null
 * @param {boolean} [o.keepTmp]        KEEP_TMP=1: never remove the temp dir
 * @param {string}  o.retentionRoot    durable directory (must resolve outside `dir`)
 * @param {string}  [o.repoRoot]       recorded as provenance (git HEAD)
 * @param {boolean} o.pipelineOk       all pipeline assertions passed (anything but `true` counts as failed)
 * @param {string}  [o.pipelineFailureReason]
 * @param {string}  [o.runId]          default basename(dir)
 * @param {number}  [o.probeTimeoutMs]
 * @param {object}  [o.dependencies]   test seams: { closeStorage, retain, removeDir, retainDeps }
 * @param {(line:string)=>void} [o.log]
 * @returns {Promise<object>} structured result; never throws
 */
export async function finalizeProofRun({
  storage, dir, retentionSource = null, keepTmp = false, retentionRoot, repoRoot, pipelineOk, pipelineFailureReason,
  runId, probeTimeoutMs, dependencies = {}, log = console.log
} = {}) {
  const say = (m) => { try { log(m); } catch { /* logging must never alter the outcome */ } };
  const dep = { closeStorage: closeStorageSafely, retain: retainProofArtifacts, removeDir: removeDisposableDir, retainDeps: undefined, ...dependencies };

  const res = {
    pipelineOk: pipelineOk === true, storageClose: null, retention: null, retentionVerified: false,
    keepTmp: Boolean(keepTmp), cleanupEligible: false, cleanupAttempted: false, tempDirRemoved: false, cleanupError: null,
    retentionError: null, unexpectedError: null, failureClasses: [], exitCode: null, status: null,
    evidence: { tempDir: typeof dir === 'string' ? dir : null, tempDirAvailable: null, retainedDir: null, retainedAvailable: false },
    success: false
  };

  // 1. close FIRST, exactly once, before anything can fail (including input validation): the handle must never be
  //    leaked because of a bad `dir`. A throw is a recorded failure, not an escape. Logged so it cannot go unnoticed.
  try { res.storageClose = dep.closeStorage(storage); }
  catch (e) { res.storageClose = { closed: false, error: firstLine(e) }; }
  if (res.storageClose?.closed !== true) say(`STORAGE CLOSE FAILED: ${res.storageClose?.error ?? 'unspecified'} (database copy cannot be certified)`);

  try {
    // Invalid input stops here: no retention, no cleanup. The storage is already closed above.
    if (typeof dir !== 'string' || !dir) throw new Error('finalize_requires_dir');

    // 2. retain evidence OUTSIDE the temp dir before ANY cleanup. All three artifacts are required: the MP4, the
    //    narration audio (media_artifacts.narration_path is NOT NULL) and fresh.db (the evidence itself).
    try {
      res.retention = await dep.retain({
        runId: runId ?? path.basename(dir), tempDir: dir, retentionRoot, repoRoot, storageClose: res.storageClose,
        probeTimeoutMs, deps: dep.retainDeps ?? {},
        files: [
          { label: 'artifact', path: retentionSource?.artifact_path, video: true, required: true, requireInsideTempDir: true, expectedSha256: retentionSource?.artifact_checksum, requireExpectedSha256: true },
          { label: 'narration', path: retentionSource?.narration_path, required: true, requireInsideTempDir: true },
          { label: 'fresh-db', path: path.join(dir, 'fresh.db'), required: true, requireInsideTempDir: true, sidecarSuffixes: ['-wal', '-shm'] }
        ]
      });
    } catch (e) {
      res.retention = null;
      res.retentionError = firstLine(e);
      say(`Retention failed: ${res.retentionError}`);
    }

    // 3. evaluate. Our own close result is checked too, so a (mis)reporting retainer cannot certify a failed close.
    res.retentionVerified = isRetentionVerified(res.retention) && res.storageClose?.closed === true;
    if (res.retention) {
      say(`Retention: ${res.retentionVerified ? 'VERIFIED' : 'NOT SAFE'} dir=${res.retention.dir ?? retentionRoot}${res.retention.failures?.length ? ` failures=${JSON.stringify(res.retention.failures)}` : ''}`);
    }
    res.evidence.retainedDir = res.retention?.dir ?? null;
    res.evidence.retainedAvailable = res.retentionVerified;

    // 4./5. cleanup, only when permitted
    res.cleanupEligible = res.retentionVerified && shouldRemoveTempDir({ keepTmp: res.keepTmp, retention: res.retention });
    if (!res.cleanupEligible) {
      say(`${res.keepTmp ? 'KEEP_TMP=1' : 'Retention not verified'}: disposable dir KEPT: ${dir} (delete it yourself afterwards)`);
    } else {
      res.cleanupAttempted = true;
      let rm;
      try { rm = dep.removeDir(dir); } catch (e) { rm = { removed: false, error: firstLine(e) }; }
      res.tempDirRemoved = rm?.removed === true;
      if (res.tempDirRemoved) say('Disposable dir removed.');
      else {
        res.cleanupError = rm?.error ? String(rm.error) : 'unspecified';
        say(`CLEANUP FAILED: could not remove ${dir}: ${res.cleanupError} (evidence IS retained and verified at ${res.evidence.retainedDir}; the temporary directory REMAINS and must be removed manually)`);
      }
    }
  } catch (e) {
    // Unexpected fault: never remove anything on this path (removal only happens inside the guarded step above).
    res.unexpectedError = firstLine(e);
    say(`FINALIZATION ERROR: ${res.unexpectedError}`);
  }

  // 6. classify + resolve (pure; cannot throw)
  const classes = [];
  if (res.unexpectedError) classes.push(FAILURE_CLASS.FINALIZATION_ERROR);
  if (!res.retentionVerified) classes.push(FAILURE_CLASS.RETENTION_UNVERIFIED);
  if (!res.pipelineOk) classes.push(FAILURE_CLASS.PIPELINE_FAILED);
  if (res.cleanupAttempted && !res.tempDirRemoved) classes.push(FAILURE_CLASS.CLEANUP_FAILED);
  res.failureClasses = classes;
  res.exitCode = resolveExitCode(classes);
  res.success = res.exitCode === EXIT_OK;
  try { res.evidence.tempDirAvailable = typeof dir === 'string' ? fs.existsSync(dir) : null; } catch { res.evidence.tempDirAvailable = null; }

  const kept = res.evidence.tempDirAvailable ? ` temp dir kept: ${dir};` : '';
  const retained = res.retentionVerified ? ` evidence retained and verified at ${res.evidence.retainedDir};` : ' evidence NOT retained/verified;';
  const pipe = res.pipelineOk ? 'pipeline assertions passed' : `pipeline assertions FAILED${pipelineFailureReason ? ` (${pipelineFailureReason})` : ''}`;
  switch (res.exitCode) {
    case EXIT_OK:
      status(res, 'PROVEN'); say(SUCCESS_LINE); break;
    case FINALIZATION_ERROR_EXIT_CODE:
      status(res, 'FINALIZATION_ERROR');
      say(`RESULT: NOT PROVEN -- unexpected finalization error: ${res.unexpectedError};${kept} ${pipe}; exit code ${res.exitCode}`); break;
    case RETENTION_EXIT_CODE:
      status(res, 'NOT_PRESERVED');
      say(`RESULT: NOT PROVEN -- PROOF ARTIFACTS NOT PRESERVED (retention unverified);${kept} ${pipe}; exit code ${res.exitCode}; do NOT treat this run as an archived proof`); break;
    case PIPELINE_EXIT_CODE:
      status(res, 'PIPELINE_FAILED');
      say(`RESULT: NOT PROVEN -- ${pipe} (see FAIL lines / stage results above);${retained}${kept} exit code ${res.exitCode}`); break;
    case CLEANUP_EXIT_CODE:
      status(res, 'CLEANUP_FAILED');
      say(`RESULT: NOT FULLY SUCCESSFUL -- ${pipe} and${retained} but CLEANUP FAILED;${kept} exit code ${res.exitCode}`); break;
    default:
      status(res, 'FAILED'); say(`RESULT: NOT PROVEN -- exit code ${res.exitCode}`);
  }
  if (classes.length > 1) say(`Failure classes (all that applied): ${classes.join(', ')}`);
  return res;
}

function status(res, s) { res.status = s; }
