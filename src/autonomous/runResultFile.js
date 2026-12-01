/**
 * Run-result evidence file for the scheduled workflow's completion gate.
 *
 * After an autonomous invocation returns normally (and was not refused),
 * src/index.js records the guard's run id in a tiny JSON file so a separate
 * verifier (scripts/verify-run-completion.js) can look up THAT exact
 * system_runs row. The file is only a pointer: it is never evidence that the
 * run succeeded. The database row decides.
 *
 * Inert unless AME_RUN_RESULT_FILE is set, so local and test invocations are
 * unaffected. When it IS set, any failure to write throws (the process then
 * exits 1 and the workflow refuses to save), i.e. it fails closed.
 *
 * The write is atomic on POSIX: the content goes to a temp file in the SAME
 * directory (exclusive create, fsync), which is then renamed over the final
 * path. A crash mid-write leaves only the temp file, never a partial final
 * file.
 */
import fs from 'node:fs';
import path from 'node:path';

export const RUN_RESULT_FILE_ENV = 'AME_RUN_RESULT_FILE';

/** Lowercase UUID v4, exactly what crypto.randomUUID() produces. */
export const RUN_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/**
 * Atomically writes {"runId": "<id>"} to filePath.
 * @param {string} filePath
 * @param {string} runId lowercase UUID v4
 * @param {object} [fsImpl] injectable fs (tests only)
 */
export function writeRunResultFile(filePath, runId, fsImpl = fs) {
  if (typeof filePath !== 'string' || filePath.length === 0) {
    throw new Error('run result file path must be a non-empty string');
  }
  if (typeof runId !== 'string' || !RUN_ID_PATTERN.test(runId)) {
    throw new Error('run result file requires a lowercase UUID v4 run id');
  }
  const dir = path.dirname(filePath);
  const tmp = path.join(dir, `${path.basename(filePath)}.tmp-${process.pid}`);
  let fd = null;
  try {
    fd = fsImpl.openSync(tmp, 'wx', 0o600);
    fsImpl.writeSync(fd, JSON.stringify({ runId }));
    fsImpl.fsyncSync(fd);
    fsImpl.closeSync(fd);
    fd = null;
    fsImpl.renameSync(tmp, filePath);
  } catch (err) {
    if (fd !== null) {
      try { fsImpl.closeSync(fd); } catch { /* best effort */ }
    }
    try { fsImpl.rmSync(tmp, { force: true }); } catch { /* best effort */ }
    throw err;
  }
}

/**
 * Writes the evidence file when AME_RUN_RESULT_FILE is configured.
 * @returns {boolean} true when a file was written, false when not configured
 * @throws when configured and the run id is missing/invalid or the write fails
 */
export function writeRunResultFileIfConfigured(runId, env = process.env, fsImpl = fs) {
  const target = env[RUN_RESULT_FILE_ENV];
  if (target === undefined || target === '') return false;
  writeRunResultFile(target, runId, fsImpl);
  return true;
}
