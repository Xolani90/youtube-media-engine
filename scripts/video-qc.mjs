#!/usr/bin/env node
// READ-ONLY post-render QC. Usage: node scripts/video-qc.mjs <file.mp4> [--profile long_form|short_form] [--json out.json]
import fs from 'node:fs';
import path from 'node:path';
import { runVideoQc } from '../src/media/videoQc.js';

const args = process.argv.slice(2);
const file = args.find((a) => !a.startsWith('--') && args[args.indexOf(a) - 1] !== '--profile' && args[args.indexOf(a) - 1] !== '--json');
const opt = (n, d) => { const i = args.indexOf(n); return i >= 0 ? args[i + 1] : d; };
if (!file) { console.error('usage: video-qc.mjs <file.mp4> [--profile long_form|short_form] [--json out.json]'); process.exit(2); }
const res = await runVideoQc(file, { profile: opt('--profile', 'long_form') });
const out = opt('--json');
if (out) { fs.mkdirSync(path.dirname(path.resolve(out)), { recursive: true }); fs.writeFileSync(out, JSON.stringify(res, null, 2)); }
console.log(`${res.verdict}  profile=${res.profile}  blocking=[${res.blocking.join(',')}]  warnings=[${res.warnings.join(',')}]`);
for (const d of res.defects) console.log(`  ${d.severity.toUpperCase().padEnd(5)} ${d.id}  ${d.from ?? ''}-${d.to ?? ''}  ${d.message}`);
process.exit(res.passed ? 0 : 1);
