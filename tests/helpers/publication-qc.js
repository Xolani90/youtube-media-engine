// Test helper (NOT a test: lives outside tests/unit and tests/integration, so
// it is not matched by the npm test globs). AUD-007 publication-QC fixtures.
//
// Existing publication tests deliberately use tiny synthetic media files and
// focus on gate ordering, retry, idempotency and provider-neutral logic. This
// helper injects a deterministic *gate-shaped* PASS into the REAL central
// publication verifier. It does not replace that verifier: the verifier still
// hashes the exact DB-resolved artifact, re-resolves the DB binding after QC,
// checks the target profile/path and rehashes at the authorization boundary.
// Only the vidlint child process is replaced, because synthetic test files are
// not decodable media. The real QC CLI path is exercised by the publication
// verifier tests and by the real-render integration tests.
import crypto from 'node:crypto';
import fs from 'node:fs';
import { runPublication } from '../../src/publication/pipeline.js';
import { recordOperatorReconciliation } from '../../src/publication/reconciliation.js';
import { VIDEO_QC_SCHEMA } from '../../src/media/videoQc.js';

export function independentSha256(file) {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

/** Deterministic PASS shaped exactly like runVideoQcGate()'s success return. */
export function passingQcGate(file, stage, _opts = {}) {
  const analysedSha256 = independentSha256(file);
  return {
    disabled: false,
    blocked: false,
    analysedSha256,
    result: {
      schema: VIDEO_QC_SCHEMA,
      verdict: 'PASS',
      passed: true,
      profile: stage,
      file,
      blocking: [],
      warnings: [],
      defects: [],
      media: null,
      metrics: null,
      decode: null
    }
  };
}

/** Deterministic gate failure for tests that must prove fail-closed behavior. */
export function failingQcGate({
  verdict = 'FAIL',
  blocking = ['forced_qc_failure'],
  passed = false,
  analysedSha256 = null,
  error = null
} = {}) {
  return (file, stage) => ({
    disabled: false,
    blocked: !passed,
    analysedSha256: analysedSha256 ?? independentSha256(file),
    result: {
      schema: VIDEO_QC_SCHEMA,
      verdict,
      passed,
      profile: stage,
      file,
      blocking,
      warnings: [],
      defects: [],
      media: null,
      metrics: null,
      decode: null,
      error
    }
  });
}

/** Default QC-passing wrapper for existing publication unit tests. */
export function runPublicationWithQc(deps) {
  return runPublication({
    ...deps,
    videoQcOptions: { runQc: passingQcGate, ...(deps.videoQcOptions ?? {}) }
  });
}

/** Default QC-passing wrapper for existing reconciliation tests. */
export function reconcileWithQc(args) {
  return recordOperatorReconciliation({
    ...args,
    videoQcOptions: { runQc: passingQcGate, ...(args.videoQcOptions ?? {}) }
  });
}
