-- 0038_publication_snapshots_and_attempt_history.sql
-- AUD-008 Stage 2A: immutable publication snapshots and durable per-attempt
-- snapshot history. Additive schema foundation only; no pipeline, adapter,
-- reconciliation, or provider behavior is changed by this migration.

CREATE TABLE publication_snapshots (
  id TEXT PRIMARY KEY,
  content_version_id TEXT NOT NULL REFERENCES content_versions(id),
  target TEXT NOT NULL CHECK (target IN ('LONGFORM', 'SHORT_FORM')),
  long_form_media_artifact_id TEXT REFERENCES media_artifacts(id),
  short_form_media_artifact_id TEXT REFERENCES short_form_media_artifacts(id),
  snapshot_sha256 TEXT NOT NULL CHECK (length(snapshot_sha256) = 64),
  snapshot_byte_length INTEGER NOT NULL CHECK (snapshot_byte_length >= 0),
  snapshot_path TEXT NOT NULL,
  source_artifact_checksum TEXT NOT NULL CHECK (length(source_artifact_checksum) = 64),
  gate2_record_id TEXT,
  qc_evidence_json TEXT,
  rights_evidence_json TEXT,
  created_at TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
  CHECK (
    (target = 'LONGFORM'
      AND long_form_media_artifact_id IS NOT NULL
      AND short_form_media_artifact_id IS NULL)
    OR
    (target = 'SHORT_FORM'
      AND short_form_media_artifact_id IS NOT NULL
      AND long_form_media_artifact_id IS NULL)
  ),
  FOREIGN KEY (long_form_media_artifact_id, content_version_id)
    REFERENCES media_artifacts(id, content_version_id),
  FOREIGN KEY (short_form_media_artifact_id, content_version_id)
    REFERENCES short_form_media_artifacts(id, content_version_id),
  UNIQUE (id, content_version_id, target),
  UNIQUE (id, content_version_id)
);

CREATE UNIQUE INDEX ux_media_artifacts_id_content_version
  ON media_artifacts(id, content_version_id);

CREATE UNIQUE INDEX ux_short_form_media_artifacts_id_content_version
  ON short_form_media_artifacts(id, content_version_id);

CREATE INDEX ix_publication_snapshots_path
  ON publication_snapshots(snapshot_path);

-- Parent key needed for the composite FK below on databases upgraded from a
-- pre-0038 `publications` table that lacks the (id, content_version_id) unique
-- constraint. Dropped together with the old table below.
CREATE UNIQUE INDEX IF NOT EXISTS ux_publications_id_content_version_legacy
  ON publications(id, content_version_id);

CREATE TABLE publication_attempt_snapshots (
  attempt_token TEXT PRIMARY KEY,
  publication_id TEXT NOT NULL REFERENCES publications(id),
  content_version_id TEXT NOT NULL REFERENCES content_versions(id),
  snapshot_id TEXT,
  attempt_number INTEGER NOT NULL CHECK (attempt_number >= 1),
  state_version INTEGER NOT NULL CHECK (state_version >= 1),
  created_at TEXT NOT NULL,
  schema_version INTEGER NOT NULL DEFAULT 1 CHECK (schema_version >= 1),
  FOREIGN KEY (snapshot_id, content_version_id)
    REFERENCES publication_snapshots(id, content_version_id),
  FOREIGN KEY (publication_id, content_version_id)
    REFERENCES publications(id, content_version_id),
  UNIQUE (snapshot_id, attempt_token),
  UNIQUE (publication_id, attempt_number),
  UNIQUE (snapshot_id)
);

CREATE TABLE publications_new (
  id TEXT PRIMARY KEY,
  content_version_id TEXT NOT NULL REFERENCES content_versions(id),
  media_artifact_id TEXT NOT NULL REFERENCES media_artifacts(id),
  provider TEXT NOT NULL,
  status TEXT NOT NULL CHECK (status IN ('PENDING', 'PUBLISHED', 'FAILED', 'AMBIGUOUS')),
  request_json TEXT NOT NULL,
  provider_item_id TEXT,
  provider_url TEXT,
  result_json TEXT,
  failure_reason TEXT,
  attempt_count INTEGER NOT NULL DEFAULT 1 CHECK (attempt_count >= 0),
  created_at TEXT NOT NULL,
  updated_at TEXT NOT NULL,
  provider_state_json TEXT,
  thumbnail_status TEXT,
  thumbnail_result_json TEXT,
  thumbnail_attempt_count INTEGER NOT NULL DEFAULT 0,
  thumbnail_updated_at TEXT,
  attempt_token TEXT REFERENCES publication_attempt_snapshots(attempt_token)
    DEFERRABLE INITIALLY DEFERRED,
  owner_token TEXT,
  execution_token TEXT,
  ownership_state TEXT CHECK (
    ownership_state IS NULL
    OR ownership_state IN ('ACTIVE', 'NORMAL_COMPLETION_PENDING', 'RELEASED', 'STALE_UNRESOLVED')
  ),
  state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0),
  snapshot_id TEXT REFERENCES publication_snapshots(id),
  publication_target TEXT CHECK (
    publication_target IS NULL
    OR publication_target IN ('LONGFORM', 'SHORT_FORM')
  ),
  UNIQUE (id, content_version_id),
  FOREIGN KEY (snapshot_id, attempt_token)
    REFERENCES publication_attempt_snapshots(snapshot_id, attempt_token),
  FOREIGN KEY (snapshot_id, content_version_id, publication_target)
    REFERENCES publication_snapshots(id, content_version_id, target),
  CHECK (snapshot_id IS NULL OR attempt_token IS NOT NULL),
  CHECK (snapshot_id IS NULL OR publication_target IS NOT NULL)
);

INSERT INTO publications_new (
  id, content_version_id, media_artifact_id, provider, status, request_json,
  provider_item_id, provider_url, result_json, failure_reason, attempt_count,
  created_at, updated_at, provider_state_json, thumbnail_status,
  thumbnail_result_json, thumbnail_attempt_count, thumbnail_updated_at,
  attempt_token, owner_token, execution_token, ownership_state, state_version,
  snapshot_id, publication_target
)
SELECT
  id, content_version_id, media_artifact_id, provider, status, request_json,
  provider_item_id, provider_url, result_json, failure_reason, attempt_count,
  created_at, updated_at, provider_state_json, thumbnail_status,
  thumbnail_result_json, thumbnail_attempt_count, thumbnail_updated_at,
  attempt_token, owner_token, execution_token, ownership_state, state_version,
  NULL, NULL
FROM publications;

INSERT INTO publication_attempt_snapshots (
  attempt_token, publication_id, content_version_id, snapshot_id,
  attempt_number, state_version, created_at, schema_version
)
SELECT
  attempt_token, id, content_version_id, NULL, attempt_count, state_version,
  updated_at, 1
FROM publications
WHERE attempt_token IS NOT NULL;

CREATE UNIQUE INDEX ux_publications_content_version_provider
  ON publications_new(content_version_id, provider);

CREATE INDEX ix_publications_media_artifact_id
  ON publications_new(media_artifact_id);

CREATE INDEX idx_publications_snapshot_id
  ON publications_new(snapshot_id);

CREATE INDEX idx_publications_attempt_token
  ON publications_new(attempt_token);

CREATE TRIGGER publications_current_attempt_valid_insert
BEFORE INSERT ON publications_new
WHEN NEW.attempt_token IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM publication_attempt_snapshots h
    WHERE h.attempt_token = NEW.attempt_token
      AND h.publication_id = NEW.id
      AND h.attempt_number = NEW.attempt_count
  ) THEN RAISE(ABORT, 'current attempt has no durable history record')
  END;
END;

CREATE TRIGGER publications_current_attempt_valid_update
BEFORE UPDATE OF attempt_token ON publications_new
WHEN NEW.attempt_token IS NOT NULL
BEGIN
  SELECT CASE WHEN NOT EXISTS (
    SELECT 1
    FROM publication_attempt_snapshots h
    WHERE h.attempt_token = NEW.attempt_token
      AND h.publication_id = NEW.id
      AND h.attempt_number = NEW.attempt_count
  ) THEN RAISE(ABORT, 'current attempt has no durable history record')
  END;
END;

CREATE TRIGGER publications_snapshot_binding
BEFORE UPDATE OF snapshot_id ON publications_new
BEGIN
  SELECT CASE
    WHEN NEW.snapshot_id IS NULL THEN
      RAISE(ABORT, 'snapshot_id cannot be cleared')
    WHEN OLD.attempt_count = 0
         AND OLD.state_version = 0
         AND OLD.ownership_state IS NULL
         AND OLD.attempt_token IS NULL
         AND OLD.snapshot_id IS NULL
         AND OLD.status = 'PENDING'
         AND NEW.status = 'PENDING'
         AND NEW.ownership_state = 'ACTIVE'
         AND NEW.snapshot_id IS NOT NULL
         AND NEW.attempt_token IS NOT NULL
         AND NEW.owner_token IS NOT NULL
         AND NEW.execution_token IS NOT NULL
         AND NEW.state_version = 1
         AND NEW.attempt_count = 1
         AND NEW.publication_target IS NOT NULL
      THEN NULL
    WHEN OLD.status = 'FAILED'
         AND (OLD.ownership_state IS NULL OR OLD.ownership_state = 'RELEASED')
         AND NEW.status = 'PENDING'
         AND NEW.ownership_state = 'ACTIVE'
         AND NEW.snapshot_id IS NOT NULL
         AND (OLD.snapshot_id IS NULL OR NEW.snapshot_id <> OLD.snapshot_id)
         AND NEW.attempt_token IS NOT NULL
         AND (OLD.attempt_token IS NULL OR NEW.attempt_token <> OLD.attempt_token)
         AND NEW.owner_token IS NOT NULL
         AND (OLD.owner_token IS NULL OR NEW.owner_token <> OLD.owner_token)
         AND NEW.execution_token IS NOT NULL
         AND (OLD.execution_token IS NULL OR NEW.execution_token <> OLD.execution_token)
         AND NEW.state_version = OLD.state_version + 1
         AND NEW.attempt_count = OLD.attempt_count + 1
         AND NEW.publication_target IS NOT NULL
      THEN NULL
    ELSE RAISE(ABORT, 'invalid snapshot binding transition')
  END;
END;

CREATE TRIGGER publications_attempt_count_protected
BEFORE UPDATE OF attempt_count ON publications_new
BEGIN
  SELECT CASE
    WHEN NEW.attempt_count < OLD.attempt_count THEN
      RAISE(ABORT, 'attempt_count cannot decrease')
    WHEN NEW.attempt_count = OLD.attempt_count THEN
      NULL
    WHEN NEW.attempt_count = OLD.attempt_count + 1
         AND OLD.attempt_count = 0
         AND OLD.state_version = 0
         AND OLD.ownership_state IS NULL
         AND OLD.attempt_token IS NULL
         AND OLD.status = 'PENDING'
         AND NEW.status = 'PENDING'
         AND NEW.ownership_state = 'ACTIVE'
         AND NEW.attempt_token IS NOT NULL
         AND NEW.state_version = 1
      THEN NULL
    WHEN NEW.attempt_count = OLD.attempt_count + 1
         AND OLD.status = 'FAILED'
         AND (OLD.ownership_state IS NULL OR OLD.ownership_state = 'RELEASED')
         AND NEW.status = 'PENDING'
         AND NEW.ownership_state = 'ACTIVE'
      THEN NULL
    ELSE RAISE(ABORT, 'invalid attempt_count transition')
  END;
END;

CREATE TRIGGER publications_current_attempt_identity_stable
BEFORE UPDATE ON publications_new
WHEN (
  NEW.content_version_id <> OLD.content_version_id
  OR NEW.provider <> OLD.provider
  OR NEW.media_artifact_id <> OLD.media_artifact_id
  OR NEW.publication_target IS NOT OLD.publication_target
  OR (OLD.attempt_token IS NULL AND NEW.attempt_token IS NOT NULL)
  OR (OLD.attempt_token IS NOT NULL AND NEW.attempt_token IS NOT OLD.attempt_token)
  OR (OLD.owner_token IS NULL AND NEW.owner_token IS NOT NULL)
  OR (OLD.owner_token IS NOT NULL AND NEW.owner_token IS NOT OLD.owner_token)
  OR (OLD.execution_token IS NULL AND NEW.execution_token IS NOT NULL)
  OR (OLD.execution_token IS NOT NULL AND NEW.execution_token IS NOT OLD.execution_token)
  OR (OLD.snapshot_id IS NULL AND NEW.snapshot_id IS NOT NULL)
  OR (OLD.snapshot_id IS NOT NULL AND NEW.snapshot_id IS NOT OLD.snapshot_id)
  OR NEW.attempt_count <> OLD.attempt_count
  OR NEW.ownership_state IS NOT OLD.ownership_state
)
BEGIN
  SELECT CASE
    WHEN OLD.attempt_count = 0
         AND OLD.state_version = 0
         AND OLD.ownership_state IS NULL
         AND OLD.attempt_token IS NULL
         AND OLD.snapshot_id IS NULL
         AND OLD.status = 'PENDING'
         AND NEW.status = 'PENDING'
         AND NEW.ownership_state = 'ACTIVE'
         AND NEW.snapshot_id IS NOT NULL
         AND NEW.attempt_token IS NOT NULL
         AND NEW.owner_token IS NOT NULL
         AND NEW.execution_token IS NOT NULL
         AND NEW.state_version = 1
         AND NEW.attempt_count = 1
         AND NEW.publication_target IS NOT NULL
      THEN NULL
    WHEN OLD.status = 'FAILED'
         AND (OLD.ownership_state IS NULL OR OLD.ownership_state = 'RELEASED')
         AND NEW.status = 'PENDING'
         AND NEW.ownership_state = 'ACTIVE'
         AND NEW.snapshot_id IS NOT NULL
         AND (OLD.snapshot_id IS NULL OR NEW.snapshot_id <> OLD.snapshot_id)
         AND NEW.attempt_token IS NOT NULL
         AND (OLD.attempt_token IS NULL OR NEW.attempt_token <> OLD.attempt_token)
         AND NEW.owner_token IS NOT NULL
         AND (OLD.owner_token IS NULL OR NEW.owner_token <> OLD.owner_token)
         AND NEW.execution_token IS NOT NULL
         AND (OLD.execution_token IS NULL OR NEW.execution_token <> OLD.execution_token)
         AND NEW.state_version = OLD.state_version + 1
         AND NEW.attempt_count = OLD.attempt_count + 1
         AND NEW.publication_target IS NOT NULL
      THEN NULL
    WHEN OLD.status = 'PENDING'
         AND OLD.ownership_state = 'ACTIVE'
         AND NEW.status IN ('PUBLISHED', 'FAILED')
         AND NEW.ownership_state = 'RELEASED'
         AND NEW.state_version = OLD.state_version + 1
         AND NEW.attempt_count = OLD.attempt_count
         THEN NULL
    ELSE RAISE(ABORT, 'current attempt identity or ownership cannot be changed')
  END;
END;

CREATE TRIGGER publications_state_version_monotonic
BEFORE UPDATE ON publications_new
WHEN NEW.state_version < OLD.state_version
   OR NEW.state_version > OLD.state_version + 1
BEGIN
  SELECT RAISE(ABORT, 'state_version must stay unchanged or increment by exactly one');
END;

CREATE TRIGGER publications_state_version_change_requires_evidence
BEFORE UPDATE ON publications_new
WHEN NEW.state_version > OLD.state_version
BEGIN
  SELECT CASE WHEN NOT (
    NEW.status IS NOT OLD.status
    OR NEW.result_json IS NOT OLD.result_json
    OR NEW.provider_state_json IS NOT OLD.provider_state_json
    OR NEW.ownership_state IS NOT OLD.ownership_state
    OR NEW.provider_item_id IS NOT OLD.provider_item_id
    OR NEW.provider_url IS NOT OLD.provider_url
    OR NEW.failure_reason IS NOT OLD.failure_reason
    OR NEW.updated_at IS NOT OLD.updated_at
  ) THEN RAISE(ABORT, 'state_version increment requires a legitimate evidence or ownership transition')
  END;
END;

CREATE TRIGGER publication_snapshots_no_update
BEFORE UPDATE ON publication_snapshots
BEGIN
  SELECT RAISE(ABORT, 'publication_snapshots is immutable');
END;

CREATE TRIGGER publication_snapshots_no_delete
BEFORE DELETE ON publication_snapshots
BEGIN
  SELECT RAISE(ABORT, 'publication_snapshots deletion is not authorized in Stage 2');
END;

CREATE TRIGGER publication_attempt_snapshots_no_update
BEFORE UPDATE ON publication_attempt_snapshots
BEGIN
  SELECT RAISE(ABORT, 'publication_attempt_snapshots is immutable');
END;

CREATE TRIGGER publication_attempt_snapshots_no_delete
BEFORE DELETE ON publication_attempt_snapshots
BEGIN
  SELECT RAISE(ABORT, 'publication_attempt_snapshots deletion is not authorized in Stage 2');
END;

DROP TABLE publications;

ALTER TABLE publications_new RENAME TO publications;

PRAGMA foreign_key_check;
PRAGMA integrity_check;
