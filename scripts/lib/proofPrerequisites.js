// Pure, dependency-free prerequisite checks for scripts/prove-fresh-autonomous-to-media.js.
//
// DISCOVERY_TOP_K: the fresh proof requires EXACTLY ONE media_artifacts row (retainProofArtifacts selects with
// `n !== 1` -> not retainable, exit 3). The application default is `Number(process.env.DISCOVERY_TOP_K ?? 2)`, which
// lets two opportunities flow to media. The proof therefore demands the raw environment string "1" and never relies
// on the config default.
//
// Strictness: the ONLY accepted value is the string "1" (compared with ===). No Number()/parseInt()/trim()
// normalisation is used to decide acceptance, so " 1 ", "01", "1.0", "1e0", "+1", "1\n" and every non-string
// are rejected. Fail closed.
export const REQUIRED_DISCOVERY_TOP_K = '1';

/** @returns {{ ok: true } | { ok: false, reason: 'unset'|'not_a_string'|'empty'|'whitespace_only'|'not_exactly_1' }} */
export function validateDiscoveryTopK(raw) {
  if (raw === undefined || raw === null) return { ok: false, reason: 'unset' };
  if (typeof raw !== 'string') return { ok: false, reason: 'not_a_string' };
  if (raw === '') return { ok: false, reason: 'empty' };
  if (raw === REQUIRED_DISCOVERY_TOP_K) return { ok: true };
  if (raw.trim() === '') return { ok: false, reason: 'whitespace_only' };
  return { ok: false, reason: 'not_exactly_1' };
}

/**
 * Prerequisite problem text for the proof script's `missing` list, or null when satisfied.
 * Reads the RAW env value (call it after src/config has loaded the optional repo .env, so the value checked is the
 * value the pipeline will actually see).
 * @param {Record<string, string|undefined>} env
 * @returns {string|null}
 */
export function discoveryTopKPrerequisiteProblem(env) {
  const raw = env ? env.DISCOVERY_TOP_K : undefined;
  const v = validateDiscoveryTopK(raw);
  if (v.ok) return null;
  const shown = typeof raw === 'string' ? JSON.stringify(raw.length > 40 ? `${raw.slice(0, 40)}...` : raw) : (raw === undefined || raw === null ? 'unset' : `non-string ${typeof raw}`);
  return `DISCOVERY_TOP_K must be set to exactly "1" for this proof (the retained-evidence invariant is exactly one media_artifacts row; the application default of 2 is not used); got ${shown} [${v.reason}]`;
}
