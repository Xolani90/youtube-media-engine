import crypto from 'node:crypto';
import { p1NowIso } from './discoveryStore.js';

/**
 * OD-2 candidate-claim derivation (owner-ratified 2026-12-08).
 *
 * Deterministic and headline-only: exactly one candidate claim per usable
 * headline item. `claim_text` is the normalized headline text; no model, no
 * article retrieval, no semantic rewriting. Type defaults to FACTUAL and is
 * changed only by the narrow, documented cue sets below, and only when the
 * cues point unambiguously at a single non-FACTUAL type. Confidence is NULL.
 * Assessment is UNASSESSED, or REQUIRES_VERIFICATION when discovery already
 * shows non-independent provenance (syndicated/shared underlying report).
 * SUPPORTED is never assigned from headline metadata.
 *
 * importance: no owner-ratified importance rubric exists in the approved
 * sources; the neutral midpoint 5 is stored and documented as unratified.
 * It is below the §10.3 materiality threshold (>=7), so discovery can never
 * manufacture a "material claim" by itself.
 */

export const CLAIM_IMPORTANCE_UNADUSTED = 5;

const PREDICTION = /\b(will|won't|expected to|forecast|forecasts|predict|predicts|projected to|next (year|month|week|decade)|by (19|20)\d\d)\b/i;
const ESTIMATE = /\b(approximately|about|around|nearly|roughly|estimated|up to|as many as|as much as)\b|\b\d+(\.\d+)?\s*(%|percent|million|billion|trillion)\b/i;
const OPINION = /^(opinion|editorial|commentary|analysis)\b|\b(should|must|ought to)\b/i;

function normalizeText(text) {
  return String(text ?? '').replace(/\s+/g, ' ').trim();
}

/** Deterministic, documented cue mapping; ambiguity stays FACTUAL. */
export function mapClaimType(headline) {
  const text = normalizeText(headline);
  const hits = [PREDICTION.test(text), ESTIMATE.test(text), OPINION.test(text)].filter(Boolean).length;
  if (hits !== 1) return 'FACTUAL';
  if (PREDICTION.test(text)) return 'PREDICTION';
  if (ESTIMATE.test(text)) return 'ESTIMATE';
  if (OPINION.test(text)) return 'OPINION';
  return 'FACTUAL';
}

export function deriveAssessment(relationship) {
  return relationship === 'SYNDICATED_OR_REPUBLISHED' || relationship === 'SHARED_UNDERLYING_REPORT'
    ? 'REQUIRES_VERIFICATION'
    : 'UNASSESSED';
}

/**
 * Usable headline = non-empty title, not a duplicate of another item in this
 * run, and carrying its headline-evidence row. Stages 1-3 delete nothing, so
 * this is a read of immutable facts.
 */
export function usableHeadlines(storage, runId) {
  return storage.all(
    `SELECT i.item_id, i.title, i.description_text, i.relationship, e.headline_id
     FROM p1_discovery_items i
     JOIN p1_headline_evidence e ON e.item_id = i.item_id AND e.run_id = i.run_id
     WHERE i.run_id = ? AND length(trim(i.title)) > 0 AND i.relationship <> 'SAME_ITEM'
     ORDER BY i.rowid ASC`, [runId],
  );
}

/**
 * Derive and persist claims + their headline links in one transaction.
 * Idempotent per run: if claims already exist, nothing new is written.
 */
export function deriveCandidateClaims(storage, runId, { now = new Date() } = {}) {
  const existing = storage.get('SELECT COUNT(*) AS n FROM p1_candidate_claims WHERE run_id = ?', [runId]);
  if ((existing?.n ?? 0) > 0) {
    return { created: 0, claimIds: [], idempotentReplay: true };
  }
  const runTxn = typeof storage.transactionImmediate === 'function'
    ? (fn) => storage.transactionImmediate(fn)
    : typeof storage.transaction === 'function' ? (fn) => storage.transaction(fn) : (fn) => fn();
  return runTxn(() => {
    const headlines = usableHeadlines(storage, runId);
    const claimIds = [];
    const createdAt = p1NowIso(now);
    for (const headline of headlines) {
      const claimId = crypto.randomUUID();
      storage.run(
        `INSERT INTO p1_candidate_claims
           (claim_id, run_id, claim_text, claim_type, discovery_assessment, importance, confidence, created_at)
         VALUES (?, ?, ?, ?, ?, ?, NULL, ?)`,
        [
          claimId, runId, normalizeText(headline.title), mapClaimType(headline.title),
          deriveAssessment(headline.relationship), CLAIM_IMPORTANCE_UNADUSTED, createdAt,
        ],
      );
      storage.run(
        'INSERT INTO p1_claim_headline_links (claim_id, headline_id) VALUES (?, ?)',
        [claimId, headline.headline_id],
      );
      claimIds.push(claimId);
    }
    return { created: claimIds.length, claimIds, idempotentReplay: false };
  });
}
