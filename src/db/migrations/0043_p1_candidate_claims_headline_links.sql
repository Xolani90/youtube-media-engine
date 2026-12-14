-- P1 Stage 1 (PLAN4 §8.2 migration 0041 in plan numbering; renumbered here).
-- discovery_assessment can never hold a verification status (SUPPORTED etc.
-- are unrepresentable by CHECK).
CREATE TABLE p1_candidate_claims (
  claim_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES p1_research_runs(run_id),
  claim_text TEXT NOT NULL,
  claim_type TEXT NOT NULL CHECK (claim_type IN ('FACTUAL', 'ESTIMATE', 'PREDICTION', 'OPINION')),
  discovery_assessment TEXT NOT NULL DEFAULT 'UNASSESSED' CHECK (discovery_assessment IN ('UNASSESSED', 'REQUIRES_VERIFICATION', 'CONFLICTING_DISCOVERY_METADATA')),
  importance INTEGER NOT NULL DEFAULT 1 CHECK (importance BETWEEN 1 AND 10),
  confidence INTEGER CHECK (confidence IS NULL OR confidence BETWEEN 1 AND 10),
  created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND substr(created_at, 5, 1) = '-' AND substr(created_at, 8, 1) = '-' AND substr(created_at, 11, 1) = 'T' AND substr(created_at, 14, 1) = ':' AND substr(created_at, 17, 1) = ':' AND substr(created_at, 20, 1) = 'Z' AND CAST(substr(created_at, 1, 4) AS INTEGER) > 0 AND CAST(substr(created_at, 12, 2) AS INTEGER) <= 23 AND CAST(substr(created_at, 15, 2) AS INTEGER) <= 59 AND CAST(substr(created_at, 18, 2) AS INTEGER) <= 59 AND strftime('%Y-%m-%dT%H:%M:%SZ', created_at) = created_at)
);
CREATE INDEX idx_p1_claims_run ON p1_candidate_claims(run_id);

-- Link asserts only derivation from the headline record, never support.
CREATE TABLE p1_claim_headline_links (
  claim_id TEXT NOT NULL REFERENCES p1_candidate_claims(claim_id),
  headline_id TEXT NOT NULL REFERENCES p1_headline_evidence(headline_id),
  PRIMARY KEY (claim_id, headline_id)
);
CREATE INDEX idx_p1_links_headline ON p1_claim_headline_links(headline_id);
