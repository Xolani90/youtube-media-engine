import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { LLMRouter } from '../../src/providers/llm/router.js';
import { OpportunitySource } from '../../src/providers/opportunity/OpportunitySource.js';
import { ResearchSourceProvider } from '../../src/research/ResearchSourceProvider.js';
import { AssetSourceProvider } from '../../src/providers/asset/AssetSourceProvider.js';
import { PublicationProvider } from '../../src/publication/PublicationProvider.js';
import { PUBLICATION_RESULT_STATUS } from '../../src/publication/constants.js';
import { runAutonomousEntrypoint } from '../../src/index.js';
import { config } from '../../src/config/index.js';
import { createBrief } from '../../src/brief/pipeline.js';
import { createScript } from '../../src/script/pipeline.js';
import { runRightsVerification } from '../../src/rights-verification/pipeline.js';
import { AssetVerificationRepository } from '../../src/state/AssetVerification.js';
import { AssetProvenanceRepository } from '../../src/state/AssetProvenance.js';
import { selectMediaArtifactForRetention } from '../../scripts/lib/retainProofArtifacts.js';
import researchPolicy from '../../config/research_policy.json' with { type: 'json' };
import briefPolicy from '../../config/brief_policy.json' with { type: 'json' };
import scriptPolicy from '../../config/script_policy.json' with { type: 'json' };
import { markTestTransport } from '../../src/network/ssrfGuard.js';

process.env.MULTI_SCENE_VISUALS = 'off';
// WP0: finish, QC and motion are orthogonal to what this suite verifies (cardinality, checksums) and are
// covered by their own dedicated unit suites; disable them to keep the file under the per-test timeout.
process.env.FINISH_PROFILE = 'off';
process.env.VIDEO_QC = 'off';
process.env.KEN_BURNS_MOTION = 'off';

/**
 * DISCOVERY TOP-K=2 -> MEDIA-ARTIFACT CARDINALITY (provider-free, TEST-ONLY).
 *
 * Question: when DISCOVERY_TOP_K=2 and two distinct opportunities both succeed, does the system create two
 * media_artifacts rows (which the fresh proof's exactly-one retention rule would then refuse)?
 *
 * REAL (exercised, unmodified): migrations (temp SQLite), runAutonomousEntrypoint(), Discovery incl. feature
 * computation, scoring, selectDiversePortfolio() top-K, Memory Ledger, runner + work selection + A4 retry accounting
 * (stage_retry_state), Research, Brief (createBrief), Script (createScript), Fact-Check, Originality, Quality Gate,
 * Production, Asset Provisioning (recordAsset/recordUsage), Rights Verification (runRightsVerification runs unmodified
 * and its verdict is recorded), Media Production (real ffmpeg/ffprobe, real narration binary or a stand-in), Short-form,
 * Final Compliance, Publication stage (refuses in SIMULATION), and the real selectMediaArtifactForRetention().
 *
 * STUBBED (external boundaries only): OpportunitySource (RSS), the LLM provider (incl. deterministic "unparseable
 * output" switches for D3), the Research source provider and page fetch (Tavily/HTTP), the Asset provider, the
 * Publication adapter (YouTube). globalThis.fetch throws and is counted. The asset provider is NOT Pixabay and claims
 * no external provider or license: it returns an ffmpeg-generated image labelled as a TEST-ONLY synthetic asset.
 *
 * TEST-ONLY FIXTURE (the one place the harness writes a pipeline table): the runner's documented test-only
 * stageFns['rights-verification'] hook wraps the REAL stage. The real stage has a single policy (Pixabay) and so
 * returns NOT_VERIFIED / no_policy_for_provider for a synthetic asset, which Production/Media/Compliance would refuse.
 * After the real stage runs, the harness appends one explicit decision (policy_id test-fixture-synthetic-asset,
 * reason ..._NOT_a_rights_clearance) for synthetic-origin assets only. Consequence: these tests establish CARDINALITY;
 * they do NOT establish that any asset is rights-cleared. Scenario F pins both decisions. Other writes: scenario C
 * flags its one deliberate constraint-probe INSERT; C2 uses a separate throwaway DB; D1/D2 call createScript/createBrief.
 *
 * NOT TESTED: the proof SCRIPT itself (scripts/prove-fresh-autonomous-to-media.js), real providers, real narration or
 * render quality, retries of Production/Asset/Media stages, transport-level provider failures, crash/restart
 * mid-transaction, concurrent writers. The proof script's own ORDER BY created_at LIMIT 1 is deliberately not used here.
 */

const hasFfmpeg = spawnSync('ffmpeg', ['-version'], { stdio: 'ignore' }).status === 0
  && spawnSync('ffprobe', ['-version'], { stdio: 'ignore' }).status === 0;
const hasRealEspeak = spawnSync('espeak-ng', ['--version'], { stdio: 'ignore' }).status === 0;

let restoreNarrator = () => {};
before(() => {
  if (!hasFfmpeg) throw new Error('PREREQUISITE MISSING: ffmpeg and ffprobe must be on PATH (this test does not skip).');
  if (hasRealEspeak) return;
  if (process.platform === 'win32') throw new Error('PREREQUISITE MISSING: espeak-ng must be on PATH on win32 (this test does not skip).');
  const binDir = fs.mkdtempSync(path.join(os.tmpdir(), 'topk2-bin-'));
  const shim = path.join(binDir, 'espeak-ng');
  fs.writeFileSync(shim, ['#!/bin/sh', 'ffmpeg -loglevel error -f lavfi -i "sine=frequency=440:duration=3" -f wav -y "$2"', ''].join('\n'));
  fs.chmodSync(shim, 0o755);
  const previousPath = process.env.PATH;
  process.env.PATH = `${binDir}${path.delimiter}${process.env.PATH}`;
  restoreNarrator = () => { process.env.PATH = previousPath; fs.rmSync(binDir, { recursive: true, force: true }); };
});
after(() => restoreNarrator());

// ------------------------------------------------------------ two distinct fixtures
const FIXTURES = {
  alpha: {
    title: 'Acme reports record third quarter revenue',
    description: 'Acme has published its third quarter results and says revenue reached a record level this year.',
    url: 'https://acme.com/press-release',
    subject: 'Acme', claim: 'Acme reported one billion dollars in Q3 revenue.'
  },
  beta: {
    title: 'Hekla volcano eruption closes Icelandic airspace',
    description: 'A volcanic eruption in southern Iceland sent an ash plume over the Atlantic and halted flights.',
    url: 'https://iceland.example.org/eruption-bulletin',
    subject: 'Hekla', claim: 'Hekla erupted on Tuesday and ash closed Keflavik airport.'
  }
};
const KEYS = Object.keys(FIXTURES);

class TwoCandidateSource extends OpportunitySource {
  constructor(keys) { super(); this.keys = keys; this.fetches = 0; }
  get id() { return 'topk2-opportunity-source'; }
  async healthCheck() { return true; }
  async fetchCandidates() { this.fetches += 1; return { candidates: this.keys.map((k) => ({ key: k })), failures: [] }; }
  normalize(raw) {
    const f = FIXTURES[raw.key];
    return { title: f.title, description: f.description, source: 'topk2', sourceUrl: `https://example.test/${raw.key}`, discoveredAt: new Date().toISOString() };
  }
}

class PerOpportunityResearchSource extends ResearchSourceProvider {
  constructor({ noEvidenceFor = [] } = {}) { super(); this.noEvidenceFor = noEvidenceFor; this.queries = []; }
  get id() { return 'topk2-research-source'; }
  async healthCheck() { return true; }
  async discoverCandidates({ query }) {
    this.queries.push(query);
    const key = KEYS.find((k) => query.toLowerCase().includes(FIXTURES[k].subject.toLowerCase()));
    if (!key || this.noEvidenceFor.includes(key)) return { candidates: [] };
    return { candidates: [{ url: FIXTURES[key].url, title: 't', snippet: 's' }] };
  }
}

const fakeFetch = markTestTransport(async (url) => {
  const f = Object.values(FIXTURES).find((x) => String(url).startsWith(x.url));
  return { ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => `<html><body>${f ? f.claim : 'unrelated'}</body></html>` };
});

class RecordingYouTube extends PublicationProvider {
  constructor() { super(); this.calls = []; }
  get id() { return 'youtube'; }
  async publish(request) { this.calls.push(request); return { status: PUBLICATION_RESULT_STATUS.SUCCESS, provider: 'youtube', providerItemId: 'X', providerUrl: 'https://youtu.be/X' }; }
}

// TEST-ONLY SYNTHETIC ASSET. The image is generated locally by ffmpeg (lavfi color source). It is NOT from Pixabay, Pexels
// or any other external provider, and no external license applies. Provenance says exactly that. Nothing here contains
// the token `provider=pixabay`, so the real rights-verification stage will NOT apply the Pixabay policy to it.
const SYNTHETIC_ORIGIN = 'test-synthetic:ffmpeg-lavfi';
const SYNTHETIC_LICENSE = 'generated-no-license'; // vocabulary from migration 0007: "generated, no license"; nothing was licensed
const SYNTHETIC_NOTES = 'provider=test-synthetic; TEST-ONLY synthetic image generated locally by ffmpeg lavfi color source; not a stock asset; no external provider; no external license';

class SyntheticTestAssetProvider extends AssetSourceProvider {
  constructor(imagePath) { super(); this.imagePath = imagePath; this.calls = 0; }
  get id() { return 'test-synthetic-assets'; }
  async healthCheck() { return true; }
  async acquireVisualAsset() {
    this.calls += 1;
    return {
      assetType: 'image', location: this.imagePath,
      checksum: crypto.createHash('sha256').update(fs.readFileSync(this.imagePath)).digest('hex'),
      origin: SYNTHETIC_ORIGIN, license: SYNTHETIC_LICENSE, provenanceNotes: SYNTHETIC_NOTES, verificationStatus: 'UNVERIFIED'
    };
  }
}

// Rights Verification seam. The runner's documented test-only `stageFns['rights-verification']` hook wraps the REAL
// runRightsVerification(): it runs unmodified FIRST and its genuine verdict is recorded. For a synthetic asset there is
// no rights policy (the only policy module is Pixabay's), so the real verdict is NOT_VERIFIED / no_policy_for_provider,
// and Production/Media/Compliance would (correctly) refuse to proceed on it. To let the cardinality question be asked
// at all, this test-only step then appends ONE explicit fixture decision for synthetic-origin assets only. It is not a
// rights clearance and is labelled as such in the decision row itself (policy_id, reason). It never touches any other
// asset and never edits or removes the real decision.
const FIXTURE_POLICY_ID = 'test-fixture-synthetic-asset';
const FIXTURE_POLICY_VERSION = 'v1';
const FIXTURE_REASON = 'TEST_FIXTURE_ONLY_synthetic_ffmpeg_asset_no_external_provider_or_license_NOT_a_rights_clearance';

function makeRightsStage(storage, record) {
  return (args) => {
    const real = runRightsVerification(args); // REAL stage, unmodified, runs first
    record.real.push(real);
    const cv = storage.get('SELECT id FROM content_versions WHERE content_brief_id = ?', [args.contentBriefId]);
    if (!cv) return real;
    const verifications = new AssetVerificationRepository(storage);
    for (const asset of new AssetProvenanceRepository(storage).getAssetsForContent(cv.id)) {
      if (asset.origin !== SYNTHETIC_ORIGIN || asset.verification_status === 'VERIFIED') continue;
      storage.transaction(() => {
        const id = verifications.recordDecision({
          assetId: asset.id, decision: 'VERIFIED', policyId: FIXTURE_POLICY_ID, policyVersion: FIXTURE_POLICY_VERSION,
          evidenceFieldsExamined: { fixture: true, origin: asset.origin, license: asset.license, note: 'synthetic test asset; no rights evidence exists' },
          reason: FIXTURE_REASON, verifierType: 'automated' // automated test code; no human reviewed anything
        });
        storage.run(`UPDATE assets SET verification_status = 'VERIFIED' WHERE id = ?`, [asset.id]);
        record.fixture.push({ assetId: asset.id, verificationId: id });
      });
    }
    return real;
  };
}

const FEATURES = {
  novelty: 90, competition: 10, story_potential: 90, evidence_availability: 90, production_difficulty: 10,
  audience_potential: 90, commercial_intent: 90, affiliate_potential: 90, lead_generation_potential: 90,
  product_adjacency: 90, sponsorship_potential: 90
};
const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/g;
const keyOfPrompt = (prompt) => KEYS.find((k) => prompt.includes(FIXTURES[k].subject) || prompt.includes(FIXTURES[k].title));

function makeRouter(llmCalls, behavior) {
  return new LLMRouter({
    priority: ['topk2-llm'], allowPaidProviders: false,
    registry: {
      'topk2-llm': () => ({
        id: 'topk2-llm', isPaid: false,
        async healthCheck() { return true; },
        async complete({ prompt }) {
          let text;
          const key = keyOfPrompt(prompt);
          if (prompt.includes('extract the individual factual/inferential/opinion')) {
            llmCalls.research += 1;
            text = JSON.stringify([{ claim: FIXTURES[key].claim, claim_type: 'FACT', is_load_bearing: true }]);
          } else if (prompt.includes('You are drafting a Content Brief.')) {
            llmCalls.brief += 1;
            if (behavior.failBrief.has(key)) return { text: 'not json', model: 'topk2-llm', requestId: null, inputTokens: 1, outputTokens: 1, estimatedCost: 0, isPaid: false };
            // The eligible claim ids are in the prompt itself, so each Brief can only cite ITS OWN project's claims.
            const claimIds = [...new Set(prompt.match(UUID) ?? [])];
            text = JSON.stringify({
              working_title: `Brief: ${FIXTURES[key].title}${behavior.briefSuffix}`, target_audience: 'General', viewer_promise: 'A clear answer',
              hook: 'Hook', angle: 'Angle', narrative_structure: 'Structure', counterpoints: 'Counterpoints',
              original_insights: 'Insights', visual_ideas: 'a calm office skyline', monetization_opportunities: 'None',
              risk_assessment: 'Low', key_claims: claimIds
            });
          } else if (prompt.includes('You are drafting a video Script')) {
            llmCalls.script += 1;
            if (behavior.failScript.has(key)) return { text: 'not json', model: 'topk2-llm', requestId: null, inputTokens: 1, outputTokens: 1, estimatedCost: 0, isPaid: false };
            const claimIds = [...new Set(prompt.match(UUID) ?? [])];
            text = JSON.stringify({
              hook: 'Here is the news.', narrative: 'Here is what happened.',
              sections: [{ heading: 'Detail', content: 'The claim states what happened.', claim_ids: claimIds }],
              counterpoints: 'Some people urge caution.', conclusion: 'That is the story.', call_to_action: null
            });
          } else if (prompt.includes('construct an Opportunity Proposition')) {
            llmCalls.proposition += 1;
            const f = FIXTURES[key];
            text = JSON.stringify({
              subject: f.subject, target_audience: 'General audience', audience_problem: `Unclear what happened with ${f.subject}.`,
              core_question: `What happened with ${f.subject}?`, gap: 'No plain-language explainer.', angle: 'Explain simply.',
              differentiation: 'Primary source focus.', commercial_relevance: 'Education.', core_question_type: 'FACTUAL'
            });
          } else if (prompt.includes('sponsorship_potential')) {
            llmCalls.features += 1;
            text = JSON.stringify(FEATURES);
          } else {
            llmCalls.unexpected += 1;
            throw new Error('topk2 LLM stub received an unexpected prompt');
          }
          return { text, model: 'topk2-llm', requestId: null, inputTokens: 1, outputTokens: 1, estimatedCost: 0, isPaid: false };
        }
      })
    }
  });
}

function makeHarness({ keys = KEYS, noEvidenceFor = [] } = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'topk2-'));
  const storage = new SqliteStorageDriver({ dbPath: path.join(dir, 'topk2.db') }); // migrated by the entrypoint
  const llmCalls = { features: 0, proposition: 0, research: 0, brief: 0, script: 0, unexpected: 0 };
  const behavior = { briefSuffix: '', failBrief: new Set(), failScript: new Set() }; // per-run LLM stub switches (provider-free)
  const router = makeRouter(llmCalls, behavior);
  const rights = { real: [], fixture: [] };
  const imagePath = path.join(dir, 'asset.png');
  execFileSync('ffmpeg', ['-f', 'lavfi', '-i', 'color=c=blue:s=64x64:d=1', '-frames:v', '1', '-y', imagePath], { stdio: ['ignore', 'pipe', 'pipe'] });
  const authPath = path.join(dir, 'authorized_external_actions.json');
  fs.writeFileSync(authPath, JSON.stringify([]));
  const source = new TwoCandidateSource(keys);
  const researchSource = new PerOpportunityResearchSource({ noEvidenceFor });
  const assetProvider = new SyntheticTestAssetProvider(imagePath);
  const adapter = new RecordingYouTube();
  const invoke = (topK) => runAutonomousEntrypoint({
    storage, mode: 'SIMULATION', llmRouter: router, researchPolicy, briefPolicy, scriptPolicy,
    discovery: { opportunitySource: source, topK },
    research: { sourceProvider: researchSource, classification: { authoritativeDomains: ['acme.com', 'iceland.example.org'] }, fetchImpl: fakeFetch },
    production: { artifactsDir: path.join(dir, 'production') },
    assetProvisioning: { provider: assetProvider },
    media: { artifactsDir: path.join(dir, 'media') },
    publication: { adapter },
    stageFns: { 'rights-verification': makeRightsStage(storage, rights) }
  });
  return { dir, storage, llmCalls, behavior, rights, router, source, researchSource, assetProvider, adapter, invoke, cleanup: () => { storage.close(); fs.rmSync(dir, { recursive: true, force: true }); } };
}

async function withIsolation(fn) {
  const original = { runMode: config.runMode, autonomousEnabled: config.autonomousEnabled, authorizedExternalActionsPath: config.authorizedExternalActionsPath };
  const originalFetch = globalThis.fetch;
  const networkAttempts = [];
  globalThis.fetch = async (...args) => { networkAttempts.push(String(args[0]?.url ?? args[0])); throw new Error('topk2: real network call attempted'); };
  config.runMode = 'LIVE'; config.autonomousEnabled = true;
  try { return await fn({ networkAttempts }); }
  finally { globalThis.fetch = originalFetch; Object.assign(config, original); }
}

/** One row per HANDED_TO_RESEARCH opportunity with its whole lineage. LEFT JOINs: a missing link is visible as null. */
const lineages = (storage) => storage.all(`
  SELECT o.id AS opportunity_id, o.title AS opportunity_title, rp.id AS research_project_id, rp.status AS research_status,
         cb.id AS brief_id, cb.opportunity_id AS brief_opportunity_id, cv.id AS content_version_id, cv.state AS content_state,
         ma.id AS media_artifact_id, ma.artifact_path, ma.artifact_checksum
  FROM opportunities o
  LEFT JOIN research_projects rp ON rp.opportunity_id = o.id
  LEFT JOIN content_briefs cb ON cb.research_project_id = rp.id
  LEFT JOIN content_versions cv ON cv.content_brief_id = cb.id
  LEFT JOIN media_artifacts ma ON ma.content_version_id = cv.id
  WHERE o.status = 'HANDED_TO_RESEARCH'
  ORDER BY o.title`);
const scalar = (storage, sql, params = []) => storage.get(sql, params).n;
const sha256 = (p) => crypto.createHash('sha256').update(fs.readFileSync(p)).digest('hex');

/**
 * Every UNIQUE index on `table`, found through PRAGMA index_list/index_info so that SQLite AUTOINDEXES are included
 * (PRIMARY KEY and column- or table-level UNIQUE constraints create indexes whose sqlite_master.sql is NULL, which a
 * `sql LIKE '%UNIQUE%'` query can never match). origin: 'c' = CREATE [UNIQUE] INDEX, 'u' = UNIQUE constraint, 'pk' = PRIMARY KEY.
 * `partial` unique indexes do not make the whole column unique and are reported separately.
 */
function uniqueIndexes(db, table) {
  return db.all(`PRAGMA index_list('${table}')`)
    .filter((ix) => ix.unique === 1)
    .map((ix) => ({
      name: ix.name, origin: ix.origin, partial: ix.partial === 1,
      columns: db.all(`PRAGMA index_info('${ix.name}')`).sort((a, b) => a.seqno - b.seqno).map((c) => c.name)
    }));
}
/** True iff some NON-partial unique index covers exactly `columns` (in any order). */
const hasFullUnique = (db, table, columns) => uniqueIndexes(db, table)
  .some((ix) => !ix.partial && ix.columns.length === columns.length && columns.every((c) => ix.columns.includes(c)));

// ============================================================================================================
test('A. topK=2, two distinct opportunities both succeed -> TWO media_artifacts rows, one per content version', async () => {
  const h = makeHarness();
  try {
    await withIsolation(async ({ networkAttempts }) => {
      const result = await h.invoke(2);

      // 1. two distinct opportunities discovered, scored and selected through the real top-K
      assert.equal(result.discovery.stats.discovered, 2);
      assert.equal(result.discovery.stats.selected, 2, 'real selectDiversePortfolio() selected both dissimilar candidates');
      const handed = h.storage.all(`SELECT id, title FROM opportunities WHERE status = 'HANDED_TO_RESEARCH' ORDER BY title`);
      assert.equal(handed.length, 2);
      assert.notEqual(handed[0].id, handed[1].id);
      assert.deepEqual(handed.map((o) => o.title).sort(), [FIXTURES.alpha.title, FIXTURES.beta.title].sort());
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM discovery_observations WHERE evaluation_outcome = ?', ['SELECTED']), 2);

      // 2./3./5. full lineage, one distinct id at every hop
      const L = lineages(h.storage);
      assert.equal(L.length, 2);
      for (const l of L) {
        assert.equal(l.research_status, 'RESEARCH_COMPLETE', `${l.opportunity_title}: research completed`);
        assert.ok(l.research_project_id && l.brief_id && l.content_version_id && l.media_artifact_id, `${l.opportunity_title}: lineage complete`);
        assert.equal(l.brief_opportunity_id, l.opportunity_id, 'brief.opportunity_id matches the opportunity that owns its research project');
      }
      for (const col of ['opportunity_id', 'research_project_id', 'brief_id', 'content_version_id', 'media_artifact_id']) {
        assert.equal(new Set(L.map((l) => l[col])).size, 2, `${col} is distinct per opportunity`);
      }
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM research_projects'), 2);
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM content_briefs'), 2);
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM content_versions'), 2);
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM scripts'), 2);
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM productions'), 2);
      // each Brief cites only claims of its own research project
      for (const l of L) {
        const keyClaims = JSON.parse(h.storage.get('SELECT key_claims k FROM content_briefs WHERE id = ?', [l.brief_id]).k);
        assert.ok(keyClaims.length > 0);
        for (const id of keyClaims) assert.equal(h.storage.get('SELECT research_project_id p FROM claims WHERE id = ?', [id]).p, l.research_project_id);
      }

      // 4. cardinality counted by lineage (join from the selected opportunities), not by LIMIT 1
      const byLineage = scalar(h.storage, `
        SELECT COUNT(*) n FROM media_artifacts ma
        JOIN content_versions cv ON cv.id = ma.content_version_id
        JOIN content_briefs cb ON cb.id = cv.content_brief_id
        JOIN research_projects rp ON rp.id = cb.research_project_id
        JOIN opportunities o ON o.id = rp.opportunity_id
        WHERE o.status = 'HANDED_TO_RESEARCH'`);
      assert.equal(byLineage, 2, 'two successful opportunities => two media_artifacts rows');
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM media_artifacts'), 2, 'and no row exists outside those lineages');

      // 6. provenance is real: every recorded checksum equals the sha256 of the real file on disk
      for (const l of L) {
        assert.ok(l.artifact_path.startsWith(h.dir));
        assert.ok(fs.existsSync(l.artifact_path) && fs.statSync(l.artifact_path).size > 0);
        assert.equal(sha256(l.artifact_path), l.artifact_checksum, 'recorded checksum is the real file checksum');
      }
      assert.notEqual(L[0].artifact_path, L[1].artifact_path, 'two distinct artifact files');

      // consequence for the fresh proof: the REAL exactly-one selector refuses this database (unchanged rule)
      const sel = selectMediaArtifactForRetention(h.storage);
      assert.equal(sel.row, null, 'exactly-one retention selection fails closed with two rows');
      assert.ok(sel.reason, `refusal reason reported: ${sel.reason}`);

      assert.equal(h.llmCalls.unexpected, 0);
      assert.deepEqual(networkAttempts, []);
      assert.equal(h.adapter.calls.length, 0, 'SIMULATION: nothing published');
    });
  } finally { h.cleanup(); }
});

test('B. topK=2 but only one opportunity succeeds -> ONE media row, the run is not a two-opportunity success', async () => {
  const h = makeHarness({ noEvidenceFor: ['beta'] }); // Beta's research source returns no evidence (no exception)
  try {
    await withIsolation(async ({ networkAttempts }) => {
      const result = await h.invoke(2);
      assert.equal(result.discovery.stats.selected, 2, 'both were handed to research');
      const L = lineages(h.storage);
      assert.equal(L.length, 2);
      const alpha = L.find((l) => l.opportunity_title === FIXTURES.alpha.title);
      const beta = L.find((l) => l.opportunity_title === FIXTURES.beta.title);
      assert.ok(alpha.media_artifact_id && alpha.content_version_id, 'Alpha completed through media');
      assert.equal(beta.media_artifact_id, null, 'Beta produced no media artifact');
      assert.equal(beta.content_version_id, null, 'Beta never reached a brief/content version');
      assert.equal(beta.brief_id, null);
      assert.notEqual(beta.research_status, 'RESEARCH_COMPLETE', `Beta research did not complete (status ${beta.research_status})`);

      const complete = L.filter((l) => l.media_artifact_id);
      assert.equal(complete.length, 1);
      assert.notEqual(complete.length, result.discovery.stats.selected, 'media rows (1) != selected opportunities (2): partial success is visible');
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM media_artifacts'), 1);
      assert.equal(h.storage.get('SELECT content_version_id c FROM media_artifacts').c, alpha.content_version_id);

      // the real exactly-one selector accepts this one-row database and returns exactly Alpha's row
      const sel = selectMediaArtifactForRetention(h.storage);
      assert.equal(sel.row.content_version_id, alpha.content_version_id);
      assert.deepEqual(networkAttempts, []);
    });
  } finally { h.cleanup(); }
});

test('E. topK=1 with the same two candidates -> exactly one opportunity handed off and exactly ONE media row', async () => {
  const h = makeHarness();
  try {
    await withIsolation(async ({ networkAttempts }) => {
      const result = await h.invoke(1);
      assert.equal(result.discovery.stats.discovered, 2);
      assert.equal(result.discovery.stats.selected, 1);
      assert.equal(scalar(h.storage, `SELECT COUNT(*) n FROM opportunities WHERE status = 'HANDED_TO_RESEARCH'`), 1);
      assert.equal(scalar(h.storage, `SELECT COUNT(*) n FROM opportunities WHERE status = 'SCORED'`), 1, 'the other persisted as SCORED, unresearched');
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM research_projects'), 1);
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM media_artifacts'), 1);
      assert.ok(selectMediaArtifactForRetention(h.storage).row, 'exactly-one retention selection accepts it');
      assert.deepEqual(networkAttempts, []);
    });
  } finally { h.cleanup(); }
});

test('C. content versions are not shared across opportunities; the DB forbids two media rows per content version but does NOT forbid two content versions per Brief', async () => {
  const h = makeHarness();
  try {
    await withIsolation(async () => {
      await h.invoke(2);
      const L = lineages(h.storage);
      assert.equal(new Set(L.map((l) => l.content_version_id)).size, 2, 'pipeline created one content_version per Brief, never shared');
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM (SELECT content_brief_id FROM content_versions GROUP BY content_brief_id HAVING COUNT(*) > 1)'), 0);

      // Constraint probe (schema behaviour, NOT a pipeline path): a second media row for an existing content version.
      const row = h.storage.get('SELECT * FROM media_artifacts WHERE content_version_id = ?', [L[0].content_version_id]);
      const cols = Object.keys(row);
      const params = cols.map((c) => (c === 'id' ? crypto.randomUUID() : row[c]));
      assert.throws(
        () => h.storage.run(`INSERT INTO media_artifacts (${cols.join(',')}) VALUES (${cols.map(() => '?').join(',')})`, params),
        /UNIQUE constraint failed: media_artifacts\.content_version_id/
      );
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM media_artifacts'), 2, 'the rejected insert changed nothing');

      // Schema fact, inspected through PRAGMA (autoindex-safe). content_versions has exactly one unique index, the PRIMARY KEY on
      // id (an autoindex whose sqlite_master.sql is NULL). Nothing makes content_brief_id unique, so one-version-per-Brief is
      // application behaviour (createBrief inserts a content_versions row only when it inserts a new Brief), not a DB constraint.
      const cvUnique = uniqueIndexes(h.storage, 'content_versions');
      assert.deepEqual(cvUnique.map((i) => ({ columns: i.columns, origin: i.origin, partial: i.partial })), [{ columns: ['id'], origin: 'pk', partial: false }]);
      assert.equal(hasFullUnique(h.storage, 'content_versions', ['content_brief_id']), false, 'no unique index/constraint on content_versions(content_brief_id)');
      assert.deepEqual(cvUnique.filter((i) => i.columns.includes('content_brief_id')), [], 'no unique index of any shape (composite/partial included) involves content_brief_id');
      // Positive controls on the SAME detector and DB: the constraint that DID stop the second media row is found.
      assert.equal(hasFullUnique(h.storage, 'media_artifacts', ['content_version_id']), true, 'detector finds media_artifacts UNIQUE(content_version_id)');
      assert.equal(hasFullUnique(h.storage, 'scripts', ['content_brief_id', 'version']), true, 'detector finds the composite scripts UNIQUE(content_brief_id, version)');
    });
  } finally { h.cleanup(); }
});

// ============================================================================================================
test('C2. unique-index detector self-test: finds PK, column-level, table-level, composite and CREATE UNIQUE INDEX; the old LIKE query does not', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'topk2-detector-'));
  const db = new SqliteStorageDriver({ dbPath: path.join(dir, 'probe.db') }); // throwaway DB, never a pipeline DB
  try {
    db.run('CREATE TABLE t_table_level (id TEXT PRIMARY KEY, content_brief_id TEXT NOT NULL, UNIQUE (content_brief_id))');
    db.run('CREATE TABLE t_column_level (id TEXT PRIMARY KEY, content_brief_id TEXT NOT NULL UNIQUE)');
    db.run('CREATE TABLE t_composite (id TEXT PRIMARY KEY, content_brief_id TEXT NOT NULL, v INTEGER NOT NULL, UNIQUE (content_brief_id, v))');
    db.run('CREATE TABLE t_create_unique (id TEXT PRIMARY KEY, content_brief_id TEXT NOT NULL)');
    db.run('CREATE UNIQUE INDEX ux_t_create_unique ON t_create_unique(content_brief_id)');
    db.run('CREATE TABLE t_partial (id TEXT PRIMARY KEY, content_brief_id TEXT NOT NULL, live INTEGER NOT NULL)');
    db.run('CREATE UNIQUE INDEX ux_t_partial ON t_partial(content_brief_id) WHERE live = 1');
    db.run('CREATE TABLE t_plain (id TEXT PRIMARY KEY, content_brief_id TEXT NOT NULL)');
    db.run('CREATE INDEX ix_t_plain ON t_plain(content_brief_id)');

    const legacy = (t) => db.all(`SELECT name FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND sql LIKE '%UNIQUE%'`, [t]);
    const autoindexSqlIsNull = (t) => db.all(`SELECT sql FROM sqlite_master WHERE type = 'index' AND tbl_name = ? AND name LIKE 'sqlite_autoindex%'`, [t]).every((r) => r.sql === null);

    // table-level and column-level UNIQUE: detected via PRAGMA, invisible to the legacy query (their index SQL is NULL)
    for (const t of ['t_table_level', 't_column_level']) {
      assert.equal(hasFullUnique(db, t, ['content_brief_id']), true, `${t}: detected`);
      assert.equal(uniqueIndexes(db, t).find((i) => i.columns[0] === 'content_brief_id').origin, 'u', `${t}: reported as a UNIQUE-constraint autoindex`);
      assert.ok(autoindexSqlIsNull(t), `${t}: autoindex SQL is NULL`);
      assert.deepEqual(legacy(t), [], `${t}: the legacy sql LIKE '%UNIQUE%' query is blind to it`);
    }
    assert.equal(hasFullUnique(db, 't_create_unique', ['content_brief_id']), true, 'explicit CREATE UNIQUE INDEX detected');
    assert.equal(uniqueIndexes(db, 't_create_unique').find((i) => i.columns[0] === 'content_brief_id').origin, 'c');
    // composite: unique over (content_brief_id, v) does NOT make content_brief_id alone unique
    assert.equal(hasFullUnique(db, 't_composite', ['content_brief_id', 'v']), true);
    assert.equal(hasFullUnique(db, 't_composite', ['content_brief_id']), false, 'composite UNIQUE does not make one column unique');
    // partial unique index is reported but does not count as full uniqueness
    assert.deepEqual(uniqueIndexes(db, 't_partial').filter((i) => i.columns.includes('content_brief_id')).map((i) => i.partial), [true]);
    assert.equal(hasFullUnique(db, 't_partial', ['content_brief_id']), false, 'partial unique index is not full uniqueness');
    // non-unique index and bare tables: nothing unique on content_brief_id
    assert.equal(hasFullUnique(db, 't_plain', ['content_brief_id']), false);
    assert.deepEqual(uniqueIndexes(db, 't_plain').map((i) => i.columns), [['id']], 'only the PK autoindex');
  } finally { db.close(); fs.rmSync(dir, { recursive: true, force: true }); }
});

// ============================================================================================================
// D1-D3 each claim ONLY what they exercise. Not covered anywhere in this file: retry of Media/Production/Asset stages,
// provider-level (transport) failures, crash/restart mid-transaction, or concurrent writers.

test('D1. duplicate Brief request reuses the Brief; late Script regeneration is refused without LLM spend or row changes', async () => {
  const h = makeHarness();
  try {
    await withIsolation(async () => {
      await h.invoke(2);
      const before = lineages(h.storage).find((l) => l.opportunity_title === FIXTURES.alpha.title);
      const cvBefore = h.storage.get('SELECT * FROM content_versions WHERE id = ?', [before.content_version_id]);
      const mediaBefore = scalar(h.storage, 'SELECT COUNT(*) n FROM media_artifacts');

      // Brief: duplicate request WITHOUT regenerate returns the existing canonical Brief, no LLM call, no new rows.
      const briefCalls = h.llmCalls.brief;
      const dup = await createBrief({ storage: h.storage, researchProjectId: before.research_project_id, llmRouter: h.router, policy: briefPolicy });
      assert.equal(dup.created, false);
      assert.equal(dup.brief.id, before.brief_id);
      assert.equal(h.llmCalls.brief, briefCalls);

      // Script: the full entrypoint has already moved the content_version past SCRIPT_DRAFT, so a later
      // regeneration is refused before any LLM call. This protects fact-check/originality/QA results
      // bound to the original script_id. The allowed-window behavior is covered by script-regeneration-guard.test.js.
      const scriptCalls = h.llmCalls.script;
      const scriptsBefore = scalar(h.storage, 'SELECT COUNT(*) n FROM scripts WHERE content_brief_id = ?', [before.brief_id]);
      assert.equal(scriptsBefore, 1);
      const regen = await createScript({ storage: h.storage, contentBriefId: before.brief_id, llmRouter: h.router, policy: scriptPolicy, regenerate: true });
      assert.equal(regen.rejected, true, JSON.stringify(regen));
      assert.equal(regen.reason, 'REGENERATION_NOT_ALLOWED_AFTER_SCRIPT_DRAFT');
      assert.equal(regen.regenerated, false);
      assert.equal(h.llmCalls.script, scriptCalls, 'no LLM call may be spent on a refused regeneration');
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM scripts WHERE content_brief_id = ?', [before.brief_id]), 1);
      assert.deepEqual(h.storage.all('SELECT version FROM scripts WHERE content_brief_id = ? ORDER BY version', [before.brief_id]).map((r) => r.version), [1]);
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM content_versions'), 2, 'no new content_version');
      const cvAfter = h.storage.get('SELECT * FROM content_versions WHERE id = ?', [before.content_version_id]);
      assert.deepEqual(cvAfter, cvBefore, 'content_version is byte-for-byte unchanged');
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM media_artifacts'), mediaBefore, 'refused regeneration created no media row');
      assert.equal(scalar(h.storage, `SELECT COUNT(*) n FROM decision_log WHERE subject_id = ? AND decision = 'REJECTED' AND reason = 'REGENERATION_NOT_ALLOWED_AFTER_SCRIPT_DRAFT'`, [before.brief_id]), 1, 'refusal is audited');
    });
  } finally { h.cleanup(); }
});

test('D2. late Brief regeneration is refused after the full chain; no Brief/content/script/media row changes', async () => {
  const h = makeHarness();
  try {
    await withIsolation(async ({ networkAttempts }) => {
      await h.invoke(1); // one chain is enough: this test is about the late-regeneration guard
      const L0 = lineages(h.storage);
      assert.equal(L0.length, 1);
      const before = L0[0];
      const briefBefore = h.storage.get('SELECT * FROM content_briefs WHERE id = ?', [before.brief_id]);
      const cvBefore = h.storage.get('SELECT * FROM content_versions WHERE id = ?', [before.content_version_id]);
      const counts = () => ({
        briefs: scalar(h.storage, 'SELECT COUNT(*) n FROM content_briefs'), versions: scalar(h.storage, 'SELECT COUNT(*) n FROM content_versions'),
        scripts: scalar(h.storage, 'SELECT COUNT(*) n FROM scripts'), media: scalar(h.storage, 'SELECT COUNT(*) n FROM media_artifacts')
      });
      const countsBefore = counts();

      h.behavior.briefSuffix = ' [regenerated]'; // would make a replacement observable; still a provider-free stub
      const briefCalls = h.llmCalls.brief;
      const regen = await createBrief({ storage: h.storage, researchProjectId: before.research_project_id, llmRouter: h.router, policy: briefPolicy, regenerate: true });

      // The full entrypoint has already moved the content_version past BRIEF_CREATED. Overwriting the Brief
      // would invalidate script/fact-check/QA results bound to the old text. The allowed-window behavior is
      // covered by brief-regeneration-guard.test.js.
      assert.equal(regen.rejected, true, JSON.stringify(regen));
      assert.equal(regen.reason, 'BRIEF_REGENERATION_NOT_ALLOWED_AFTER_BRIEF_CREATED');
      assert.equal(regen.regenerated, false);
      assert.equal(regen.created, false);
      assert.equal(h.llmCalls.brief, briefCalls, 'no LLM call may be spent on a refused regeneration');
      const briefAfter = h.storage.get('SELECT * FROM content_briefs WHERE id = ?', [before.brief_id]);
      assert.deepEqual(briefAfter, briefBefore, 'Brief row is byte-for-byte unchanged');

      assert.deepEqual(counts(), countsBefore, 'no new Brief, content_version, script or media_artifacts row');
      const cvAfter = h.storage.get('SELECT * FROM content_versions WHERE id = ?', [before.content_version_id]);
      assert.deepEqual(cvAfter, cvBefore, 'the content_versions row is byte-for-byte unchanged (id, script_id, state, created_at)');
      assert.equal(h.storage.get('SELECT id i FROM media_artifacts').i, before.media_artifact_id, 'same media row');
      assert.equal(scalar(h.storage, `SELECT COUNT(*) n FROM decision_log WHERE subject_id = ? AND decision = 'REJECTED' AND reason = 'BRIEF_REGENERATION_NOT_ALLOWED_AFTER_BRIEF_CREATED'`, [before.research_project_id]), 1, 'refusal is audited');
      assert.equal(scalar(h.storage, `SELECT COUNT(*) n FROM decision_log WHERE subject_id = ? AND decision = 'REPLACED' AND reason = 'explicit_regeneration'`, [before.brief_id]), 0, 'no replacement was performed');
      assert.ok(selectMediaArtifactForRetention(h.storage).row, 'exactly-one selector still accepts the one row');
      assert.deepEqual(networkAttempts, []);
    });
  } finally { h.cleanup(); }
});

test('D3. failed-stage retry through the real runner: a Brief failure (Alpha) and a Script failure (Beta) are retried on a second invocation and create no extra rows', async () => {
  const h = makeHarness();
  try {
    await withIsolation(async ({ networkAttempts }) => {
      const maxBrief = briefPolicy?.generation?.max_attempts ?? 3;
      const maxScript = scriptPolicy?.generation?.max_attempts ?? 3;
      const retryRows = () => h.storage.all('SELECT subject_id, stage, attempt_count, quarantined_at FROM stage_retry_state ORDER BY stage');

      // ---- pass 1: the stubbed LLM returns unparseable output for Alpha's Brief and for Beta's Script (no provider, no exception)
      h.behavior.failBrief.add('alpha');
      h.behavior.failScript.add('beta');
      await h.invoke(2);
      const L1 = lineages(h.storage);
      const alpha1 = L1.find((l) => l.opportunity_title === FIXTURES.alpha.title);
      const beta1 = L1.find((l) => l.opportunity_title === FIXTURES.beta.title);
      assert.ok(alpha1.research_project_id && beta1.research_project_id, 'both researched');
      assert.equal(alpha1.brief_id, null, 'Alpha: failed Brief left no Brief');
      assert.equal(alpha1.content_version_id, null, 'Alpha: and no content_version');
      assert.ok(beta1.brief_id && beta1.content_version_id, 'Beta: Brief and content_version exist');
      assert.equal(beta1.content_state, 'BRIEF_CREATED', 'Beta: lifecycle did not advance past the failed Script stage');
      assert.equal(h.storage.get('SELECT script_id s FROM content_versions WHERE id = ?', [beta1.content_version_id]).s, null);
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM scripts'), 0, 'no Script row was persisted');
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM media_artifacts'), 0, 'nothing reached media');
      assert.equal(h.llmCalls.brief, maxBrief + 1, `Alpha's Brief was generated ${maxBrief}x (policy cap) + Beta's once`);
      assert.equal(h.llmCalls.script, maxScript, `Beta's Script was generated ${maxScript}x (policy cap)`);
      const r1 = retryRows();
      assert.deepEqual(r1.map((r) => [r.stage, r.subject_id, r.attempt_count, r.quarantined_at]).sort(),
        [['BRIEF', alpha1.research_project_id, 1, null], ['SCRIPT', beta1.brief_id, 1, null]].sort(), 'one recorded retryable attempt each, neither quarantined');
      assert.equal(selectMediaArtifactForRetention(h.storage).row, null, 'zero rows: the exactly-one selector refuses');

      // ---- pass 2: switches cleared; the opportunity source is EMPTY so Discovery adds nothing and only pending work is retried
      h.behavior.failBrief.clear(); h.behavior.failScript.clear();
      h.source.keys = [];
      const r2 = await h.invoke(2);
      assert.equal(r2.discovery.stats.discovered, 0);
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM opportunities'), 2, 'no re-discovered duplicates in this pass');
      const L2 = lineages(h.storage);
      assert.equal(L2.length, 2);
      for (const col of ['opportunity_id', 'research_project_id', 'brief_id', 'content_version_id', 'media_artifact_id']) {
        assert.equal(new Set(L2.map((l) => l[col])).size, 2, `${col}: complete and distinct`);
      }
      const alpha2 = L2.find((l) => l.opportunity_title === FIXTURES.alpha.title);
      const beta2 = L2.find((l) => l.opportunity_title === FIXTURES.beta.title);
      assert.equal(alpha2.research_project_id, alpha1.research_project_id, 'Alpha: same research project (retry, not redo)');
      assert.equal(beta2.brief_id, beta1.brief_id, 'Beta: same Brief');
      assert.equal(beta2.content_version_id, beta1.content_version_id, 'Beta: the SAME content_version carried on (no second one)');
      // exactly one of each per brief; no extra rows anywhere
      assert.equal(scalar(h.storage, 'SELECT COUNT(*) n FROM (SELECT content_brief_id FROM content_versions GROUP BY content_brief_id HAVING COUNT(*) > 1)'), 0);
      assert.deepEqual(['research_projects', 'content_briefs', 'content_versions', 'scripts', 'media_artifacts'].map((t) => scalar(h.storage, `SELECT COUNT(*) n FROM ${t}`)), [2, 2, 2, 2, 2]);
      assert.deepEqual(h.storage.all('SELECT version FROM scripts ORDER BY version').map((r) => r.version), [1, 1], 'each Script is version 1: the failed attempt consumed no version number');
      assert.ok(retryRows().every((r) => r.quarantined_at === null), 'nothing quarantined');
      for (const l of L2) {
        assert.ok(fs.existsSync(l.artifact_path) && sha256(l.artifact_path) === l.artifact_checksum, 'real file, recorded checksum matches');
      }
      // Same cardinality consequence as scenario A: two successful opportunities, two rows, selector fails closed.
      assert.equal(selectMediaArtifactForRetention(h.storage).row, null);
      assert.equal(h.llmCalls.unexpected, 0);
      assert.deepEqual(networkAttempts, []);
    });
  } finally { h.cleanup(); }
});

// ============================================================================================================
test('F. synthetic asset provenance is truthful; the real rights stage returns its genuine verdict; VERIFIED comes only from the labelled test fixture', async () => {
  const h = makeHarness();
  try {
    await withIsolation(async ({ networkAttempts }) => {
      await h.invoke(1);
      const cv = h.storage.get('SELECT id FROM content_versions').id;
      const assets = h.storage.all(`SELECT a.* FROM assets a JOIN asset_usages u ON u.asset_id = a.id WHERE u.content_version_id = ? ORDER BY a.id`, [cv]);
      assert.ok(assets.length >= 1);
      assert.equal(h.assetProvider.calls >= 1, true);
      // Observed behaviour of the REAL stage (not changed here): its eligibility check asks for a decision under the Pixabay policy
      // id, but an asset with no policy is recorded under policy_id 'unassigned', so such an asset is re-evaluated on every cycle the
      // runner offers it (each time: a new NOT_VERIFIED row and the cache reset to UNVERIFIED). The fixture therefore re-applies after
      // each real run. This test pins the real pattern instead of assuming exactly two decision rows.
      const runs = h.rights.real.length;
      assert.ok(runs >= 1);
      assert.equal(h.rights.fixture.length, runs * assets.length, 'exactly one fixture decision per real rights run per synthetic asset, nothing else');
      for (const a of assets) {
        assert.equal(a.origin, SYNTHETIC_ORIGIN);
        assert.equal(a.license, SYNTHETIC_LICENSE);
        assert.equal(a.provenance_notes.includes(SYNTHETIC_NOTES), true);
        assert.doesNotMatch([a.origin, a.license, a.provenance_notes, a.attribution_text, a.usage_restrictions].join(' | '), /pixabay|pexels/i, 'no external provider or license is claimed');
        assert.equal(a.provenance_notes.includes('provider=pixabay'), false);
        assert.ok(a.location.startsWith(h.dir), 'the file is a local test file');
        assert.equal(sha256(a.location), a.checksum, 'checksum is the real sha256 of the file');

        // decision history in insertion order: [real stage, fixture] repeated once per real run; the LAST row is the fixture
        const rows = h.storage.all('SELECT * FROM asset_verifications WHERE asset_id = ? ORDER BY rowid', [a.id]);
        assert.equal(rows.length, 2 * runs);
        for (let i = 0; i < rows.length; i += 2) {
          assert.equal(rows[i].decision, 'NOT_VERIFIED', 'real stage: no rights policy exists for this provider');
          assert.equal(rows[i].reason, 'no_policy_for_provider');
          assert.equal(rows[i].policy_id, 'unassigned');
          assert.equal(rows[i].verifier_type, 'automated');
          assert.equal(rows[i + 1].decision, 'VERIFIED');
          assert.equal(rows[i + 1].policy_id, FIXTURE_POLICY_ID);
          assert.equal(rows[i + 1].reason, FIXTURE_REASON);
          assert.equal(JSON.parse(rows[i + 1].evidence_fields_examined).fixture, true);
        }
        assert.equal(rows.some((r) => r.policy_id === 'pixabay'), false, 'the Pixabay policy was never applied');
        assert.equal(rows.filter((r) => r.decision === 'VERIFIED').every((r) => r.policy_id === FIXTURE_POLICY_ID), true, 'every VERIFIED row is the labelled fixture');
        assert.equal(rows.at(-1).policy_id, FIXTURE_POLICY_ID, 'the authoritative (latest) decision Final Compliance reads is the fixture');
        assert.equal(a.verification_status, 'VERIFIED', 'cache column reflects the fixture decision');
      }
      // the real stage ran and returned its genuine PROCESSED result with the NOT_VERIFIED verdict (the wrapper returns it untouched)
      for (const r of h.rights.real) {
        assert.equal(r.outcome, 'PROCESSED');
        assert.deepEqual(r.results.map((x) => [x.decision, x.reason]), assets.map(() => ['NOT_VERIFIED', 'no_policy_for_provider']));
      }
      assert.equal(h.llmCalls.unexpected, 0);
      assert.deepEqual(networkAttempts, []);
    });
  } finally { h.cleanup(); }
});
