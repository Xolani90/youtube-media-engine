-- 0037_publication_attempt_ownership.sql
-- AUD-008 Stage 1 (WS1): durable publication-attempt ownership foundation.
--
-- This is a purely additive forward migration on top of 0036. Existing rows
-- are NOT backfilled: attempt_token, owner_token, execution_token and
-- ownership_state remain NULL, and state_version defaults to 0. Those legacy
-- rows are treated as unowned/protected by src/publication/pipeline.js; they
-- are never re-entered as fresh upload attempts and no ownership is fabricated.
--
-- Ownership metadata is deliberately kept separate from provider_state_json.
-- provider_state_json remains provider-facing transient session state and is
-- never the ownership authority.
--
-- Compatibility:
--   * ALTER TABLE ADD COLUMN only; no table rebuild, no FK toggle, no DROP.
--   * New columns are nullable or have a non-NULL default, so all existing
--     INSERT statements and readers remain valid.
--   * CHECK allows ownership_state values NULL (legacy), ACTIVE,
--     NORMAL_COMPLETION_PENDING, RELEASED and STALE_UNRESOLVED. Stage 1 uses
--     only ACTIVE and RELEASED; the other accepted model values are reserved
--     for later stages and are not written by WS1.
--   * Rollback is additive: leaving these columns and their values in place is
--     safe for older code because they are not read by pre-0037 code.

ALTER TABLE publications ADD COLUMN attempt_token TEXT;
ALTER TABLE publications ADD COLUMN owner_token TEXT;
ALTER TABLE publications ADD COLUMN execution_token TEXT;
ALTER TABLE publications ADD COLUMN ownership_state TEXT CHECK (
  ownership_state IS NULL
  OR ownership_state IN ('ACTIVE', 'NORMAL_COMPLETION_PENDING', 'RELEASED', 'STALE_UNRESOLVED')
);
ALTER TABLE publications ADD COLUMN state_version INTEGER NOT NULL DEFAULT 0 CHECK (state_version >= 0);
