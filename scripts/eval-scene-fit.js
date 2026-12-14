// EXPLORATORY evaluation of the scene-fit contrast rule (src/asset-provisioning/sceneFit.js). OFFLINE. NEEDS the local
// SigLIP model folder. Read-only on the frozen evaluation folder; writes ONLY to its own output folder.
//
// What it measures. For every labelled candidate image in the frozen scene-relevance-v2 set, it scores the image against
// ALL scene descriptions in one batch (one worker process per chunk of images, models loaded once per chunk) and applies
// the contrast rule: accept only if the image's own description scores strictly highest. It then compares that decision
// with the frozen blind human judgments: how many irrelevant images would be accepted (false acceptance), how many
// relevant images refused (false rejection), and how often the best accepted candidate for a scene is relevant.
// The rule has NO tuned constant, so nothing is fitted; the calibration/held-out split is still reported separately so
// the held-out numbers are the ones to read.
//
// STATUS: exploratory and NOT preregistered. The frozen preregistered analysis (eval-scene-relevance-v2-run/report)
// is untouched and remains the only confirmatory result. This run reuses the same frozen images and judgments after
// they were collected, so treat it as evidence for deciding whether the rule deserves a preregistered test, not as proof.
//
// The model identity is verified against the repository pins before and after inference, like the v2 run script.
// Timing (wall clock per batch call and per image, plus the CPU model) is recorded so the N4020 cost is measured, not guessed.
//
// usage: SCENE_RELEVANCE_MODEL_DIR=C:\models\siglip-base-patch16-224 node scripts/eval-scene-fit.js [--out <dir>]
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { rankSceneBatch } from '../src/media/sceneRelevanceBatch.js';
import { MAX_IMAGES } from '../src/media/sceneRelevance.js';
import { DEFAULT_EVAL_DIR, readJsonStrict, buildItems, loadFrozen, uniqueCandidates, PINNED_MODEL, verifyModelIdentity, stableStringify } from './eval-scene-relevance-v2-lib.js';
import { buildFitCases, summarizeCases, summarizePicks, MIN_DESCRIPTIONS } from '../src/asset-provisioning/sceneFit.js';

const EVAL_DIR = path.resolve(process.env.EVAL_DIR || DEFAULT_EVAL_DIR);
const argv = process.argv.slice(2);
const outArg = argv.indexOf('--out') >= 0 ? argv[argv.indexOf('--out') + 1] : null;
const OUT_DIR = path.resolve(outArg || path.join('eval', 'scene-fit-exploratory'));
const die = (m) => { console.error(`SCENE-FIT RUN REFUSED: ${m}`); process.exit(1); };

const modelDir = process.env.SCENE_RELEVANCE_MODEL_DIR;
if (!modelDir) die('SCENE_RELEVANCE_MODEL_DIR is not set (local SigLIP model folder).');
const rel = path.relative(EVAL_DIR, OUT_DIR);
if (rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))) die('the output folder must be outside the frozen evaluation folder');
const resultsPath = path.join(OUT_DIR, 'scene-fit-results.json');
if (fs.existsSync(resultsPath)) die(`${resultsPath} already exists; it is never overwritten`);

let items; let frozen;
try {
  items = buildItems(readJsonStrict(path.join(EVAL_DIR, 'scenes.json')), readJsonStrict(path.join(EVAL_DIR, 'negatives.json')), readJsonStrict(path.join(EVAL_DIR, 'candidates.json')));
  frozen = loadFrozen(EVAL_DIR, items); // re-verifies the manifest, frozen files, judgments and every image hash
} catch (e) { die(e.message); }
const judgments = frozen.judgments[frozen.manifest.primaryReviewer];
if (judgments.sawModelScoresFirst) die('primary reviewer saw model scores first; judgments are not blind.');

let identity;
try { identity = verifyModelIdentity(modelDir, PINNED_MODEL, { pinSource: 'repository' }); } catch (e) { die(`model identity not verified: ${e.message}`); }

// Unique descriptions of the items that own their candidates. Cross items reuse a positive scene's description.
const descriptions = [...new Set(items.filter((i) => i.kind !== 'cross').map((i) => i.description))];
if (descriptions.length < MIN_DESCRIPTIONS) die(`need at least ${MIN_DESCRIPTIONS} distinct descriptions`);
if (descriptions.length > 64) die('more than 64 descriptions; the batch worker accepts at most 64 texts');
for (const it of items) if (!descriptions.includes(it.description)) die(`description of ${it.itemId} is not among the evaluated descriptions`);

const cands = [...uniqueCandidates(items).values()];
const abs = (c) => path.resolve(EVAL_DIR, ...c.localPath.split('/'));
for (const c of cands) if (!fs.existsSync(abs(c))) die(`image file missing: ${c.localPath}`);

const idByPath = new Map(cands.map((c) => [abs(c), c.candidateId]));
const rows = new Map(); // candidateId -> number[] (one score per description) or null
const timing = []; const imageErrors = [];
const paths = [...idByPath.keys()];
for (let i = 0; i < paths.length; i += MAX_IMAGES) {
  const chunk = paths.slice(i, i + MAX_IMAGES);
  console.log(`batch ${timing.length + 1}: ${chunk.length} images x ${descriptions.length} descriptions...`);
  const t0 = performance.now();
  const r = rankSceneBatch({ texts: descriptions, images: chunk });
  const ms = Math.round(performance.now() - t0);
  if (!r.ok) die(`the batch worker failed (${r.reason}); no results were written`);
  chunk.forEach((p, k) => {
    const col = r.scores.map((row) => row[k]);
    rows.set(idByPath.get(p), col.every((v) => v !== null) ? col : null);
  });
  for (const e of r.errors) imageErrors.push({ candidateId: idByPath.get(e.path) ?? null, error: e.error });
  timing.push({ images: chunk.length, descriptions: descriptions.length, ms, msPerImage: Math.round(ms / chunk.length) });
}
try { if (verifyModelIdentity(modelDir, PINNED_MODEL, { pinSource: 'repository' }).identitySha256 !== identity.identitySha256) throw new Error('model identity changed'); }
catch (e) { die(`${e.message} (model files changed during the run; nothing was written)`); }

const { cases, contaminated, unscored } = buildFitCases({ items, judgments, descriptions, scoreFor: (id) => rows.get(id) ?? null });
const splitOf = (s) => cases.filter((c) => c.split === s);
const groupOf = (c) => (c.kind === 'positive' ? 'positive' : c.kind === 'cross' ? 'cross' : 'nearmiss');
const byGroup = (list) => Object.fromEntries(['positive', 'cross', 'nearmiss'].map((g) => [g, summarizeCases(list.filter((c) => groupOf(c) === g))]));
const result = {
  schema: 'scene-fit-exploratory-results', status: 'EXPLORATORY: not preregistered; reuses frozen images and judgments after collection',
  finishedAt: new Date().toISOString(), node: process.version, platform: process.platform, cpu: os.cpus()[0]?.model ?? null, cpuCount: os.cpus().length,
  manifestSha256: frozen.manifestSha256, modelIdentitySha256: identity.identitySha256, descriptionCount: descriptions.length, imageCount: cands.length,
  contaminatedItemsSkipped: contaminated, unscoredPairsSkipped: unscored, imageErrors,
  heldout: { overall: summarizeCases(splitOf('heldout')), picks: summarizePicks(splitOf('heldout')), byGroup: byGroup(splitOf('heldout')) },
  calibrationDescriptive: { overall: summarizeCases(splitOf('calibration')), picks: summarizePicks(splitOf('calibration')) },
  timing, cases
};
fs.mkdirSync(OUT_DIR, { recursive: true });
fs.writeFileSync(resultsPath, stableStringify(result), { flag: 'wx' });
const h = result.heldout;
console.log(`\nWrote ${resultsPath}`);
console.log(`HELD-OUT  false acceptance ${h.overall.falseAcceptance.count}/${h.overall.falseAcceptance.of}   false rejection ${h.overall.falseRejection.count}/${h.overall.falseRejection.of}   scenes filled ${h.picks.filled.count}/${h.picks.eligibleItems}   best accepted candidate relevant ${h.picks.correctPick.count}/${h.picks.filled.count}`);
console.log(`timing: ${timing.map((t) => `${t.images} images ${t.ms} ms (${t.msPerImage} ms/image)`).join('; ')}  cpu: ${result.cpu}`);
