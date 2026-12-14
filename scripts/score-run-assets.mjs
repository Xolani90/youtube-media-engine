// scripts/score-run-assets.mjs -- READ-ONLY. Scores the images a finished run actually used against the scene
// text the pipeline planned for them, using the existing SigLIP worker (src/media/sceneRelevance.js).
// Nothing is written to the DB and nothing is downloaded. Needs SCENE_RELEVANCE_MODEL_DIR (pinned local model).
//   node scripts/score-run-assets.mjs <fresh.db> [--thresholds 0.04,0.05,0.06] [--dry] [--json out.json]
import fs from 'node:fs';
import Database from 'better-sqlite3';
import { planScenes, parseSceneUsageContext } from '../src/asset-provisioning/scenePlan.js';
import { scriptBodyToNarrationText } from '../src/media/scriptText.js';
import { rankSceneImages, MAX_TEXT_CHARS } from '../src/media/sceneRelevance.js';

const args = process.argv.slice(2);
const dbPath = args[0];
const flag = (n) => (args.includes(n) ? args[args.indexOf(n) + 1] : null);
const dry = args.includes('--dry');
const thresholds = (flag('--thresholds') ?? '0.04,0.05,0.06').split(',').map(Number);
if (!dbPath || !fs.existsSync(dbPath)) { console.error('usage: node scripts/score-run-assets.mjs <db> [--dry] [--thresholds a,b] [--json out]'); process.exit(2); }
if (!dry && !process.env.SCENE_RELEVANCE_MODEL_DIR) { console.error('Set SCENE_RELEVANCE_MODEL_DIR to the local SigLIP model folder (or use --dry).'); process.exit(2); }

const db = new Database(dbPath, { readonly: true, fileMustExist: true });
const brief = db.prepare('SELECT visual_ideas FROM content_briefs ORDER BY created_at DESC LIMIT 1').get();
const script = db.prepare('SELECT body FROM scripts ORDER BY created_at DESC LIMIT 1').get();
const plan = planScenes({ visualIdeas: brief?.visual_ideas, scriptBody: scriptBodyToNarrationText(script.body), fallbackQuery: brief?.visual_ideas });
const rows = db.prepare(`SELECT a.id, a.location, a.asset_type, u.usage_context FROM assets a JOIN asset_usages u ON u.asset_id = a.id WHERE a.asset_type = 'image'`).all();
const byOrder = new Map();
for (const r of rows) { const c = parseSceneUsageContext(r.usage_context); if (c) byOrder.set(c.order, r); }
console.log(`planned scenes: ${plan.length}; assets with a scene slot: ${byOrder.size}`);
const images = [...byOrder.values()].map((r) => r.location);
const out = [];
for (const scene of plan) {
  const own = byOrder.get(scene.index + 1) ?? byOrder.get(scene.order);
  if (!own) { console.log(`scene ${scene.index + 1}: no asset`); continue; }
  const mode = flag('--text-mode') ?? 'scene'; const raw = mode === 'query' ? (scene.queries?.[0] ?? scene.text) : mode === 'first' ? String(scene.text ?? '').split(/(?<=[.!?])\s+/)[0] : scene.text; const text = String(raw ?? '').trim().slice(0, MAX_TEXT_CHARS);
  const rec = { scene: scene.index + 1, text: text.slice(0, 90), asset: own.location.split(/[\\/]/).pop() };
  if (dry) { console.log(JSON.stringify(rec)); out.push(rec); continue; }
  const t0 = Date.now();
  const ranked = rankSceneImages({ text, images });
  if (!ranked.ok) { console.log(`scene ${rec.scene}: ranker unavailable (${ranked.reason})`); out.push({ ...rec, error: ranked.reason }); continue; }
  const mine = ranked.ranking.find((x) => x.path === own.location);
  rec.ownScore = mine.score; rec.ownRankOf = `${mine.rank + 1}/${ranked.ranking.length}`;
  rec.bestScore = ranked.ranking[0].score; rec.bestAsset = ranked.ranking[0].path.split(/[\\/]/).pop();
  rec.rejectedAt = Object.fromEntries(thresholds.map((t) => [t, mine.score < t]));
  rec.seconds = Math.round((Date.now() - t0) / 1000);
  console.log(`scene ${String(rec.scene).padStart(2)}  own=${mine.score.toFixed(4)} rank ${rec.ownRankOf}  best=${rec.bestScore.toFixed(4)}  reject@${thresholds.map((t) => (rec.rejectedAt[t] ? 'Y' : 'n')).join('/')}  (${rec.seconds}s)  "${rec.text}"`);
  out.push(rec);
}
if (!dry) for (const t of thresholds) console.log(`threshold ${t}: would reject ${out.filter((o) => o.rejectedAt?.[t]).length} of ${out.filter((o) => o.ownScore !== undefined).length} used images`);
if (flag('--json')) fs.writeFileSync(flag('--json'), JSON.stringify(out, null, 2));
db.close();

