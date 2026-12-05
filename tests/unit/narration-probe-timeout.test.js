import test from 'node:test';
import assert from 'node:assert/strict';
import { resolveNarrationProbeTimeoutMs } from '../../src/media/narration.js';

test('defaults to 30000 when NARRATION_PROBETIMEOUT_MS is unset', () => {
  assert.equal(resolveNarrationProbeTimeoutMs({}), 30000);
});

test('defaults to 30000 when NARRATION_PROBETIMEOUT_MS is blank', () => {
  assert.equal(resolveNarrationProbeTimeoutMs({ NARRATION_PROBETIMEOUT_MS: '' }), 30000);
});

test('defaults to 30000 when NARRATION_PROBETIMEOUT_MS is whitespace only', () => {
  assert.equal(resolveNarrationProbeTimeoutMs({ NARRATION_PROBETIMEOUT_MS: '   ' }), 30000);
});

test('honors a valid custom integer override', () => {
  assert.equal(resolveNarrationProbeTimeoutMs({ NARRATION_PROBETIMEOUT_MS: '5000' }), 5000);
});

test('rejects zero', () => {
  assert.throws(() => resolveNarrationProbeTimeoutMs({ NARRATION_PROBETIMEOUT_MS: '0' }), /NARRATION_PROBETIMEOUT_MS must be a positive integer/);
});

test('rejects negative value', () => {
  assert.throws(() => resolveNarrationProbeTimeoutMs({ NARRATION_PROBETIMEOUT_MS: '-5' }), /NARRATION_PROBETIMEOUT_MS must be a positive integer/);
});

test('rejects fractional value', () => {
  assert.throws(() => resolveNarrationProbeTimeoutMs({ NARRATION_PROBETIMEOUT_MS: '5.5' }), /NARRATION_PROBETIMEOUT_MS must be a positive integer/);
});

test('rejects non-numeric value', () => {
  assert.throws(() => resolveNarrationProbeTimeoutMs({ NARRATION_PROBETIMEOUT_MS: 'abc' }), /NARRATION_PROBETIMEOUT_MS must be a positive integer/);
});

test('rejects value exceeding 2147483647', () => {
  assert.throws(() => resolveNarrationProbeTimeoutMs({ NARRATION_PROBETIMEOUT_MS: '2147483648' }), /NARRATION_PROBETIMEOUT_MS must be a positive integer/);
});

test('rejects Infinity', () => {
  assert.throws(() => resolveNarrationProbeTimeoutMs({ NARRATION_PROBETIMEOUT_MS: 'Infinity' }), /NARRATION_PROBETIMEOUT_MS must be a positive integer/);
});

test('rejects NaN', () => {
  assert.throws(() => resolveNarrationProbeTimeoutMs({ NARRATION_PROBETIMEOUT_MS: 'NaN' }), /NARRATION_PROBETIMEOUT_MS must be a positive integer/);
});
