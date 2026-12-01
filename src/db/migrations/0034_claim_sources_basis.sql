-- 0034_claim_sources_basis.sql
-- ADR-0032 amendment A1 (basis-aware GC-005, Gate 2 policy 1.1.0).
--
-- A claim_sources link can exist for two different reasons: the source was
-- claim-extracted (EXTRACTION) or a quote from it was validated against the
-- claim (EVIDENCE_VERIFICATION). Until now the schema did not record which,
-- so GC-005 had to assume extraction for every link. These three ADDITIVE,
-- nullable columns record the basis at write time:
--
--   basis                 'EXTRACTION' | 'EVIDENCE_VERIFICATION'
--   basis_decision_id     decision_log.id of the decision that created the link
--   source_content_sha256 SHA-256 (hex) of sources.content when the link was written
--
-- Legacy rows stay NULL in all three and are NOT reclassified: GC-005 keeps
-- judging them by its original strict rule. The three columns are set
-- together or not at all, and are write-once (no later UPDATE may set,
-- change or clear them, and a basis-stamped row can be neither replaced nor
-- deleted, so history cannot be re-labelled).

ALTER TABLE claim_sources ADD COLUMN basis TEXT;
ALTER TABLE claim_sources ADD COLUMN basis_decision_id TEXT;
ALTER TABLE claim_sources ADD COLUMN source_content_sha256 TEXT;

CREATE TRIGGER claim_sources_basis_insert_check
BEFORE INSERT ON claim_sources
WHEN NOT (
  (NEW.basis IS NULL AND NEW.basis_decision_id IS NULL AND NEW.source_content_sha256 IS NULL)
  OR (NEW.basis IS NOT NULL
      AND NEW.basis IN ('EXTRACTION', 'EVIDENCE_VERIFICATION')
      AND NEW.basis_decision_id IS NOT NULL AND length(NEW.basis_decision_id) > 0
      AND NEW.source_content_sha256 IS NOT NULL AND length(NEW.source_content_sha256) = 64)
)
BEGIN
  SELECT RAISE(ABORT, 'claim_sources basis columns must be all NULL (legacy) or a valid basis, decision id and 64-char content hash');
END;

CREATE TRIGGER claim_sources_basis_write_once
BEFORE UPDATE OF basis, basis_decision_id, source_content_sha256 ON claim_sources
WHEN NEW.basis IS NOT OLD.basis
  OR NEW.basis_decision_id IS NOT OLD.basis_decision_id
  OR NEW.source_content_sha256 IS NOT OLD.source_content_sha256
BEGIN
  SELECT RAISE(ABORT, 'claim_sources basis columns are write-once: they cannot be set, changed or cleared after insert');
END;

-- INSERT OR REPLACE deletes the conflicting row and inserts a new one, so the
-- UPDATE trigger above never sees it. Refuse any insert that would replace a
-- basis-stamped link, or replace a legacy link with a basis-stamped one. The
-- conflict test mirrors the table's own keys (id, and the UNIQUE index on
-- claim_id, source_id, role), so a plain duplicate INSERT is refused exactly
-- as before; the message keeps the "UNIQUE constraint failed" prefix that
-- research's linkClaimSource() recognises as ALREADY_LINKED.
CREATE TRIGGER claim_sources_basis_no_replace
BEFORE INSERT ON claim_sources
WHEN EXISTS (
  SELECT 1 FROM claim_sources o
   WHERE (o.id = NEW.id OR (o.claim_id = NEW.claim_id AND o.source_id = NEW.source_id AND o.role = NEW.role))
     AND (o.basis IS NOT NULL OR NEW.basis IS NOT NULL)
)
BEGIN
  SELECT RAISE(ABORT, 'UNIQUE constraint failed: claim_sources basis links are write-once and cannot be replaced');
END;

-- A basis-stamped link is evidence a Gate 2 PASS may name; deleting it could
-- silently drop an invalid sibling and change GC-005's outcome. Legacy rows
-- keep their pre-0034 behaviour.
CREATE TRIGGER claim_sources_basis_no_delete
BEFORE DELETE ON claim_sources
WHEN OLD.basis IS NOT NULL
BEGIN
  SELECT RAISE(ABORT, 'claim_sources basis links are write-once: a basis-stamped link cannot be deleted');
END;
