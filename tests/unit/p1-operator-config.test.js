import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { checkP1OperatorConfig } from '../../src/discovery/p1/operatorConfigCheck.js';

function tmpConfig(label, obj) {
  const p = path.join(os.tmpdir(), `ame-p1cfg-${label}-${Date.now()}-${Math.random().toString(36).slice(2)}.json`);
  fs.writeFileSync(p, JSON.stringify(obj));
  return p;
}
function cleanup(...paths) {
  for (const p of paths) if (p) fs.rmSync(p, { force: true });
}

test('shipped empty configs: structurally valid but NOT live-ready (fail-closed)', () => {
  const report = checkP1OperatorConfig();
  assert.equal(report.ok, true);
  assert.equal(report.readyForLiveComplete, false);
  assert.equal(report.credibilityConfigured, false);
  assert.equal(report.classificationConfigured, false);
  assert.equal(report.feedCount, 0);
  assert.ok(report.checks.some((c) => c.id === 'credibility_config' && c.status === 'NOT_CONFIGURED'));
});

test('synthetic fully-populated configs: live-ready by structure (fixtures, not attestations)', () => {
  const cred = tmpConfig('cred', {
    rubricId: 'synthetic-rubric-v0',
    attestor: 'Synthetic Test Attestor',
    rules: [
      { host: 'wire.example', credibilityScore: 8, evidenceReference: 'synthetic-fixture', rubricAnchor: 'synthetic anchor 8' },
    ],
  });
  const cls = tmpConfig('cls', {
    configId: 'synthetic-classification-v0',
    attestor: 'Synthetic Test Attestor',
    rules: [{ ruleId: 'syn-gov-1', sourceType: 'GOV_REPORT', hosts: ['gov.example'] }],
  });
  const feeds = tmpConfig('feeds', {
    feeds: [
      { id: 'syn-wire', feedUrl: 'https://wire.example/feed.xml', hosts: ['wire.example'], publisher: 'Synthetic Wire', sourceTypeDeclared: 'RSS_FEED' },
      { id: 'syn-gov', feedUrl: 'https://gov.example/feed.xml', hosts: ['gov.example'], publisher: 'Synthetic Gov', sourceTypeDeclared: 'GOV_REPORT' },
    ],
  });
  try {
    const report = checkP1OperatorConfig({ credibilityPath: cred, classificationPath: cls, feedsPath: feeds });
    assert.equal(report.ok, true);
    assert.equal(report.readyForLiveComplete, true);
    assert.equal(report.feedCount, 2);
  } finally {
    cleanup(cred, cls, feeds);
  }
});

test('authoritative declaration without OD-12 rules is reported FAIL, not silently downgraded', () => {
  const feeds = tmpConfig('feeds', {
    feeds: [
      { id: 'syn-gov', feedUrl: 'https://gov.example/feed.xml', hosts: ['gov.example'], sourceTypeDeclared: 'GOV_REPORT' },
    ],
  });
  try {
    const report = checkP1OperatorConfig({ feedsPath: feeds });
    assert.equal(report.readyForLiveComplete, false);
    assert.ok(report.checks.some((c) => c.id === 'authoritative_declarations' && c.status === 'FAIL'));
  } finally {
    cleanup(feeds);
  }
});

test('structurally invalid config: ok=false with the loader error (never coerced)', () => {
  const bad = tmpConfig('bad', {
    rubricId: '',
    attestor: '',
    rules: [
      { host: 'wire.example', credibilityScore: 99, evidenceReference: '', rubricAnchor: '' },
    ],
  });
  try {
    const report = checkP1OperatorConfig({ credibilityPath: bad });
    assert.equal(report.ok, false);
    assert.ok(report.checks.some((c) => c.id === 'credibility_config' && c.status === 'FAIL'));
  } finally {
    cleanup(bad);
  }
});

test('inert example templates are structurally valid but visibly placeholders', () => {
  const dir = path.join(process.cwd(), 'config', 'examples');
  const credExample = JSON.parse(fs.readFileSync(path.join(dir, 'p1_credibility.example.json'), 'utf8'));
  assert.match(credExample.attestor, /REPLACE_WITH/);
  const report = checkP1OperatorConfig({
    credibilityPath: path.join(dir, 'p1_credibility.example.json'),
    classificationPath: path.join(dir, 'p1_source_classification.example.json'),
    feedsPath: path.join(dir, 'p1_discovery_feeds.example.json'),
  });
  // Templates are for copying, not for loading as shipped configs: the
  // shipped defaults must stay empty (asserted in the first test).
  assert.equal(report.ok, true);
  assert.equal(checkP1OperatorConfig().credibilityConfigured, false);
});
