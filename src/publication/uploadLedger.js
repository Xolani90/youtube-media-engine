// Durable upload-attempt ledger and reconciliation support.
//
// Adapted from gsanders300/Youtube-Bulk-Uploader (MIT, Copyright (c) 2026 Geoff Sanders),
// pinned commit ef4757d95ed95de5d94ec763da0d4030f776206e:
//   src/youtube_bulk_uploader/state.py   -- SQLite ledger, success immutability,
//                                           resumable session + metadata signature
//   src/youtube_bulk_uploader/uploader.py -- session expiry / file-change discipline
//   tests/test_reliability.py            -- restart and session-signature tests
//
// This is a port of the ALGORITHM, not of the Python code. AME-specific changes:
//   - identity is the artifact SHA-256 (plus provider), never path/size/mtime alone;
//   - the ledger lives in AME's existing SQLite storage rather than a second DB;
//   - no OAuth, HTTP, uploader CLI, privacy default, retry loop or scheduler is ported;
//   - the ledger is EVIDENCE ONLY. A ledger hit never authorizes, publishes,
//     transitions content state, bypasses Gate 2/rights checks or retries an
//     AMBIGUOUS publication. Those rules stay in src/publication/pipeline.js.
import crypto from 'node:crypto';
import { canonicalStringify } from '../production/manifest.js';

export const UPLOAD_LEDGER_STATUS = Object.freeze({
  STARTED: 'STARTED',
  SUCCESS: 'SUCCESS',
  EXPLICIT_FAILURE: 'EXPLICIT_FAILURE',
  QUOTA_STOP: 'QUOTA_STOP',
  AMBIGUOUS: 'AMBIGUOUS'
});

const TABLE = 'publication_upload_ledger';
const SHA256_RE = /^[a-f0-9]{64}$/;
const TERMINAL_STATUSES = [
  UPLOAD_LEDGER_STATUS.SUCCESS,
  UPLOAD_LEDGER_STATUS.EXPLICIT_FAILURE,
  UPLOAD_LEDGER_STATUS.QUOTA_STOP
];
const RESUMABLE_STATUSES = [UPLOAD_LEDGER_STATUS.STARTED, UPLOAD_LEDGER_STATUS.AMBIGUOUS];

const isTerminalLedgerStatus = (status) => TERMINAL_STATUSES.includes(status);

/** Canonical hash of the request fields fixed when a resumable provider session is created. */
export function requestSignature(request = {}) {
  return crypto.createHash('sha256').update(canonicalStringify({
    title: request.title ?? null,
    description: request.description ?? null,
    tags: request.tags ?? null,
    requestedPublishAt: request.requestedPublishAt ?? null,
    requestedVisibility: request.requestedVisibility ?? null,
    uploadSettings: request.uploadSettings ?? null
  })).digest('hex');
}

function requireIdentity({ contentSha256, provider }) {
  if (typeof contentSha256 !== 'string' || !SHA256_RE.test(contentSha256)) {
    throw new TypeError('contentSha256 must be a 64-character lowercase hex SHA-256');
  }
  if (typeof provider !== 'string' || !provider.trim()) {
    throw new TypeError('provider must be a non-empty string');
  }
  return { contentSha256, provider: provider.trim() };
}

/**
 * Provider-neutral upload ledger. `storage` is AME's StorageDriver (or any
 * object exposing run/get/all). All methods are synchronous and deterministic
 * given an injected `now`.
 */
export class UploadReconciliationLedger {
  constructor(storage, { now = () => new Date().toISOString() } = {}) {
    if (!storage || typeof storage.run !== 'function' || typeof storage.get !== 'function') {
      throw new TypeError('UploadReconciliationLedger requires a storage driver');
    }
    this.storage = storage;
    this.now = now;
    // Donor convention: idempotent CREATE TABLE IF NOT EXISTS. No framework,
    // no second connection, and nothing here changes existing AME tables.
    this.storage.run(`
      CREATE TABLE IF NOT EXISTS ${TABLE} (
        content_sha256   TEXT NOT NULL,
        provider         TEXT NOT NULL,
        request_signature TEXT NOT NULL,
        status           TEXT NOT NULL CHECK (status IN
          ('STARTED','SUCCESS','EXPLICIT_FAILURE','QUOTA_STOP','AMBIGUOUS')),
        publication_id   TEXT,
        run_id           TEXT,
        provider_item_id TEXT NOT NULL DEFAULT '',
        provider_url     TEXT NOT NULL DEFAULT '',
        error            TEXT NOT NULL DEFAULT '',
        session_uri      TEXT NOT NULL DEFAULT '',
        session_signature TEXT NOT NULL DEFAULT '',
        attempt_count    INTEGER NOT NULL DEFAULT 0,
        created_at       TEXT NOT NULL,
        updated_at       TEXT NOT NULL,
        PRIMARY KEY (content_sha256, provider)
      )`);
    this.storage.run(`CREATE INDEX IF NOT EXISTS idx_${TABLE}_publication ON ${TABLE}(publication_id)`);
  }

  get(identity) {
    const { contentSha256, provider } = requireIdentity(identity);
    return this.storage.get(
      `SELECT * FROM ${TABLE} WHERE content_sha256 = ? AND provider = ?`,
      [contentSha256, provider]
    ) ?? null;
  }

  /**
   * A confirmed exact-version success. When a signature is supplied, a request
   * that differs from the one that was confirmed is NOT a ledger hit.
   */
  findConfirmed({ contentSha256, provider, signature = null }) {
    const row = this.get({ contentSha256, provider });
    if (!row || row.status !== UPLOAD_LEDGER_STATUS.SUCCESS) return null;
    if (signature !== null && row.request_signature !== signature) return null;
    if (!row.provider_item_id) return null; // never infer confirmation from a status string
    return row;
  }

  /** Claims an attempt BEFORE the external side effect. Confirmed success is immutable. */
  recordStarted({ contentSha256, provider, signature, publicationId = null, runId = null }) {
    const id = requireIdentity({ contentSha256, provider });
    if (typeof signature !== 'string' || !SHA256_RE.test(signature)) throw new TypeError('signature must be a SHA-256 hex string');
    const at = this.now();
    this.storage.run(`
      INSERT INTO ${TABLE}
        (content_sha256, provider, request_signature, status, publication_id, run_id,
         attempt_count, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(content_sha256, provider) DO UPDATE SET
        status = CASE WHEN ${TABLE}.status = 'SUCCESS' THEN ${TABLE}.status ELSE excluded.status END,
        publication_id = CASE WHEN ${TABLE}.status = 'SUCCESS' THEN ${TABLE}.publication_id ELSE excluded.publication_id END,
        run_id = CASE WHEN ${TABLE}.status = 'SUCCESS' THEN ${TABLE}.run_id ELSE excluded.run_id END,
        request_signature = CASE WHEN ${TABLE}.status = 'SUCCESS' THEN ${TABLE}.request_signature ELSE excluded.request_signature END,
        session_uri = CASE WHEN ${TABLE}.status != 'SUCCESS' AND ${TABLE}.request_signature != excluded.request_signature THEN '' ELSE ${TABLE}.session_uri END,
        session_signature = CASE WHEN ${TABLE}.status != 'SUCCESS' AND ${TABLE}.request_signature != excluded.request_signature THEN '' ELSE ${TABLE}.session_signature END,
        error = CASE WHEN ${TABLE}.status = 'SUCCESS' THEN ${TABLE}.error ELSE '' END,
        attempt_count = CASE WHEN ${TABLE}.status = 'SUCCESS' THEN ${TABLE}.attempt_count ELSE ${TABLE}.attempt_count + 1 END,
        updated_at = excluded.updated_at`,
      [id.contentSha256, id.provider, signature, UPLOAD_LEDGER_STATUS.STARTED, publicationId, runId, at, at]
    );
    return this.get(id);
  }

  /**
   * Persists a provider-owned resumable URI. Donor rule: a session created for
   * one request must never be replayed against a different request.
   */
  recordSession({ contentSha256, provider, signature, sessionUri, sessionSignature }) {
    const id = requireIdentity({ contentSha256, provider });
    if (typeof sessionUri !== 'string' || !sessionUri.trim()) throw new TypeError('sessionUri must be a non-empty string');
    const row = this.get(id);
    if (!row) return { stored: false, reason: 'NO_CLAIMED_ATTEMPT' };
    if (row.status === UPLOAD_LEDGER_STATUS.SUCCESS) return { stored: false, reason: 'ALREADY_CONFIRMED' };
    if (!RESUMABLE_STATUSES.includes(row.status)) return { stored: false, reason: 'NON_RESUMABLE_STATUS' };
    if (row.request_signature !== signature) return { stored: false, reason: 'REQUEST_SIGNATURE_MISMATCH' };
    this.storage.run(
      `UPDATE ${TABLE} SET session_uri = ?, session_signature = ?, updated_at = ?
        WHERE content_sha256 = ? AND provider = ? AND status IN ('STARTED','AMBIGUOUS') AND request_signature = ?`,
      [sessionUri, sessionSignature ?? '', this.now(), id.contentSha256, id.provider, signature]
    );
    return { stored: true, row: this.get(id) };
  }

  /** Returns a session only when it still belongs to this exact request and file. */
  getResumableSession({ contentSha256, provider, signature }) {
    const row = this.get({ contentSha256, provider });
    if (!row || isTerminalLedgerStatus(row.status)) return null;
    if (row.request_signature !== signature || !row.session_uri) return null;
    return { sessionUri: row.session_uri, sessionSignature: row.session_signature };
  }

  /**
   * Records the normalized provider result. A dangling "success" without a
   * provider item id is refused, and a later failure can never downgrade a
   * previously confirmed success (donor success-immutability rule).
   */
  recordResult({ contentSha256, provider, status, providerItemId = null, providerUrl = null, error = null }) {
    const id = requireIdentity({ contentSha256, provider });
    if (!Object.values(UPLOAD_LEDGER_STATUS).includes(status)) throw new TypeError(`unsupported ledger status ${status}`);
    const itemId = providerItemId == null ? '' : String(providerItemId).trim();
    if (status === UPLOAD_LEDGER_STATUS.SUCCESS && !itemId) {
      throw new TypeError('a SUCCESS ledger result requires a provider-confirmed item id');
    }
    if (!this.get(id)) throw new Error('NO_CLAIMED_ATTEMPT: recordStarted must be called before recordResult');
    const at = this.now();
    this.storage.run(`
      INSERT INTO ${TABLE}
        (content_sha256, provider, request_signature, status, provider_item_id, provider_url,
         error, attempt_count, created_at, updated_at)
      VALUES (?, ?, '', ?, ?, ?, ?, 1, ?, ?)
      ON CONFLICT(content_sha256, provider) DO UPDATE SET
        status = CASE WHEN ${TABLE}.status = 'SUCCESS' THEN ${TABLE}.status ELSE excluded.status END,
        provider_item_id = CASE WHEN ${TABLE}.status = 'SUCCESS' THEN ${TABLE}.provider_item_id ELSE excluded.provider_item_id END,
        provider_url = CASE WHEN ${TABLE}.status = 'SUCCESS' THEN ${TABLE}.provider_url ELSE excluded.provider_url END,
        error = CASE WHEN ${TABLE}.status = 'SUCCESS' THEN ${TABLE}.error ELSE excluded.error END,
        session_uri = CASE WHEN excluded.status IN ('SUCCESS','EXPLICIT_FAILURE','QUOTA_STOP') OR ${TABLE}.status = 'SUCCESS' THEN '' ELSE ${TABLE}.session_uri END,
        session_signature = CASE WHEN excluded.status IN ('SUCCESS','EXPLICIT_FAILURE','QUOTA_STOP') OR ${TABLE}.status = 'SUCCESS' THEN '' ELSE ${TABLE}.session_signature END,
        updated_at = excluded.updated_at`,
      [id.contentSha256, id.provider, status, itemId, providerUrl ?? '', error ?? '', at, at]
    );
    return this.get(id);
  }

  /** Read-only view of all tracked attempts; no provider call and no state change. */
  report({ publicationId = null } = {}) {
    if (publicationId === null) {
      return this.storage.all(`SELECT * FROM ${TABLE} ORDER BY provider, content_sha256`);
    }
    return this.storage.all(`SELECT * FROM ${TABLE} WHERE publication_id = ? ORDER BY provider, content_sha256`, [publicationId]);
  }
}

export default UploadReconciliationLedger;
