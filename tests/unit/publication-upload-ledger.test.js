// Provider-free tests of the upload-ledger algorithm adapted from
// gsanders300/Youtube-Bulk-Uploader (MIT). No network, credentials, provider
// SDK, live publication or retry loop is involved.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import {
  UploadReconciliationLedger,
  UPLOAD_LEDGER_STATUS,
  requestSignature
} from '../../src/publication/uploadLedger.js';

const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
const shaA = sha('artifact-A');
const shaB = sha('artifact-B');
const requestA = { title: 'A', description: 'd', tags: ['x'], requestedVisibility: 'private' };
const sigA = requestSignature(requestA);
const sigB = requestSignature({ ...requestA, title: 'B' });

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'upload-ledger-'));
  const storage = new SqliteStorageDriver({ dbPath: path.join(dir, 'ledger.db') });
  t.after(() => {
    try { storage.close(); } catch { /* already closed */ }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { storage, ledger: new UploadReconciliationLedger(storage, { now: () => '2026-11-28T00:00:00.000Z' }) };
}

test('request signature is canonical: key order irrelevant, content change visible', () => {
  assert.equal(
    requestSignature({ title: 'T', description: 'D', tags: ['a', 'b'] }),
    requestSignature({ tags: ['a', 'b'], description: 'D', title: 'T' })
  );
  assert.notEqual(requestSignature({ title: 'T' }), requestSignature({ title: 'U' }));
});

test('confirmed success survives a restart and cannot be downgraded by a later failure', (t) => {
  const { storage, ledger } = setup(t);
  ledger.recordStarted({ contentSha256: shaA, provider: 'youtube', signature: sigA, publicationId: 'pub-1', runId: 'run-1' });
  ledger.recordResult({ contentSha256: shaA, provider: 'youtube', status: UPLOAD_LEDGER_STATUS.SUCCESS, providerItemId: 'VIDEO-1', providerUrl: 'https://youtu.be/VIDEO-1' });

  const afterRestart = new UploadReconciliationLedger(storage, { now: () => '2026-11-28T01:00:00.000Z' });
  assert.equal(afterRestart.findConfirmed({ contentSha256: shaA, provider: 'youtube', signature: sigA })?.provider_item_id, 'VIDEO-1');

  afterRestart.recordStarted({ contentSha256: shaA, provider: 'youtube', signature: sigB, publicationId: 'pub-2' });
  const after = afterRestart.recordResult({
    contentSha256: shaA, provider: 'youtube', status: UPLOAD_LEDGER_STATUS.EXPLICIT_FAILURE,
    error: 'quota', providerItemId: '' // a fabricated id is ignored; success is immutable
  });
  assert.equal(after.status, UPLOAD_LEDGER_STATUS.SUCCESS);
  assert.equal(after.provider_item_id, 'VIDEO-1');
  assert.equal(after.publication_id, 'pub-1');
  assert.equal(after.attempt_count, 1);
});

test('a different artifact hash is never treated as already uploaded', (t) => {
  const { ledger } = setup(t);
  ledger.recordStarted({ contentSha256: shaA, provider: 'youtube', signature: sigA });
  ledger.recordResult({ contentSha256: shaA, provider: 'youtube', status: UPLOAD_LEDGER_STATUS.SUCCESS, providerItemId: 'VIDEO-1' });
  assert.equal(ledger.findConfirmed({ contentSha256: shaA, provider: 'youtube' })?.provider_item_id, 'VIDEO-1');
  assert.equal(ledger.findConfirmed({ contentSha256: shaB, provider: 'youtube' }), null);
  // A different request for the same bytes is not a ledger hit either.
  assert.equal(ledger.findConfirmed({ contentSha256: shaA, provider: 'youtube', signature: sigB }), null);
});

test('resumable session survives restart, is rejected for a changed request, and clears on success', (t) => {
  const { storage, ledger } = setup(t);
  ledger.recordStarted({ contentSha256: shaA, provider: 'youtube', signature: sigA, publicationId: 'pub-1' });
  assert.equal(ledger.recordSession({ contentSha256: shaA, provider: 'youtube', signature: sigA, sessionUri: 'https://upload.test/session', sessionSignature: 'sig-1' }).stored, true);

  const afterRestart = new UploadReconciliationLedger(storage, { now: () => '2026-11-28T02:00:00.000Z' });
  assert.deepEqual(afterRestart.getResumableSession({ contentSha256: shaA, provider: 'youtube', signature: sigA }), {
    sessionUri: 'https://upload.test/session', sessionSignature: 'sig-1'
  });
  assert.equal(afterRestart.recordSession({ contentSha256: shaA, provider: 'youtube', signature: sigB, sessionUri: 'https://upload.test/other' }).reason, 'REQUEST_SIGNATURE_MISMATCH');
  assert.equal(afterRestart.getResumableSession({ contentSha256: shaA, provider: 'youtube', signature: sigB }), null);

  afterRestart.recordResult({ contentSha256: shaA, provider: 'youtube', status: UPLOAD_LEDGER_STATUS.SUCCESS, providerItemId: 'VIDEO-1' });
  const row = afterRestart.get({ contentSha256: shaA, provider: 'youtube' });
  assert.equal(row.session_uri, '');
  assert.equal(row.session_signature, '');
  assert.equal(afterRestart.getResumableSession({ contentSha256: shaA, provider: 'youtube', signature: sigA }), null);
});

test('success without a provider-confirmed item id is refused; results require a claim', (t) => {
  const { ledger } = setup(t);
  ledger.recordStarted({ contentSha256: shaA, provider: 'youtube', signature: sigA });
  assert.throws(
    () => ledger.recordResult({ contentSha256: shaA, provider: 'youtube', status: UPLOAD_LEDGER_STATUS.SUCCESS }),
    /provider-confirmed item id/
  );
  assert.throws(
    () => ledger.recordResult({ contentSha256: shaB, provider: 'youtube', status: UPLOAD_LEDGER_STATUS.AMBIGUOUS }),
    /NO_CLAIMED_ATTEMPT/
  );
  assert.throws(() => ledger.get({ contentSha256: 'nope', provider: 'youtube' }), /64-character/);
});

test('quota stop is a distinct terminal ledger state and report is read-only', (t) => {
  const { ledger } = setup(t);
  ledger.recordStarted({ contentSha256: shaA, provider: 'youtube', signature: sigA, publicationId: 'pub-q' });
  const row = ledger.recordResult({
    contentSha256: shaA, provider: 'youtube', status: UPLOAD_LEDGER_STATUS.QUOTA_STOP,
    error: 'dailyLimitExceeded'
  });
  assert.equal(row.status, UPLOAD_LEDGER_STATUS.QUOTA_STOP);
  assert.equal(ledger.findConfirmed({ contentSha256: shaA, provider: 'youtube' }), null);
  assert.equal(ledger.report({ publicationId: 'pub-q' }).length, 1);
  assert.equal(ledger.report({ publicationId: 'other' }).length, 0);
  assert.equal(ledger.get({ contentSha256: shaA, provider: 'youtube' }).status, UPLOAD_LEDGER_STATUS.QUOTA_STOP);
});

test('a changed request clears the old session; a same-signature restart stays resumable', (t) => {
  const { storage, ledger } = setup(t);
  ledger.recordStarted({ contentSha256: shaA, provider: 'youtube', signature: sigA, publicationId: 'pub-1' });
  assert.equal(ledger.recordSession({
    contentSha256: shaA, provider: 'youtube', signature: sigA,
    sessionUri: 'https://upload.test/session-A', sessionSignature: 'signature-A'
  }).stored, true);

  const afterRestart = new UploadReconciliationLedger(storage, { now: () => '2026-11-29T00:00:00.000Z' });
  assert.deepEqual(afterRestart.getResumableSession({ contentSha256: shaA, provider: 'youtube', signature: sigA }), {
    sessionUri: 'https://upload.test/session-A', sessionSignature: 'signature-A'
  });
  afterRestart.recordStarted({ contentSha256: shaA, provider: 'youtube', signature: sigA, publicationId: 'pub-1' });
  assert.deepEqual(afterRestart.getResumableSession({ contentSha256: shaA, provider: 'youtube', signature: sigA }), {
    sessionUri: 'https://upload.test/session-A', sessionSignature: 'signature-A'
  });

  afterRestart.recordStarted({ contentSha256: shaA, provider: 'youtube', signature: sigB, publicationId: 'pub-2' });
  assert.equal(afterRestart.getResumableSession({ contentSha256: shaA, provider: 'youtube', signature: sigB }), null);
  assert.equal(afterRestart.getResumableSession({ contentSha256: shaA, provider: 'youtube', signature: sigA }), null);
  const row = afterRestart.get({ contentSha256: shaA, provider: 'youtube' });
  assert.equal(row.session_uri, '');
  assert.equal(row.session_signature, '');
  assert.equal(row.request_signature, sigB);
});

test('terminal results clear sessions and refuse further session writes', (t) => {
  const { ledger } = setup(t);
  ledger.recordStarted({ contentSha256: shaA, provider: 'youtube', signature: sigA });
  assert.equal(ledger.recordSession({
    contentSha256: shaA, provider: 'youtube', signature: sigA,
    sessionUri: 'https://upload.test/session-before-terminal', sessionSignature: 'signature-before-terminal'
  }).stored, true);

  const quota = ledger.recordResult({
    contentSha256: shaA, provider: 'youtube', status: UPLOAD_LEDGER_STATUS.QUOTA_STOP,
    error: 'dailyLimitExceeded'
  });
  assert.equal(quota.session_uri, '');
  assert.equal(quota.session_signature, '');
  assert.equal(ledger.getResumableSession({ contentSha256: shaA, provider: 'youtube', signature: sigA }), null);
  assert.deepEqual(ledger.recordSession({
    contentSha256: shaA, provider: 'youtube', signature: sigA, sessionUri: 'https://upload.test/after-quota'
  }), { stored: false, reason: 'NON_RESUMABLE_STATUS' });

  ledger.recordStarted({ contentSha256: shaB, provider: 'youtube', signature: sigA });
  ledger.recordSession({
    contentSha256: shaB, provider: 'youtube', signature: sigA,
    sessionUri: 'https://upload.test/session-before-failure', sessionSignature: 'signature-before-failure'
  });
  const failed = ledger.recordResult({
    contentSha256: shaB, provider: 'youtube', status: UPLOAD_LEDGER_STATUS.EXPLICIT_FAILURE,
    error: 'provider rejected'
  });
  assert.equal(failed.session_uri, '');
  assert.equal(failed.session_signature, '');
  assert.equal(ledger.getResumableSession({ contentSha256: shaB, provider: 'youtube', signature: sigA }), null);
});
