import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { planScenes, GENERIC_INTENT_WORDS } from '../../src/asset-provisioning/scenePlan.js';
import { buildHitScreen } from '../../src/asset-provisioning/candidateGate.js';
import { runAssetProvisioning } from '../../src/asset-provisioning/pipeline.js';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { AssetSourceProvider } from '../../src/providers/asset/AssetSourceProvider.js';

/**
 * Regression for fresh autonomous run 2 (ame-fresh-chain-cPmI9P, 2026-11-07): 5 of 11 scenes of a
 * cybersecurity video got small-business stock photos, because generic lexicon words ("trained",
 * "barrier", "capabilities", "tools") picked business queries ahead of the brief's visual terms and the
 * candidate gate only checked a hit against that (wrong) query. Fixture = that run's real brief visual
 * ideas, narration text and the Pixabay hit attached to each scene.
 */
const FX = JSON.parse(fs.readFileSync(new URL('../fixtures/scene-relevance-run2.json', import.meta.url), 'utf8'));
const MISMATCHED = [3, 7, 8, 9, 11];
const GENERIC_BUSINESS_QUERIES = [
  'business training workshop', 'people attending seminar', 'busy business owner desk', 'stressed worker office',
  'person using laptop computer', 'typing on laptop keyboard', 'small business team office', 'business analytics chart'
];
const RELEVANT = /\b(cyber|security|hacker|code|server|terminal|dashboard|red team|programmer|software|padlock|shield|network)\b/i;

const plan = () => planScenes({ visualIdeas: FX.visualIdeas, scriptBody: FX.narration, fallbackQuery: FX.visualIdeas });
const image = (scene) => FX.images.find((i) => i.scene === scene);

describe('run 2 scene queries', () => {
  test('the plan still has the same 11 scenes', () => {
    assert.equal(plan().length, 11);
    assert.equal(FX.images.length, 11);
  });

  test('the five mismatched scenes now lead with on-subject queries, and no generic business query is in their top two', () => {
    const scenes = plan();
    for (const n of MISMATCHED) {
      const q = scenes[n - 1].queries;
      assert.match(q[0], RELEVANT, `scene ${n} first query "${q[0]}"`);
      for (const bad of GENERIC_BUSINESS_QUERIES) assert.ok(!q.slice(0, 2).includes(bad), `scene ${n} top-two queries ${JSON.stringify(q)}`);
    }
  });

  test('no scene of the video leads with a generic business query', () => {
    for (const s of plan()) assert.ok(!GENERIC_BUSINESS_QUERIES.includes(s.queries[0]), `scene ${s.index + 1}: ${s.queries[0]}`);
  });

  test('the brief\'s visual terms rank ahead of generic concepts in every scene', () => {
    const terms = FX.visualIdeas.split(',').map((t) => t.trim().toLowerCase());
    for (const s of plan()) {
      const q = s.queries.map((x) => x.toLowerCase());
      const firstTerm = q.findIndex((x) => terms.includes(x));
      const firstGeneric = q.findIndex((x) => GENERIC_BUSINESS_QUERIES.includes(x));
      assert.ok(firstTerm >= 0, `scene ${s.index + 1} carries a brief visual term`);
      if (firstGeneric >= 0) assert.ok(firstTerm < firstGeneric, `scene ${s.index + 1}: ${JSON.stringify(s.queries)}`);
    }
  });
});

describe('lexicon collisions and cybersecurity concepts', () => {
  const firstQueries = (scriptBody, visualIdeas = '') => planScenes({ scriptBody, visualIdeas }).map((s) => s.queries);

  test('a model being trained is not a business workshop; people being trained on AI still are', () => {
    const qs = firstQueries('The new AI model was trained on millions of code samples. Its capabilities were tested by a research lab. The model was then trained again with feedback.').flat();
    assert.ok(!qs.includes('business training workshop') && !qs.includes('people attending seminar'), JSON.stringify(qs));
    const people = firstQueries('OpenAI will train 150 small business advisors in hands-on artificial intelligence training workshops. Each advisor then coaches local owners.')[0];
    assert.equal(people[0], 'business training workshop', JSON.stringify(people));
  });

  test('"barrier" in a security sentence does not lead with a business-owner photo', () => {
    const [q] = firstQueries('Critics worry the tool lowers the barrier for attackers to exploit unpatched servers. Defenders must patch faster.');
    assert.notEqual(q[0], 'busy business owner desk');
    assert.match(q[0], RELEVANT);
  });

  test('cybersecurity narration produces cybersecurity queries (general lexicon, not this story)', () => {
    for (const text of [
      'Attackers exploited a zero-day vulnerability to deploy ransomware across the hospital network. Recovery took weeks.',
      'A phishing campaign tricked employees into revealing passwords. The breach exposed customer records.',
      'Researchers found a critical flaw in a popular router. A patch is now available for every model.'
    ]) {
      const [q] = firstQueries(text);
      assert.match(q[0], /cyber|hacker|security/, `${text} -> ${JSON.stringify(q)}`);
    }
  });

  test('a genuine business-explainer scene still gets business queries', () => {
    assert.equal(firstQueries('Small business owners attended training workshops run by advisors. Each session lasted two hours.')[0][0], 'business training workshop');
    // With business visual terms in the brief, every query of the scene stays business imagery.
    const [withTerms] = firstQueries('Small business owners attended training workshops run by advisors. Each session lasted two hours.', 'business owner meeting, small shop interior');
    assert.ok(withTerms.slice(0, -1).every((q) => /business|shop|seminar|workshop/.test(q)), JSON.stringify(withTerms));
    assert.equal(firstQueries('The restaurant cut kitchen waste by planning menus weekly. Staff now prep less food.')[0][0], 'restaurant kitchen staff');
    assert.equal(firstQueries('Cashiers reconcile the register at checkout every evening. Errors dropped by half.')[0][0], 'cashier at checkout counter');
  });

  test('the intent vocabulary never contains generic stock-photo words', () => {
    for (const s of plan()) for (const w of s.intent) assert.ok(!GENERIC_INTENT_WORDS.has(w), `scene ${s.index + 1} intent has generic "${w}"`);
  });
});

describe('candidate gate: a hit cannot pass on a bad query alone', () => {
  test('run 2\'s five mismatched images are rejected for their scene, though they match the query that found them', () => {
    const scenes = plan();
    for (const n of MISMATCHED) {
      const img = image(n);
      const s = scenes[n - 1];
      const old = buildHitScreen({ sceneText: s.text, query: img.query })(img);
      const now = buildHitScreen({ sceneText: s.text, query: img.query, intent: s.intent })(img);
      assert.equal(now.accept, false, `scene ${n} (${img.pageURL}) must be rejected`);
      if (old.accept) assert.equal(now.reason, 'no_tag_overlap_with_scene_intent', `scene ${n}: the old gate accepted it; rule 4 must be what rejects it`);
    }
    // The heart of the defect: under the old gate the shop-owner photo passed on the word "business".
    const s8 = scenes[7];
    assert.equal(buildHitScreen({ sceneText: s8.text, query: image(8).query })(image(8)).accept, true, 'old gate accepted the scene 8 shop photo');
  });

  test('run 2\'s six on-topic images are still accepted for their scenes', () => {
    const scenes = plan();
    for (const n of [1, 2, 4, 5, 6, 10]) {
      const img = image(n);
      const s = scenes[n - 1];
      assert.deepEqual(buildHitScreen({ sceneText: s.text, query: img.query, intent: s.intent })(img), { accept: true, reason: null }, `scene ${n}`);
    }
  });

  test('run 1\'s web-analytics dashboard (real tags) cannot pass a vulnerability scene on broad words like "data"', () => {
    // From fresh run 1 (ame-fresh-chain-wNtYWE): shown over "81 novel vulnerabilities classified by Mozilla",
    // under run 1's brief visual ideas. Scene text: run 2's "Empirical Success in the Wild" (948 exploits, 81 Firefox bugs).
    const dashboard = { tags: 'analysis, analytics, business, charts, computer, concept, data, desk, device, diagram, digital, documents, graphs, infor' };
    const RUN1_IDEAS = 'cybersecurity command center, glowing code matrix, server racks, terminal interface';
    const s = planScenes({ visualIdeas: RUN1_IDEAS, scriptBody: FX.narration }).find((x) => /Firefox/.test(x.text) && /948/.test(x.text));
    assert.ok(s, 'scene found');
    assert.deepEqual(buildHitScreen({ sceneText: s.text, query: 'data charts on screen', intent: s.intent })(dashboard), { accept: false, reason: 'no_tag_overlap_with_scene_intent' });
    // KNOWN LIMITATION (lexical gate): when the brief itself asks for "dashboard" / "analysis" imagery, as run 2's
    // did ("cybersecurity dashboard", "code analysis"), those words are part of every scene's intent, so the
    // same dashboard is accepted. Pinned here so a change in this behaviour is noticed.
    const s2 = plan()[4];
    assert.equal(buildHitScreen({ sceneText: s2.text, query: 'data charts on screen', intent: s2.intent })(dashboard).accept, true);
  });

  test('an untagged hit and a call without intent keep the existing behaviour', () => {
    const s = plan()[7];
    assert.equal(buildHitScreen({ sceneText: s.text, query: 'hacker computer code', intent: s.intent })({ tags: '' }).accept, true);
    assert.equal(buildHitScreen({ sceneText: s.text, query: 'busy business owner desk' })(image(8)).accept, true);
  });
});

describe('acquisition stays bounded when every candidate is irrelevant', () => {
  class OnlyBusinessStock extends AssetSourceProvider {
    constructor(dir) { super(); this.dir = dir; this.calls = []; }
    get id() { return 'fake'; }
    async healthCheck() { return true; }
    async acquireVisualAsset(p) {
      this.calls.push(p.query);
      // Every query returns only small-business stock (the scene-8 failure mode). Rule 4 alone on such hits is
      // covered with run 2's real images above; this test is about what the stage does when nothing passes.
      const pool = [1, 2].map((i) => ({ id: `${this.calls.length}-${i}`, pageURL: `https://x/${this.calls.length}-${i}`, tags: 'small business, shop owner, packaging, order, shipping' }));
      const chosen = p.screenHit ? pool.find((h) => p.screenHit(h).accept) : pool[0];
      if (!chosen) return { failure: { kind: 'EMPTY_RESULT', provider: 'fake', query: p.query, hitCount: pool.length, retryable: false } };
      const filePath = path.join(this.dir, `${chosen.id}.jpg`);
      fs.writeFileSync(filePath, `bytes-${chosen.id}`);
      return { assetType: 'image', location: filePath, checksum: crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex'), origin: chosen.pageURL, verificationStatus: 'UNVERIFIED' };
    }
  }

  test('scene 1 fails closed (NO_ASSET_ACQUIRED, one A4 attempt recorded), nothing irrelevant is attached, provider calls are bounded', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'relevance-bounded-'));
    const storage = new SqliteStorageDriver({ dbPath: path.join(dir, 't.db') });
    try {
      await storage.migrate();
      const now = new Date().toISOString();
      const [opp, brief, script, cv] = [crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID(), crypto.randomUUID()];
      storage.run("INSERT INTO opportunities (id, title, source, discovered_at, status) VALUES (?, 'T', 'rss', ?, 'DISCOVERED')", [opp, now]);
      storage.run(`INSERT INTO content_briefs (id, opportunity_id, working_title, core_question, target_audience, viewer_promise, hook, angle,
        narrative_structure, key_claims, counterpoints, original_insights, visual_ideas, monetization_opportunities, risk_assessment, created_at)
        VALUES (?, ?, 'T', 'Q', 'A', 'P', 'H', 'Angle', 'S', '[]', 'C', 'I', ?, 'M', 'R', ?)`, [brief, opp, FX.visualIdeas, now]);
      storage.run("INSERT INTO scripts (id, content_brief_id, version, body, claim_links, created_at) VALUES (?, ?, 1, ?, '[]', ?)", [script, brief, FX.narration, now]);
      storage.run("INSERT INTO content_versions (id, content_brief_id, script_id, state, created_at) VALUES (?, ?, ?, 'PRODUCED', ?)", [cv, brief, script, now]);
      storage.run(`INSERT INTO productions (id, content_version_id, script_id, artifact_type, artifact_path, artifact_checksum, manifest_json, created_at)
        VALUES (?, ?, ?, 'production_manifest_v1', '/tmp/m.json', 'x', '{}', ?)`, [crypto.randomUUID(), cv, script, now]);
      const provider = new OnlyBusinessStock(dir);
      const r = await runAssetProvisioning({ storage, contentBriefId: brief, provider, multiScene: true });
      assert.equal(r.outcome, 'NO_ASSET_ACQUIRED', JSON.stringify(r).slice(0, 300));
      assert.equal(storage.get('SELECT COUNT(*) n FROM assets').n, 0, 'no irrelevant asset recorded');
      assert.equal(storage.get('SELECT COUNT(*) n FROM asset_usages').n, 0);
      assert.ok(provider.calls.length >= 1 && provider.calls.length <= 4, `provider calls bounded: ${provider.calls.length}`);
      assert.equal(r.retryDisposition?.eligible, true, 'an item-specific failure follows the existing A4 retry rules');
      assert.equal(r.attempt, 1);
      assert.equal(r.quarantined, false, 'one failure does not quarantine');
    } finally {
      storage.close();
      fs.rmSync(dir, { recursive: true, force: true });
    }
  });
});
