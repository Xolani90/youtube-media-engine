// scripts/audit-claim-trace.mjs -- READ-ONLY factual-reliability trace for ONE finished run's SQLite DB.
// Opens the DB with { readonly: true }; writes nothing. Usage:
//   node scripts/audit-claim-trace.mjs <path-to.db> [--json out.json]
import fs from 'node:fs';
import Database from 'better-sqlite3';

const dbPath = process.argv[2];
const jsonOut = process.argv.includes('--json') ? process.argv[process.argv.indexOf('--json') + 1] : null;
if (!dbPath || !fs.existsSync(dbPath)) { console.error('usage: node scripts/audit-claim-trace.mjs <db> [--json out.json]'); process.exit(2); }
const db = new Database(dbPath, { readonly: true, fileMustExist: true });
const all = (sql, p = []) => db.prepare(sql).all(...p);
const get = (sql, p = []) => db.prepare(sql).get(...p);
const report = {};
const dom = (u) => { try { return new URL(u).hostname.replace(/^www\./, ''); } catch { return u ?? '(no url)'; } };
const short = (s, n = 110) => String(s ?? '').replace(/\s+/g, ' ').slice(0, n);

// 1. Status distribution
const dist = all(`SELECT claim_type, is_load_bearing lb, evidence_status st, COUNT(*) n FROM claims GROUP BY 1,2,3 ORDER BY 1,2,3`);
console.log('== 1. Claim distribution (type / load_bearing / evidence_status) ==');
for (const r of dist) console.log(`  ${r.claim_type.padEnd(9)} lb=${r.lb} ${r.st.padEnd(20)} ${r.n}`);
report.distribution = dist;
const lbTotals = all(`SELECT evidence_status st, COUNT(*) n FROM claims WHERE is_load_bearing=1 GROUP BY 1`);
console.log('  load-bearing by status:', JSON.stringify(lbTotals));

// 2. Evidence basis for every load-bearing claim
console.log('\n== 2. Load-bearing claims: support basis ==');
const lb = all(`SELECT id, claim, claim_type, evidence_status FROM claims WHERE is_load_bearing=1 ORDER BY evidence_status, claim_type`);
const basis = [];
for (const c of lb) {
  const links = all(`SELECT cs.role link_role, s.role src_role, s.quality_tier tier, s.url FROM claim_sources cs JOIN sources s ON s.id=cs.source_id WHERE cs.claim_id=?`, [c.id]);
  const supporting = links.filter((l) => l.link_role !== 'contradicting');
  const primary = supporting.filter((l) => l.src_role === 'primary_authoritative').length;
  const domains = new Set(supporting.filter((l) => l.src_role === 'independent_reporting').map((l) => dom(l.url))).size;
  const contradicting = links.length - supporting.length;
  basis.push({ ...c, primary, independentDomains: domains, contradicting, links: links.length });
}
const grp = {};
for (const b of basis) {
  const k = `${b.evidence_status}|primary=${b.primary > 0 ? 'yes' : 'no'}|indep_domains=${Math.min(b.independentDomains, 3)}${b.independentDomains >= 3 ? '+' : ''}`;
  grp[k] = (grp[k] ?? 0) + 1;
}
for (const [k, n] of Object.entries(grp).sort()) console.log(`  ${String(n).padStart(3)}  ${k}`);
report.loadBearingBasis = grp;

// 3. Key claims actually used by Brief/Script
console.log('\n== 3. Brief key_claims -> sources ==');
const brief = get(`SELECT id, key_claims, visual_ideas FROM content_briefs ORDER BY created_at DESC LIMIT 1`);
const script = get(`SELECT id, version, body, claim_links FROM scripts ORDER BY created_at DESC LIMIT 1`);
const keyIds = brief ? JSON.parse(brief.key_claims) : [];
const keyClaims = [];
for (const id of keyIds) {
  const c = get(`SELECT id, claim, claim_type, evidence_status, is_load_bearing FROM claims WHERE id=?`, [id]);
  const links = all(`SELECT cs.role link_role, s.role src_role, s.quality_tier tier, s.url, s.retrieval_status FROM claim_sources cs JOIN sources s ON s.id=cs.source_id WHERE cs.claim_id=?`, [id]);
  keyClaims.push({ ...c, links });
  console.log(`  [${c.evidence_status}/${c.claim_type}/lb=${c.is_load_bearing}] ${short(c.claim, 160)}`);
  for (const l of links) console.log(`      - ${l.link_role ?? 'no-role'} | source=${l.src_role} tier=${l.tier} | ${dom(l.url)}`);
}
report.keyClaims = keyClaims;

// 4. What the script says that its claims do NOT contain
console.log('\n== 4. Script vs linked claim text ==');
if (script) {
  let body = {};
  try { body = JSON.parse(script.body); } catch { /* prose */ }
  const claimText = keyClaims.map((c) => c.claim).join(' ').toLowerCase();
  const flat = JSON.stringify({ hook: body.hook, narrative: body.narrative, sections: (body.sections ?? []).map((s) => ({ heading: s.heading, content: s.content })), counterpoints: body.counterpoints, conclusion: body.conclusion, call_to_action: body.call_to_action });
  const nums = [...new Set((flat.match(/\b\d[\d,]*(?:\.\d+)?\b/g) ?? []))];
  const ungrounded = nums.filter((n) => !claimText.includes(n.replace(/,/g, '')) && !claimText.includes(n));
  console.log('  numbers in script not present verbatim in key-claim text:', ungrounded.length ? ungrounded.join(', ') : '(none)');
  console.log('  NOTE: the production figure guard ignores plain integers (e.g. 81, 948) and checks only $, %, decimals, comma-thousands and 4-digit years.');
  const sections = Array.isArray(body.sections) ? body.sections : [];
  for (const s of sections) console.log(`  section "${short(s.heading, 60)}" claim_ids=${(s.claim_ids ?? []).length} content_chars=${String(s.content ?? '').length}`);
  report.ungroundedNumbers = ungrounded;
}

// 5. Fact-check, quality gate, Gate 2
console.log('\n== 5. Gates ==');
const fc = script ? get(`SELECT status, findings FROM fact_checks WHERE script_id=? ORDER BY version DESC LIMIT 1`, [script.id]) : null;
console.log('  fact_check:', fc ? `${fc.status} findings=${fc.findings}` : '(none)');
const g2 = get(`SELECT decision, rule_results_json FROM gate2_compliance_records ORDER BY seq DESC LIMIT 1`);
console.log('  gate2:', g2 ? g2.decision : '(none)');
if (g2) for (const r of JSON.parse(g2.rule_results_json)) console.log(`     ${r.rule_id}: ${r.result} (${r.reason})`);
report.factCheck = fc; report.gate2 = g2;

// 6. Source quality overall
console.log('\n== 6. Sources ==');
for (const r of all(`SELECT role, quality_tier, retrieval_status, COUNT(*) n FROM sources GROUP BY 1,2,3 ORDER BY 1,2,3`)) console.log(`  ${String(r.role).padEnd(22)} ${String(r.quality_tier).padEnd(8)} ${String(r.retrieval_status).padEnd(18)} ${r.n}`);
if (jsonOut) { fs.writeFileSync(jsonOut, JSON.stringify(report, null, 2)); console.log(`\nJSON written: ${jsonOut}`); }
db.close();

