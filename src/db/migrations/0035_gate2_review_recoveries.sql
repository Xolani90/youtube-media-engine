-- 0035_gate2_review_recoveries.sql
-- ADR-0032 amendment A2: a controlled, auditable recovery path out of
-- NEEDS_REVIEW (previously terminal with no exit).
--
-- gate2_review_recoveries is an APPEND-ONLY ledger of recovery attempts: who
-- initiated it, why, which REVIEW record it answers, the per-rule results of
-- the re-evaluation, and the outcome. RECOVERED rows point at the NEW Gate 2
-- PASS record the recovery appended; UNRESOLVED rows record an attempt that
-- changed nothing else.
--
-- The exit guard below makes "recorded recovery" a database-enforced
-- precondition for GATE 2 reviews only: a content version with an open Gate 2
-- REVIEW record may leave NEEDS_REVIEW ONLY to FINAL_COMPLIANCE, and only while
-- the newest Gate 2 record is the PASS that the newest RECOVERED ledger row
-- names. NEEDS_REVIEW reached from Gate 1 (Quality Gate) has no Gate 2 record
-- and is not restricted by this migration.

CREATE TABLE gate2_review_recoveries (
  seq INTEGER PRIMARY KEY AUTOINCREMENT,
  id TEXT NOT NULL UNIQUE,
  content_version_id TEXT NOT NULL REFERENCES content_versions(id),
  initiated_by TEXT NOT NULL CHECK (length(trim(initiated_by)) > 0),
  reason TEXT NOT NULL CHECK (length(trim(reason)) > 0),
  outcome TEXT NOT NULL CHECK (outcome IN ('RECOVERED', 'UNRESOLVED')),
  prior_record_id TEXT NOT NULL,          -- gate2_compliance_records.id of the REVIEW being answered
  new_record_id TEXT,                     -- gate2_compliance_records.id of the appended PASS (RECOVERED only)
  rule_results_json TEXT NOT NULL,        -- per-rule { rule_id, result, reason } of the re-evaluation
  detail TEXT,                            -- fixed code for an UNRESOLVED attempt
  created_at TEXT NOT NULL,
  CHECK (
    (outcome = 'RECOVERED' AND new_record_id IS NOT NULL AND detail IS NULL) OR
    (outcome = 'UNRESOLVED' AND new_record_id IS NULL)
  )
);

CREATE INDEX idx_gate2_review_recoveries_content_version
  ON gate2_review_recoveries(content_version_id, seq);

CREATE TRIGGER gate2_review_recoveries_no_update
BEFORE UPDATE ON gate2_review_recoveries
BEGIN
  SELECT RAISE(ABORT, 'gate2_review_recoveries is append-only: UPDATE is not permitted');
END;

CREATE TRIGGER gate2_review_recoveries_no_delete
BEFORE DELETE ON gate2_review_recoveries
BEGIN
  SELECT RAISE(ABORT, 'gate2_review_recoveries is append-only: DELETE is not permitted');
END;

-- A ledger row cannot claim a recovery that the Gate 2 records do not show.
CREATE TRIGGER gate2_review_recoveries_consistency
BEFORE INSERT ON gate2_review_recoveries
WHEN NOT (
  EXISTS (SELECT 1 FROM gate2_compliance_records p
           WHERE p.id = NEW.prior_record_id AND p.content_version_id = NEW.content_version_id AND p.decision = 'REVIEW')
  AND (
    NEW.outcome = 'UNRESOLVED'
    OR (
      EXISTS (SELECT 1 FROM gate2_compliance_records n
               WHERE n.id = NEW.new_record_id AND n.content_version_id = NEW.content_version_id AND n.decision = 'PASS'
                 AND n.seq = (SELECT MAX(seq) FROM gate2_compliance_records WHERE content_version_id = NEW.content_version_id))
      AND (SELECT seq FROM gate2_compliance_records WHERE id = NEW.new_record_id)
          > (SELECT seq FROM gate2_compliance_records WHERE id = NEW.prior_record_id)
    )
  )
)
BEGIN
  SELECT RAISE(ABORT, 'gate2_review_recoveries row is inconsistent with gate2_compliance_records');
END;

-- Exit guard. NEEDS_REVIEW has two kinds of origin:
--   (a) Gate 2 (PRODUCED or FINAL_COMPLIANCE -> NEEDS_REVIEW): a Gate 2 REVIEW
--       record was appended in the same transaction. ADR-0032 A2: these exit
--       ONLY through a recorded, fully verified recovery.
--   (b) any other origin (Quality Gate / Gate 1 aggregate REVIEW, or a generic
--       failure transition): there is NO Gate 2 REVIEW record. This migration
--       adds no restriction for them; they behave exactly as before 0035.
-- A content version is "in an open Gate 2 review" when it has a Gate 2 REVIEW
-- record newer than the PASS of its latest RECOVERED ledger row (or any REVIEW
-- record when it was never recovered). Appending further records cannot close
-- an open review: only a RECOVERED ledger row (guarded by the consistency
-- trigger above) can.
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
   NEW.state = 'FINAL_COMPLIANCE'
   AND EXISTS (
     SELECT 1 FROM gate2_review_recoveries r
      WHERE r.content_version_id = OLD.id
        AND r.outcome = 'RECOVERED'
        AND r.seq = (SELECT MAX(seq) FROM gate2_review_recoveries WHERE content_version_id = OLD.id AND outcome = 'RECOVERED')
        AND r.new_record_id = (SELECT id FROM gate2_compliance_records WHERE content_version_id = OLD.id ORDER BY seq DESC LIMIT 1)
        AND (SELECT decision FROM gate2_compliance_records WHERE content_version_id = OLD.id ORDER BY seq DESC LIMIT 1) = 'PASS'
   )
 )
BEGIN
  SELECT RAISE(ABORT, 'Gate 2 NEEDS_REVIEW can only be exited through a recorded Gate 2 recovery');
END;

-- The same lock on the INSERT path. INSERT OR REPLACE (and, with foreign keys
-- off, DELETE + re-INSERT) re-creates the row without an UPDATE, so the guard
-- above never fires. A content_versions row may not be (re-)inserted outside
-- NEEDS_REVIEW while its id is in an open Gate 2 review; the open-review and
-- recovered conditions are those of the exit guard, keyed by NEW.id.
CREATE TRIGGER content_versions_needs_review_insert_guard
BEFORE INSERT ON content_versions
WHEN NEW.state IS NOT 'NEEDS_REVIEW'
 AND EXISTS (
   SELECT 1 FROM gate2_compliance_records rv
    WHERE rv.content_version_id = NEW.id AND rv.decision = 'REVIEW'
      AND rv.seq > COALESCE((
        SELECT MAX(n.seq) FROM gate2_review_recoveries rr
          JOIN gate2_compliance_records n ON n.id = rr.new_record_id
         WHERE rr.content_version_id = NEW.id AND rr.outcome = 'RECOVERED'), 0)
 )
BEGIN
  SELECT RAISE(ABORT, 'Gate 2 NEEDS_REVIEW can only be exited through a recorded Gate 2 recovery');
END;
