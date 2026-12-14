-- P1 Research MVP Stage 1 (PLAN4 §8.2, renumbered: 0039/0040 are taken by
-- cost accounting). Timestamp columns carry the canonical-lattice CHECK
-- (REV2 B-8): exactly YYYY-MM-DDTHH:MM:SSZ, calendar round-trip via
-- strftime (rejects Feb 30, 99:99:99, etc.). Writers must emit that form.
CREATE TABLE p1_research_runs (
  run_id TEXT PRIMARY KEY,
  topic TEXT NOT NULL CHECK (length(trim(topic)) > 0),
  simulation_mode INTEGER NOT NULL DEFAULT 0 CHECK (simulation_mode IN (0, 1)),
  status TEXT NOT NULL DEFAULT 'RUNNING' CHECK (status IN ('RUNNING', 'DISCOVERY_COMPLETE', 'COMPLETE', 'BLOCKED', 'FAILED')),
  final_discovery_status TEXT CHECK (final_discovery_status IS NULL OR final_discovery_status IN ('DISCOVERY_ONLY', 'INSUFFICIENT_EVIDENCE', 'BLOCKED', 'SYNTHETIC')),
  approval_status TEXT CHECK (approval_status IS NULL OR approval_status IN ('DISCOVERY_ONLY', 'INSUFFICIENT_EVIDENCE', 'BLOCKED', 'SYNTHETIC')),
  failure_reason TEXT,
  gate_results_json TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND substr(created_at, 5, 1) = '-' AND substr(created_at, 8, 1) = '-' AND substr(created_at, 11, 1) = 'T' AND substr(created_at, 14, 1) = ':' AND substr(created_at, 17, 1) = ':' AND substr(created_at, 20, 1) = 'Z' AND CAST(substr(created_at, 1, 4) AS INTEGER) > 0 AND CAST(substr(created_at, 12, 2) AS INTEGER) <= 23 AND CAST(substr(created_at, 15, 2) AS INTEGER) <= 59 AND CAST(substr(created_at, 18, 2) AS INTEGER) <= 59 AND strftime('%Y-%m-%dT%H:%M:%SZ', created_at) IS NOT NULL AND CAST(substr(created_at, 6, 2) AS INTEGER) BETWEEN 1 AND 12 AND CAST(substr(created_at, 9, 2) AS INTEGER) BETWEEN 1 AND 31 AND strftime('%Y-%m-%dT%H:%M:%SZ', created_at) = created_at),
  completed_at TEXT CHECK (completed_at IS NULL OR (length(completed_at) = 20 AND substr(completed_at, 5, 1) = '-' AND substr(completed_at, 8, 1) = '-' AND substr(completed_at, 11, 1) = 'T' AND substr(completed_at, 14, 1) = ':' AND substr(completed_at, 17, 1) = ':' AND substr(completed_at, 20, 1) = 'Z' AND CAST(substr(completed_at, 1, 4) AS INTEGER) > 0 AND CAST(substr(completed_at, 12, 2) AS INTEGER) <= 23 AND CAST(substr(completed_at, 15, 2) AS INTEGER) <= 59 AND CAST(substr(completed_at, 18, 2) AS INTEGER) <= 59 AND strftime('%Y-%m-%dT%H:%M:%SZ', completed_at) IS NOT NULL AND CAST(substr(completed_at, 6, 2) AS INTEGER) BETWEEN 1 AND 12 AND CAST(substr(completed_at, 9, 2) AS INTEGER) BETWEEN 1 AND 31 AND strftime('%Y-%m-%dT%H:%M:%SZ', completed_at) = completed_at)),
  CHECK ((status IN ('COMPLETE', 'BLOCKED', 'FAILED')) = (completed_at IS NOT NULL)),
  CHECK (status <> 'RUNNING' OR (final_discovery_status IS NULL AND approval_status IS NULL AND failure_reason IS NULL)),
  CHECK (status <> 'DISCOVERY_COMPLETE' OR (final_discovery_status = 'DISCOVERY_ONLY' AND approval_status = 'DISCOVERY_ONLY' AND failure_reason IS NULL)),
  CHECK (status <> 'COMPLETE' OR (final_discovery_status = 'DISCOVERY_ONLY' AND approval_status = 'DISCOVERY_ONLY' AND failure_reason IS NULL)),
  CHECK (status <> 'BLOCKED' OR (final_discovery_status = 'BLOCKED' AND approval_status = 'INSUFFICIENT_EVIDENCE')),
  CHECK (status <> 'FAILED' OR (final_discovery_status = 'BLOCKED' AND approval_status = 'INSUFFICIENT_EVIDENCE'))
);

CREATE TABLE p1_feed_fetches (
  feed_fetch_id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL REFERENCES p1_research_runs(run_id),
  feed_url TEXT NOT NULL,
  final_feed_url TEXT,
  feed_publisher TEXT,
  feed_format TEXT CHECK (feed_format IS NULL OR feed_format IN ('RSS', 'ATOM')),
  extraction_status TEXT NOT NULL CHECK (extraction_status IN ('SUCCESS', 'EMPTY_FEED', 'MALFORMED', 'OVERSIZED', 'HTTP_ERROR', 'FEED_NOT_FOUND', 'BAD_REQUEST', 'FEED_SERVER_ERROR', 'REDIRECT_LIMIT_EXCEEDED', 'TIMEOUT', 'NETWORK_ERROR', 'DNS_FAILURE', 'TLS_ERROR', 'CONNECTION_REFUSED', 'INVALID_PROTOCOL', 'NOT_A_FEED', 'ROBOTS_BLOCKED')),
  feed_source_type_declared TEXT CHECK (feed_source_type_declared IS NULL OR feed_source_type_declared IN ('RSS_FEED', 'GOV_REPORT', 'UN_AGENCY')),
  http_status INTEGER,
  bytes_received INTEGER,
  extraction_notes TEXT,
  retrieved_at TEXT NOT NULL CHECK (length(retrieved_at) = 20 AND substr(retrieved_at, 5, 1) = '-' AND substr(retrieved_at, 8, 1) = '-' AND substr(retrieved_at, 11, 1) = 'T' AND substr(retrieved_at, 14, 1) = ':' AND substr(retrieved_at, 17, 1) = ':' AND substr(retrieved_at, 20, 1) = 'Z' AND CAST(substr(retrieved_at, 1, 4) AS INTEGER) > 0 AND CAST(substr(retrieved_at, 12, 2) AS INTEGER) <= 23 AND CAST(substr(retrieved_at, 15, 2) AS INTEGER) <= 59 AND CAST(substr(retrieved_at, 18, 2) AS INTEGER) <= 59 AND strftime('%Y-%m-%dT%H:%M:%SZ', retrieved_at) IS NOT NULL AND CAST(substr(retrieved_at, 6, 2) AS INTEGER) BETWEEN 1 AND 12 AND CAST(substr(retrieved_at, 9, 2) AS INTEGER) BETWEEN 1 AND 31 AND strftime('%Y-%m-%dT%H:%M:%SZ', retrieved_at) = retrieved_at),
  redirect_count INTEGER NOT NULL DEFAULT 0 CHECK (redirect_count BETWEEN 0 AND 3),
  UNIQUE (run_id, feed_url)
);
CREATE INDEX idx_p1_feed_fetches_run ON p1_feed_fetches(run_id);

CREATE TABLE p1_audit_records (
  audit_id TEXT PRIMARY KEY,
  -- Not UNIQUE(run_id) (GJ-02): a run may legitimately gain a second,
  -- appended audit when finalization fails after Phase A and reconciliation
  -- closes it FAILED; readers take the latest row for terminal status.
  run_id TEXT NOT NULL REFERENCES p1_research_runs(run_id),
  audit_json TEXT NOT NULL,
  created_at TEXT NOT NULL CHECK (length(created_at) = 20 AND substr(created_at, 5, 1) = '-' AND substr(created_at, 8, 1) = '-' AND substr(created_at, 11, 1) = 'T' AND substr(created_at, 14, 1) = ':' AND substr(created_at, 17, 1) = ':' AND substr(created_at, 20, 1) = 'Z' AND CAST(substr(created_at, 1, 4) AS INTEGER) > 0 AND CAST(substr(created_at, 12, 2) AS INTEGER) <= 23 AND CAST(substr(created_at, 15, 2) AS INTEGER) <= 59 AND CAST(substr(created_at, 18, 2) AS INTEGER) <= 59 AND strftime('%Y-%m-%dT%H:%M:%SZ', created_at) IS NOT NULL AND CAST(substr(created_at, 6, 2) AS INTEGER) BETWEEN 1 AND 12 AND CAST(substr(created_at, 9, 2) AS INTEGER) BETWEEN 1 AND 31 AND strftime('%Y-%m-%dT%H:%M:%SZ', created_at) = created_at)
);
