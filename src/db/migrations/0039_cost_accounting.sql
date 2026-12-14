-- Cost accounting lifecycle (master completion Phase 1, §5.4):
-- estimated_cost remains the reservation amount. accounting_state tracks
-- RESERVED -> RECONCILED (actual replaces estimate) / RELEASED (no charge,
-- effective 0) / FAILED (known actual if present, else estimate retained)
-- / RECOVERY_REQUIRED (abandoned reservation; estimate still counted).
-- idempotency_key deduplicates logical reservations (partial unique index;
-- legacy rows have NULL and are unaffected). cost_accounting_events is the
-- append-only history; triggers make UPDATE/DELETE fail at the DB layer
-- for non-privileged callers (a writer who can alter schema can still
-- drop triggers -- SQLite cannot protect against that threat model).
ALTER TABLE provider_calls ADD COLUMN accounting_state TEXT NOT NULL DEFAULT 'RESERVED';
ALTER TABLE provider_calls ADD COLUMN idempotency_key TEXT;
ALTER TABLE provider_calls ADD COLUMN reconciled_at TEXT;

CREATE UNIQUE INDEX IF NOT EXISTS idx_provider_calls_idempotency_key
  ON provider_calls(idempotency_key) WHERE idempotency_key IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_provider_calls_timestamp ON provider_calls(timestamp);
CREATE INDEX IF NOT EXISTS idx_provider_calls_content_id ON provider_calls(content_id);

-- NOTE: no FK to provider_calls on purpose: the append-only ledger must
-- not be cascade-deletable (or block legitimate provider_calls cleanup)
-- via parent-row deletion. Referential integrity is enforced by the
-- writer (events are only inserted inside the reservation transaction).
CREATE TABLE IF NOT EXISTS cost_accounting_events (
  id TEXT PRIMARY KEY,
  provider_call_id TEXT NOT NULL,
  idempotency_key TEXT,
  event_type TEXT NOT NULL,
  amount REAL,
  previous_effective_amount REAL,
  new_effective_amount REAL,
  reason TEXT,
  created_at TEXT NOT NULL,
  prev_hash TEXT,
  event_hash TEXT
);
CREATE INDEX IF NOT EXISTS idx_cost_accounting_events_call ON cost_accounting_events(provider_call_id);

CREATE TRIGGER IF NOT EXISTS trg_cost_accounting_events_no_update
  BEFORE UPDATE ON cost_accounting_events
  BEGIN SELECT RAISE(ABORT, 'cost_accounting_events is append-only'); END;

CREATE TRIGGER IF NOT EXISTS trg_cost_accounting_events_no_delete
  BEFORE DELETE ON cost_accounting_events
  BEGIN SELECT RAISE(ABORT, 'cost_accounting_events is append-only'); END;
