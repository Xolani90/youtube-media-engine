// Saliency crop worker. Runs as a CHILD PROCESS by src/media/saliencyCrop.js.
// Never imported by the engine. A missing/crashing native binary cannot take
// the engine down (same isolation pattern as thumbnailCanvasWorker.js).
//
// Contract (one JSON object on stdin, one JSON line on stdout):
//   stdin : {"version":1,"images":[{"path":string,"targetWidth":number,"targetHeight":number}, ...]}
//   stdout: {"ok":true,"results":[{"path":..., "ok":true, "focusX":n, "focusY":n,
//                                  "sourceWidth":n, "sourceHeight":n} | {"path":..., "ok":false, "reason":CODE}]}
//        or {"ok":false,"reason":CODE,"detail":text}  (exit code 1)
//
// Reason codes: INPUT_REJECTED, CANVAS_UNAVAILABLE, SMARTCROP_UNAVAILABLE,
// IMAGE_UNDECODABLE, INVALID_DIMENSIONS.
import fs from 'node:fs';
import path from 'node:path';

const CONTRACT_VERSION = 1;
const MAX_IMAGES = 128;
const MAX_TARGET_DIM = 7680;
const MIN_SOURCE_DIM = 16;

function finish(result, code = 0) {
  process.stdout.write(`${JSON.stringify(result)}\n`, () => process.exit(code));
}
function fail(reason, detail) {
  finish({ ok: false, reason, detail: String(detail ?? '').replace(/\s+/g, ' ').slice(0, 300) }, 1);
}
function parseInput() {
  let raw;
  try { raw = JSON.parse(fs.readFileSync(0, 'utf8')); } catch (err) { return { error: `stdin is not valid JSON (${err.message})` }; }
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return { error: 'input must be a JSON object' };
  if (raw.version !== CONTRACT_VERSION) return { error: `unsupported contract version ${raw.version}` };
  if (!Array.isArray(raw.images) || raw.images.length === 0 || raw.images.length > MAX_IMAGES) return { error: 'images must be a non-empty array (<=128)' };
  const images = [];
  for (const it of raw.images) {
    if (it === null || typeof it !== 'object' || Array.isArray(it)) return { error: 'each image must be an object' };
    if (typeof it.path !== 'string' || it.path === '') return { error: 'image.path must be a non-empty string' };
    const tw = it.targetWidth, th = it.targetHeight;
    if (!Number.isInteger(tw) || !Number.isInteger(th) || tw <= 0 || th <= 0 || tw > MAX_TARGET_DIM || th > MAX_TARGET_DIM) return { error: 'image target dimensions invalid' };
    images.push({ path: it.path, targetWidth: tw, targetHeight: th });
  }
  return { input: { images } };
}

async function main() {
  const { input, error } = parseInput();
  if (error) return fail('INPUT_REJECTED', error);

  let canvasMod;
  try { canvasMod = await import('@napi-rs/canvas'); } catch (err) { return fail('CANVAS_UNAVAILABLE', err?.message ?? err); }

  let smartcrop;
  try {
    const { createRequire } = await import('node:module');
    const require = createRequire(import.meta.url);
    smartcrop = require('./vendor/smartcrop.cjs');
  } catch (err) { return fail('SMARTCROP_UNAVAILABLE', err?.message ?? err); }
  const sc = smartcrop;

  const { createCanvas, loadImage } = canvasMod;
  const canvasFactory = (w, h) => createCanvas(w, h);

  const results = [];
  for (const img of input.images) {
    let entry;
    try {
      if (!fs.existsSync(img.path) || fs.statSync(img.path).size <= 0) {
        entry = { path: img.path, ok: false, reason: 'IMAGE_UNDECODABLE' };
      } else {
        const loaded = await loadImage(img.path);
        const w = loaded.naturalWidth || loaded.width;
        const h = loaded.naturalHeight || loaded.height;
        if (!Number.isInteger(w) || !Number.isInteger(h) || w < MIN_SOURCE_DIM || h < MIN_SOURCE_DIM) {
          entry = { path: img.path, ok: false, reason: 'INVALID_DIMENSIONS' };
        } else {
          const r = await sc.crop(loaded, { width: img.targetWidth, height: img.targetHeight, canvasFactory });
          const tc = r && r.topCrop;
          if (!tc || !Number.isFinite(tc.x) || !Number.isFinite(tc.y) || !Number.isFinite(tc.width) || !Number.isFinite(tc.height)) {
            entry = { path: img.path, ok: false, reason: 'IMAGE_UNDECODABLE' };
          } else {
            const fx = tc.x + tc.width / 2;
            const fy = tc.y + tc.height / 2;
            entry = { path: img.path, ok: true, focusX: fx, focusY: fy, sourceWidth: w, sourceHeight: h };
          }
        }
      }
    } catch (err) {
      entry = { path: img.path, ok: false, reason: 'IMAGE_UNDECODABLE', detail: String(err?.message ?? err).slice(0, 300) };
    }
    results.push(entry);
    // release references
  }

  return finish({ ok: true, results });
}

await main();
