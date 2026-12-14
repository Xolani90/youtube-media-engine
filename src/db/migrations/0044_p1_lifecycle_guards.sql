-- P1 lifecycle guards (REV2D C-1/C-2/C-6 + AUDIT2 E-1..E-5 adapted to the
-- PLAN4 single-row fetch model): born-state forcing, terminal immutability,
-- parent-terminal insertion guards. Privileged schema writers can still
-- drop triggers; these stop application/direct-SQL bypasses, not a writer
-- who controls the schema (documented SQLite limit).

-- E-1/D-1: runs are born RUNNING only; terminal runs are immutable.
CREATE TRIGGER trg_p1_runs_born_running
  BEFORE INSERT ON p1_research_runs
  WHEN NEW.status <> 'RUNNING'
  BEGIN SELECT RAISE(ABORT, 'p1_research_runs must be born RUNNING'); END;
CREATE TRIGGER trg_p1_runs_terminal_immutable
  BEFORE UPDATE ON p1_research_runs
  WHEN OLD.status IN ('COMPLETE', 'BLOCKED', 'FAILED')
  BEGIN SELECT RAISE(ABORT, 'terminal p1 run is immutable'); END;
CREATE TRIGGER trg_p1_runs_terminal_no_delete
  BEFORE DELETE ON p1_research_runs
  WHEN OLD.status IN ('COMPLETE', 'BLOCKED', 'FAILED')
  BEGIN SELECT RAISE(ABORT, 'terminal p1 run cannot be deleted'); END;
-- COMPLETE is reachable only from DISCOVERY_COMPLETE (Stage 5 gates passed,
-- then §9.6 finalization Phase C); a direct RUNNING->COMPLETE bypass with no
-- gates/audit/brief is rejected at the schema level (Gate J probe).
CREATE TRIGGER trg_p1_runs_complete_transition
  BEFORE UPDATE ON p1_research_runs
  WHEN NEW.status = 'COMPLETE' AND OLD.status <> 'DISCOVERY_COMPLETE'
  BEGIN SELECT RAISE(ABORT, 'p1 run can become COMPLETE only from DISCOVERY_COMPLETE'); END;
-- GJ-01: DISCOVERY_COMPLETE itself is reachable only with evaluated PASS
-- results for R1-R4 recorded (json_extract 'IS NOT' form so NULL/invalid
-- JSON also fires). finalizeComplete additionally recomputes the gates.
CREATE TRIGGER trg_p1_runs_discovery_complete_transition
  BEFORE UPDATE ON p1_research_runs
  WHEN NEW.status = 'DISCOVERY_COMPLETE' AND OLD.status = 'RUNNING'
   AND (json_extract(NEW.gate_results_json, '$.R1.result') IS NOT 'PASS'
     OR json_extract(NEW.gate_results_json, '$.R2.result') IS NOT 'PASS'
     OR json_extract(NEW.gate_results_json, '$.R3.result') IS NOT 'PASS'
     OR json_extract(NEW.gate_results_json, '$.R4.result') IS NOT 'PASS')
  BEGIN SELECT RAISE(ABORT, 'p1 run can become DISCOVERY_COMPLETE only with evaluated PASS gate results'); END;
-- GJ-01 residual: COMPLETE likewise requires recorded PASS results (the
-- finalizeComplete recomputation remains the authoritative check on the
-- application path; this blocks naive direct-SQL completion).
CREATE TRIGGER trg_p1_runs_complete_requires_pass
  BEFORE UPDATE ON p1_research_runs
  WHEN NEW.status = 'COMPLETE' AND OLD.status = 'DISCOVERY_COMPLETE'
   AND (json_extract(NEW.gate_results_json, '$.R1.result') IS NOT 'PASS'
     OR json_extract(NEW.gate_results_json, '$.R2.result') IS NOT 'PASS'
     OR json_extract(NEW.gate_results_json, '$.R3.result') IS NOT 'PASS'
     OR json_extract(NEW.gate_results_json, '$.R4.result') IS NOT 'PASS')
  BEGIN SELECT RAISE(ABORT, 'p1 run can become COMPLETE only with evaluated PASS gate results'); END;

-- E-3/D-3 + D-D3 (independent audit): inserts only while parent is RUNNING
-- (DISCOVERY_COMPLETE gate results are frozen; its Phase-A audit insert is
-- the single exempted writer, see audit trigger below).
CREATE TRIGGER trg_p1_feeds_parent_terminal
  BEFORE INSERT ON p1_feed_fetches
  BEGIN SELECT RAISE(ABORT, 'cannot insert feed fetch into non-RUNNING run')
    WHERE EXISTS (SELECT 1 FROM p1_research_runs r WHERE r.run_id = NEW.run_id AND r.status <> 'RUNNING'); END;
CREATE TRIGGER trg_p1_items_parent_terminal
  BEFORE INSERT ON p1_discovery_items
  BEGIN SELECT RAISE(ABORT, 'cannot insert item into non-RUNNING run')
    WHERE EXISTS (SELECT 1 FROM p1_research_runs r WHERE r.run_id = NEW.run_id AND r.status <> 'RUNNING'); END;
CREATE TRIGGER trg_p1_evidence_parent_terminal
  BEFORE INSERT ON p1_headline_evidence
  BEGIN SELECT RAISE(ABORT, 'cannot insert headline evidence into non-RUNNING run')
    WHERE EXISTS (SELECT 1 FROM p1_research_runs r WHERE r.run_id = NEW.run_id AND r.status <> 'RUNNING'); END;
CREATE TRIGGER trg_p1_claims_parent_terminal
  BEFORE INSERT ON p1_candidate_claims
  BEGIN SELECT RAISE(ABORT, 'cannot insert candidate claim into non-RUNNING run')
    WHERE EXISTS (SELECT 1 FROM p1_research_runs r WHERE r.run_id = NEW.run_id AND r.status <> 'RUNNING'); END;
CREATE TRIGGER trg_p1_links_parent_terminal
  BEFORE INSERT ON p1_claim_headline_links
  BEGIN SELECT RAISE(ABORT, 'cannot insert claim link into non-RUNNING run')
    WHERE EXISTS (SELECT 1 FROM p1_candidate_claims c JOIN p1_research_runs r ON r.run_id = c.run_id
                  WHERE c.claim_id = NEW.claim_id AND r.status <> 'RUNNING'); END;
-- Audit inserts are Phase-A of finalization: allowed in DISCOVERY_COMPLETE
-- (success) and BLOCKED/FAILED (failure path), never after COMPLETE.
CREATE TRIGGER trg_p1_audit_parent_complete
  BEFORE INSERT ON p1_audit_records
  BEGIN SELECT RAISE(ABORT, 'cannot insert audit record into COMPLETE run')
    WHERE EXISTS (SELECT 1 FROM p1_research_runs r WHERE r.run_id = NEW.run_id AND r.status = 'COMPLETE'); END;

-- Cross-run linkage (D-D2): children must belong to the same run as parents.
CREATE TRIGGER trg_p1_items_cross_run
  BEFORE INSERT ON p1_discovery_items
  BEGIN SELECT RAISE(ABORT, 'item run_id must match its feed fetch run')
    WHERE EXISTS (SELECT 1 FROM p1_feed_fetches f WHERE f.feed_fetch_id = NEW.feed_fetch_id AND f.run_id <> NEW.run_id); END;
CREATE TRIGGER trg_p1_evidence_cross_run
  BEFORE INSERT ON p1_headline_evidence
  BEGIN SELECT RAISE(ABORT, 'headline evidence run_id must match its item run')
    WHERE EXISTS (SELECT 1 FROM p1_discovery_items i WHERE i.item_id = NEW.item_id AND i.run_id <> NEW.run_id); END;
CREATE TRIGGER trg_p1_links_cross_run
  BEFORE INSERT ON p1_claim_headline_links
  BEGIN SELECT RAISE(ABORT, 'claim link must stay within one run')
    WHERE EXISTS (SELECT 1 FROM p1_candidate_claims c JOIN p1_headline_evidence e ON e.headline_id = NEW.headline_id
                  WHERE c.claim_id = NEW.claim_id AND c.run_id <> e.run_id); END;

-- Fetches, items, evidence, claims, links, audit records are immutable facts.
CREATE TRIGGER trg_p1_feeds_immutable
  BEFORE UPDATE ON p1_feed_fetches
  BEGIN SELECT RAISE(ABORT, 'p1_feed_fetches are immutable'); END;
CREATE TRIGGER trg_p1_feeds_no_delete
  BEFORE DELETE ON p1_feed_fetches
  BEGIN SELECT RAISE(ABORT, 'p1_feed_fetches cannot be deleted'); END;
CREATE TRIGGER trg_p1_items_immutable
  BEFORE UPDATE ON p1_discovery_items
  BEGIN SELECT RAISE(ABORT, 'p1_discovery_items are immutable'); END;
CREATE TRIGGER trg_p1_items_no_delete
  BEFORE DELETE ON p1_discovery_items
  BEGIN SELECT RAISE(ABORT, 'p1_discovery_items cannot be deleted'); END;
CREATE TRIGGER trg_p1_evidence_immutable
  BEFORE UPDATE ON p1_headline_evidence
  BEGIN SELECT RAISE(ABORT, 'p1_headline_evidence are immutable'); END;
CREATE TRIGGER trg_p1_evidence_no_delete
  BEFORE DELETE ON p1_headline_evidence
  BEGIN SELECT RAISE(ABORT, 'p1_headline_evidence cannot be deleted'); END;
CREATE TRIGGER trg_p1_claims_immutable
  BEFORE UPDATE ON p1_candidate_claims
  BEGIN SELECT RAISE(ABORT, 'p1_candidate_claims are immutable'); END;
CREATE TRIGGER trg_p1_claims_no_delete
  BEFORE DELETE ON p1_candidate_claims
  BEGIN SELECT RAISE(ABORT, 'p1_candidate_claims cannot be deleted'); END;
CREATE TRIGGER trg_p1_links_immutable
  BEFORE UPDATE ON p1_claim_headline_links
  BEGIN SELECT RAISE(ABORT, 'p1_claim_headline_links are immutable'); END;
CREATE TRIGGER trg_p1_links_no_delete
  BEFORE DELETE ON p1_claim_headline_links
  BEGIN SELECT RAISE(ABORT, 'p1_claim_headline_links cannot be deleted'); END;
CREATE TRIGGER trg_p1_audit_immutable
  BEFORE UPDATE ON p1_audit_records
  BEGIN SELECT RAISE(ABORT, 'p1_audit_records are immutable'); END;
CREATE TRIGGER trg_p1_audit_no_delete
  BEFORE DELETE ON p1_audit_records
  BEGIN SELECT RAISE(ABORT, 'p1_audit_records cannot be deleted'); END;
CREATE TRIGGER trg_p1_identities_immutable
  BEFORE UPDATE ON p1_source_identities
  BEGIN SELECT RAISE(ABORT, 'p1_source_identities are append-only'); END;
CREATE TRIGGER trg_p1_identities_no_delete
  BEFORE DELETE ON p1_source_identities
  BEGIN SELECT RAISE(ABORT, 'p1_source_identities cannot be deleted'); END;
CREATE TRIGGER trg_p1_identities_parent_nonrunning
  BEFORE INSERT ON p1_source_identities
  BEGIN SELECT RAISE(ABORT, 'cannot insert source identity into non-RUNNING run')
    WHERE EXISTS (SELECT 1 FROM p1_research_runs r WHERE r.run_id = NEW.run_id AND r.status <> 'RUNNING'); END;
