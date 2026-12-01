import { test } from 'node:test';
import assert from 'node:assert/strict';
import { contrastDecision, buildFitCases, summarizeCases, summarizePicks, MIN_DESCRIPTIONS } from '../../src/asset-provisioning/sceneFit.js';

test('own description strictly highest -> accept with a positive raw margin', () => {
  const d = contrastDecision([0.1, 0.4, 0.2], 1);
  assert.equal(d.accept, true); assert.equal(d.rank, 1); assert.ok(Math.abs(d.margin - 0.2) < 1e-12);
});

test('another description fits better -> reject, rank and negative raw margin reported', () => {
  const d = contrastDecision([0.5, 0.4, 0.2], 1);
  assert.equal(d.accept, false); assert.equal(d.reason, 'another_description_fits_better'); assert.equal(d.rank, 2); assert.ok(Math.abs(d.margin + 0.1) < 1e-12);
});

test('a positive margin below the old six-decimal cutoff is accepted and reported unrounded', () => {
  const d = contrastDecision([0.3, 0.3000002, 0.1], 1);
  assert.equal(d.accept, true);
  assert.equal(d.reason, 'own_description_wins');
  assert.equal(d.rank, 1);
  assert.ok(d.margin > 0);
  assert.ok(Math.abs(d.margin - 2e-7) < 1e-15);
});

test('an exact tie is a rejection (no evidence the scene fits)', () => {
  const d = contrastDecision([0.3, 0.3, 0.1], 0);
  assert.equal(d.accept, false); assert.equal(d.margin, 0);
});

test('fails closed: too few descriptions, bad index, NaN/null scores', () => {
  assert.equal(contrastDecision([0.1, 0.2], 0).reason, 'too_few_descriptions');
  assert.equal(MIN_DESCRIPTIONS, 3);
  assert.equal(contrastDecision([0.1, 0.2, 0.3], 3).reason, 'bad_own_index');
  assert.equal(contrastDecision([0.1, NaN, 0.3], 0).reason, 'unscored');
  assert.equal(contrastDecision([0.1, null, 0.3], 0).reason, 'unscored');
  assert.equal(contrastDecision(null, 0).accept, false);
});

test('the decision does not depend on the absolute scale of the scores', () => {
  const a = contrastDecision([0.1, 0.4, 0.2], 1); const b = contrastDecision([1.1, 1.4, 1.2], 1);
  assert.equal(a.accept, b.accept);
});

const descriptions = ['red barn in a field', 'city street at night', 'bowl of fruit'];
const items = [
  { itemId: 'S1', kind: 'positive', split: 'heldout', description: descriptions[0], candidates: [{ candidateId: 'S1-A' }, { candidateId: 'S1-B' }] },
  { itemId: 'S2', kind: 'positive', split: 'heldout', description: descriptions[1], candidates: [{ candidateId: 'S2-A' }] },
  { itemId: 'X1', kind: 'cross', split: 'heldout', description: descriptions[2], candidates: [{ candidateId: 'S1-A' }] },
  { itemId: 'N1', kind: 'nearmiss', split: 'calibration', description: descriptions[2], candidates: [{ candidateId: 'N1-A' }] }
];
const judgments = { items: {
  S1: { relevant: ['S1-A'], noneSuitable: false }, S2: { relevant: [], noneSuitable: true },
  X1: { relevant: [], noneSuitable: true }, N1: { relevant: ['N1-A'], noneSuitable: false }
} };
const rows = { 'S1-A': [0.5, 0.1, 0.2], 'S1-B': [0.1, 0.4, 0.2], 'S2-A': [0.1, 0.6, 0.2], 'N1-A': [0.9, 0.1, 0.2] };

test('buildFitCases: labels from judgments, contaminated non-positive items skipped, unscored reported', () => {
  const { cases, contaminated, unscored } = buildFitCases({ items, judgments, descriptions, scoreFor: (id) => rows[id] ?? null });
  assert.deepEqual(contaminated, ['N1']);
  assert.deepEqual(unscored, []);
  assert.equal(cases.length, 4);
  const byKey = Object.fromEntries(cases.map((c) => [`${c.itemId}/${c.candidateId}`, c]));
  assert.equal(byKey['S1/S1-A'].accepted, true); assert.equal(byKey['S1/S1-A'].relevant, true);
  assert.equal(byKey['S1/S1-B'].accepted, false); assert.equal(byKey['S1/S1-B'].relevant, false);
  assert.equal(byKey['S2/S2-A'].accepted, true); assert.equal(byKey['S2/S2-A'].relevant, false); // a false acceptance
  assert.equal(byKey['X1/S1-A'].accepted, false); // description 3 does not win for the barn image
});

test('summarizeCases and summarizePicks count false acceptance, false rejection and unfilled scenes', () => {
  const { cases } = buildFitCases({ items, judgments, descriptions, scoreFor: (id) => rows[id] ?? null });
  const s = summarizeCases(cases);
  assert.deepEqual(s.falseAcceptance, { count: 1, of: 3, rate: 0.333 });
  assert.deepEqual(s.falseRejection, { count: 0, of: 1, rate: 0 });
  const p = summarizePicks(cases);
  assert.equal(p.eligibleItems, 1); assert.equal(p.filled.count, 1); assert.equal(p.correctPick.count, 1);
});

test('summaries over no data report null rates, never NaN', () => {
  const s = summarizeCases([]); assert.equal(s.falseRejection.rate, null); assert.equal(s.falseAcceptance.rate, null);
  assert.equal(summarizePicks([]).filled.rate, null);
});

test('an unknown description is a hard error, not a silent skip', () => {
  assert.throws(() => buildFitCases({ items: [{ ...items[0], description: 'nope' }], judgments, descriptions, scoreFor: () => [1, 2, 3] }), /not in the description list/);
});

test('unscored relevant candidates stay eligible but unfilled', () => {
  const one = {
    items: [{ itemId: 'U1', kind: 'positive', split: 'heldout', description: descriptions[0], candidates: [{ candidateId: 'U-MISSING' }] }],
    judgments: { items: { U1: { relevant: ['U-MISSING'], noneSuitable: false } } },
    descriptions,
    scoreFor: () => null
  };
  const { cases, unscored } = buildFitCases(one);
  assert.deepEqual(unscored, ['U1/U-MISSING']);
  assert.equal(cases.length, 1);
  assert.equal(cases[0].relevant, true);
  assert.equal(cases[0].accepted, false);
  assert.equal(cases[0].reason, 'unscored');
  assert.equal(cases[0].margin, null);
  assert.deepEqual(summarizePicks(cases), {
    eligibleItems: 1,
    filled: { count: 0, of: 1, rate: 0 },
    correctPick: { count: 0, of: 0, rate: null }
  });
  assert.deepEqual(summarizeCases(cases).falseRejection, { count: 1, of: 1, rate: 1 });
});
