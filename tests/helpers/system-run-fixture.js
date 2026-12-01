import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { SystemRunRecorder } from '../../src/state/SystemRun.js';
import { RunOutcomeAccumulator, EVIDENCE_DECISION, EVIDENCE_VERSION, decideRunStatus } from '../../src/autonomous/runOutcome.js';

const COUNT_KEYS = ['attempted', 'succeeded', 'failed', 'verdicts', 'skippedByPolicy'];

/**
 * Builds a self-consistent completion-evidence object (v2) from per-stage
 * counts (attempted is derived). Default = a valid PRODUCTION run: one item
 * newly rendered AND newly Gate-2-passed in this run, publication skipped by
 * policy. `items` supplies the item-level records ({ produced, cleared });
 * when omitted they are synthesised from the stage counts (self-consistent,
 * but NOT backed by database rows -- use seedItem() for that).
 */
export function buildEvidence({ stages, status, mode = 'SIMULATION', eligibleAtStart = 1, mandatoryEligibleAtStart = 1, stopReason = 'no_progress', failures = [], items, production, clearance, overrides = {} } = {}) {
  const defs = stages ?? {
    'media-production': { tier: 'mandatory', succeeded: 1 },
    'final-compliance': { tier: 'mandatory', succeeded: 1 },
    publication: { tier: 'optional', skippedByPolicy: 1 }
  };
  const mk = () => Object.fromEntries(COUNT_KEYS.map((k) => [k, 0]));
  const out = { stages: {}, mandatory: mk(), optional: mk() };
  for (const [name, d] of Object.entries(defs)) {
    const c = { succeeded: 0, failed: 0, verdicts: 0, skippedByPolicy: 0, ...d };
    c.attempted = c.succeeded + c.failed + c.verdicts + c.skippedByPolicy;
    const { tier, ...counts } = c;
    out.stages[name] = { tier, ...counts };
    for (const k of COUNT_KEYS) out[tier][k] += counts[k];
  }
  const prodSucceeded = out.stages['media-production']?.succeeded ?? 0;
  const clearSucceeded = out.stages['final-compliance']?.succeeded ?? 0;
  const clearVerdicts = out.stages['final-compliance']?.verdicts ?? 0;
  const prod = { rendered: prodSucceeded, alreadyRendered: 0, ...(production ?? {}) };
  const clear = { passed: clearSucceeded, alreadyValid: 0, review: clearVerdicts, block: 0, ...(clearance ?? {}) };
  const itemSet = items ?? {
    produced: Array.from({ length: prod.rendered }, (_, i) => ({ contentVersionId: `cv-${i}`, mediaArtifactId: `ma-${i}`, artifactChecksum: `chk-${i}` })),
    cleared: Array.from({ length: clear.passed }, (_, i) => ({ contentVersionId: `cv-${i}`, recordId: `rec-${i}`, mediaArtifactId: `ma-${i}`, artifactChecksum: `chk-${i}` }))
  };
  const evidence = {
    v: EVIDENCE_VERSION,
    status: status ?? decideRunStatus({ mandatory: out.mandatory }),
    mode,
    stopReason,
    sweeps: 1,
    eligible: { atStart: eligibleAtStart, mandatoryAtStart: mandatoryEligibleAtStart },
    attempted: out.mandatory.attempted + out.optional.attempted,
    mandatory: out.mandatory,
    optional: out.optional,
    production: prod,
    clearance: clear,
    items: itemSet,
    stages: out.stages,
    failures
  };
  return { ...evidence, ...overrides };
}

/** Evidence for items produced by seedItem(): produced/cleared lists are taken from the seeded rows. */
export function evidenceForSeeded(seeded, extra = {}) {
  const list = Array.isArray(seeded) ? seeded : [seeded];
  const produced = list.filter((i) => i.producedClaim !== false).map((i) => ({ contentVersionId: i.contentVersionId, mediaArtifactId: i.mediaArtifactId, artifactChecksum: i.artifactChecksum }));
  const cleared = list.filter((i) => i.recordId && i.clearedClaim !== false).map((i) => ({ contentVersionId: i.contentVersionId, recordId: i.recordId, mediaArtifactId: i.boundArtifactId ?? i.mediaArtifactId, artifactChecksum: i.boundChecksum ?? i.artifactChecksum }));
  return buildEvidence({
    stages: {
      'media-production': { tier: 'mandatory', succeeded: produced.length },
      'final-compliance': { tier: 'mandatory', succeeded: cleared.length },
      publication: { tier: 'optional', skippedByPolicy: 1 }
    },
    items: { produced, cleared },
    ...extra
  });
}

const iso = (ms = Date.now()) => new Date(ms).toISOString();

/**
 * Seeds REAL rows for one content item inside a disposable database:
 * opportunity -> brief -> script -> content_version -> production, then
 * (optionally) a media_artifacts row + RENDERED decision_log row, then
 * (optionally) a gate2_compliance_records row + GATE2_PASS decision_log row.
 * Every artifact/record timestamp defaults to NOW (inside the run window);
 * pass `renderedAt` / `passedAt` to simulate a row from an EARLIER run.
 * Rows are written exactly as the real stages write them (same columns, same
 * decision_log decision/reason shapes).
 */
export function seedItem(storage, runId, {
  produce = true, pass = true, logRendered = true, logPass = true,
  renderedAt = iso(), passedAt = iso(), passDecision = 'PASS',
  bindToArtifact = null, bindChecksum = null, contentVersionId = null, existingArtifact = null,
  renderedByPriorRun = false, provenanceRunId = undefined, priorRun = {}, loggedAt = null
} = {}) {
  const id = () => crypto.randomUUID();
  let cv = contentVersionId;
  if (!cv) {
    const opp = id(); const brief = id(); const script = id(); cv = id();
    storage.run(`INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'T', 'rss', ?, 'RESEARCH_HANDED_OFF_TEST_FIXTURE')`, [opp, iso()]);
    storage.run(`INSERT INTO content_briefs (id, opportunity_id, research_project_id, working_title, created_at) VALUES (?, ?, NULL, 'T', ?)`, [brief, opp, iso()]);
    storage.run(`INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, 'Body.', '[]', ?)`, [script, brief, iso()]);
    storage.run(`INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, 'FINAL_COMPLIANCE', ?)`, [cv, brief, script, iso()]);
  }
  const out = { contentVersionId: cv, mediaArtifactId: null, artifactChecksum: null, recordId: null };
  if (existingArtifact) {
    out.mediaArtifactId = existingArtifact.mediaArtifactId;
    out.artifactChecksum = existingArtifact.artifactChecksum;
  } else if (produce) {
    const prodId = id();
    storage.run(
      `INSERT INTO productions (id, content_version_id, script_id, artifact_type, artifact_path, artifact_checksum, manifest_json, created_at)
       VALUES (?, ?, (SELECT script_id FROM content_versions WHERE id = ?), 'production_manifest_v1', '/tmp/x', 'deadbeef', '{}', ?)`,
      [prodId, cv, cv, iso()]
    );
    out.mediaArtifactId = id();
    out.artifactChecksum = crypto.randomBytes(32).toString('hex');
    storage.run(
      `INSERT INTO media_artifacts
        (id, production_id, content_version_id, render_spec_json, render_spec_checksum, narration_path, narration_duration_seconds,
         artifact_path, artifact_checksum, duration_seconds, width, height, video_codec, audio_codec, created_at)
       VALUES (?, ?, ?, '{}', 'chk', '/tmp/n.wav', 5.0, '/tmp/v.mp4', ?, 5.0, 1280, 720, 'h264', 'aac', ?)`,
      [out.mediaArtifactId, prodId, cv, out.artifactChecksum, renderedAt]
    );
    let renderRun = runId;
    if (renderedByPriorRun) {
      // A genuine EARLIER run: its own system_runs row, started before the artifact existed.
      renderRun = id();
      storage.run(
        `INSERT INTO system_runs (id, mode, autonomous_enabled, started_at, finished_at, status, config_snapshot) VALUES (?, '${priorRun.mode ?? 'SIMULATION'}', 0, ?, ?, '${priorRun.status ?? 'COMPLETED'}', '{}')`,
        [renderRun, priorRun.startedAt ?? iso(Date.parse(renderedAt) - 1000), priorRun.finishedAt === undefined ? iso(Date.parse(renderedAt) + 1000) : priorRun.finishedAt]
      );
    }
    if (provenanceRunId !== undefined) renderRun = provenanceRunId;
    out.renderRunId = renderRun;
    if (logRendered || renderedByPriorRun) {
      storage.run(
        `INSERT INTO decision_log (id, run_id, subject_type, subject_id, decision, reason, created_at)
         VALUES (?, ?, 'content_version', ?, 'RENDERED', ?, ?)`,
        [id(), renderRun, cv, `media_artifact_persisted_${out.mediaArtifactId}`, loggedAt ?? renderedAt]
      );
    }
  }
  if (pass) {
    out.recordId = id();
    out.boundArtifactId = bindToArtifact ?? out.mediaArtifactId;
    out.boundChecksum = bindChecksum ?? out.artifactChecksum;
    storage.run(
      `INSERT INTO gate2_compliance_records
        (id, content_version_id, decision, policy_version, rule_ids_json, rule_results_json,
         bound_content_script_id, bound_script_id, bound_script_version, bound_production_script_id,
         bound_media_artifact_id, bound_artifact_checksum, bound_working_title, bound_viewer_promise, bound_metadata_json,
         evidence_json, created_at, evaluation_json, evaluation_digest)
       VALUES (?, ?, ?, 'v1', '[]', '[]', 's', 's', 1, 's', ?, ?, 'T', 'P', '{}', '{}', ?, '{}', ?)`,
      [out.recordId, cv, passDecision, out.boundArtifactId, out.boundChecksum, passedAt, 'a'.repeat(64)]
    );
    if (logPass) {
      storage.run(
        `INSERT INTO decision_log (id, run_id, subject_type, subject_id, decision, reason, created_at)
         VALUES (?, ?, 'content_version', ?, 'GATE2_PASS', ?, ?)`,
        [id(), runId, cv, `gate2_PASS_record_${out.recordId}_policy_v1`, passedAt]
      );
    }
  }
  return out;
}

export { RunOutcomeAccumulator, EVIDENCE_DECISION };

/**
 * Builds a DISPOSABLE database (real migrations, real SystemRunRecorder) that
 * holds one system_runs row in the requested state. Never touches a real
 * database. Returns { dbPath, runId }.
 *
 * @param {string} dir   existing temp directory
 * @param {object} [o]
 * @param {'COMPLETED'|'FAILED'|'STOPPED'|'RUNNING'} [o.status]
 * @param {'SIMULATION'|'LIVE'} [o.mode]
 * @param {string} [o.startedAt]   override started_at (ISO)
 * @param {string|null} [o.finishedAt] override finished_at (ISO or null)
 * @param {boolean} [o.extraRunning]  add a second, unrelated RUNNING row
 * @param {object|string|null} [o.evidence] completion evidence row. undefined =
 *   a valid PRODUCTION evidence object for completed statuses; null = none;
 *   an object is stored as JSON; a string is stored verbatim (malformed tests).
 *   Written with the release in one transaction (finishWithEvidence) for
 *   objects; strings are inserted directly after a plain release.
 */
export async function makeRunDb(dir, { status = 'COMPLETED', mode = 'SIMULATION', startedAt, finishedAt, extraRunning = false, evidence, setup } = {}) {
  const dbPath = path.join(dir, 'data', 'media-engine.db');
  fs.mkdirSync(path.dirname(dbPath), { recursive: true });
  const storage = new SqliteStorageDriver({ dbPath });
  await storage.migrate();
  try {
  const recorder = new SystemRunRecorder(storage);
  // LIVE is refused by the recorder unless autonomous is enabled, so the row
  // is always created as SIMULATION and the mode is rewritten for the test.
  const acquired = recorder.acquireExclusive({ mode: 'SIMULATION', configSnapshot: {} });
  if (!acquired.acquired) throw new Error('fixture: guard unexpectedly held');
  const runId = acquired.id;
  const COMPLETED_LIKE = ['COMPLETED', 'COMPLETED_NO_WORK', 'COMPLETED_WITH_FAILURES', 'FAILED'];
  if (COMPLETED_LIKE.includes(status)) {
    // `setup(storage, runId)` seeds real rows and returns a context;
    // `evidence` may be a function of that context. With neither supplied, a
    // COMPLETED fixture is a genuinely linked PRODUCTION run: one item rendered
    // and newly Gate-2-passed inside the run window, backed by real rows.
    let ctx;
    if (typeof setup === 'function') ctx = setup(storage, runId);
    else if (evidence === undefined && status === 'COMPLETED') ctx = seedItem(storage, runId);
    const resolved = typeof evidence === 'function' ? evidence(ctx) : evidence;
    const ev = resolved === undefined ? (status === 'COMPLETED' ? evidenceForSeeded(ctx) : null) : resolved;
    if (ev !== null && typeof ev === 'object') {
      recorder.finishWithEvidence(runId, { ...ev, status }, { stopReason: null });
    } else {
      recorder.finish(runId, { status, stopReason: null });
      if (typeof ev === 'string') {
        recorder.logDecision(runId, { subjectType: 'system_run', subjectId: runId, decision: EVIDENCE_DECISION, reason: ev });
      }
    }
  }
  if (status === 'STOPPED') {
    storage.run("UPDATE system_runs SET status = 'STOPPED', finished_at = ? WHERE id = ?", [new Date().toISOString(), runId]);
  }
  if (mode !== 'SIMULATION') storage.run('UPDATE system_runs SET mode = ? WHERE id = ?', [mode, runId]);
  if (startedAt !== undefined) storage.run('UPDATE system_runs SET started_at = ? WHERE id = ?', [startedAt, runId]);
  if (finishedAt !== undefined) storage.run('UPDATE system_runs SET finished_at = ? WHERE id = ?', [finishedAt, runId]);
  if (extraRunning) {
    storage.run(
      "INSERT INTO system_runs (id, mode, autonomous_enabled, started_at, status, config_snapshot) VALUES (?, 'SIMULATION', 0, ?, 'RUNNING', '{}')",
      ['11111111-1111-4111-8111-111111111111', new Date().toISOString()]
    );
  }
  return { dbPath, runId };
  } finally {
    try { storage.close(); } catch { /* ignore double-close / already closed */ }
  }
}
