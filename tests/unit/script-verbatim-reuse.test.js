import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  validateScriptOriginalityAgainstClaims, verbatimCopiedRatio, validateSectionFigures, VERBATIM_DEFAULTS
} from '../../src/script/claims.js';

// Regression for the fresh autonomous run ame-fresh-chain-wNtYWE (2026-11-07):
// 180 of 275 script words (65%) were 8+-word runs copied from the sources,
// because every section restated its claim -- itself a source sentence --
// word for word. The claim and section texts below are that run's real data
// (claims keep their U+2011 non-breaking hyphens and extraction residue).

const C1 = 'GPT‑6 Cyber delivers major gains on key cybersecurity benchmarks over GPT‑5.6 Cyber, including a 51% relative improvement on ExploitGym and a step function improvement when tested on staying within scope.” reads the announcement .';
const C2 = 'On ExploitGym, which tests whether models can exploit a specified vulnerability in a remote target, GPT‑6 Cyber scores 48.5%, about 16 percentage points higher than GPT‑5.6 Cyber’s 32.1%.';
const C3 = 'GPT‑6 Cyber reproduced 1,724 vulnerabilities and developed working exploits for 948—more than five times the 166 exploited by GPT‑5.6 Sol using the same research harness.';
const claims = new Map([['c1', C1], ['c2', C2], ['c3', C3]]);

const RUN_SECTION_1 = 'GPT-6 Cyber delivers major gains on key cybersecurity benchmarks over GPT-5.6 Cyber, including a 51% relative improvement on ExploitGym and a step function improvement when tested on staying within scope. On ExploitGym, which tests whether models can exploit a specified vulnerability in a remote target, GPT-6 Cyber scores 48.5%, about 16 percentage points higher than GPT-5.6 Cyber\'s 32.1%.';
const RUN_SECTION_2 = 'GPT-6 Cyber reproduced 1,724 vulnerabilities and developed working exploits for 948—more than five times the 166 exploited by GPT-5.6 Sol using the same research harness.';
const PARAPHRASE_1 = 'Compared with GPT-5.6 Cyber, the new model posts a 51% relative gain on ExploitGym, a benchmark where an AI has to break into a named flaw on a remote machine. Its score climbs to 48.5% from 32.1%, roughly 16 points, and it is markedly better at staying inside the systems it was cleared to test.';
const PARAPHRASE_2 = 'Using one shared research setup, the model recreated 1,724 known flaws and wrote working attacks for 948 of them, over five times the 166 managed by GPT-5.6 Sol.';

const script = (sections, extra = {}) => ({
  hook: 'Can an AI find serious security holes on its own, and still respect the limits it is given?',
  narrative: 'OpenAI says its newest security model is far stronger at offensive testing than the last one.',
  counterpoints: 'Stronger attack skills make dependable guardrails more important, not less.',
  conclusion: 'The numbers point to a big jump in capability, which is exactly why scope controls matter.',
  sections,
  ...extra
});

test('the real section from the fresh run is rejected as verbatim claim text', () => {
  const r = validateScriptOriginalityAgainstClaims(script([{ heading: 'Benchmarks', content: RUN_SECTION_1, claim_ids: ['c1', 'c2'] }]), claims);
  assert.equal(r.valid, false);
  assert.match(r.reason, /^VERBATIM_CLAIM_TEXT_SECTION_1_\d+PCT$/);
  assert.ok(verbatimCopiedRatio(RUN_SECTION_1, [C1, C2]) > 0.9, 'Unicode hyphens/quotes and thousands separators do not hide the copy');
  assert.equal(validateScriptOriginalityAgainstClaims(script([{ heading: 'x', content: RUN_SECTION_2, claim_ids: ['c3'] }]), claims).valid, false);
});

test('a faithful restatement that keeps every figure passes this guard and the figure guard', () => {
  const sections = [
    { heading: 'Benchmarks', content: PARAPHRASE_1, claim_ids: ['c1', 'c2'] },
    { heading: 'Exploits', content: PARAPHRASE_2, claim_ids: ['c3'] }
  ];
  assert.deepEqual(validateScriptOriginalityAgainstClaims(script(sections), claims), { valid: true, reason: null });
  assert.deepEqual(validateSectionFigures(sections, claims), { valid: true, reason: null }, 'no figure was lost or invented');
});

test('hook / narrative / counterpoints / conclusion are checked against all eligible claims', () => {
  const sections = [{ heading: 'Benchmarks', content: PARAPHRASE_1, claim_ids: ['c1', 'c2'] }];
  const r = validateScriptOriginalityAgainstClaims(script(sections, { conclusion: RUN_SECTION_2 }), claims);
  assert.equal(r.valid, false);
  assert.match(r.reason, /^VERBATIM_CLAIM_TEXT_CONCLUSION_/);
});

test('threshold semantics: short shared phrases and names are allowed; policy can tune both numbers', () => {
  // Shares a 7-word run and the names/figures, never an 8-word run.
  const near = 'ExploitGym tests whether models can exploit a remote target; the new model scores 48.5%.';
  assert.equal(verbatimCopiedRatio(near, [C2]), 0);
  assert.equal(validateScriptOriginalityAgainstClaims(script([{ heading: 'x', content: near, claim_ids: ['c2'] }]), claims).valid, true);
  // A stricter policy (shorter runs) rejects it; a looser ratio admits the real copy.
  assert.equal(validateScriptOriginalityAgainstClaims(script([{ heading: 'x', content: near, claim_ids: ['c2'] }]), claims, { min_run_words: 4 }).valid, false);
  assert.equal(validateScriptOriginalityAgainstClaims(script([{ heading: 'x', content: RUN_SECTION_2, claim_ids: ['c3'] }]), claims, { max_copied_ratio: 1 }).valid, true);
  assert.deepEqual(VERBATIM_DEFAULTS, { min_run_words: 8, max_copied_ratio: 0.25 });
});

test('a section whose claim text is unavailable is skipped, never rejected', () => {
  assert.equal(validateScriptOriginalityAgainstClaims(script([{ heading: 'x', content: RUN_SECTION_2, claim_ids: ['missing'] }]), claims).valid, true);
});

test('the shipped script policy carries the same thresholds the validator defaults to', () => {
  const policy = JSON.parse(fs.readFileSync(new URL('../../config/script_policy.json', import.meta.url), 'utf8'));
  assert.deepEqual(policy.verbatim_reuse, { ...VERBATIM_DEFAULTS });
});
