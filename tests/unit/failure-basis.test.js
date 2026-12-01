import { test } from 'node:test';
import assert from 'node:assert/strict';
import { failureBasis, classifyFailureDetail, classifyProviderError, RESEARCH_FAILURE_NATURE as NATURE } from '../../src/research/researchFailure.js';

const wrap = (...failures) => Object.assign(new Error('All eligible LLM providers failed.'), { failures });

test('direct TimeoutError / AbortError DOMException: name wins over numeric code 23 / 20', () => {
  assert.equal(failureBasis(new DOMException('x', 'TimeoutError'), 'extraction'), 'extraction:TimeoutError');
  assert.equal(failureBasis(new DOMException('x', 'AbortError'), 'extraction'), 'extraction:AbortError');
});
test('router-wrapped TimeoutError keeps the name', () => {
  assert.equal(failureBasis(wrap({ id: 'g', name: 'TimeoutError', code: 23, status: null, causeCode: null }), 'extraction'), 'extraction:TimeoutError');
});
test('HTTP status has top priority', () => {
  assert.equal(failureBasis({ status: 503, code: 'ECONNRESET', name: 'TimeoutError' }, 'x'), 'x:503');
  assert.equal(failureBasis({ status: null, code: 'ECONNRESET' }, 'x'), 'x:ECONNRESET');
});
test('status decision: only integers 100-599 are HTTP statuses; others fall through (documented, tested)', () => {
  for (const status of [100, 429, 503, 599]) assert.equal(failureBasis({ status, code: 'X' }, 'p'), `p:${status}`);
  for (const status of [0, 20, 23, 99, 600, 1.5, '503', NaN, null, undefined]) assert.equal(failureBasis({ status, name: 'TimeoutError', code: 23 }, 'p'), 'p:TimeoutError', `status ${String(status)} is not an HTTP status`);
});
test('string code > string causeCode > string cause.code', () => {
  assert.equal(failureBasis({ code: 'A', causeCode: 'B', cause: { code: 'C' } }, 'p'), 'p:A');
  assert.equal(failureBasis({ causeCode: 'B', cause: { code: 'C' } }, 'p'), 'p:B');
  assert.equal(failureBasis({ cause: { code: 'UND_ERR_SOCKET' } }, 'p'), 'p:UND_ERR_SOCKET');
  assert.equal(failureBasis({ code: 'X', status: null, causeCode: 'ECONNREFUSED' }, 'extraction'), 'extraction:X');
});
test('string network codes preserved', () => {
  for (const c of ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'UND_ERR_CONNECT_TIMEOUT']) assert.equal(failureBasis({ code: c }, 'e'), `e:${c}`);
});
test('generic Error name does not hide a structured code', () => {
  assert.equal(failureBasis(Object.assign(new Error('m'), { cause: { code: 'ECONNRESET' } }), 'e'), 'e:ECONNRESET');
  assert.equal(failureBasis(Object.assign(new Error('m'), { code: 'EPIPE' }), 'e'), 'e:EPIPE');
});
test('numeric codes are only a last resort, after a specific name', () => {
  assert.equal(failureBasis({ name: 'Error', code: 7 }, 'e'), 'e:7');
  assert.equal(failureBasis({ name: 'Error', causeCode: 9 }, 'e'), 'e:9');
  assert.equal(failureBasis({ name: 'Error', cause: { code: 11 } }, 'e'), 'e:11');
  assert.equal(failureBasis({ name: 'CustomErr', code: 7 }, 'e'), 'e:CustomErr');
});
test('existing output compatibility, dedupe, 120-char bound', () => {
  assert.equal(failureBasis({ status: 503 }, 'contradiction'), 'contradiction:503');
  assert.equal(failureBasis(new Error('m'), 'e'), 'e:Error');
  assert.equal(failureBasis(wrap({ status: 503 }, { status: 503 }, { code: 'ECONNRESET' }), 'e'), 'e:503,ECONNRESET');
  const many = wrap(...Array.from({ length: 40 }, (_, i) => ({ code: `CODE_NUMBER_${i}` })));
  assert.equal(failureBasis(many, 'e').length, 120);
});
test('null / undefined / malformed details never throw', () => {
  for (const v of [null, undefined, 'str', 42, {}, wrap(null), wrap(undefined, 5, 'x'), { failures: [] }, { name: 5, code: {}, cause: 'x' }])
    assert.doesNotThrow(() => failureBasis(v, 'e'));
  assert.equal(failureBasis(null, 'e'), 'e:unknown');
  assert.equal(failureBasis(wrap(null), 'e'), 'e:unknown');
  assert.equal(failureBasis({ name: 5, code: {} }, 'e'), 'e:unknown');
});
test('classification unchanged: TimeoutError TRANSIENT, AbortError UNCLASSIFIED', () => {
  assert.equal(classifyFailureDetail({ name: 'TimeoutError', code: 23 }), NATURE.TRANSIENT);
  assert.equal(classifyFailureDetail({ name: 'AbortError', code: 20 }), NATURE.UNCLASSIFIED);
  assert.equal(classifyProviderError(new DOMException('x', 'AbortError')), NATURE.UNCLASSIFIED);
});
