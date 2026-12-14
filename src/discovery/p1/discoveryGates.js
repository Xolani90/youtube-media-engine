import crypto from 'node:crypto';
import { p1NowIso, normalizeSourceHost } from './discoveryStore.js';

/**
 * P1 Stage 5 gates R1–R4 (PLAN4 §10) + lifecycle transitions (§9.2/§9.6).
 * Gates read only p1_* tables, evaluate in order, stop at first FAIL.
 * The Rev4 R4 contradictory condition (OD-4A) is NOT implemented
 * literally (it would fail every headline-only run); the proposed
 * correction (subsumed by no_key_claims/no_unassessed_claims) is used
 * and named here until owner ratification.
 */

function runTxn(storage, fn) {
  if (typeof storage.transactionImmediate === 'function') return storage.transactionImmediate(fn);
  if (typeof storage.transaction === 'function') return storage.transaction(fn);
  return fn();
}

export function evaluateR1(storage, runId) {
  const fetches = storage.all('SELECT extraction_status, COUNT(*) AS n FROM p1_feed_fetches WHERE run_id = ? GROUP BY extraction_status', [runId]);
  const byStatus = Object.fromEntries(fetches.map((r) => [r.extraction_status, r.n]));
  const successful = byStatus.SUCCESS ?? 0;
  const empty = byStatus.EMPTY_FEED ?? 0;
  const totalFetches = fetches.reduce((s, r) => s + r.n, 0);
  const itemsRow = storage.get('SELECT COUNT(*) AS n FROM p1_discovery_items WHERE run_id = ?', [runId]);
  const itemsStored = itemsRow?.n ?? 0;
  const base = { successful_fetches: successful, empty_feeds: empty, failed_fetches: totalFetches - successful - empty, items_stored: itemsStored };
  if (totalFetches === 0) return { result: 'FAIL', reason: 'acquisition_failure:no_feed_fetches', ...base };
  if (successful === 0 && empty > 0) return { result: 'FAIL', reason: 'acquisition_failure:empty_feed', ...base };
  if (successful === 0) return { result: 'FAIL', reason: 'acquisition_failure:all_feeds_failed', ...base };
  if (itemsStored === 0) return { result: 'FAIL', reason: 'acquisition_failure:no_feed_fetches', ...base };
  return { result: 'PASS', ...base };
}

export function evaluateR2(storage, runId) {
  const row = storage.get('SELECT COUNT(*) AS n FROM p1_headline_evidence WHERE run_id = ?', [runId]);
  const count = row?.n ?? 0;
  if (count < 1) return { result: 'FAIL', reason: 'evidence_insufficient:no_evidence', evidence_count: count };
  const joined = storage.get(
    `SELECT COUNT(*) AS n FROM p1_headline_evidence e
     JOIN p1_discovery_items i ON i.item_id = e.item_id AND i.run_id = e.run_id
     JOIN p1_feed_fetches f ON f.feed_fetch_id = i.feed_fetch_id AND f.run_id = e.run_id
     WHERE e.run_id = ? AND f.extraction_status = 'SUCCESS'`, [runId],
  );
  if ((joined?.n ?? 0) < 1) return { result: 'FAIL', reason: 'evidence_insufficient:no_evidence', evidence_count: count };
  return { result: 'PASS', evidence_count: count };
}

export function evaluateR3(storage, runId) {
  const claims = storage.all('SELECT claim_id, claim_type, discovery_assessment, importance FROM p1_candidate_claims WHERE run_id = ?', [runId]);
  const byType = {};
  const byAssessment = {};
  for (const c of claims) {
    byType[c.claim_type] = (byType[c.claim_type] ?? 0) + 1;
    byAssessment[c.discovery_assessment] = (byAssessment[c.discovery_assessment] ?? 0) + 1;
  }
  const material = claims.filter((c) => c.importance >= 7 && (c.claim_type === 'FACTUAL' || c.claim_type === 'ESTIMATE'));
  let untraceable = 0;
  let firstUntraceable = null;
  for (const claim of material) {
    const link = storage.get(
      `SELECT COUNT(*) AS n FROM p1_claim_headline_links l
       JOIN p1_headline_evidence e ON e.headline_id = l.headline_id AND e.run_id = ?
       WHERE l.claim_id = ?`, [runId, claim.claim_id],
    );
    if ((link?.n ?? 0) < 1) { untraceable++; firstUntraceable ??= claim.claim_id; }
  }
  const base = { claims_by_type: byType, claims_by_assessment: byAssessment, material_claims: material.length, untraceable_material_claims: untraceable };
  if (claims.length === 0) return { result: 'FAIL', reason: 'no_key_claims', ...base };
  if (untraceable > 0) return { result: 'FAIL', reason: `claim_unsupported:material_claim_${firstUntraceable}`, ...base };
  return { result: 'PASS', ...base };
}

export function evaluateR4(storage, runId) {
  const itemCountRow = storage.get('SELECT COUNT(*) AS n FROM p1_discovery_items WHERE run_id = ?', [runId]);
  const itemCount = itemCountRow?.n ?? 0;
  // C-2 / A-1 (source-identity definition supplied by the final correction
  // order, superseding the earlier feed-fetch-unit reading): the two-source
  // minimum counts distinct validated SOURCE IDENTITIES, not URLs, feeds,
  // fetches or headlines. A source identity is the per-item `source_host`
  // snapshot when that snapshot's identity is RESOLVED and its classification
  // is VALIDATED (RSS default-path rows are VALIDATED; unresolved/conflicting
  // and validation-failed rows create no valid identity). Two feeds on one
  // host are one identity; many headlines from one feed are one identity.
  // The count reads only immutable item snapshots, so later registry/config
  // changes cannot rewrite a historical run's inputs.
  // GJ-13/GJ-10 hardening: count in JS over normalized hosts and bind each
  // item snapshot to the host that actually served its feed fetch (final URL
  // first, configured URL fallback). A forged/whitespace snapshot host, or a
  // www/apex variant, cannot manufacture an extra identity.
  const hostOfUrl = (urlString) => {
    try { return normalizeSourceHost(new URL(urlString).hostname); } catch { return ''; }
  };
  const identityRows = storage.all(
    `SELECT i.source_host AS source_host, i.source_type_validated AS source_type_validated,
            i.credibility_score AS credibility_score, i.topic_match_score AS topic_match_score,
            f.final_feed_url AS final_feed_url, f.feed_url AS feed_url
     FROM p1_discovery_items i
     JOIN p1_feed_fetches f ON f.feed_fetch_id = i.feed_fetch_id
     WHERE i.run_id = ?
       AND i.source_identity_status = 'RESOLVED'
       AND i.classification_validation_status = 'VALIDATED'`, [runId],
  );
  const identities = new Set();
  const boundRows = [];
  for (const row of identityRows) {
    const snapshotHost = normalizeSourceHost(row.source_host);
    if (!snapshotHost) continue;
    const fetchHost = hostOfUrl(row.final_feed_url ?? '') || hostOfUrl(row.feed_url ?? '');
    if (!fetchHost || snapshotHost !== fetchHost) continue;
    identities.add(snapshotHost);
    boundRows.push(row);
  }
  const identityCount = identities.size;
  const sourceCount = identityCount;
  const unassessed = storage.get(
    `SELECT COUNT(*) AS n FROM p1_candidate_claims WHERE run_id = ? AND discovery_assessment IN ('UNASSESSED', 'REQUIRES_VERIFICATION')`, [runId],
  )?.n ?? 0;
  // GJ-13 residual hardening: diversity and the topic/credibility maxima are
  // also judged over fetch-bound rows only, so a forged snapshot cannot lift
  // source_diversity or low_credibility either. Genuine persisted rows are
  // always bound, so unforgeged runs are unaffected.
  const maxTopic = boundRows.reduce((m, r) => Math.max(m, r.topic_match_score ?? 0), 0);
  const maxCredibility = boundRows.reduce((m, r) => Math.max(m, r.credibility_score ?? 0), 0);
  const distinctTypes = new Set(boundRows.map((r) => r.source_type_validated)).size;
  const base = {
    item_count: itemCount, source_count: sourceCount, distinct_source_identities: identityCount,
    max_topic_match_score: maxTopic,
    max_credibility_score: maxCredibility, distinct_source_types: distinctTypes,
  };
  // Exemption (GJ-13 residual): judged only over fetch-bound rows, so a
  // forged authoritative snapshot on someone else's fetch cannot exempt.
  const soleAuthoritative = sourceCount === 1
    && boundRows.some((r) => (r.source_type_validated === 'GOV_REPORT' || r.source_type_validated === 'UN_AGENCY')
      && (r.credibility_score ?? 0) >= 7);
  if (!(sourceCount >= 2 || soleAuthoritative)) return { result: 'FAIL', reason: 'insufficient_research:source_count', ...base };
  if ((maxTopic) < 1) return { result: 'FAIL', reason: 'insufficient_research:no_topic_alignment', ...base };
  if (unassessed < 1) return { result: 'FAIL', reason: 'insufficient_research:no_unassessed_claims', ...base };
  if ((maxCredibility) < 3) return { result: 'FAIL', reason: 'insufficient_research:low_credibility', ...base };
  // Rev4 §9.4/PLAN4 §10.5 diversity trigger remains "3 or more stored items";
  // C-2 only redefines the source-count unit and restricts diversity to
  // VALIDATED source types (counted above).
  if (itemCount >= 3 && distinctTypes < 2) return { result: 'FAIL', reason: 'insufficient_research:source_diversity', ...base };
  return { result: 'PASS', ...base };
}

function writeGateResult(storage, runId, gateName, gateResult) {
  const row = storage.get('SELECT gate_results_json FROM p1_research_runs WHERE run_id = ?', [runId]);
  const results = row?.gate_results_json ? JSON.parse(row.gate_results_json) : {};
  results[gateName] = gateResult;
  storage.run('UPDATE p1_research_runs SET gate_results_json = ? WHERE run_id = ?', [JSON.stringify(results), runId]);
  return results;
}

export function buildAuditObject(storage, run) {
  const fetches = storage.all('SELECT extraction_status, COUNT(*) AS n FROM p1_feed_fetches WHERE run_id = ? GROUP BY extraction_status', [run.run_id]);
  const claims = storage.all('SELECT claim_type, discovery_assessment, COUNT(*) AS n FROM p1_candidate_claims WHERE run_id = ? GROUP BY claim_type, discovery_assessment', [run.run_id]);
  const itemsKept = storage.get('SELECT COUNT(*) AS n FROM p1_discovery_items WHERE run_id = ?', [run.run_id])?.n ?? 0;
  const credibility = storage.all('SELECT credibility_source, COUNT(*) AS n FROM p1_discovery_items WHERE run_id = ? GROUP BY credibility_source', [run.run_id]);
  const identities = storage.all('SELECT identity_status, COUNT(*) AS n FROM p1_source_identities WHERE run_id = ? GROUP BY identity_status', [run.run_id]);
  return {
    run_id: run.run_id,
    topic: run.topic,
    mode: (run.status === 'COMPLETE' || run.status === 'DISCOVERY_COMPLETE') ? 'discovery_only' : 'blocked',
    status: run.status,
    final_discovery_status: run.final_discovery_status,
    approval_status: run.approval_status,
    failure_reason: run.failure_reason,
    gate_results: run.gate_results_json ? JSON.parse(run.gate_results_json) : {},
    counts: {
      fetches_by_status: Object.fromEntries(fetches.map((r) => [r.extraction_status, r.n])),
      items_kept: itemsKept,
      claims: claims.map((r) => ({ claim_type: r.claim_type, discovery_assessment: r.discovery_assessment, count: r.n })),
      credibility_by_source: Object.fromEntries(credibility.map((r) => [r.credibility_source, r.n])),
      source_identities: Object.fromEntries(identities.map((r) => [r.identity_status, r.n])),
    },
    production_eligibility: false,
    invariant: 'HEADLINE_ONLY_DISCOVERY_MUST_NEVER_BE_PROMOTED_TO_RESEARCH_BACKED',
    created_at: p1NowIso(),
  };
}

function insertAuditRow(storage, run) {
  const existing = storage.get('SELECT audit_id FROM p1_audit_records WHERE run_id = ?', [run.run_id]);
  if (existing) return existing.audit_id;
  const auditId = crypto.randomUUID();
  storage.run(
    'INSERT INTO p1_audit_records (audit_id, run_id, audit_json, created_at) VALUES (?, ?, ?, ?)',
    [auditId, run.run_id, JSON.stringify(buildAuditObject(storage, run)), p1NowIso()],
  );
  return auditId;
}

/**
 * Evaluate R1→R4 in order (each gate result persisted while RUNNING).
 * First FAIL -> BLOCKED + audit (same transaction as the transition).
 * All PASS -> DISCOVERY_COMPLETE (brief/audit finalization is separate:
 * finalizeComplete, §9.6 phases A–C).
 */
export function evaluateGatesAndTransition(storage, runId, { now = new Date() } = {}) {
  const run = storage.get('SELECT * FROM p1_research_runs WHERE run_id = ?', [runId]);
  if (!run) throw new Error(`evaluateGatesAndTransition: run not found: ${runId}`);
  if (run.status !== 'RUNNING') return { status: run.status, gates: run.gate_results_json ? JSON.parse(run.gate_results_json) : {} };
  const gates = [
    ['R1', evaluateR1], ['R2', evaluateR2], ['R3', evaluateR3], ['R4', evaluateR4],
  ];
  const results = {};
  for (const [name, fn] of gates) {
    const result = runTxn(storage, () => {
      const r = fn(storage, runId);
      results[name] = r;
      writeGateResult(storage, runId, name, r);
      return r;
    });
    if (result.result === 'FAIL') {
      runTxn(storage, () => {
        const current = storage.get('SELECT * FROM p1_research_runs WHERE run_id = ?', [runId]);
        const auditRun = { ...current, status: 'BLOCKED', final_discovery_status: 'BLOCKED', approval_status: 'INSUFFICIENT_EVIDENCE', failure_reason: result.reason };
        storage.run(
          `UPDATE p1_research_runs SET status = 'BLOCKED', final_discovery_status = 'BLOCKED',
             approval_status = 'INSUFFICIENT_EVIDENCE', failure_reason = ?, completed_at = ?
           WHERE run_id = ? AND status = 'RUNNING'`,
          [result.reason, p1NowIso(now), runId],
        );
        insertAuditRow(storage, auditRun);
      });
      return { status: 'BLOCKED', gates: results };
    }
  }
  runTxn(storage, () => {
    storage.run(
      `UPDATE p1_research_runs SET status = 'DISCOVERY_COMPLETE', final_discovery_status = 'DISCOVERY_ONLY',
         approval_status = 'DISCOVERY_ONLY' WHERE run_id = ? AND status = 'RUNNING'`,
      [runId],
    );
  });
  return { status: 'DISCOVERY_COMPLETE', gates: results };
}
