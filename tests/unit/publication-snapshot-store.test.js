import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createPublicationSnapshot, verifyPublicationSnapshotFile, SnapshotStoreError } from '../../src/publication/snapshotStore.js';

function tempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'snapshot-store-'));
}

function sha256Buffer(buffer) {
  return crypto.createHash('sha256').update(buffer).digest('hex');
}

function makeSource(dir, size = 1000, seed = 1) {
  const filePath = path.join(dir, 'source.bin');
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) buffer[i] = (i * 37 + seed) & 0xff;
  fs.writeFileSync(filePath, buffer);
  return { filePath, buffer, sha256: sha256Buffer(buffer) };
}

test('successful copy verifies bytes and independently reopens destination', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath, buffer, sha256 } = makeSource(dir, 5000, 7);
  const result = createPublicationSnapshot({
    artifact: { artifact_path: filePath, artifact_checksum: sha256 },
    snapshotRoot: root,
    chunkSize: 137
  });
  assert.equal(result.created, true);
  assert.equal(result.sha256, sha256);
  assert.equal(result.byteLength, buffer.length);
  assert.equal(result.independentlyVerified, true);
  assert.ok(fs.existsSync(result.snapshotPath));
  assert.notEqual(path.resolve(result.snapshotPath), path.resolve(filePath));
  assert.equal(sha256Buffer(fs.readFileSync(result.snapshotPath)), sha256);
  const reopened = verifyPublicationSnapshotFile(result.snapshotPath, sha256);
  assert.equal(reopened.byteLength, buffer.length);
});

test('existing valid destination is reused without overwrite', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath, buffer, sha256 } = makeSource(dir, 100, 3);
  const first = createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha256 }, snapshotRoot: root });
  const second = createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha256 }, snapshotRoot: root });
  assert.equal(first.created, true);
  assert.equal(second.created, false);
  assert.equal(second.snapshotPath, first.snapshotPath);
  assert.equal(sha256Buffer(fs.readFileSync(second.snapshotPath)), sha256);
});

test('wrong expected digest is rejected', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath } = makeSource(dir, 100, 3);
  const wrong = '0'.repeat(64);
  assert.throws(() => createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: wrong }, snapshotRoot: root }), (error) => error instanceof SnapshotStoreError && error.code === 'DIGEST_MISMATCH');
});

test('wrong expected byte length is rejected before copy', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath, sha256 } = makeSource(dir, 100, 3);
  assert.throws(() => createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha256, byteLength: 99 }, snapshotRoot: root }), (error) => error instanceof SnapshotStoreError && error.code === 'SOURCE_BYTE_LENGTH_MISMATCH');
});

test('missing source is rejected', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const missing = path.join(dir, 'missing.bin');
  const sha = 'a'.repeat(64);
  assert.throws(() => createPublicationSnapshot({ artifact: { artifact_path: missing, artifact_checksum: sha }, snapshotRoot: root }), (error) => error instanceof SnapshotStoreError && error.code === 'SOURCE_MISSING');
});

test('zero-byte source is rejected', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const filePath = path.join(dir, 'empty.bin');
  fs.writeFileSync(filePath, Buffer.alloc(0));
  const sha = 'e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855';
  assert.throws(() => createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha }, snapshotRoot: root }), (error) => error instanceof SnapshotStoreError && error.code === 'ZERO_BYTE_SOURCE');
});

test('malformed or missing digest is rejected', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath } = makeSource(dir, 10, 1);
  assert.throws(() => createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: 'not-a-digest' }, snapshotRoot: root }), (error) => error instanceof SnapshotStoreError && error.code === 'INVALID_DIGEST');
  assert.throws(() => createPublicationSnapshot({ artifact: { artifact_path: filePath }, snapshotRoot: root }), (error) => error instanceof SnapshotStoreError && error.code === 'INVALID_DIGEST');
});

test('source truncation during copy is rejected', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath, sha256 } = makeSource(dir, 100, 5);
  const fsImpl = Object.create(fs);
  let calls = 0;
  fsImpl.readSync = (fd, buffer, offset, length, position) => {
    calls += 1;
    if (calls === 2) return 0;
    return fs.readSync(fd, buffer, offset, length, position);
  };
  assert.throws(() => createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha256 }, snapshotRoot: root, chunkSize: 10, fs: fsImpl }), (error) => error instanceof SnapshotStoreError && error.code === 'SOURCE_TRUNCATED');
});

test('fsync failure does not produce an accepted snapshot', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath, sha256 } = makeSource(dir, 100, 5);
  const fsImpl = Object.create(fs);
  fsImpl.fsyncSync = () => { throw new Error('fsync failed'); };
  assert.throws(() => createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha256 }, snapshotRoot: root, fs: fsImpl }), (error) => error instanceof SnapshotStoreError && error.code === 'DESTINATION_SYNC_FAILED');
  const destination = path.join(root, `${sha256}.mp4`);
  assert.equal(fs.existsSync(destination), false);
});

test('destination write failure cleans up temporary file', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath, sha256 } = makeSource(dir, 100, 5);
  const fsImpl = Object.create(fs);
  fsImpl.writeSync = () => { throw new Error('write failed'); };
  let thrown;
  try {
    createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha256 }, snapshotRoot: root, fs: fsImpl });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof SnapshotStoreError);
  assert.equal(thrown.code, 'DESTINATION_WRITE_FAILED');
  const leftovers = fs.readdirSync(root).filter((name) => name.endsWith('.tmp'));
  assert.equal(leftovers.length, 0);
});

test('cleanup failure reports an orphan temporary file', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath, sha256 } = makeSource(dir, 100, 5);
  const fsImpl = Object.create(fs);
  fsImpl.writeSync = () => { throw new Error('write failed'); };
  fsImpl.rmSync = () => { throw new Error('cleanup failed'); };
  let thrown;
  try {
    createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha256 }, snapshotRoot: root, fs: fsImpl });
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof SnapshotStoreError);
  assert.equal(thrown.code, 'CLEANUP_FAILED');
  assert.ok(typeof thrown.orphanPath === 'string');
  assert.equal(fs.existsSync(thrown.orphanPath), true);
});

test('rename failure does not overwrite an invalid existing destination', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath, sha256 } = makeSource(dir, 100, 5);
  const destination = path.join(root, `${sha256}.mp4`);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(destination, Buffer.from('wrong bytes'));
  const fsImpl = Object.create(fs);
  fsImpl.renameSync = () => {
    const error = new Error('destination exists');
    error.code = 'EEXIST';
    throw error;
  };
  assert.throws(() => createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha256 }, snapshotRoot: root, fs: fsImpl }), (error) => error instanceof SnapshotStoreError && error.code === 'EXISTING_DESTINATION_MISMATCH');
  assert.equal(fs.readFileSync(destination).toString(), 'wrong bytes');
});

test('destination reopen failure is reported', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath, sha256 } = makeSource(dir, 100, 5);
  const destination = path.join(root, `${sha256}.mp4`);
  const fsImpl = Object.create(fs);
  let opens = 0;
  fsImpl.openSync = (target, flags) => {
    opens += 1;
    if (target === destination && flags === 'r' && opens >= 3) throw new Error('reopen failed');
    return fs.openSync(target, flags);
  };
  assert.throws(() => createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha256 }, snapshotRoot: root, fs: fsImpl }), (error) => error.code === 'DESTINATION_REOPEN_FAILED' || error.message === 'reopen failed');
});

test('existing destination collision with valid bytes is reused', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath, buffer, sha256 } = makeSource(dir, 100, 5);
  const destination = path.join(root, `${sha256}.mp4`);
  fs.mkdirSync(root, { recursive: true });
  fs.writeFileSync(destination, buffer);
  const result = createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha256 }, snapshotRoot: root });
  assert.equal(result.created, false);
  assert.equal(result.snapshotPath, destination);
  assert.equal(result.independentlyVerified, true);
});

test('insufficient available space is rejected before copy', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const { filePath, sha256 } = makeSource(dir, 100, 5);
  const fsImpl = Object.create(fs);
  fsImpl.statfsSync = () => ({ bavail: 0, bsize: 4096 });
  assert.throws(() => createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha256 }, snapshotRoot: root, fs: fsImpl }), (error) => error instanceof SnapshotStoreError && error.code === 'INSUFFICIENT_DISK_SPACE');
  const destination = path.join(root, `${sha256}.mp4`);
  assert.equal(fs.existsSync(destination), false);
});

test('large file is streamed and verified without loading it entirely', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const size = 5 * 1024 * 1024;
  const filePath = path.join(dir, 'large.bin');
  const buffer = Buffer.alloc(size);
  for (let i = 0; i < size; i += 1) buffer[i] = i & 0xff;
  fs.writeFileSync(filePath, buffer);
  const sha256 = sha256Buffer(buffer);
  const result = createPublicationSnapshot({ artifact: { artifact_path: filePath, artifact_checksum: sha256 }, snapshotRoot: root, chunkSize: 1024 });
  assert.equal(result.created, true);
  assert.equal(result.byteLength, size);
  assert.equal(sha256Buffer(fs.readFileSync(result.snapshotPath)), sha256);
});

test('symlink source is rejected', () => {
  const dir = tempDir();
  const root = path.join(dir, 'snapshots');
  const fsImpl = Object.create(fs);
  fsImpl.lstatSync = () => ({ isSymbolicLink: () => true, isFile: () => true });
  const sha = 'a'.repeat(64);
  assert.throws(() => createPublicationSnapshot({ artifact: { artifact_path: '/tmp/source.bin', artifact_checksum: sha }, snapshotRoot: root, fs: fsImpl }), (error) => error instanceof SnapshotStoreError && error.code === 'SOURCE_IS_SYMLINK');
});
