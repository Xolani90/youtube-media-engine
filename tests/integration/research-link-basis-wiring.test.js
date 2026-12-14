import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { SqliteStorageDriver } from '../../src/storage/SqliteStorageDriver.js';
import { ResearchSourceProvider } from '../../src/research/ResearchSourceProvider.js';
import { runResearchProject } from '../../src/research/pipeline.js';
import { validateLinkBasis } from '../../src/compliance/provenanceBasis.js';
import researchPolicy from '../../config/research_policy.json' with { type: 'json' };
import { markTestTransport } from '../../src/network/ssrfGuard.js';

// ADR-0032 A1 wiring: the REAL research pipeline stamps basis, decision id and
// content hash on the links it writes, and the shared validator accepts them.

const URL_A = 'https://publisher-one.com/story';
const URL_B = 'https://publisher-two.org/pricing';
const TEXT_A = 'Google introduced the model with $2 per million input tokens.';
const TEXT_B = 'API pricing begins at two dollars for every million input tokens.';

class Provider extends ResearchSourceProvider {
  get id() { return 'scripted-stub'; }
  async healthCheck() { return true; }
  async discoverCandidates() { return { candidates: [URL_A, URL_B].map((url) => ({ url, title: 't', snippet: 's' })), failures: [] }; }
}
const router = {
  async complete({ prompt }) {
    let payload;
    if (prompt.includes('verifying ONE claim')) {
      payload = { result: 'SUPPORTS', quote: /SOURCE DOMAIN: publisher-two\.org/.test(prompt) ? TEXT_B : TEXT_A };
    } else {
      payload = prompt.includes(TEXT_B)
        ? [{ claim: TEXT_B, claim_type: 'FACT', is_load_bearing: true }]
        : [{ claim: 'Google introduced pricing of $2 per million input tokens.', claim_type: 'FACT', is_load_bearing: true }];
    }
    return { result: { text: JSON.stringify(payload), model: 's', inputTokens: 1, outputTokens: 1, estimatedCost: 0, isPaid: false }, providerUsed: 's' };
  }
};
const pages = { [URL_A]: TEXT_A, [URL_B]: TEXT_B };
const fetchImpl = markTestTransport(async (url) => ({ ok: true, status: 200, headers: { get: () => 'text/html' }, text: async () => `<html><body>${pages[url] ?? ''}</body></html>` }));

test('the real research pipeline writes basis-stamped links that the shared validator accepts', async () => {
  const dbPath = path.join(os.tmpdir(), `link-basis-${Date.now()}-${Math.random()}.db`);
  const storage = new SqliteStorageDriver({ dbPath });
  try {
    await storage.migrate();
    const opportunityId = crypto.randomUUID();
    storage.run(
      `INSERT INTO opportunities (id, title, source, discovered_at, status, opportunity_proposition) VALUES (?, 'T', 'rss', ?, 'HANDED_TO_RESEARCH', ?)`,
      [opportunityId, new Date().toISOString(), JSON.stringify({ subject: 'Gemini pricing', target_audience: 'devs', audience_problem: 'cost', core_question: 'What does the model cost?', gap: 'g', angle: 'a', differentiation: 'd', commercial_relevance: 'c', core_question_type: 'FACTUAL' })]
    );
    await runResearchProject({ storage, opportunityId, sourceProvider: new Provider(), llmRouter: router, policy: researchPolicy, classification: {}, fetchImpl });

    const links = storage.all('SELECT * FROM claim_sources');
    assert.ok(links.length >= 3, 'extraction links plus at least one verification link');
    assert.ok(links.every((l) => l.basis && l.basis_decision_id && l.source_content_sha256), 'no new link is written without a basis');
    assert.ok(links.some((l) => l.basis === 'EXTRACTION'));
    assert.ok(links.some((l) => l.basis === 'EVIDENCE_VERIFICATION' && l.role === 'corroborating'));
    for (const l of links) {
      const content = storage.get('SELECT content FROM sources WHERE id = ?', [l.source_id]).content;
      assert.equal(l.source_content_sha256, crypto.createHash('sha256').update(content, 'utf8').digest('hex'));
      const d = storage.get('SELECT stage, decision FROM decision_log WHERE id = ?', [l.basis_decision_id]);
      assert.equal(d.stage, l.basis === 'EXTRACTION' ? 'CLAIM_EXTRACTION' : 'EVIDENCE_VERIFICATION');
      assert.deepEqual(validateLinkBasis(storage, l), { ok: true, decisionId: l.basis_decision_id });
    }
  } finally {
    storage.close();
    for (const s of ['', '-wal', '-shm']) fs.rmSync(`${dbPath}${s}`, { force: true });
  }
});
