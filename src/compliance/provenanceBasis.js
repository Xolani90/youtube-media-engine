import crypto from 'node:crypto';
import { RESEARCH_STAGE } from '../research/constants.js';
import { isQuoteInSource } from '../research/evidenceVerification.js';

/**
 * Basis-aware claim-link provenance (ADR-0032 amendment A1).
 *
 * ONE validator, used by the Gate 2 evaluator (GC-005) and -- because
 * verifyGate2Pass() re-runs collectProvenance() -- by the publication-boundary
 * check. Deterministic: no LLM, no network, no free-text parsing beyond fixed
 * codes and the recorded quote.
 *
 * A link whose `basis` is NULL is a LEGACY link and is deliberately NOT
 * handled here: the evaluator keeps judging those by its original strict rule.
 */

export const LINK_BASIS = Object.freeze({
  EXTRACTION: 'EXTRACTION',
  EVIDENCE_VERIFICATION: 'EVIDENCE_VERIFICATION'
});

export const BASIS_FAILURE = Object.freeze({
  UNKNOWN_BASIS: 'UNKNOWN_BASIS',
  SOURCE_MISSING: 'SOURCE_MISSING',
  SOURCE_OUTSIDE_RESEARCH_PROJECT: 'SOURCE_OUTSIDE_RESEARCH_PROJECT',
  SOURCE_CONTENT_MISSING: 'SOURCE_CONTENT_MISSING',
  SOURCE_CONTENT_CHANGED: 'SOURCE_CONTENT_CHANGED',
  EXTRACTED_DECISION_ABSENT: 'EXTRACTED_DECISION_ABSENT',
  EXTRACTED_DECISION_AMBIGUOUS: 'EXTRACTED_DECISION_AMBIGUOUS',
  EXTRACTED_DECISION_MISMATCH: 'EXTRACTED_DECISION_MISMATCH',
  VERIFICATION_DECISION_ABSENT: 'VERIFICATION_DECISION_ABSENT',
  VERIFICATION_DECISION_MISMATCH: 'VERIFICATION_DECISION_MISMATCH',
  VERIFICATION_NOT_SUPPORTS_QUOTE_VALIDATED: 'VERIFICATION_NOT_SUPPORTS_QUOTE_VALIDATED',
  VERIFICATION_ROLE_MISMATCH: 'VERIFICATION_ROLE_MISMATCH',
  QUOTE_NOT_IN_SOURCE: 'QUOTE_NOT_IN_SOURCE'
});

/** SHA-256 (hex) over the UTF-8 bytes of a text. Null/empty/non-string -> null. */
export function sha256Text(text) {
  if (typeof text !== 'string' || text.length === 0) return null;
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/**
 * Builds the three basis column values for a NEW link, reading the source's
 * stored content so the hash is of exactly what the database holds.
 * Returns null (=> write a legacy NULL-basis link) when no valid triple can
 * be formed, so a link is never stamped with a basis it cannot prove.
 * @returns {{basis: string, basisDecisionId: string, sourceContentSha256: string} | null}
 */
export function buildLinkBasis(storage, { basis, decisionId, sourceId }) {
  if (!Object.values(LINK_BASIS).includes(basis)) return null;
  if (typeof decisionId !== 'string' || decisionId.length === 0) return null;
  const source = storage.get('SELECT content FROM sources WHERE id = ?', [sourceId]);
  const sha = sha256Text(source?.content);
  if (!sha) return null;
  return { basis, basisDecisionId: decisionId, sourceContentSha256: sha };
}

function parseSnapshot(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const v = JSON.parse(raw);
    return v && typeof v === 'object' && !Array.isArray(v) ? v : null;
  } catch {
    return null;
  }
}

/**
 * Validates ONE basis-stamped claim_sources link against current repository
 * state. Every check is a fixed condition; the first failure is returned.
 *
 * EXTRACTION: the source has EXACTLY ONE EXTRACTED decision (CLAIM_EXTRACTION,
 *   subject = source) and the link points at that decision's id.
 * EVIDENCE_VERIFICATION: the link's decision is an EVIDENCE_VERIFICATION
 *   decision for THIS claim, SUPPORTS / quote_validated, whose snapshot names
 *   THIS source with quoteAccepted === true and a non-empty quote; the link
 *   role is 'corroborating'; and that quote is STILL present in the stored
 *   source content.
 * Both: the stored source content must still hash to the hash recorded when
 *   the link was written, and -- when `researchProjectId` is given -- the
 *   source must belong to that research project (the same scope rule legacy
 *   links are held to).
 *
 * @param {object} [opts]
 * @param {string|null} [opts.researchProjectId] - the brief's research project
 * @returns {{ok: true, decisionId: string} | {ok: false, code: string, decisionId: string|null}}
 */
export function validateLinkBasis(storage, link, { researchProjectId = null } = {}) {
  const fail = (code, decisionId = link.basis_decision_id ?? null) => ({ ok: false, code, decisionId });
  if (!Object.values(LINK_BASIS).includes(link.basis)) return fail(BASIS_FAILURE.UNKNOWN_BASIS);

  const source = storage.get('SELECT id, research_project_id, content FROM sources WHERE id = ?', [link.source_id]);
  if (!source) return fail(BASIS_FAILURE.SOURCE_MISSING);
  if (researchProjectId && source.research_project_id !== researchProjectId) return fail(BASIS_FAILURE.SOURCE_OUTSIDE_RESEARCH_PROJECT);
  if (typeof source.content !== 'string' || source.content.length === 0) return fail(BASIS_FAILURE.SOURCE_CONTENT_MISSING);

  if (sha256Text(source.content) !== link.source_content_sha256) return fail(BASIS_FAILURE.SOURCE_CONTENT_CHANGED);

  if (link.basis === LINK_BASIS.EXTRACTION) {
    const rows = storage.all(
      `SELECT id FROM decision_log
        WHERE subject_type = 'source' AND subject_id = ? AND stage = ? AND decision = 'EXTRACTED'
        ORDER BY rowid ASC`,
      [link.source_id, RESEARCH_STAGE.CLAIM_EXTRACTION]
    );
    if (rows.length === 0) return fail(BASIS_FAILURE.EXTRACTED_DECISION_ABSENT);
    if (rows.length > 1) return fail(BASIS_FAILURE.EXTRACTED_DECISION_AMBIGUOUS);
    if (rows[0].id !== link.basis_decision_id) return fail(BASIS_FAILURE.EXTRACTED_DECISION_MISMATCH);
  } else {
    const row = storage.get('SELECT * FROM decision_log WHERE id = ?', [link.basis_decision_id]);
    if (!row) return fail(BASIS_FAILURE.VERIFICATION_DECISION_ABSENT);
    if (row.stage !== RESEARCH_STAGE.EVIDENCE_VERIFICATION || row.subject_type !== 'claim' || row.subject_id !== link.claim_id) {
      return fail(BASIS_FAILURE.VERIFICATION_DECISION_MISMATCH);
    }
    const snap = parseSnapshot(row.config_snapshot);
    if (row.decision !== 'SUPPORTS' || row.reason !== 'quote_validated' || !snap || snap.quoteAccepted !== true) {
      return fail(BASIS_FAILURE.VERIFICATION_NOT_SUPPORTS_QUOTE_VALIDATED);
    }
    if (snap.sourceId !== link.source_id || typeof snap.quote !== 'string' || snap.quote.length === 0) {
      return fail(BASIS_FAILURE.VERIFICATION_DECISION_MISMATCH);
    }
    if (link.role !== 'corroborating') return fail(BASIS_FAILURE.VERIFICATION_ROLE_MISMATCH);
    if (!isQuoteInSource(snap.quote, source.content)) return fail(BASIS_FAILURE.QUOTE_NOT_IN_SOURCE);
  }

  return { ok: true, decisionId: link.basis_decision_id };
}
