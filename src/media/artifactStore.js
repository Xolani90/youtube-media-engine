import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

/**
 * Smallest local filesystem layout for Media Production artifacts,
 * mirroring src/production/artifactStore.js exactly: one directory per
 * content_version, deterministic filenames within it. Not a generic
 * storage framework.
 *
 * Canonical layout: `<baseDir>/<contentVersionId>/narration.wav` and
 * `<baseDir>/<contentVersionId>/video.mp4`.
 */
export function mediaDir(baseDir, contentVersionId) {
  const dir = path.join(baseDir, contentVersionId);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

/**
 * Atomically moves a validated artifact from its temporary render path
 * to its final deterministic path (Owner brief §11: "use a temporary
 * output path during rendering... only move/rename it to its final
 * deterministic path after validation succeeds"). rename() on the same
 * filesystem is atomic — a reader never observes a partially-written
 * final file.
 */
export function finalizeArtifact(tmpPath, finalPath) {
  fs.renameSync(tmpPath, finalPath);
  return finalPath;
}

const HASH_CHUNK_SIZE = 1024 * 1024;

/**
 * sha256 hex digest of a file's actual bytes (the rendered .mp4), as opposed
 * to src/production/manifest.js's sha256() which hashes JSON text.
 *
 * Streams the file in bounded chunks. A publication artifact can be hundreds
 * of megabytes; `fs.readFileSync()` would materialize the whole file in RAM
 * (untenable on the 3.83 GiB target host and unnecessary for a digest that is
 * computed sequentially anyway). Behaviour is otherwise identical: the digest
 * covers exactly the bytes on disk at read time, and I/O errors propagate to
 * the caller unchanged.
 */
export function sha256File(filePath) {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buffer = Buffer.allocUnsafe(HASH_CHUNK_SIZE);
    let position = 0;
    for (;;) {
      const read = fs.readSync(fd, buffer, 0, HASH_CHUNK_SIZE, position);
      if (read === 0) break;
      hash.update(buffer.subarray(0, read));
      position += read;
    }
  } finally {
    try { fs.closeSync(fd); } catch { /* best effort */ }
  }
  return hash.digest('hex');
}