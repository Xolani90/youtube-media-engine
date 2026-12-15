/**
 * CI full-suite runner (chunked, sequential).
 *
 * Why not a single `node --test tests/unit/*.test.js tests/integration/*.test.js`?
 * Measured locally (2026-12-08): one parallel invocation contends on FFmpeg
 * renders and produces false failures in render-heavy integration files, and
 * the whole suite's sequential wall time is ~100 minutes — over the old
 * 60-minute job timeout. This runner mirrors the proven local strategy:
 * build 6 size-balanced chunks of the non-heavy files, run chunks
 * sequentially, then run each render-heavy integration file alone in its own
 * process. Any block failure makes the whole run exit non-zero, after all
 * blocks have run (full evidence in CI logs).
 *
 * Usage: node scripts/ci-full-suite.mjs [--chunks N] [--dry-run]
 *        [--max-files-per-block N]   (smoke aid; default unlimited)
 */
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const args = process.argv.slice(2);
const opt = (name, dflt) => {
  const i = args.indexOf(name);
  return i >= 0 && args[i + 1] !== undefined ? args[i + 1] : dflt;
};
const CHUNKS = Math.max(1, Number(opt('--chunks', '6')) || 6);
const DRY_RUN = args.includes('--dry-run');
const maxPerBlockRaw = Number(opt('--max-files-per-block', '0'));
const MAX_PER_BLOCK = Number.isFinite(maxPerBlockRaw) && maxPerBlockRaw > 0 ? maxPerBlockRaw : Infinity;

// Render-heavy integration files: run one per process to avoid FFmpeg
// contention (measured false failures under parallel load).
const HEAVY = new Set([
  'discovery-topk2-media-cardinality.test.js',
  'media-asr-pipeline.test.js',
  'media-audio-mix-pipeline.test.js',
  'media-motion-pipeline.test.js',
  'media-narration-interruption.test.js',
  'media-production-pipeline-e2e.test.js',
  'media-qa-pipeline.test.js',
  'media-script-contract-pipeline.test.js',
  'production-pipeline-e2e.test.js',
  'publication-video-qc-e2e.test.js',
  'short-form-production-pipeline-e2e.test.js',
]);

const testsDir = path.join(repo, 'tests');
const all = ['unit', 'integration']
  .flatMap((sub) => fs.readdirSync(path.join(testsDir, sub))
    .filter((f) => f.endsWith('.test.js'))
    .map((f) => path.join('tests', sub, f)))
  .sort();
const heavy = all.filter((f) => HEAVY.has(path.basename(f)));
const remaining = all.filter((f) => !HEAVY.has(path.basename(f)));

// Round-robin by descending file size so each bin gets a similar mix/weight.
const sized = remaining
  .map((f) => ({ f, bytes: fs.statSync(path.join(repo, f)).size }))
  .sort((a, b) => b.bytes - a.bytes);
const bins = Array.from({ length: CHUNKS }, () => []);
sized.forEach((entry, i) => bins[i % CHUNKS].push(entry.f));

const blocks = [];
for (let c = 0; c < CHUNKS; c++) blocks.push([`chunk${c}`, bins[c].sort()]);
heavy.forEach((f, i) => blocks.push([`heavy-${String(i + 1).padStart(2, '0')}-${path.basename(f, '.test.js')}`, [f]]));

console.log(`ci-full-suite: ${all.length} files (${remaining.length} chunked + ${heavy.length} heavy), ${blocks.length} sequential blocks`);
for (const [label, files] of blocks) console.log(`  ${label}: ${files.length} file(s)`);
if (DRY_RUN) { console.log('dry-run: no tests executed'); process.exit(0); }

let failures = 0;
const startedAll = Date.now();
const logDir = process.env.AME_CI_LOG_DIR || null;
if (logDir) fs.mkdirSync(logDir, { recursive: true });
for (const [label, files] of blocks) {
  const runFiles = files.slice(0, MAX_PER_BLOCK);
  const started = Date.now();
  console.log(`${label}: ${runFiles.length} file(s) starting ${new Date().toISOString()}`);
  const result = spawnSync(process.execPath,
    ['--import', './tests/helpers/pin-narration-espeak.mjs', '--test', '--test-timeout=1800000', ...runFiles],
    { cwd: repo, encoding: 'utf8', maxBuffer: 1024 * 1024 * 512 });
  const out = `${result.stdout ?? ''}\n${result.stderr ?? ''}`;
  const m = /^# tests (\d+).*?^# pass (\d+).*?^# fail (\d+).*?^# skipped (\d+)/ms.exec(out);
  const counts = m ? `tests=${m[1]} pass=${m[2]} fail=${m[3]} skipped=${m[4]}` : 'counts=unparsed';
  const secs = Math.round((Date.now() - started) / 1000);
  console.log(`${label} exit=${result.status} durationSec=${secs} ${counts}`);
  if (result.status !== 0) {
    // Diagnosability (cycle 11, from run 49348933738): the 4 KB tail
    // below loses most failure names; surface every `not ok` line
    // (bounded) so a remote failure is attributable from the job log
    // alone, without needing per-block artifacts.
    const failLines = out.split(/\r?\n/).filter((l) => /^not ok /.test(l) || /failureType:/.test(l));
    console.log(`${label} failures: ${failLines.length} failure line(s) (first 200 shown)`);
    for (const l of failLines.slice(0, 200)) console.log(l.slice(0, 240));
    if (result.error) console.log(`${label} spawn error: ${result.error.message}`);
  }
  process.stdout.write(out.slice(-4000));
  if (logDir) {
    fs.writeFileSync(path.join(logDir, `${label}.log`), out);
    const summaryLine = `${label} exit=${result.status} durationSec=${secs} files=${runFiles.length}`;
    fs.writeFileSync(path.join(logDir, `${label}.log.done`), `${summaryLine}\n`);
    fs.appendFileSync(path.join(logDir, 'run-summary.txt'), `${summaryLine}\n`);
  }
  if (result.status !== 0) failures++;
}
console.log(`ci-full-suite DONE failures=${failures}/${blocks.length} wallSec=${Math.round((Date.now() - startedAll) / 1000)}`);
process.exit(failures === 0 ? 0 : 1);
