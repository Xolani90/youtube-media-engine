import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { p1NowIso } from './discoveryStore.js';
import { buildAuditObject, evaluateR1, evaluateR2, evaluateR3, evaluateR4 } from './discoveryGates.js';

/**
 * P1 Stage 6 brief (§11) + §9.6 three-phase finalization.
 * Brief files exist ONLY for COMPLETE runs (proposed correction OD-5,
 * pending owner approval; statuses/audit exist for every terminal run).
 */

export const HEADLINE_ONLY_LIMITATIONS = Object.freeze([
  'Underlying article content was not retrieved; candidate claims rest on feed titles and descriptions only.',
  'No fact verification was performed. Headline-only discovery must never be promoted to research-backed evidence.',
]);

function runTxn(storage, fn) {
  if (typeof storage.transactionImmediate === 'function') return storage.transactionImmediate(fn);
  if (typeof storage.transaction === 'function') return storage.transaction(fn);
  return fn();
}

/** Assemble the 15-field brief object deterministically from stored rows. */
export function assembleBrief(storage, runId) {
  const run = storage.get('SELECT * FROM p1_research_runs WHERE run_id = ?', [runId]);
  if (!run) throw new Error(`assembleBrief: run not found: ${runId}`);
  const items = storage.all(
    `SELECT i.*, f.extraction_status FROM p1_discovery_items i
     JOIN p1_feed_fetches f ON f.feed_fetch_id = i.feed_fetch_id
     WHERE i.run_id = ? ORDER BY i.rowid ASC`, [runId],
  );
  const claims = storage.all('SELECT * FROM p1_candidate_claims WHERE run_id = ? ORDER BY rowid ASC', [runId]);
  const fetches = storage.all('SELECT * FROM p1_feed_fetches WHERE run_id = ? ORDER BY rowid ASC', [runId]);
  // Latest audit row (GJ-02b): after UNIQUE(run_id) removal a FAILED
  // reconciliation appends its own audit; the reference should be the most
  // recent record for the run rather than an arbitrary/first row.
  const audit = storage.get('SELECT audit_id FROM p1_audit_records WHERE run_id = ? ORDER BY rowid DESC LIMIT 1', [runId]);
  const gateResults = run.gate_results_json ? JSON.parse(run.gate_results_json) : {};
  const limitations = [...HEADLINE_ONLY_LIMITATIONS];
  for (const item of items) {
    if (!item.published_at && item.published_at_raw) limitations.push(`Unparseable publication date for item ${item.item_id}: ${item.published_at_raw}`);
    if (!item.published_at && !item.published_at_raw) limitations.push(`Missing publication date for item ${item.item_id}.`);
    if (item.published_at && item.retrieved_at && item.published_at > item.retrieved_at) limitations.push(`Publication date in the future relative to retrieval for item ${item.item_id}.`);
    if (item.classification_limitation) limitations.push(`Item ${item.item_id}: ${item.classification_limitation}`);
  }
  const declaredCredibility = items.filter((i) => i.credibility_source === 'OPERATOR_DECLARED').length;
  if (declaredCredibility === 0) {
    limitations.push('Credibility scores are unassessed defaults (1): no operator-declared OD-1 rubric/attestor rule matched any source.');
  } else {
    limitations.push(`Credibility scores are operator-declared for ${declaredCredibility} of ${items.length} source item(s) (OD-1); a score ranks sourcing and is not claim proof.`);
    if (declaredCredibility < items.length) {
      limitations.push(`Credibility is an unassessed default (1) for ${items.length - declaredCredibility} source item(s) without a matching operator rule.`);
    }
  }
  const unresolvedIdentities = items.filter((i) => i.source_identity_status === 'UNRESOLVED').length;
  if (unresolvedIdentities > 0) {
    limitations.push(`Source identity is unresolved for ${unresolvedIdentities} item(s): conflicting validated source types were observed for the same host; conservative RSS fallback applied.`);
  }
  return {
    research_run_id: run.run_id,
    topic: run.topic,
    discovery_question: null,
    intended_audience: null,
    content_angle: null,
    candidate_sources: items.map((i) => ({
      item_id: i.item_id, title: i.title, publisher: i.publisher,
      source_type: i.source_type_validated, source_type_declared: i.source_type_declared,
      classification_validation_status: i.classification_validation_status,
      classification_attestor: i.classification_attestor ?? null,
      classification_evidence_reference: i.classification_evidence_reference ?? null,
      source_identity_status: i.source_identity_status,
      credibility_score: i.credibility_score, credibility_source: i.credibility_source,
      credibility_attestor: i.credibility_attestor ?? null,
      credibility_evidence_reference: i.credibility_evidence_reference ?? null,
      url: i.link_url, canonical_url: i.canonical_url,
      extraction_status: i.extraction_status, access_method: 'RSS', content_hash: null,
      discovery_assessment: 'UNASSESSED',
    })),
    candidate_claims: claims.map((c) => ({
      claim_id: c.claim_id, claim_text: c.claim_text, claim_type: c.claim_type,
      discovery_assessment: c.discovery_assessment, importance: c.importance, confidence: c.confidence,
      headline_item_ids: storage.all(
        `SELECT i.item_id FROM p1_claim_headline_links l
         JOIN p1_headline_evidence e ON e.headline_id = l.headline_id AND e.run_id = ?
         JOIN p1_discovery_items i ON i.item_id = e.item_id AND i.run_id = e.run_id
         WHERE l.claim_id = ? ORDER BY i.rowid ASC`, [runId, c.claim_id],
      ).map((r) => r.item_id),
    })),
    source_provenance: fetches.map((f) => ({
      feed_url: f.feed_url, final_feed_url: f.final_feed_url, feed_publisher: f.feed_publisher,
      feed_format: f.feed_format, retrieved_at: f.retrieved_at, extraction_status: f.extraction_status,
      http_status: f.http_status, bytes_received: f.bytes_received, redirect_count: f.redirect_count,
    })),
    topic_relevance: {
      max_topic_match_score: items.reduce((m, i) => Math.max(m, i.topic_match_score), 0),
      items: items.map((i) => ({
        item_id: i.item_id, topic_match_score: i.topic_match_score,
        matching_key_phrases: i.matching_key_phrases_json ? JSON.parse(i.matching_key_phrases_json) : [],
      })),
    },
    evidence_limitations: limitations,
    acquisition_limitations: fetches
      .filter((f) => f.extraction_status !== 'SUCCESS')
      .map((f) => `Feed ${f.feed_url}: ${f.extraction_status}${f.http_status ? ` (HTTP ${f.http_status})` : ''}${f.redirect_count ? ` after ${f.redirect_count} redirect(s)` : ''}`),
    gate_decisions: {
      R1: gateResults.R1?.result ?? 'NOT_EVALUATED', R2: gateResults.R2?.result ?? 'NOT_EVALUATED',
      R3: gateResults.R3?.result ?? 'NOT_EVALUATED', R4: gateResults.R4?.result ?? 'NOT_EVALUATED',
    },
    audit_reference: audit?.audit_id ?? null,
    final_discovery_status: run.final_discovery_status,
    approval_status: run.approval_status,
    production_eligibility: false,
  };
}

/**
 * §11.3 guard contract: returns true (eligible) only if ALL checks pass;
 * every genuine P1 brief fails. Throws never; missing/mistyped = false.
 */
export function assertNotProductionEligible(brief) {
  try {
    if (!brief || typeof brief !== 'object') return false;
    if (brief.approval_status !== 'RESEARCH_BACKED') return false;
    if (brief.production_eligibility !== true) return false;
    const limitations = brief.evidence_limitations;
    if (!Array.isArray(limitations)) return false;
    if (HEADLINE_ONLY_LIMITATIONS.some((s) => limitations.includes(s))) return false;
    if (!Array.isArray(brief.candidate_claims)) return false;
    return brief.candidate_claims.every((c) => c && typeof c === 'object'
      && typeof c.verification_status === 'string' && c.verification_status.length > 0
      && c.verification_status !== c.discovery_assessment);
  } catch {
    return false;
  }
}

export function briefFileName(runId) {
  return `p1-discovery-brief-${runId}.json`;
}

function writeBriefFileAtomic(brief, briefDir, runId) {
  fs.mkdirSync(briefDir, { recursive: true });
  const finalPath = path.join(briefDir, briefFileName(runId));
  const tmpPath = path.join(briefDir, `.tmp-${briefFileName(runId)}`);
  fs.writeFileSync(tmpPath, `${JSON.stringify(brief, null, 2)}\n`, 'utf8');
  fs.renameSync(tmpPath, finalPath);
  return finalPath;
}

/**
 * §9.6 finalization: Phase A audit row (txn) → Phase B brief file →
 * Phase C COMPLETE (txn). Idempotent: a COMPLETE run returns as-is;
 * a DISCOVERY_COMPLETE run with an existing audit row reuses it.
 */
export function finalizeComplete(storage, runId, { briefDir, now = new Date() } = {}) {
  if (!briefDir) throw new TypeError('finalizeComplete: briefDir is required');
  const run = storage.get('SELECT * FROM p1_research_runs WHERE run_id = ?', [runId]);
  if (!run) throw new Error(`finalizeComplete: run not found: ${runId}`);
  if (run.status === 'COMPLETE') return { status: 'COMPLETE', idempotentReplay: true };
  if (run.status !== 'DISCOVERY_COMPLETE') throw new Error(`finalizeComplete: run ${runId} is ${run.status}, not DISCOVERY_COMPLETE`);
  // GJ-01: never mint a COMPLETE brief from gate results that were merely
  // asserted (e.g. a direct-SQL DISCOVERY_COMPLETE with forged/absent
  // gate_results_json). Recompute R1-R4 from stored facts and require PASS.
  const recomputed = {
    R1: evaluateR1(storage, runId), R2: evaluateR2(storage, runId),
    R3: evaluateR3(storage, runId), R4: evaluateR4(storage, runId),
  };
  const failedGates = Object.entries(recomputed).filter(([, r]) => r.result !== 'PASS').map(([k]) => k);
  if (failedGates.length > 0) {
    throw new Error(`finalizeComplete: gates not all PASS on recomputation (${failedGates.join(',')}); refusing to finalize`);
  }
  // Phase A
  runTxn(storage, () => {
    // GJ-01e: persist the recomputed results so the brief's gate_decisions
    // and the stored record reflect evaluated truth, not asserted JSON.
    storage.run('UPDATE p1_research_runs SET gate_results_json = ? WHERE run_id = ? AND status = \'DISCOVERY_COMPLETE\'',
      [JSON.stringify(recomputed), runId]);
    const existing = storage.get('SELECT audit_id FROM p1_audit_records WHERE run_id = ?', [runId]);
    if (!existing) {
      // The Phase-A audit records the status truthfully at insert time
      // (DISCOVERY_COMPLETE); it must never claim COMPLETE before Phase C,
      // or a Phase-B failure reconciled to FAILED would keep a
      // COMPLETE-labelled audit on a FAILED run (Gate J probe).
      const audit = buildAuditObject(storage, { ...run, gate_results_json: JSON.stringify(recomputed) });
      storage.run(
        'INSERT INTO p1_audit_records (audit_id, run_id, audit_json, created_at) VALUES (?, ?, ?, ?)',
        [crypto.randomUUID(), runId, JSON.stringify(audit), p1NowIso(now)],
      );
    }
  });
  // Phase B
  const brief = assembleBrief(storage, runId);
  const briefPath = writeBriefFileAtomic(brief, briefDir, runId);
  // Phase C
  runTxn(storage, () => {
    storage.run(
      `UPDATE p1_research_runs SET status = 'COMPLETE', completed_at = ?
       WHERE run_id = ? AND status = 'DISCOVERY_COMPLETE'`,
      [p1NowIso(now), runId],
    );
  });
  return { status: 'COMPLETE', briefPath };
}

/**
 * Startup reconciliation (§9.6): DISCOVERY_COMPLETE runs are finalized
 * (brief regenerated byte-identically, then Phase C) or marked FAILED
 * with audit when regeneration is impossible; RUNNING runs (crash before
 * gate completion) are marked FAILED with audit — never silently resumed.
 * Terminal runs are never touched.
 */
export function reconcileIncompleteRuns(storage, { briefDir, now = new Date() } = {}) {
  const completed = [];
  const failed = [];
  const stuck = storage.all(
    `SELECT run_id, status FROM p1_research_runs WHERE status IN ('DISCOVERY_COMPLETE', 'RUNNING') ORDER BY created_at ASC`, [],
  );
  for (const row of stuck) {
    if (row.status === 'DISCOVERY_COMPLETE') {
      try {
        finalizeComplete(storage, row.run_id, { briefDir, now });
        completed.push(row.run_id);
        continue;
      } catch {
        // fall through to FAILED marking below
      }
    }
    runTxn(storage, () => {
      const current = storage.get('SELECT * FROM p1_research_runs WHERE run_id = ?', [row.run_id]);
      if (!current || (current.status !== 'DISCOVERY_COMPLETE' && current.status !== 'RUNNING')) return;
      storage.run(
        `UPDATE p1_research_runs SET status = 'FAILED', final_discovery_status = 'BLOCKED',
           approval_status = 'INSUFFICIENT_EVIDENCE', failure_reason = ?, completed_at = ?
         WHERE run_id = ?`,
        [`infrastructure_failure:reconciliation_failed_or_incomplete_${current.status.toLowerCase()}`, p1NowIso(now), row.run_id],
      );
      const auditId = crypto.randomUUID();
      const audit = {
        run_id: row.run_id, topic: current.topic, mode: 'blocked', status: 'FAILED',
        final_discovery_status: 'BLOCKED', approval_status: 'INSUFFICIENT_EVIDENCE',
        failure_reason: 'infrastructure_failure:reconciliation_failed_or_incomplete',
        gate_results: current.gate_results_json ? JSON.parse(current.gate_results_json) : {},
        counts: {}, production_eligibility: false,
        invariant: 'HEADLINE_ONLY_DISCOVERY_MUST_NEVER_BE_PROMOTED_TO_RESEARCH_BACKED',
        created_at: p1NowIso(now),
      };
      try {
        storage.run('INSERT INTO p1_audit_records (audit_id, run_id, audit_json, created_at) VALUES (?, ?, ?, ?)',
          [auditId, row.run_id, JSON.stringify(audit), p1NowIso(now)]);
      } catch { /* audit write failed despite the run transition; the run row's failure_reason still records the closure (C-10 case 5 surfaces via startup logs/caller) */ }
    });
    failed.push(row.run_id);
  }
  return { completed, failed };
}
