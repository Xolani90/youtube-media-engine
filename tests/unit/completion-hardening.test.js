import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { CostTracker, BudgetExceededError, billingMonthStartIso } from '../../src/state/CostTracker.js';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const CONFIG_URL = pathToFileURL(path.join(REPO_ROOT, 'src', 'config', 'index.js')).href;

function loadConfigWith(envOverrides) {
  const env = { ...process.env };
  for (const [k, v] of Object.entries(envOverrides)) {
    if (v === undefined) delete env[k]; else env[k] = v;
  }
  return execFileSync(process.execPath, ['--input-type=module', '-e',
    `import(${JSON.stringify(CONFIG_URL)}).then(({ config }) => console.log(JSON.stringify({ runMode: config.runMode, maxDailySpend: config.costLimits.maxDailySpend, topK: config.discoveryTopK })))`],
    { env, stdio: ['ignore', 'pipe', 'pipe'] }).toString().trim();
}

test('config: invalid RUN_MODE fails load instead of persisting a bogus mode', () => {
  assert.throws(() => loadConfigWith({ RUN_MODE: 'banana' }), /RUN_MODE must be SIMULATION or LIVE/);
});

test('config: non-finite/negative cost limit fails load (NaN must never fail budgets open)', () => {
  for (const raw of ['abc', 'NaN', 'Infinity', '-1', '']) {
    assert.throws(() => loadConfigWith({ MAX_DAILY_SPEND: raw }), /MAX_DAILY_SPEND must be a finite non-negative number/, `MAX_DAILY_SPEND=${JSON.stringify(raw)}`);
  }
});

test('config: DISCOVERY_TOP_K must be a positive integer', () => {
  for (const raw of ['0', '-1', '1.5', 'abc', '', '   ', '1e3', ' 3', '3 ', '+3']) {
    assert.throws(() => loadConfigWith({ DISCOVERY_TOP_K: raw }), /DISCOVERY_TOP_K must be a positive integer/, `DISCOVERY_TOP_K=${JSON.stringify(raw)}`);
  }
});

test('config: DISCOVERY_TOP_K rejects overflow to Infinity (F-01, 400-digit case)', () => {
  for (const raw of ['9'.repeat(400), '9'.repeat(309)]) {
    assert.throws(() => loadConfigWith({ DISCOVERY_TOP_K: raw }), /DISCOVERY_TOP_K must be a positive integer/, `DISCOVERY_TOP_K=<${raw.length} digits> must be rejected, not parsed as Infinity`);
  }
});

test('config: DISCOVERY_TOP_K absent uses default 2; leading zeros preserved as before', () => {
  const absent = JSON.parse(loadConfigWith({ DISCOVERY_TOP_K: undefined }));
  assert.equal(absent.topK, 2);
  const padded = JSON.parse(loadConfigWith({ DISCOVERY_TOP_K: '007' }));
  assert.equal(padded.topK, 7);
});

test('config: valid RUN_MODE/cost/top-K values load', () => {
  const out = JSON.parse(loadConfigWith({ RUN_MODE: 'SIMULATION', MAX_DAILY_SPEND: '12.5', DISCOVERY_TOP_K: '3' }));
  assert.equal(out.runMode, 'SIMULATION');
  assert.equal(out.maxDailySpend, 12.5);
  assert.equal(out.topK, 3);
});

// F-09: timestamp-aware mock. CostTracker's daily/monthly queries are
// `WHERE timestamp >= ?` with params[0] = since ISO string, and its insert
// params[12] is the row timestamp. The previous mock ignored the timestamp
// entirely (summing every row), so month-window exclusion was untested.
function mockStorage() {
  const rows = [];
  return {
    rows,
    run(sql, params) { rows.push({ content_id: params[2], estimated_cost: params[9], timestamp: params[12] }); },
    get(sql, params) {
      let filt = rows;
      if (sql.includes('content_id = ?')) filt = rows.filter((r) => r.content_id === params[0]);
      else if (sql.includes('timestamp >=')) filt = rows.filter((r) => r.timestamp >= params[0]);
      const total = filt.reduce((s, r) => s + r.estimated_cost, 0);
      return { total };
    },
  };
}

// §5.5: billing month is Africa/Johannesburg (fixed), not host-local.
function localMonthStart(d = new Date()) {
  return new Date(billingMonthStartIso(d));
}

test('CostTracker: monthly ceiling is enforced (documented contract)', () => {
  const costs = new CostTracker(mockStorage(), {
    maxDailySpend: 1000, maxMonthlySpend: 5, maxCostPerContent: 100, maxCumulativeCostPerContent: 1000,
  });
  costs.record({ runId: 'r', contentId: 'c1', provider: 'p', estimatedCost: 4, isPaid: true });
  assert.throws(
    () => costs.record({ runId: 'r', contentId: 'c1', provider: 'p', estimatedCost: 2, isPaid: true }),
    BudgetExceededError,
  );
});

test('F-09: prev-month spend does not count toward the current monthly ceiling (timestamp-aware mock)', () => {
  const storage = mockStorage();
  const startIso = localMonthStart().toISOString();
  // Last instant before this (local) month: must be excluded.
  storage.rows.push({ content_id: 'prev-month-content', estimated_cost: 999, timestamp: new Date(localMonthStart().getTime() - 1).toISOString() });
  const costs = new CostTracker(storage, {
    maxDailySpend: 1000, maxMonthlySpend: 5, maxCostPerContent: 100, maxCumulativeCostPerContent: 1000,
  });
  assert.equal(costs.monthlySpend(startIso), 0);
  costs.record({ runId: 'r', contentId: 'c1', provider: 'p', estimatedCost: 4, isPaid: true });
  assert.equal(costs.monthlySpend(startIso), 4);
  assert.throws(
    () => costs.record({ runId: 'r', contentId: 'c1', provider: 'p', estimatedCost: 2, isPaid: true }),
    BudgetExceededError,
  );
});

test('F-09: first instant of month is inclusive (>= window start)', () => {
  const storage = mockStorage();
  const startIso = localMonthStart().toISOString();
  storage.rows.push({ content_id: 'c1', estimated_cost: 3, timestamp: startIso });
  storage.rows.push({ content_id: 'c1', estimated_cost: 100, timestamp: new Date(localMonthStart().getTime() - 1).toISOString() });
  const costs = new CostTracker(storage, {
    maxDailySpend: 1000, maxMonthlySpend: 1000, maxCostPerContent: 1000, maxCumulativeCostPerContent: 1000,
  });
  assert.equal(costs.monthlySpend(startIso), 3);
});

test('CostTracker: zero monthly budget rejects nonzero-cost calls like other ceilings', () => {
  const costs = new CostTracker(mockStorage(), {
    maxDailySpend: 1000, maxMonthlySpend: 0, maxCostPerContent: 100, maxCumulativeCostPerContent: 1000,
  });
  assert.throws(
    () => costs.record({ runId: 'r', contentId: 'c1', provider: 'p', estimatedCost: 1, isPaid: true }),
    /MAX_MONTHLY_SPEND is 0/,
  );
});
