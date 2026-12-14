import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  resolveSaliencyCropEnabled,
  isEqualAspect,
  constructSourceCrop,
  validateCropGeometry,
  computeSaliencyCrop,
  SALIENCY_CROP_VERSION,
  SALIENCY_CROP_REASON,
} from '../../src/media/saliencyCrop.js';
import { buildSaliencyCropFilter, buildMotionFilter } from '../../src/media/motion.js';
import { planMotion } from '../../src/media/motion.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';

// Self-contained 640x360 PNG fixture (programme hardening): this test
// previously depended on a machine-local file at a hardcoded Temp path;
// when absent the worker correctly fell back to 'center' and the test
// failed for environmental, not behavioural, reasons.
function pngChunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  let crc = 0xffffffff;
  for (const b of body) { crc ^= b; for (let k = 0; k < 8; k++) crc = (crc & 1) ? (0xedb88320 ^ (crc >>> 1)) : (crc >>> 1); }
  const crcBuf = Buffer.alloc(4); crcBuf.writeUInt32BE((crc ^ 0xffffffff) >>> 0, 0);
  return Buffer.concat([len, body, crcBuf]);
}
function writeFixturePng(w, h) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ame-sc-test-'));
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 2;
  const raw = Buffer.alloc((w * 3 + 1) * h);
  for (let y = 0; y < h; y++) { const row = y * (w * 3 + 1) + 1; for (let x = 0; x < w * 3; x++) raw[row + x] = (x + y) % 251; }
  const png = Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', zlib.deflateSync(raw)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
  const p = path.join(dir, 'in.png');
  fs.writeFileSync(p, png);
  return p;
}
const SC_FIXTURE = writeFixturePng(640, 360);

test('feature flag defaults off and unknown disables', () => {
  assert.equal(resolveSaliencyCropEnabled({}), false);
  assert.equal(resolveSaliencyCropEnabled({ SALIENCY_CROP: 'on' }), true);
  assert.equal(resolveSaliencyCropEnabled({ SALIENCY_CROP: 'garbage' }), false);
});

test('equal aspect uses integer cross-multiplication', () => {
  assert.equal(isEqualAspect(1920, 1080, 1920, 1080), true);
  assert.equal(isEqualAspect(1920, 1080, 960, 540), true);
  assert.equal(isEqualAspect(1920, 1080, 1080, 1920), false);
  // floating-ish near miss is not equal
  assert.equal(isEqualAspect(1366, 768, 1920, 1080), false);
});

test('constructSourceCrop returns null on invalid inputs', () => {
  assert.equal(constructSourceCrop({ W: 10, H: 10, targetW: 100, targetH: 100, focusX: 5, focusY: 5 }), null);
  assert.ok(constructSourceCrop({ W: 100, H: 100, targetW: 100, targetH: 100, focusX: 50, focusY: 50 }) !== null);
});

test('worker success produces saliency crop', async () => {
  const r = computeSaliencyCrop({ imagePath: SC_FIXTURE, targetWidth: 1080, targetHeight: 1920 });
  // computeSaliencyCrop is sync but may be awaited
  const res = (r && typeof r.then === 'function') ? await r : r;
  assert.equal(res.strategy, 'saliency');
  assert.equal(res.source_width, 640);
  assert.equal(res.source_height, 360);
  assert.ok(Number.isFinite(res.focus_x));
});

test('equal aspect yields full_frame', async () => {
  // use a square-ish image? Use in.png 640x360 vs target 640x360 equal aspect
  const r = computeSaliencyCrop({ imagePath: SC_FIXTURE, targetWidth: 640, targetHeight: 360 });
  const res = (r && typeof r.then === 'function') ? await r : r;
  // 640/360 = 1.777; target 640/360 equal -> full_frame
  assert.equal(res.strategy, 'full_frame');
});

test('buildSaliencyCropFilter legacy for center', () => {
  const f = buildSaliencyCropFilter(2160, 3840, { strategy: 'center' });
  assert.equal(f, 'crop=2160:3840');
});

test('buildSaliencyCropFilter expression for saliency', () => {
  const crop = { strategy: 'saliency', focus_x: 505.5, focus_y: 180, source_width: 640, source_height: 360 };
  const f = buildSaliencyCropFilter(2160, 3840, crop);
  assert.match(f, /min\(iw-2160/);
  assert.match(f, /trunc/);
});

test('buildMotionFilter with crop produces expression', () => {
  const motion = planMotion({ assetId: 'a', segmentIndex: 0 });
  const crop = { strategy: 'saliency', focus_x: 505.5, focus_y: 180, source_width: 640, source_height: 360 };
  const f = buildMotionFilter({ motion, width: 1080, height: 1920, fps: 24, durationSeconds: 2, crop });
  assert.match(f, /crop=2160:3840:/);
});

test('invalid image path yields center fallback', async () => {
  const r = computeSaliencyCrop({ imagePath: 'C:/nope/missing.png', targetWidth: 1080, targetHeight: 1920 });
  const res = (r && typeof r.then === 'function') ? await r : r;
  assert.equal(res.strategy, 'center');
});

test('version constant', () => {
  assert.equal(SALIENCY_CROP_VERSION, 'smartcrop-2.0.5');
});
