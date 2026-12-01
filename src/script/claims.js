/**
 * Deterministic Validation (not Generation) of the claim ids a proposed
 * Script attaches to its sections via `claim_links`. Every referenced id
 * must belong to the Brief's own `key_claims` set — never a broader pool,
 * never invented by the model, never pulled from another Brief.
 *
 * This is referential validation only: it checks that an id is a member
 * of allowedClaimIds. It does NOT re-query the live `claims` table's
 * current evidence_status — Script deliberately treats the Brief as the
 * sole authoritative input and does not re-run Research/Brief logic
 * (Script Specification §6).
 *
 * A claim id may appear only once across the whole claim_links payload
 * (within a section or across sections). This mirrors the Fact-Check
 * structural rule (CLAIM_LINKS_DUPLICATE_CLAIM_REFERENCE_*) so a Script
 * Fact-Check would reject is rejected here, where the bounded generation
 * retry can still repair it.
 */
export function validateScriptClaimReferences(sections, allowedClaimIds) {
  const allowed = new Set(allowedClaimIds);
  const seen = new Set();

  for (const section of sections) {
    if (!Array.isArray(section.claim_ids)) {
      return { valid: false, reason: 'INVALID_SECTION_CLAIM_IDS_SHAPE' };
    }
    for (const id of section.claim_ids) {
      if (typeof id !== 'string' || id.length === 0) {
        return { valid: false, reason: 'INVALID_SECTION_CLAIM_IDS_SHAPE' };
      }
      if (!allowed.has(id)) {
        return { valid: false, reason: `INVALID_CLAIM_REFERENCE_${id}` };
      }
      if (seen.has(id)) {
        return { valid: false, reason: `DUPLICATE_CLAIM_REFERENCE_${id}` };
      }
      seen.add(id);
    }
  }

  return { valid: true, reason: null };
}

/**
 * Builds the `claim_links` audit-trail structure persisted alongside the
 * Script body: [{ heading, claim_ids }], one entry per section, in the
 * order the sections were generated.
 */
export function buildClaimLinks(sections) {
  return sections.map((section) => ({
    heading: section.heading,
    claim_ids: Array.isArray(section.claim_ids) ? section.claim_ids : []
  }));
}

// Figures worth checking: money, percentages, decimals, thousands-separated
// numbers and 4-digit years. Plain small integers ("3 steps") are ignored so
// ordinary prose is not rejected.
const FIGURE_PATTERN = /\$\s?\d[\d,]*(?:\.\d+)?|\d[\d,]*(?:\.\d+)?\s?%|\b\d+\.\d+\b|\b\d{1,3}(?:,\d{3})+\b|\b(?:19|20)\d{2}\b/g;

export function extractFigures(text) {
  return new Set((String(text ?? '').match(FIGURE_PATTERN) ?? []).map((f) => f.replace(/[\s,]/g, '')));
}

/**
 * Deterministic grounding guard: every figure in a section's content must
 * appear in the text of that section's referenced claims or in the Brief
 * fields. Skipped (valid) when any referenced claim text is unavailable, so
 * a missing lookup can never cause a rejection. Not semantic judgment.
 */
export function validateSectionFigures(sections, claimTextById, briefText = '') {
  const briefFigures = extractFigures(briefText);
  for (const section of sections) {
    const texts = section.claim_ids.map((id) => claimTextById.get(id));
    if (texts.some((t) => typeof t !== 'string')) continue;
    const allowed = extractFigures(texts.join(' '));
    for (const f of extractFigures(`${section.heading} ${section.content}`)) {
      if (!allowed.has(f) && !briefFigures.has(f)) {
        return { valid: false, reason: `UNGROUNDED_FIGURE_${f}` };
      }
    }
  }
  return { valid: true, reason: null };
}

// Verbatim-reuse guard defaults. A run of this many consecutive words copied
// from claim text counts as reproduced wording; a narration field fails when
// more than this share of its words sits inside such runs. A faithful
// restatement keeps names and figures but not whole 8-word sequences.
export const VERBATIM_DEFAULTS = Object.freeze({ min_run_words: 8, max_copied_ratio: 0.25 });

function verbatimTokens(text) {
  return String(text ?? '')
    .toLowerCase()
    .replace(/[‐-―−]/g, '-')
    .replace(/(\d),(?=\d{3}\b)/g, '$1')
    .replace(/[^a-z0-9%.\-\s]+/g, ' ')
    .split(/\s+/)
    .map((t) => t.replace(/^[.\-]+|[.\-]+$/g, ''))
    .filter(Boolean);
}

/** Share (0..1) of `text`'s words that lie inside a run of >= minRun words also found verbatim in `sourceTexts`. */
export function verbatimCopiedRatio(text, sourceTexts, minRun = VERBATIM_DEFAULTS.min_run_words) {
  const words = verbatimTokens(text);
  if (words.length < minRun) return 0;
  const runs = new Set();
  for (const src of sourceTexts) {
    const w = verbatimTokens(src);
    for (let i = 0; i + minRun <= w.length; i++) runs.add(w.slice(i, i + minRun).join(' '));
  }
  const copied = new Set();
  for (let i = 0; i + minRun <= words.length; i++) {
    if (runs.has(words.slice(i, i + minRun).join(' '))) for (let j = i; j < i + minRun; j++) copied.add(j);
  }
  return copied.size / words.length;
}

/**
 * Deterministic guard against narrating source wording as the channel's own:
 * claims are near-verbatim source sentences, so a Script that repeats them
 * reproduces the sources. Each section is compared with its own claims; the
 * hook, narrative, counterpoints and conclusion with all eligible claims.
 * Skipped (valid) when a section's claim text is unavailable, like
 * validateSectionFigures. Lexical only: not semantic, not a legal judgment.
 */
export function validateScriptOriginalityAgainstClaims(parsed, claimTextById, options = {}) {
  const minRun = options.min_run_words ?? VERBATIM_DEFAULTS.min_run_words;
  const maxRatio = options.max_copied_ratio ?? VERBATIM_DEFAULTS.max_copied_ratio;
  const pct = (r) => Math.round(r * 100);
  for (const [i, section] of (parsed?.sections ?? []).entries()) {
    const texts = (section.claim_ids ?? []).map((id) => claimTextById.get(id));
    if (texts.length === 0 || texts.some((t) => typeof t !== 'string')) continue;
    const ratio = verbatimCopiedRatio(section.content, texts, minRun);
    if (ratio > maxRatio) return { valid: false, reason: `VERBATIM_CLAIM_TEXT_SECTION_${i + 1}_${pct(ratio)}PCT` };
  }
  const allClaims = [...claimTextById.values()];
  for (const field of ['hook', 'narrative', 'counterpoints', 'conclusion']) {
    const ratio = verbatimCopiedRatio(parsed?.[field], allClaims, minRun);
    if (ratio > maxRatio) return { valid: false, reason: `VERBATIM_CLAIM_TEXT_${field.toUpperCase()}_${pct(ratio)}PCT` };
  }
  return { valid: true, reason: null };
}
