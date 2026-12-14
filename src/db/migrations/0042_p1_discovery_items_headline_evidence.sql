-- P1 Stage 1 (PLAN4 §8.2 migration 0040 in plan numbering; renumbered here).
CREATE TABLE p1_discovery_items (
  item_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES p1_research_runs(run_id),
  feed_fetch_id TEXT NOT NULL REFERENCES p1_feed_fetches(feed_fetch_id),
  item_key TEXT NOT NULL,
  title TEXT NOT NULL,
  description_text TEXT,
  link_url TEXT NOT NULL,
  canonical_url TEXT NOT NULL,
  publisher TEXT,
  source_type_declared TEXT NOT NULL DEFAULT 'RSS_FEED' CHECK (source_type_declared IN ('RSS_FEED', 'GOV_REPORT', 'UN_AGENCY')),
  source_type_validated TEXT NOT NULL DEFAULT 'RSS_FEED' CHECK (source_type_validated IN ('RSS_FEED', 'GOV_REPORT', 'UN_AGENCY')),
  classification_validation_status TEXT NOT NULL DEFAULT 'UNVALIDATED' CHECK (classification_validation_status IN ('VALIDATED', 'UNVALIDATED', 'VALIDATION_FAILED')),
  classification_evidence_reference TEXT,
  classification_attestor TEXT,
  classification_limitation TEXT,
  source_host TEXT,
  source_identity_status TEXT NOT NULL DEFAULT 'RESOLVED' CHECK (source_identity_status IN ('RESOLVED', 'UNRESOLVED')),
  credibility_score INTEGER NOT NULL DEFAULT 1 CHECK (credibility_score BETWEEN 1 AND 10),
  credibility_source TEXT NOT NULL DEFAULT 'UNASSESSED' CHECK (credibility_source IN ('UNASSESSED', 'OPERATOR_DECLARED')),
  credibility_attestor TEXT,
  credibility_evidence_reference TEXT,
  credibility_rubric_id TEXT,
  credibility_config_digest TEXT,
  published_at_raw TEXT,
  published_at TEXT CHECK (published_at IS NULL OR (length(published_at) = 20 AND substr(published_at, 5, 1) = '-' AND substr(published_at, 8, 1) = '-' AND substr(published_at, 11, 1) = 'T' AND substr(published_at, 14, 1) = ':' AND substr(published_at, 17, 1) = ':' AND substr(published_at, 20, 1) = 'Z' AND CAST(substr(published_at, 1, 4) AS INTEGER) > 0 AND CAST(substr(published_at, 12, 2) AS INTEGER) <= 23 AND CAST(substr(published_at, 15, 2) AS INTEGER) <= 59 AND CAST(substr(published_at, 18, 2) AS INTEGER) <= 59 AND strftime('%Y-%m-%dT%H:%M:%SZ', published_at) IS NOT NULL AND CAST(substr(published_at, 6, 2) AS INTEGER) BETWEEN 1 AND 12 AND CAST(substr(published_at, 9, 2) AS INTEGER) BETWEEN 1 AND 31 AND strftime('%Y-%m-%dT%H:%M:%SZ', published_at) = published_at)),
  topic_match_score INTEGER NOT NULL DEFAULT 0 CHECK (topic_match_score BETWEEN 0 AND 10),
  matching_key_phrases_json TEXT,
  relationship TEXT NOT NULL DEFAULT 'UNKNOWN' CHECK (relationship IN ('SAME_ITEM', 'SYNDICATED_OR_REPUBLISHED', 'SHARED_UNDERLYING_REPORT', 'POTENTIALLY_INDEPENDENT', 'UNKNOWN')),
  duplicate_of_item_id TEXT REFERENCES p1_discovery_items(item_id),
  retrieved_at TEXT NOT NULL CHECK (length(retrieved_at) = 20 AND substr(retrieved_at, 5, 1) = '-' AND substr(retrieved_at, 8, 1) = '-' AND substr(retrieved_at, 11, 1) = 'T' AND substr(retrieved_at, 14, 1) = ':' AND substr(retrieved_at, 17, 1) = ':' AND substr(retrieved_at, 20, 1) = 'Z' AND CAST(substr(retrieved_at, 1, 4) AS INTEGER) > 0 AND CAST(substr(retrieved_at, 12, 2) AS INTEGER) <= 23 AND CAST(substr(retrieved_at, 15, 2) AS INTEGER) <= 59 AND CAST(substr(retrieved_at, 18, 2) AS INTEGER) <= 59 AND strftime('%Y-%m-%dT%H:%M:%SZ', retrieved_at) IS NOT NULL AND CAST(substr(retrieved_at, 6, 2) AS INTEGER) BETWEEN 1 AND 12 AND CAST(substr(retrieved_at, 9, 2) AS INTEGER) BETWEEN 1 AND 31 AND strftime('%Y-%m-%dT%H:%M:%SZ', retrieved_at) = retrieved_at),
  CHECK (source_type_validated = 'RSS_FEED' OR (classification_validation_status = 'VALIDATED' AND classification_evidence_reference IS NOT NULL AND length(trim(classification_evidence_reference)) > 0)),
  CHECK (source_identity_status <> 'UNRESOLVED' OR source_type_validated = 'RSS_FEED'),
  CHECK (source_host IS NULL OR length(trim(source_host)) > 0),
  -- OD-1: an operator-declared score must carry full provenance; the
  -- unassessed default (1) may not masquerade as an assessed score, and an
  -- UNASSESSED row may not carry any other score (Gate J probe).
  CHECK (credibility_source <> 'OPERATOR_DECLARED' OR (credibility_attestor IS NOT NULL AND length(trim(credibility_attestor)) > 0 AND credibility_evidence_reference IS NOT NULL AND length(trim(credibility_evidence_reference)) > 0 AND credibility_rubric_id IS NOT NULL AND length(trim(credibility_rubric_id)) > 0)),
  CHECK (credibility_source <> 'UNASSESSED' OR credibility_score = 1),
  UNIQUE (run_id, feed_fetch_id, item_key)
);
CREATE INDEX idx_p1_items_run ON p1_discovery_items(run_id);
CREATE INDEX idx_p1_items_fetch ON p1_discovery_items(feed_fetch_id);

-- One row per discovery item. NO content/body/hash column exists:
-- article-body storage is unrepresentable in P1 by construction.
CREATE TABLE p1_headline_evidence (
  headline_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES p1_research_runs(run_id),
  item_id TEXT NOT NULL REFERENCES p1_discovery_items(item_id),
  evidence_type TEXT NOT NULL DEFAULT 'headline_summary' CHECK (evidence_type = 'headline_summary'),
  headline_text TEXT NOT NULL,
  description_text TEXT,
  passage_length INTEGER NOT NULL DEFAULT 0,
  created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND substr(created_at, 5, 1) = '-' AND substr(created_at, 8, 1) = '-' AND substr(created_at, 11, 1) = 'T' AND substr(created_at, 14, 1) = ':' AND substr(created_at, 17, 1) = ':' AND substr(created_at, 20, 1) = 'Z' AND CAST(substr(created_at, 1, 4) AS INTEGER) > 0 AND CAST(substr(created_at, 12, 2) AS INTEGER) <= 23 AND CAST(substr(created_at, 15, 2) AS INTEGER) <= 59 AND CAST(substr(created_at, 18, 2) AS INTEGER) <= 59 AND strftime('%Y-%m-%dT%H:%M:%SZ', created_at) IS NOT NULL AND CAST(substr(created_at, 6, 2) AS INTEGER) BETWEEN 1 AND 12 AND CAST(substr(created_at, 9, 2) AS INTEGER) BETWEEN 1 AND 31 AND strftime('%Y-%m-%dT%H:%M:%SZ', created_at) = created_at),
  UNIQUE (item_id)
);
CREATE INDEX idx_p1_headline_item ON p1_headline_evidence(item_id);

-- OD-12 source identity history (append-only). A row is written only when a
-- host's successful classification is first seen or CHANGES; failed fetches
-- write none, so a valid classification survives unrelated failed attempts.
-- A later different validated type for the same host appends an UNRESOLVED
-- row (conservative RSS fallback); history is never rewritten.
CREATE TABLE p1_source_identities (
  identity_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES p1_research_runs(run_id),
  host TEXT NOT NULL,
  declared_type TEXT NOT NULL CHECK (declared_type IN ('RSS_FEED', 'GOV_REPORT', 'UN_AGENCY')),
  validated_type TEXT NOT NULL CHECK (validated_type IN ('RSS_FEED', 'GOV_REPORT', 'UN_AGENCY')),
  validation_status TEXT NOT NULL CHECK (validation_status IN ('VALIDATED', 'UNVALIDATED', 'VALIDATION_FAILED')),
  evidence_reference TEXT,
  attestor TEXT,
  config_id TEXT,
  identity_status TEXT NOT NULL CHECK (identity_status IN ('RESOLVED', 'UNRESOLVED')),
  created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND substr(created_at, 5, 1) = '-' AND substr(created_at, 8, 1) = '-' AND substr(created_at, 11, 1) = 'T' AND substr(created_at, 14, 1) = ':' AND substr(created_at, 17, 1) = ':' AND substr(created_at, 20, 1) = 'Z' AND CAST(substr(created_at, 1, 4) AS INTEGER) > 0 AND CAST(substr(created_at, 12, 2) AS INTEGER) <= 23 AND CAST(substr(created_at, 15, 2) AS INTEGER) <= 59 AND CAST(substr(created_at, 18, 2) AS INTEGER) <= 59 AND strftime('%Y-%m-%dT%H:%M:%SZ', created_at) IS NOT NULL AND CAST(substr(created_at, 6, 2) AS INTEGER) BETWEEN 1 AND 12 AND CAST(substr(created_at, 9, 2) AS INTEGER) BETWEEN 1 AND 31 AND strftime('%Y-%m-%dT%H:%M:%SZ', created_at) = created_at),
  CHECK (identity_status <> 'UNRESOLVED' OR validated_type = 'RSS_FEED')
);
CREATE INDEX idx_p1_identities_run_host ON p1_source_identities(run_id, host);
