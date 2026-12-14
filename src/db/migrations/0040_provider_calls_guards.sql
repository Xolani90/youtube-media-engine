-- DB-level backstops for provider_calls accounting (independent audit:
-- direct-SQL amount/state tampering must fail at the database even when
-- it bypasses CostTracker validation). Triggers raise ABORT on
-- negative/non-finite amounts or unknown accounting states. A writer
-- who can ALTER/DROP schema can still remove them (documented SQLite
-- threat-model limit); the ledger hash chain + startup cross-verify
-- detect rewrites that keep schema intact.
CREATE TRIGGER IF NOT EXISTS trg_provider_calls_guard_insert
  BEFORE INSERT ON provider_calls
  WHEN typeof(NEW.estimated_cost) NOT IN ('integer', 'real')
    OR NEW.estimated_cost < 0
    OR NEW.estimated_cost = 9e999
    OR (NEW.actual_cost IS NOT NULL AND (typeof(NEW.actual_cost) NOT IN ('integer', 'real') OR NEW.actual_cost < 0 OR NEW.actual_cost = 9e999))
    OR NEW.accounting_state NOT IN ('RESERVED', 'RECONCILED', 'RELEASED', 'FAILED', 'RECOVERY_REQUIRED')
  BEGIN SELECT RAISE(ABORT, 'provider_calls guard: invalid amount or accounting_state'); END;

CREATE TRIGGER IF NOT EXISTS trg_provider_calls_guard_update
  BEFORE UPDATE ON provider_calls
  WHEN typeof(NEW.estimated_cost) NOT IN ('integer', 'real')
    OR NEW.estimated_cost < 0
    OR NEW.estimated_cost = 9e999
    OR (NEW.actual_cost IS NOT NULL AND (typeof(NEW.actual_cost) NOT IN ('integer', 'real') OR NEW.actual_cost < 0 OR NEW.actual_cost = 9e999))
    OR NEW.accounting_state NOT IN ('RESERVED', 'RECONCILED', 'RELEASED', 'FAILED', 'RECOVERY_REQUIRED')
  BEGIN SELECT RAISE(ABORT, 'provider_calls guard: invalid amount or accounting_state'); END;
