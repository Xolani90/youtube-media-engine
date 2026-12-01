#!/usr/bin/env node
/**
 * Completion verifier for the scheduled workflow (cache-save gate).
 *
 * A green scheduled run must mean a NEW, eligible autonomous run completed and
 * its persisted state is what gets saved. This script checks the exact
 * system_runs row named by the run-result file (see
 * src/autonomous/runResultFile.js). It is READ-ONLY.
 *
 * Usage:
 *   node scripts/verify-run-completion.js --not-before <ISO-UTC> \
 *        [--db <path>] [--result-file <path>]
 *
 *   --db           default: SQLITE_PATH
 *   --result-file  default: AME_RUN_RESULT_FILE
 *   --not-before   UTC instant (YYYY-MM-DDTHH:mm:ss.sssZ) recorded by the
 *                  workflow immediately before the application started. A run
 *                  that started earlier is stale evidence and is rejected.
 *
 * The status string is never trusted on its own: the run must also carry ONE
 * RUN_COMPLETION_EVIDENCE decision_log row (written in the same transaction as
 * the release) that passes strict structural + arithmetic validation, agrees
 * with the row's status, and classifies as PRODUCTION (COMPLETED, no mandatory
 * failure, mandatory work succeeded, and >= 1 content item newly cleared by a
 * Gate 2 PASS written by THIS run, whose media artifact this engine genuinely
 * rendered either in this run or in an EARLIER run). ALREADY_VALID, Gate 2
 * REVIEW/BLOCK, render-only runs and quality rejections are never production.
 * R-004 D6 invocation-fatal evidence (v3) is valid only as FAILED and is always
 * REJECTED for cache-save/production eligibility with a specific diagnostic.
 *
 * The production relationship is NOT trusted from the evidence. Every cleared
 * item it names is re-verified here against persisted rows: the append-only
 * gate2_compliance_records PASS row (PASS, same content version, bound to the
 * named media artifact id and checksum, created inside this run's window), the
 * decision_log GATE2_PASS row of this run naming that record, the
 * media_artifacts row (same content version, id and checksum) and RENDERED
 * PROVENANCE: exactly one decision_log RENDERED row for that exact artifact id
 * and content version, written by a run that exists in system_runs and had
 * started when the artifact was created (the media stage writes it in the same
 * transaction as the artifact row; it may belong to an earlier run). An
 * existing artifact with no such row is rejected. Artifacts the evidence says
 * THIS run rendered are additionally required to be created in this run's
 * window with the RENDERED row of this run. The per-run counts of RENDERED and
 * GATE2_PASS decision_log rows must equal the evidence counts. Any mismatch is
 * a rejection (exit 1).
 *
 * Outcomes: 0 = PRODUCTION verified (cache may be saved); 4 = NO_WORK and
 * 5 = NO_PRODUCTION (valid, but nothing may be saved); 1 = rejected.
 *
 * PASS (exit 0) requires ALL of:
 *   - result file is a regular non-symlink file, <= 1 KiB, strict JSON with
 *     exactly one key, runId, a lowercase UUID v4
 *   - exactly one system_runs row with that id
 *   - status = 'COMPLETED' with valid PRODUCTION evidence (see above)
 *   - no system_runs row in status 'RUNNING'
 *   - mode = 'SIMULATION'
 *   - started_at and finished_at are valid ISO-8601 UTC (…Z) timestamps
 *   - finished_at >= started_at >= --not-before
 *
 * Exit codes: 0 = verified production run, 1 = verification failed, 2 = could
 * not run (bad arguments, database missing/unreadable/not a database, query
 * error), 4 = verified no-work run, 5 = verified run without production.
 * Anything else is non-zero too; nothing here ever returns 0 by default.
 */
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';
import Database from 'better-sqlite3';
import { RUN_ID_PATTERN } from '../src/autonomous/runResultFile.js';
import {
  RUN_STATUS,
  EVIDENCE_DECISION,
  validateCompletionEvidence,
  classifyEvidence
} from '../src/autonomous/runOutcome.js';

export const EXIT_OK = 0;
export const EXIT_FAILED = 1;
export const EXIT_COULD_NOT_RUN = 2;
// 3 is reserved by the entrypoint (ADR-0024 refusal).
/** Valid, independently verified run that attempted no mandatory work. Nothing may be saved. */
export const EXIT_NO_WORK = 4;
/** Valid run whose mandatory work produced only terminal verdicts / no Gate 2 clearance. Nothing may be saved. */
export const EXIT_NO_PRODUCTION = 5;
export const MAX_RESULT_FILE_BYTES = 1024;
const REQUIRED_MODE = 'SIMULATION';
/** Prior-run statuses that can vouch for a render: finished, and the render itself was not rolled back. */
const PROVENANCE_RUN_STATUSES = [RUN_STATUS.COMPLETED, RUN_STATUS.COMPLETED_WITH_FAILURES];
const ISO_UTC = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/;

const SQL = `
SELECT
  (SELECT COUNT(*)    FROM system_runs WHERE id = @id) AS matching_rows,
  (SELECT status      FROM system_runs WHERE id = @id) AS status,
  (SELECT mode        FROM system_runs WHERE id = @id) AS mode,
  (SELECT started_at  FROM system_runs WHERE id = @id) AS started_at,
  (SELECT finished_at FROM system_runs WHERE id = @id) AS finished_at,
  (SELECT COUNT(*)    FROM system_runs WHERE status = 'RUNNING') AS running_rows`;

/** @returns {number|null} epoch ms, or null if not a canonical ISO-8601 UTC timestamp */
export function parseIsoUtc(value) {
  if (typeof value !== 'string' || !ISO_UTC.test(value)) return null;
  const ms = Date.parse(value);
  if (Number.isNaN(ms)) return null;
  return new Date(ms).toISOString() === value ? ms : null;
}

/** Reads and strictly validates the result file. Returns { runId } or { error }. */
export function readResultFile(filePath) {
  let st;
  try {
    st = fs.lstatSync(filePath);
  } catch (err) {
    return { error: `result file missing or unreadable (${err.code ?? err.message})` };
  }
  if (st.isSymbolicLink()) return { error: 'result file is a symlink' };
  if (!st.isFile()) return { error: 'result file is not a regular file' };
  if (st.size > MAX_RESULT_FILE_BYTES) return { error: `result file exceeds ${MAX_RESULT_FILE_BYTES} bytes` };
  let parsed;
  try {
    parsed = JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return { error: 'result file is not valid JSON' };
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    return { error: 'result file must be a JSON object' };
  }
  const keys = Object.keys(parsed);
  if (keys.length !== 1 || keys[0] !== 'runId') return { error: 'result file must contain exactly one key: runId' };
  if (typeof parsed.runId !== 'string' || !RUN_ID_PATTERN.test(parsed.runId)) {
    return { error: 'runId is not a lowercase UUID v4' };
  }
  return { runId: parsed.runId };
}

/**
 * @returns {{ code: number, reasons: string[], runId?: string }}
 */
export function verifyRunCompletion({ dbPath, resultFile, notBefore }) {
  const notBeforeMs = parseIsoUtc(notBefore);
  if (!dbPath) return { code: EXIT_COULD_NOT_RUN, reasons: ['no database path (--db or SQLITE_PATH)'] };
  if (!resultFile) return { code: EXIT_COULD_NOT_RUN, reasons: ['no result file path (--result-file or AME_RUN_RESULT_FILE)'] };
  if (notBeforeMs === null) return { code: EXIT_COULD_NOT_RUN, reasons: ['--not-before must be an ISO-8601 UTC timestamp (YYYY-MM-DDTHH:mm:ss.sssZ)'] };

  const file = readResultFile(resultFile);
  if (file.error) return { code: EXIT_FAILED, reasons: [file.error] };

  let row;
  let evidenceRows = [];
  let db;
  try {
    db = new Database(dbPath, { readonly: true, fileMustExist: true });
    db.pragma('query_only = ON');
    row = db.prepare(SQL).get({ id: file.runId });
    evidenceRows = db
      .prepare(`SELECT reason FROM decision_log WHERE run_id = ? AND subject_type = 'system_run' AND decision = ?`)
      .all(file.runId, EVIDENCE_DECISION);
  } catch (err) {
    try { db?.close(); } catch { /* read-only handle */ }
    return { code: EXIT_COULD_NOT_RUN, reasons: [`database check could not run: ${err.code ?? ''} ${err.message}`.trim()], runId: file.runId };
  }
  try {
    return finishVerification({ db, row, evidenceRows, file, notBeforeMs });
  } catch (err) {
    return { code: EXIT_COULD_NOT_RUN, reasons: [`database check could not run: ${err.code ?? ''} ${err.message}`.trim()], runId: file.runId };
  } finally {
    try { db?.close(); } catch { /* read-only handle */ }
  }
}

/**
 * Independently re-verifies the production relationship named by the evidence
 * against persisted rows. Returns a list of rejection reasons (empty = every
 * claimed item is confirmed). READ-ONLY.
 */
export function verifyItemLinkage(db, { runId, startedMs, finishedMs, evidence }) {
  const reasons = [];
  const inWindow = (iso) => {
    const ms = parseIsoUtc(iso);
    return ms !== null && startedMs !== null && finishedMs !== null && ms >= startedMs && ms <= finishedMs;
  };
  const countLog = db.prepare(
    `SELECT COUNT(*) AS n FROM decision_log
      WHERE run_id = ? AND subject_type = 'content_version' AND subject_id = ? AND decision = ? AND instr(reason, ?) = 1`
  );
  const provenance = db.prepare(
    `SELECT d.run_id AS run_id, d.created_at AS logged_at, r.started_at AS run_started_at,
            r.finished_at AS run_finished_at, r.status AS run_status, r.mode AS run_mode
       FROM decision_log d LEFT JOIN system_runs r ON r.id = d.run_id
      WHERE d.subject_type = 'content_version' AND d.subject_id = ? AND d.decision = 'RENDERED' AND d.reason = ?`
  );
  const artifactById = db.prepare('SELECT id, content_version_id, artifact_checksum, created_at FROM media_artifacts WHERE id = ?');
  const recordById = db.prepare(
    'SELECT id, content_version_id, decision, bound_media_artifact_id, bound_artifact_checksum, created_at FROM gate2_compliance_records WHERE id = ?'
  );

  for (const p of evidence.items.produced) {
    const a = artifactById.get(p.mediaArtifactId);
    if (!a) { reasons.push(`produced artifact ${p.mediaArtifactId} does not exist in media_artifacts`); continue; }
    if (a.content_version_id !== p.contentVersionId) reasons.push(`produced artifact ${p.mediaArtifactId} belongs to content version ${a.content_version_id}, not ${p.contentVersionId}`);
    if (a.artifact_checksum !== p.artifactChecksum) reasons.push(`produced artifact ${p.mediaArtifactId} checksum differs from the evidence`);
    if (!inWindow(a.created_at)) reasons.push(`produced artifact ${p.mediaArtifactId} was not created inside this run's window (previously existing, not new production)`);
    if (countLog.get(runId, p.contentVersionId, 'RENDERED', `media_artifact_persisted_${p.mediaArtifactId}`).n !== 1) {
      reasons.push(`no RENDERED decision_log row of this run for artifact ${p.mediaArtifactId}`);
    }
  }
  for (const c of evidence.items.cleared) {
    const r = recordById.get(c.recordId);
    if (!r) { reasons.push(`Gate 2 record ${c.recordId} does not exist`); continue; }
    if (r.decision !== 'PASS') reasons.push(`Gate 2 record ${c.recordId} is ${r.decision}, not PASS`);
    if (r.content_version_id !== c.contentVersionId) reasons.push(`Gate 2 record ${c.recordId} belongs to content version ${r.content_version_id}, not ${c.contentVersionId}`);
    if (r.bound_media_artifact_id !== c.mediaArtifactId || r.bound_artifact_checksum !== c.artifactChecksum) {
      reasons.push(`Gate 2 record ${c.recordId} is bound to a different media artifact than the evidence names`);
    }
    if (!inWindow(r.created_at)) reasons.push(`Gate 2 record ${c.recordId} was not created inside this run's window (previously valid, not new clearance)`);
    const a = artifactById.get(c.mediaArtifactId);
    if (!a || a.content_version_id !== c.contentVersionId || a.artifact_checksum !== c.artifactChecksum) {
      reasons.push(`media artifact ${c.mediaArtifactId} bound by Gate 2 record ${c.recordId} does not match the content version / checksum`);
    }
    if (countLog.get(runId, c.contentVersionId, 'GATE2_PASS', `gate2_PASS_record_${c.recordId}_`).n !== 1) {
      reasons.push(`no GATE2_PASS decision_log row of this run for record ${c.recordId}`);
    }
    // Render provenance: this engine must have genuinely rendered the artifact (this run OR an earlier one).
    if (a && a.content_version_id === c.contentVersionId) {
      const rows = provenance.all(c.contentVersionId, `media_artifact_persisted_${c.mediaArtifactId}`);
      if (rows.length !== 1) {
        reasons.push(`media artifact ${c.mediaArtifactId} has ${rows.length} RENDERED provenance row(s) (exactly 1 required): no proof this engine rendered it`);
      } else {
        const w = rows[0];
        const startedAt = parseIsoUtc(w.run_started_at);
        const finishedAt = parseIsoUtc(w.run_finished_at);
        const createdAt = parseIsoUtc(a.created_at);
        const loggedAt = parseIsoUtc(w.logged_at);
        const tag = `RENDERED provenance row for artifact ${c.mediaArtifactId}`;
        if (!w.run_id || startedAt === null) reasons.push(`${tag} does not belong to a recorded run`);
        else if (!PROVENANCE_RUN_STATUSES.includes(w.run_status)) reasons.push(`${tag} belongs to run ${w.run_id} with status ${w.run_status} (a finished, successful run is required)`);
        else if (w.run_mode !== REQUIRED_MODE) reasons.push(`${tag} belongs to a ${w.run_mode} run, not ${REQUIRED_MODE}`);
        else if (finishedAt === null || finishedAt < startedAt) reasons.push(`${tag} belongs to run ${w.run_id}, which is not finished`);
        else if (createdAt === null || loggedAt === null) reasons.push(`${tag}: artifact or log timestamp is not a valid ISO-8601 UTC timestamp`);
        else if (createdAt < startedAt || createdAt > finishedAt) reasons.push(`artifact ${c.mediaArtifactId} was created outside the execution window of the run its RENDERED provenance row names`);
        else if (loggedAt < startedAt || loggedAt > finishedAt) reasons.push(`${tag} was logged outside the execution window of its run (late-inserted)`);
      }
    }
  }
  const total = (decision, prefix) =>
    db.prepare(`SELECT COUNT(*) AS n FROM decision_log WHERE run_id = ? AND subject_type = 'content_version' AND decision = ? AND instr(reason, ?) = 1`).get(runId, decision, prefix).n;
  const renderedRows = total('RENDERED', 'media_artifact_persisted_');
  if (renderedRows !== evidence.production.rendered) reasons.push(`this run logged ${renderedRows} RENDERED row(s) but the evidence claims ${evidence.production.rendered}`);
  const passRows = total('GATE2_PASS', 'gate2_PASS_record_');
  if (passRows !== evidence.clearance.passed) reasons.push(`this run logged ${passRows} GATE2_PASS row(s) but the evidence claims ${evidence.clearance.passed} new clearance(s)`);
  return reasons;
}

function finishVerification({ db, row, evidenceRows, file, notBeforeMs }) {

  const reasons = [];
  if (row.matching_rows !== 1) reasons.push(`expected exactly 1 system_runs row for ${file.runId}, found ${row.matching_rows}`);
  if (!Object.values(RUN_STATUS).includes(row.status)) {
    reasons.push(`run status is ${row.status}, not COMPLETED (or another completed run status)`);
  } else if (row.status === RUN_STATUS.FAILED) {
    reasons.push('run status is FAILED, not COMPLETED');
  }
  if (row.running_rows !== 0) reasons.push(`${row.running_rows} system_runs row(s) still RUNNING`);
  if (row.mode !== REQUIRED_MODE) reasons.push(`run mode is ${row.mode}, not ${REQUIRED_MODE}`);
  const startedMs = parseIsoUtc(row.started_at);
  const finishedMs = parseIsoUtc(row.finished_at);
  if (startedMs === null) reasons.push('started_at is not a valid ISO-8601 UTC timestamp');
  if (finishedMs === null) reasons.push('finished_at is not a valid ISO-8601 UTC timestamp');
  if (startedMs !== null && startedMs < notBeforeMs) reasons.push('run started before this workflow step began (stale evidence)');
  if (startedMs !== null && finishedMs !== null && finishedMs < startedMs) reasons.push('finished_at is earlier than started_at');

  // Completion evidence: independent of the status string.
  let kind = 'REJECTED';
  if (evidenceRows.length !== 1) {
    reasons.push(
      evidenceRows.length === 0
        ? 'completion evidence is missing (no RUN_COMPLETION_EVIDENCE row for this run)'
        : `expected exactly 1 completion evidence row, found ${evidenceRows.length}`
    );
  } else {
    const checked = validateCompletionEvidence(evidenceRows[0].reason);
    if (!checked.ok) {
      for (const r of checked.reasons) reasons.push(`completion evidence invalid: ${r}`);
    } else {
      if (checked.evidence.status !== row.status) {
        reasons.push(`completion evidence status ${checked.evidence.status} disagrees with run status ${row.status}`);
      }
      if (checked.evidence.mode !== row.mode) {
        reasons.push(`completion evidence mode ${checked.evidence.mode} disagrees with run mode ${row.mode}`);
      }
      if (checked.evidence.invocationFatal?.runId && checked.evidence.invocationFatal.runId !== file.runId) {
        reasons.push(`invocation-fatal evidence runId ${checked.evidence.invocationFatal.runId} disagrees with verified run ${file.runId}`);
      }
      const verdict = classifyEvidence(checked.evidence);
      kind = verdict.kind;
      if (verdict.kind === 'REJECTED') {
        for (const r of verdict.reasons) reasons.push(`run is not an accepted completion: ${r}`);
      } else if (verdict.kind === 'PRODUCTION' || verdict.kind === 'NO_PRODUCTION') {
        // The evidence is a claim. Confirm every produced/cleared item it names,
        // and the per-run RENDERED / GATE2_PASS row counts, against persisted
        // rows -- also when the run is only classified NO_PRODUCTION, so a
        // forged or inconsistent claim is rejected rather than quietly accepted.
        for (const r of verifyItemLinkage(db, { runId: file.runId, startedMs, finishedMs, evidence: checked.evidence })) {
          reasons.push(`item-level evidence not confirmed by the database: ${r}`);
        }
      }
    }
  }

  let code = EXIT_FAILED;
  if (reasons.length === 0) {
    code = kind === 'PRODUCTION' ? EXIT_OK : kind === 'NO_WORK' ? EXIT_NO_WORK : EXIT_NO_PRODUCTION;
  }
  const out = { code, reasons, runId: file.runId };
  if (reasons.length === 0) out.kind = kind;
  if (code === EXIT_NO_WORK || code === EXIT_NO_PRODUCTION) {
    out.notes = classifyEvidence(validateCompletionEvidence(evidenceRows[0].reason).evidence).reasons;
  }
  return out;
}

function parseArgs(argv) {
  const out = {};
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a === '--db') out.db = argv[++i];
    else if (a === '--result-file') out.resultFile = argv[++i];
    else if (a === '--not-before') out.notBefore = argv[++i];
    else throw new Error(`unknown argument: ${a}`);
  }
  return out;
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`[run-completion] ${err.message}`);
    process.exitCode = EXIT_COULD_NOT_RUN;
    return;
  }
  const result = verifyRunCompletion({
    dbPath: args.db ?? process.env.SQLITE_PATH,
    resultFile: args.resultFile ?? process.env.AME_RUN_RESULT_FILE,
    notBefore: args.notBefore
  });
  if (result.code === EXIT_OK) {
    console.log(`[run-completion] VERIFIED run ${result.runId}: PRODUCTION (COMPLETED, evidence valid, newly cleared item(s) with render provenance confirmed in the database), SIMULATION, no RUNNING rows.`);
  } else if (result.code === EXIT_NO_WORK || result.code === EXIT_NO_PRODUCTION) {
    const label = result.code === EXIT_NO_WORK ? 'NO_WORK' : 'NO_PRODUCTION';
    console.log(`[run-completion] ${label} run ${result.runId}: valid run, not a production run; nothing may be saved.`);
    for (const r of result.notes ?? []) console.log(`[run-completion] ${label}: ${r}`);
  } else {
    for (const r of result.reasons) console.error(`[run-completion] ${result.code === EXIT_FAILED ? 'FAILED' : 'COULD NOT RUN'}: ${r}`);
  }
  process.exitCode = result.code;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    main();
  } catch (err) {
    console.error(`[run-completion] unexpected error: ${err?.message ?? err}`);
    process.exitCode = EXIT_COULD_NOT_RUN;
  }
}
