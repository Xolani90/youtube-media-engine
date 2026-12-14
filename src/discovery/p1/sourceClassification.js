import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * OD-12 source-classification validation (owner-ratified 2026-12-08).
 *
 * Policy: a declared GOV_REPORT / UN_AGENCY type becomes VALIDATED only by
 * an exact-host allowlist rule from an operator-supplied configuration that
 * names an attestor. The evidence reference is `<configId>#<ruleId>`. Without
 * a matching rule the conservative fallback is validated=RSS_FEED with the
 * original declaration preserved. Overlapping rules that would validate the
 * same host as different types are rejected as configuration conflicts
 * (unresolved identity, never guessed). No domains or attestors are invented
 * here: the shipped config is empty and therefore validates nothing beyond
 * the RSS default.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const P1_SOURCE_CLASSIFICATION_CONFIG_URL = path.join(__dirname, '..', '..', '..', 'config', 'p1_source_classification.json');
export const NON_RSS_TYPES = Object.freeze(['GOV_REPORT', 'UN_AGENCY']);

export const FALLBACK_LIMITATION = 'declared source type not validated by the OD-12 exact-host allowlist; validated downgraded to RSS_FEED';

function readJson(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (e) {
    throw new Error(`p1 source-classification config unreadable: ${e.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`p1 source-classification config is not valid JSON: ${e.message}`);
  }
}

export function loadSourceClassificationConfig(configPath = P1_SOURCE_CLASSIFICATION_CONFIG_URL) {
  const cfg = readJson(configPath);
  if (!cfg || typeof cfg !== 'object') throw new Error('p1 source-classification config invalid: expected an object');
  const rules = cfg.rules ?? [];
  if (!Array.isArray(rules)) throw new Error('p1 source-classification config invalid: "rules" must be an array');
  const configured = rules.length > 0;
  if (configured) {
    if (typeof cfg.configId !== 'string' || cfg.configId.trim() === '') throw new Error('p1 source-classification config invalid: non-empty "configId" is required when rules exist');
    if (typeof cfg.attestor !== 'string' || cfg.attestor.trim() === '') throw new Error('p1 source-classification config invalid: named "attestor" is required when rules exist');
  }
  const byHost = new Map();
  const ruleIds = new Set();
  rules.forEach((rule, i) => {
    const bad = (why) => { throw new Error(`p1 source-classification config invalid: rules[${i}] ${why}`); };
    if (!rule || typeof rule !== 'object') bad('must be an object');
    if (typeof rule.ruleId !== 'string' || rule.ruleId.trim() === '') bad('needs a non-empty "ruleId"');
    if (ruleIds.has(rule.ruleId)) bad(`duplicate ruleId ${rule.ruleId}`);
    ruleIds.add(rule.ruleId);
    if (!NON_RSS_TYPES.includes(rule.sourceType)) bad('"sourceType" must be GOV_REPORT or UN_AGENCY');
    if (!Array.isArray(rule.hosts) || rule.hosts.length === 0) bad('needs a non-empty "hosts" array');
    for (const host of rule.hosts) {
      if (typeof host !== 'string' || host.trim() === '') bad('hosts entries must be non-empty strings');
      const norm = host.trim().toLowerCase().replace(/\.$/, '');
      if (norm.includes('*') || norm.includes('/') || norm.includes(':')) bad(`host ${JSON.stringify(host)} must be an exact hostname (no wildcard, port or path)`);
      const existing = byHost.get(norm);
      if (existing && existing.sourceType !== rule.sourceType) {
        throw new Error(`p1 source-classification config conflict: host ${norm} is mapped to both ${existing.sourceType} (${existing.ruleId}) and ${rule.sourceType} (${rule.ruleId}); identity would be unresolved`);
      }
      if (!existing) byHost.set(norm, { sourceType: rule.sourceType, ruleId: rule.ruleId });
    }
  });
  const digest = crypto.createHash('sha256').update(JSON.stringify({ configId: cfg.configId ?? null, attestor: cfg.attestor ?? null, rules })).digest('hex');
  return {
    configured,
    configId: cfg.configId ?? null,
    attestor: cfg.attestor ?? null,
    byHost,
    digest,
  };
}

function normalizeHost(host) {
  return String(host ?? '').toLowerCase().replace(/\.$/, '');
}

/**
 * Classify a declared type for a host. Returns the item-level snapshot:
 * {validated, status, evidenceRef, attestor, limitation, configId}.
 */
export function classifyDeclaredType(config, host, declaredType) {
  const declared = declaredType ?? 'RSS_FEED';
  if (declared === 'RSS_FEED') {
    return {
      validated: 'RSS_FEED', status: 'VALIDATED', evidenceRef: null, attestor: null,
      limitation: null, configId: config?.configId ?? null,
    };
  }
  const rule = config?.byHost?.get(normalizeHost(host));
  if (rule && rule.sourceType === declared) {
    return {
      validated: declared,
      status: 'VALIDATED',
      evidenceRef: `${config.configId}#${rule.ruleId}`,
      attestor: config.attestor,
      limitation: null,
      configId: config.configId,
    };
  }
  return {
    validated: 'RSS_FEED',
    status: rule ? 'VALIDATION_FAILED' : 'UNVALIDATED',
    evidenceRef: null,
    attestor: null,
    limitation: rule
      ? `declared ${declared} conflicts with the allowlist rule for ${normalizeHost(host)} (${rule.sourceType}); conservative RSS fallback`
      : FALLBACK_LIMITATION,
    configId: config?.configId ?? null,
  };
}
