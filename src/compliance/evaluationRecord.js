import crypto from 'node:crypto';
import { RESULT } from './constants.js';

/**
 * Gate 2 evaluation record (ADR-0032 amendment A3).
 *
 * One canonical JSON document per gate2_compliance_records row that binds
 * together everything the evaluation decided: content version, policy id and
 * exact version, the exact rule-ID set, every rule's result and reason, the
 * decision, the PASS binding, the evidence references, the evaluation
 * timestamp and the record's ordinal within its content version.
 *
 * `evaluation_digest` is SHA-256 over that canonical JSON. It is an
 * INTEGRITY check (any edited field, column or result no longer matches), NOT
 * an authenticity proof: there is no secret key, so anyone able to write the
 * database can recompute it. Authenticity at the publication boundary comes
 * from re-deriving the evaluation (verify.js), never from the digest.
 */

export const EVALUATION_RECORD_FORMAT = 'gate2-evaluation/v1';

/** Deterministic JSON: object keys sorted recursively, undefined members dropped. */
export function canonicalJson(value) {
  return JSON.stringify(sortKeys(value));
}

function sortKeys(value) {
  if (Array.isArray(value)) return value.map((v) => (v === undefined ? null : sortKeys(v)));
  if (value && typeof value === 'object') {
    const out = {};
    for (const k of Object.keys(value).sort()) if (value[k] !== undefined) out[k] = sortKeys(value[k]);
    return out;
  }
  return value;
}

export function sha256Hex(text) {
  return crypto.createHash('sha256').update(text, 'utf8').digest('hex');
}

/** Rule results reduced to exactly { rule_id, result, reason }, sorted by rule_id. */
export function normalizeRuleResults(ruleResults) {
  return (Array.isArray(ruleResults) ? ruleResults : []).map((r) => ({
    rule_id: r?.rule_id ?? null, result: r?.result ?? null, reason: r?.reason ?? null
  })).sort((a, b) => (String(a.rule_id) < String(b.rule_id) ? -1 : String(a.rule_id) > String(b.rule_id) ? 1 : 0));
}

/** @returns {{ json: string, digest: string, record: object }} */
export function buildEvaluationRecord({
  contentVersionId, policyId, policyVersion, ruleIds, ruleResults, decision, binding, evidence, evaluatedAt, evaluationSequence
}) {
  const record = {
    format: EVALUATION_RECORD_FORMAT,
    content_version_id: contentVersionId,
    policy_id: policyId ?? null,
    policy_version: policyVersion,
    rule_ids: [...ruleIds].sort(),
    rule_results: normalizeRuleResults(ruleResults),
    decision,
    binding: binding ?? {},
    evidence: evidence ?? {},
    evaluated_at: evaluatedAt,
    evaluation_sequence: evaluationSequence
  };
  const json = canonicalJson(record);
  return { json, digest: sha256Hex(json), record: JSON.parse(json) };
}

/**
 * Structural check of a parsed record against the ACTIVE policy. Fixed codes:
 * every required rule exactly once, no unknown rule, every result PASS.
 * @returns {{ok: true} | {ok: false, detail: string}}
 */
export function checkPassRecordAgainstPolicy(record, policy) {
  const fail = (detail) => ({ ok: false, detail });
  if (record.format !== EVALUATION_RECORD_FORMAT) return fail('unknown_format');
  if (record.policy_id !== policy.policyId) return fail('policy_id_mismatch');
  if (record.policy_version !== policy.version) return fail('policy_version_mismatch');
  if (!Array.isArray(record.rule_ids) || canonicalJson(record.rule_ids) !== canonicalJson(policy.ruleIds)) return fail('rule_ids_not_policy_set');
  if (!Array.isArray(record.rule_results)) return fail('rule_results_absent');
  const seen = new Set();
  for (const r of record.rule_results) {
    if (!r || typeof r.rule_id !== 'string') return fail('rule_result_malformed');
    if (seen.has(r.rule_id)) return fail(`duplicate_rule_${r.rule_id}`);
    seen.add(r.rule_id);
    if (!policy.ruleIds.includes(r.rule_id)) return fail(`unknown_rule_${r.rule_id}`);
    if (typeof r.reason !== 'string') return fail(`rule_reason_absent_${r.rule_id}`);
    if (r.result !== RESULT.PASS) return fail(`rule_not_pass_${r.rule_id}`);
  }
  for (const id of policy.ruleIds) if (!seen.has(id)) return fail(`missing_rule_${id}`);
  if (record.decision !== RESULT.PASS) return fail('decision_not_pass');
  return { ok: true };
}
