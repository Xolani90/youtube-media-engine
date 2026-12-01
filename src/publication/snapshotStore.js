import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const SHA256_RE = /^[a-f0-9]{64}$/;
const DEFAULT_CHUNK_SIZE = 64 * 1024;
const DEFAULT_TEMP_OVERHEAD_BYTES = 1024 * 1024;

export class SnapshotStoreError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'SnapshotStoreError';
    this.code = code;
    Object.assign(this, details);
  }
}

function normalizeArtifact(artifact, options = {}) {
  const input = artifact && typeof artifact === 'object' && artifact.artifact && typeof artifact.artifact === 'object'
    ? artifact.artifact
    : artifact;
  if (!input || typeof input !== 'object') {
    throw new SnapshotStoreError('INVALID_ARTIFACT', 'approved artifact metadata is required');
  }

  const sourcePath = options.sourcePath
    ?? input.sourcePath
    ?? input.artifact_path
    ?? input.path;

  const rawDigest = options.expectedSha256
    ?? input.expectedSha256
    ?? input.artifact_checksum
    ?? input.sha256
    ?? input.checksum;

  const rawByteLength = options.expectedByteLength
    ?? input.expectedByteLength
    ?? input.byteLength
    ?? input.byte_length
    ?? input.size
    ?? null;

  if (typeof sourcePath !== 'string' || sourcePath.length === 0) {
    throw new SnapshotStoreError('INVALID_SOURCE_PATH', 'approved artifact path is required');
  }
  if (typeof rawDigest !== 'string' || !SHA256_RE.test(rawDigest)) {
    throw new SnapshotStoreError('INVALID_DIGEST', 'approved artifact SHA-256 digest is required');
  }

  let expectedByteLength = null;
  if (rawByteLength !== null && rawByteLength !== undefined) {
    if (!Number.isInteger(rawByteLength) || rawByteLength < 0) {
      throw new SnapshotStoreError('INVALID_BYTE_LENGTH', 'expected byte length must be a non-negative integer');
    }
    expectedByteLength = rawByteLength;
  }

  return {
    sourcePath,
    expectedSha256: rawDigest.toLowerCase(),
    expectedByteLength,
    artifactId: input.id ?? input.artifactId ?? null,
    contentVersionId: input.content_version_id ?? input.contentVersionId ?? null,
    target: input.target ?? null
  };
}

function closeFd(fsImpl, fd) {
  if (fd === null || fd === undefined) return;
  try { fsImpl.closeSync(fd); } catch { /* best effort */ }
}

function removeFile(fsImpl, filePath) {
  if (!filePath) return true;
  try {
    fsImpl.rmSync(filePath, { force: true });
    return true;
  } catch {
    return false;
  }
}

function verifyFile(fsImpl, filePath, expectedSha256, expectedByteLength, chunkSize) {
  const fd = fsImpl.openSync(filePath, 'r');
  try {
    const firstStat = fsImpl.fstatSync(fd);
    if (!firstStat.isFile()) {
      throw new SnapshotStoreError('NOT_A_REGULAR_FILE', 'snapshot destination is not a regular file', { path: filePath });
    }
    const hash = crypto.createHash('sha256');
    let bytesRead = 0;
    const buffer = Buffer.allocUnsafe(chunkSize);
    while (bytesRead < firstStat.size) {
      const toRead = Math.min(chunkSize, firstStat.size - bytesRead);
      const read = fsImpl.readSync(fd, buffer, 0, toRead, bytesRead);
      if (read === 0) {
        throw new SnapshotStoreError('UNEXPECTED_END_OF_FILE', 'snapshot destination changed while reading', { path: filePath });
      }
      hash.update(buffer.subarray(0, read));
      bytesRead += read;
    }
    const finalStat = fsImpl.fstatSync(fd);
    if (finalStat.size !== firstStat.size) {
      throw new SnapshotStoreError('FILE_CHANGED_DURING_VERIFICATION', 'snapshot destination changed while verifying', { path: filePath });
    }
    const digest = hash.digest('hex');
    if (digest !== expectedSha256) {
      throw new SnapshotStoreError('DIGEST_MISMATCH', 'snapshot destination digest does not match approved digest', {
        path: filePath,
        expected: expectedSha256,
        actual: digest
      });
    }
    if (expectedByteLength !== null && finalStat.size !== expectedByteLength) {
      throw new SnapshotStoreError('BYTE_LENGTH_MISMATCH', 'snapshot destination byte length does not match approved metadata', {
        path: filePath,
        expected: expectedByteLength,
        actual: finalStat.size
      });
    }
    return { sha256: digest, byteLength: finalStat.size };
  } finally {
    closeFd(fsImpl, fd);
  }
}

function availableBytes(fsImpl, directoryPath) {
  try {
    const stat = fsImpl.statfsSync(directoryPath);
    return Number(stat.bavail) * Number(stat.bsize);
  } catch {
    return null;
  }
}

export function createPublicationSnapshot(options = {}) {
  const input = options && typeof options === 'object' ? options : {};
  const fsImpl = input.fs ?? fs;
  const approved = normalizeArtifact(input, input);
  const snapshotRoot = input.snapshotRoot
    ?? path.resolve(process.cwd(), 'data', 'publication_snapshots');
  const chunkSize = Number.isInteger(input.chunkSize) && input.chunkSize > 0
    ? input.chunkSize
    : DEFAULT_CHUNK_SIZE;
  const requireSync = input.sync !== false;

  // Validate source metadata and open one controlled handle.
  let sourceLstat;
  try {
    sourceLstat = fsImpl.lstatSync(approved.sourcePath);
  } catch (error) {
    throw new SnapshotStoreError('SOURCE_MISSING', 'approved source artifact is missing', {
      sourcePath: approved.sourcePath,
      cause: error
    });
  }
  if (sourceLstat.isSymbolicLink()) {
    throw new SnapshotStoreError('SOURCE_IS_SYMLINK', 'approved source artifact must not be a symbolic link', {
      sourcePath: approved.sourcePath
    });
  }
  if (!sourceLstat.isFile()) {
    throw new SnapshotStoreError('SOURCE_NOT_REGULAR_FILE', 'approved source artifact is not a regular file', {
      sourcePath: approved.sourcePath
    });
  }

  const sourceFd = fsImpl.openSync(approved.sourcePath, 'r');
  let sourceStat;
  try {
    sourceStat = fsImpl.fstatSync(sourceFd);
  } catch (error) {
    closeFd(fsImpl, sourceFd);
    throw new SnapshotStoreError('SOURCE_STAT_FAILED', 'approved source artifact cannot be stat-ed', {
      sourcePath: approved.sourcePath,
      cause: error
    });
  }
  if (!sourceStat.isFile()) {
    closeFd(fsImpl, sourceFd);
    throw new SnapshotStoreError('SOURCE_NOT_REGULAR_FILE', 'approved source artifact is not a regular file', {
      sourcePath: approved.sourcePath
    });
  }
  if (sourceStat.size === 0) {
    closeFd(fsImpl, sourceFd);
    throw new SnapshotStoreError('ZERO_BYTE_SOURCE', 'approved source artifact must not be empty', {
      sourcePath: approved.sourcePath
    });
  }
  if (approved.expectedByteLength !== null && sourceStat.size !== approved.expectedByteLength) {
    closeFd(fsImpl, sourceFd);
    throw new SnapshotStoreError('SOURCE_BYTE_LENGTH_MISMATCH', 'approved source byte length does not match metadata', {
      sourcePath: approved.sourcePath,
      expected: approved.expectedByteLength,
      actual: sourceStat.size
    });
  }

  const sourceSizeAtOpen = sourceStat.size;
  const destinationPath = path.join(snapshotRoot, `${approved.expectedSha256}.mp4`);

  // Best-effort capacity check. Available space can change immediately, so
  // the copy loop remains the authoritative ENOSPC handler.
  try {
    fsImpl.mkdirSync(snapshotRoot, { recursive: true });
  } catch (error) {
    closeFd(fsImpl, sourceFd);
    throw new SnapshotStoreError('SNAPSHOT_ROOT_CREATE_FAILED', 'snapshot storage directory could not be created', {
      snapshotRoot,
      cause: error
    });
  }

  const free = availableBytes(fsImpl, snapshotRoot);
  if (free !== null && free < sourceSizeAtOpen + DEFAULT_TEMP_OVERHEAD_BYTES) {
    closeFd(fsImpl, sourceFd);
    throw new SnapshotStoreError('INSUFFICIENT_DISK_SPACE', 'insufficient available space for snapshot copy', {
      snapshotRoot,
      required: sourceSizeAtOpen + DEFAULT_TEMP_OVERHEAD_BYTES,
      available: free
    });
  }

  // An existing finalized destination is never overwritten. If it is valid,
  // it is reused; otherwise the operation fails closed.
  if (fsImpl.existsSync(destinationPath)) {
    let existingLstat;
    try {
      existingLstat = fsImpl.lstatSync(destinationPath);
    } catch (error) {
      closeFd(fsImpl, sourceFd);
      throw new SnapshotStoreError('DESTINATION_STAT_FAILED', 'existing snapshot destination cannot be inspected', {
        path: destinationPath,
        cause: error
      });
    }
    if (existingLstat.isSymbolicLink() || !existingLstat.isFile()) {
      closeFd(fsImpl, sourceFd);
      throw new SnapshotStoreError('INVALID_EXISTING_DESTINATION', 'existing snapshot destination is not a regular file', {
        path: destinationPath
      });
    }
    try {
      const verified = verifyFile(fsImpl, destinationPath, approved.expectedSha256, approved.expectedByteLength, chunkSize);
      closeFd(fsImpl, sourceFd);
      return {
        created: false,
        snapshotPath: destinationPath,
        sha256: verified.sha256,
        byteLength: verified.byteLength,
        sourcePath: approved.sourcePath,
        artifactId: approved.artifactId,
        contentVersionId: approved.contentVersionId,
        target: approved.target,
        fsynced: true,
        independentlyVerified: true
      };
    } catch (error) {
      closeFd(fsImpl, sourceFd);
      throw new SnapshotStoreError('EXISTING_DESTINATION_MISMATCH', 'existing snapshot destination does not match approved metadata', {
        path: destinationPath,
        cause: error
      });
    }
  }

  fsImpl.mkdirSync(snapshotRoot, { recursive: true });

  let tempPath = null;
  let tempFd = null;
  let bytesCopied = 0;
  let fsynced = false;
  const hash = crypto.createHash('sha256');
  const buffer = Buffer.allocUnsafe(chunkSize);

  try {
    for (let attempt = 0; attempt < 5; attempt += 1) {
      tempPath = path.join(
        snapshotRoot,
        `.${approved.expectedSha256}.${process.pid}.${crypto.randomBytes(8).toString('hex')}.tmp`
      );
      try {
        tempFd = fsImpl.openSync(tempPath, 'wx');
        break;
      } catch (error) {
        if (error && error.code === 'EEXIST') continue;
        throw new SnapshotStoreError('TEMP_FILE_CREATE_FAILED', 'temporary snapshot file could not be created', {
          path: tempPath,
          cause: error
        });
      }
    }
    if (tempFd === null || tempFd === undefined) {
      throw new SnapshotStoreError('TEMP_FILE_CREATE_FAILED', 'temporary snapshot file could not be created', {
        path: tempPath
      });
    }

    while (bytesCopied < sourceSizeAtOpen) {
      const toRead = Math.min(chunkSize, sourceSizeAtOpen - bytesCopied);
      let read;
      try {
        read = fsImpl.readSync(sourceFd, buffer, 0, toRead, bytesCopied);
      } catch (error) {
        throw new SnapshotStoreError('SOURCE_READ_FAILED', 'approved source could not be read', {
          sourcePath: approved.sourcePath,
          cause: error
        });
      }
      if (read === 0) {
        throw new SnapshotStoreError('SOURCE_TRUNCATED', 'approved source ended before its recorded size', {
          sourcePath: approved.sourcePath,
          expected: sourceSizeAtOpen,
          actual: bytesCopied
        });
      }

      let written = 0;
      while (written < read) {
        let writeResult;
        try {
          writeResult = fsImpl.writeSync(tempFd, buffer, written, read - written);
        } catch (error) {
          throw new SnapshotStoreError('DESTINATION_WRITE_FAILED', 'snapshot destination could not be written', {
            path: tempPath,
            cause: error
          });
        }
        if (!Number.isInteger(writeResult) || writeResult <= 0) {
          throw new SnapshotStoreError('DESTINATION_WRITE_FAILED', 'snapshot destination write returned no progress', {
            path: tempPath
          });
        }
        written += writeResult;
      }

      hash.update(buffer.subarray(0, read));
      bytesCopied += read;
    }

    const sourceStatAfter = fsImpl.fstatSync(sourceFd);
    if (sourceStatAfter.size !== sourceSizeAtOpen) {
      throw new SnapshotStoreError('SOURCE_CHANGED_DURING_COPY', 'approved source changed while copying', {
        sourcePath: approved.sourcePath,
        before: sourceSizeAtOpen,
        after: sourceStatAfter.size
      });
    }

    const digest = hash.digest('hex');
    if (digest !== approved.expectedSha256) {
      throw new SnapshotStoreError('DIGEST_MISMATCH', 'copied bytes do not match approved digest', {
        expected: approved.expectedSha256,
        actual: digest
      });
    }
    if (approved.expectedByteLength !== null && bytesCopied !== approved.expectedByteLength) {
      throw new SnapshotStoreError('BYTE_LENGTH_MISMATCH', 'copied byte length does not match approved metadata', {
        expected: approved.expectedByteLength,
        actual: bytesCopied
      });
    }

    if (requireSync) {
      try {
        fsImpl.fsyncSync(tempFd);
        fsynced = true;
      } catch (error) {
        throw new SnapshotStoreError('DESTINATION_SYNC_FAILED', 'snapshot destination could not be synchronized', {
          path: tempPath,
          cause: error
        });
      }
    }

    closeFd(fsImpl, tempFd);
    tempFd = null;

    try {
      fsImpl.renameSync(tempPath, destinationPath);
    } catch (error) {
      if (error && error.code === 'EEXIST') {
        let verifiedExisting;
        try {
          verifiedExisting = verifyFile(fsImpl, destinationPath, approved.expectedSha256, approved.expectedByteLength ?? bytesCopied, chunkSize);
        } catch (verifyError) {
          throw new SnapshotStoreError('EXISTING_DESTINATION_MISMATCH', 'existing snapshot destination does not match approved metadata', {
            path: destinationPath,
            cause: verifyError
          });
        }
        removeFile(fsImpl, tempPath);
        tempPath = null;
        closeFd(fsImpl, sourceFd);
        return {
          created: false,
          snapshotPath: destinationPath,
          sha256: verifiedExisting.sha256,
          byteLength: verifiedExisting.byteLength,
          sourcePath: approved.sourcePath,
          artifactId: approved.artifactId,
          contentVersionId: approved.contentVersionId,
          target: approved.target,
          fsynced: true,
          independentlyVerified: true
        };
      }
      throw new SnapshotStoreError('FINALIZE_FAILED', 'snapshot destination could not be finalized', {
        path: destinationPath,
        cause: error
      });
    }
    tempPath = null;

    const verified = verifyFile(fsImpl, destinationPath, approved.expectedSha256, approved.expectedByteLength ?? bytesCopied, chunkSize);

    closeFd(fsImpl, sourceFd);
    return {
      created: true,
      snapshotPath: destinationPath,
      sha256: verified.sha256,
      byteLength: verified.byteLength,
      sourcePath: approved.sourcePath,
      artifactId: approved.artifactId,
      contentVersionId: approved.contentVersionId,
      target: approved.target,
      fsynced: requireSync ? fsynced : false,
      independentlyVerified: true
    };
  } catch (error) {
    closeFd(fsImpl, tempFd);
    tempFd = null;
    if (tempPath !== null) {
      const cleaned = removeFile(fsImpl, tempPath);
      if (!cleaned) {
        const wrapped = new SnapshotStoreError('CLEANUP_FAILED', 'snapshot copy failed and temporary file could not be removed', {
          path: tempPath,
          cause: error
        });
        wrapped.orphanPath = tempPath;
        throw wrapped;
      }
    }
    closeFd(fsImpl, sourceFd);
    throw error;
  }
}

export function verifyPublicationSnapshotFile(filePath, expectedSha256, expectedByteLength = null, options = {}) {
  const fsImpl = options.fs ?? fs;
  const chunkSize = Number.isInteger(options.chunkSize) && options.chunkSize > 0
    ? options.chunkSize
    : DEFAULT_CHUNK_SIZE;
  if (typeof expectedSha256 !== 'string' || !SHA256_RE.test(expectedSha256)) {
    throw new SnapshotStoreError('INVALID_DIGEST', 'expected SHA-256 digest is required');
  }
  return verifyFile(fsImpl, filePath, expectedSha256.toLowerCase(), expectedByteLength, chunkSize);
}
