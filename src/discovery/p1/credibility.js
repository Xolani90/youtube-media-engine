import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

/**
 * OD-1 credibility scoring (owner-ratified 2026-12-08).
 *
 * A credibility score is OPERATOR-DECLARED only: the config supplies a
 * documentation rubric id, a named attestor, and per-source rules carrying
 * a 1-10 integer plus an evidence reference. Scores are snapshotted onto
 * every item with their provenance and the config digest, so a later config
 * change cannot silently rewrite history. With no matching rule the score
 * is the explicit UNASSESSED default 1 (never presented as an assessment).
 * Date age never changes the score (no stale-date reduction): date problems
 * are surfaced as brief limitations instead.
 */

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const P1_CREDIBILITY_CONFIG_URL = path.join(__dirname, '..', '..', '..', 'config', 'p1_credibility.json');

function readJson(configPath) {
  let raw;
  try {
    raw = fs.readFileSync(configPath, 'utf8');
  } catch (e) {
    throw new Error(`p1 credibility config unreadable: ${e.message}`);
  }
  try {
    return JSON.parse(raw);
  } catch (e) {
    throw new Error(`p1 credibility config is not valid JSON: ${e.message}`);
  }
}

function normalizeHost(host) {
  return String(host ?? '').toLowerCase().replace(/\.$/, '');
}

export function loadCredibilityConfig(configPath = P1_CREDIBILITY_CONFIG_URL) {
  const cfg = readJson(configPath);
  if (!cfg || typeof cfg !== 'object') throw new Error('p1 credibility config invalid: expected an object');
  const rules = cfg.rules ?? [];
  if (!Array.isArray(rules)) throw new Error('p1 credibility config invalid: "rules" must be an array');
  const configured = rules.length > 0;
  if (configured) {
    if (typeof cfg.rubricId !== 'string' || cfg.rubricId.trim() === '') throw new Error('p1 credibility config invalid: non-empty "rubricId" is required when rules exist');
    if (typeof cfg.attestor !== 'string' || cfg.attestor.trim() === '') throw new Error('p1 credibility config invalid: named "attestor" is required when rules exist');
  }
  const byHost = new Map();
  const byPublisher = new Map();
  const bySourceType = new Map();
  rules.forEach((rule, i) => {
    const bad = (why) => { throw new Error(`p1 credibility config invalid: rules[${i}] ${why}`); };
    if (!rule || typeof rule !== 'object') bad('must be an object');
    if (!Number.isInteger(rule.credibilityScore) || rule.credibilityScore < 1 || rule.credibilityScore > 10) bad('"credibilityScore" must be an integer 1-10');
    if (typeof rule.evidenceReference !== 'string' || rule.evidenceReference.trim() === '') bad('needs a non-empty "evidenceReference"');
    if (typeof rule.rubricAnchor !== 'string' || rule.rubricAnchor.trim() === '') bad('needs a non-empty "rubricAnchor" (its documented rubric position)');
    const selectors = [rule.host, rule.publisher, rule.sourceType].filter((v) => v !== undefined && v !== null);
    if (selectors.length !== 1) bad('must specify exactly one of "host", "publisher" or "sourceType"');
    const entry = { credibilityScore: rule.credibilityScore, evidenceReference: rule.evidenceReference, rubricAnchor: rule.rubricAnchor };
    if (rule.host !== undefined) {
      const key = normalizeHost(rule.host);
      if (key === '') bad('"host" must be non-empty');
      if (byHost.has(key)) bad(`duplicate host rule for ${key}`);
      byHost.set(key, entry);
    } else if (rule.publisher !== undefined) {
      const key = String(rule.publisher).trim();
      if (key === '') bad('"publisher" must be non-empty');
      if (byPublisher.has(key)) bad(`duplicate publisher rule for ${key}`);
      byPublisher.set(key, entry);
    } else {
      if (!['RSS_FEED', 'GOV_REPORT', 'UN_AGENCY'].includes(rule.sourceType)) bad('"sourceType" must be RSS_FEED, GOV_REPORT or UN_AGENCY');
      if (bySourceType.has(rule.sourceType)) bad(`duplicate sourceType rule for ${rule.sourceType}`);
      bySourceType.set(rule.sourceType, entry);
    }
  });
  const digest = crypto.createHash('sha256').update(JSON.stringify({ rubricId: cfg.rubricId ?? null, attestor: cfg.attestor ?? null, rules })).digest('hex');
  return {
    configured,
    rubricId: cfg.rubricId ?? null,
    attestor: cfg.attestor ?? null,
    byHost,
    byPublisher,
    bySourceType,
    digest,
  };
}

/**
 * Resolve the declared credibility snapshot for an item. Host rule wins over
 * publisher, which wins over source type. No match => unassessed 1.
 */
export function resolveCredibility(config, { host, publisher, sourceTypeValidated }) {
  const match = config?.configured
    ? (config.byHost.get(normalizeHost(host))
      ?? (publisher ? config.byPublisher.get(String(publisher).trim()) : undefined)
      ?? (sourceTypeValidated ? config.bySourceType.get(sourceTypeValidated) : undefined))
    : undefined;
  if (!match) {
    return {
      score: 1,
      source: 'UNASSESSED',
      attestor: null,
      evidenceRef: null,
      rubricId: null,
      digest: config?.digest ?? null,
    };
  }
  return {
    score: match.credibilityScore,
    source: 'OPERATOR_DECLARED',
    attestor: config.attestor,
    evidenceRef: match.evidenceReference,
    rubricId: config.rubricId,
    digest: config.digest,
  };
}
