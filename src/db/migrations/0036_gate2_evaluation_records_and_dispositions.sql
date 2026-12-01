-- 0036_gate2_evaluation_records_and_dispositions.sql
-- ADR-0032 amendment A3. Forward migration on top of 0035 (0034/0035 are not
-- edited).
--
-- (1) Evaluation record. Every NEW gate2_compliance_records row carries
--     evaluation_json (canonical JSON binding content version, policy id and
--     version, exact rule set, per-rule result and reason, decision, binding,
--     evidence, timestamp and per-content-version ordinal) and
--     evaluation_digest (SHA-256 hex of evaluation_json). Legacy rows stay
--     NULL and are never authorizing. The digest is an integrity check, not a
--     signature: the publication boundary re-derives the evaluation instead
--     of trusting it (src/compliance/verify.js).
--
-- (2) Disposition. A Gate 2 NEEDS_REVIEW can now also be explicitly REJECTED
--     or BLOCKED, through an append-only gate2_review_dispositions row. A
--     disposed content version is terminal and can never reach
--     FINAL_COMPLIANCE.
--
-- Scope of these triggers: they stop application code and ordinary manual
-- edits. They do NOT stop a writer with unrestricted database access, who can
-- drop them.

ALTER TABLE gate2_compliance_records ADD COLUMN evaluation_json TEXT;
ALTER TABLE gate2_compliance_records ADD COLUMN evaluation_digest TEXT;

CREATE TRIGGER gate2_compliance_records_evaluation_required
BEFORE INSERT ON gate2_compliance_records
WHEN NEW.evaluation_json IS NULL OR length(NEW.evaluation_json) = 0
  OR NEW.evaluation_digest IS NULL OR length(NEW.evaluation_digest) <> 64
BEGIN
  SELECT RAISE(ABORT, 'gate2_compliance_records: a new record must carry evaluation_json and a 64-char evaluation_digest');
END;

CREATE TABLE gate2_review_dispositions (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  content_version_id TEXT NOT NULL REFERENCES content_versions(id),
  target_state TEXT NOT NULL CHECK (target_state IN ('REJECTED', 'BLOCKED')),
  prior_record_id TEXT NOT NULL,          -- gate2_compliance_records.id of the REVIEW being disposed of
  initiated_by TEXT NOT NULL CHECK (length(trim(initiated_by)) > 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  created_at TEXT NOT NULL
);

CREATE UNIQUE INDEX idx_gate2_review_dispositions_content_version
  ON gate2_review_dispositions(content_version_id);

CREATE TRIGGER gate2_review_dispositions_no_update
BEFORE UPDATE ON gate2_review_dispositions
BEGIN
  SELECT RAISE(ABORT, 'gate2_review_dispositions is append-only: UPDATE is not permitted');
END;

CREATE TRIGGER gate2_review_dispositions_no_delete
BEFORE DELETE ON gate2_review_dispositions
BEGIN
  SELECT RAISE(ABORT, 'gate2_review_dispositions is append-only: DELETE is not permitted');
END;

-- A disposition answers the CURRENT open Gate 2 review of an item that is in
-- NEEDS_REVIEW: its prior record must be that item's newest record, a REVIEW.
CREATE TRIGGER gate2_review_dispositions_consistency
BEFORE INSERT ON gate2_review_dispositions
WHEN NOT (
  NEW.prior_record_id = (SELECT id FROM gate2_compliance_records WHERE content_version_id = NEW.content_version_id ORDER BY seq DESC LIMIT 1)
  AND (SELECT decision FROM gate2_compliance_records WHERE id = NEW.prior_record_id) = 'REVIEW'
  AND (SELECT state FROM content_versions WHERE id = NEW.content_version_id) = 'NEEDS_REVIEW'
)
BEGIN
  SELECT RAISE(ABORT, 'gate2_review_dispositions row must answer the newest Gate 2 REVIEW of an item in NEEDS_REVIEW');
END;

-- Replaces the 0035 exit guard. Same open-review definition; an open Gate 2
-- review may now leave NEEDS_REVIEW to:
--   FINAL_COMPLIANCE  only through a recorded recovery (as in 0035) and only
--                     if the item has no disposition;
--   REJECTED/BLOCKED  only to the target of a disposition that answers the
--                     item's newest record.
DROP TRIGGER content_versions_needs_review_exit_guard;

CREATE TRIGGER content_versions_needs_review_exit_guard
BEFORE UPDATE OF state ON content_versions
WHEN OLD.state = 'NEEDS_REVIEW' AND NEW.state <> 'NEEDS_REVIEW'
 AND EXISTS (
   SELECT 1 FROM gate2_compliance_records rv
    WHERE rv.content_version_id = OLD.id AND rv.decision = 'REVIEW'
      AND rv.seq > COALESCE((
        SELECT MAX(n.seq) FROM gate2_review_recoveries rr
          JOIN gate2_compliance_records n ON n.id = rr.new_record_id
         WHERE rr.content_version_id = OLD.id AND rr.outcome = 'RECOVERED'), 0)
 )
 AND NOT (
   (
     NEW.state = 'FINAL_COMPLIANCE'
     AND NOT EXISTS (SELECT 1 FROM gate2_review_dispositions d WHERE d.content_version_id = OLD.id)
     AND EXISTS (
       SELECT 1 FROM gate2_review_recoveries r
        WHERE r.content_version_id = OLD.id
          AND r.outcome = 'RECOVERED'
          AND r.seq = (SELECT MAX(seq) FROM gate2_review_recoveries WHERE content_version_id = OLD.id AND outcome = 'RECOVERED')
          AND r.new_record_id = (SELECT id FROM gate2_compliance_records WHERE content_version_id = OLD.id ORDER BY seq DESC LIMIT 1)
          AND (SELECT decision FROM gate2_compliance_records WHERE content_version_id = OLD.id ORDER BY seq DESC LIMIT 1) = 'PASS'
     )
   )
   OR EXISTS (
     SELECT 1 FROM gate2_review_dispositions d
      WHERE d.content_version_id = OLD.id
        AND d.target_state = NEW.state
        AND d.prior_record_id = (SELECT id FROM gate2_compliance_records WHERE content_version_id = OLD.id ORDER BY seq DESC LIMIT 1)
   )
 )
BEGIN
  SELECT RAISE(ABORT, 'Gate 2 NEEDS_REVIEW can only be exited through a recorded Gate 2 recovery or disposition');
END;

-- A disposed item is terminal: its only permitted state change is
-- NEEDS_REVIEW -> its disposition target, and after that none at all. This is
-- independent of the exit guard above on purpose: a (forged) RECOVERED ledger
-- row closes the "open review" condition there, but cannot lift this.
CREATE TRIGGER content_versions_gate2_disposition_terminal
BEFORE UPDATE OF state ON content_versions
WHEN NEW.state IS NOT OLD.state
 AND EXISTS (SELECT 1 FROM gate2_review_dispositions d WHERE d.content_version_id = OLD.id)
 AND NOT (
   OLD.state = 'NEEDS_REVIEW'
   AND EXISTS (SELECT 1 FROM gate2_review_dispositions d WHERE d.content_version_id = OLD.id AND d.target_state = NEW.state)
 )
BEGIN
  SELECT RAISE(ABORT, 'a Gate 2 review that was rejected or blocked is terminal');
END;

-- ... and the row cannot be re-created (INSERT OR REPLACE, or DELETE +
-- re-INSERT) in any other state.
CREATE TRIGGER content_versions_gate2_disposition_insert_guard
BEFORE INSERT ON content_versions
WHEN EXISTS (SELECT 1 FROM gate2_review_dispositions d WHERE d.content_version_id = NEW.id AND d.target_state IS NOT NEW.state)
BEGIN
  SELECT RAISE(ABORT, 'a Gate 2 review that was rejected or blocked is terminal');
END;
