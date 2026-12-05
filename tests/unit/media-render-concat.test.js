import { test } from 'node:test';
import assert from 'node:assert/strict';
import { buildConcatList } from '../../src/media/render.js';

const seg = (overrides) => ({
  location: '/media/clip.mp4',
  duration_seconds: 2.5,
  asset_type: 'image',
  ...overrides
});

test('concat list repeats the final still image without a duration (demuxer quirk)', () => {
  const lines = buildConcatList([seg({ location: '/a.png' }), seg({ location: '/b.png' })]).trimEnd().split('\n');
  assert.deepEqual(lines, [
    "file '/a.png'",
    'duration 2.5',
    "file '/b.png'",
    'duration 2.5',
    "file '/b.png'"
  ]);
});

test('concat list does not repeat a final video_clip (its own duration is authoritative)', () => {
  const lines = buildConcatList([seg({ location: '/a.png' }), seg({ location: '/b.mp4', asset_type: 'video_clip' })]).trimEnd().split('\n');
  assert.deepEqual(lines, [
    "file '/a.png'",
    'duration 2.5',
    "file '/b.mp4'",
    'duration 2.5'
  ]);
});

test('concat list does not repeat a final pre-rendered motion clip', () => {
  const lines = buildConcatList([seg({ location: '/a.png' }), seg({ location: '/motion.mp4', pre_rendered: true })]).trimEnd().split('\n');
  assert.deepEqual(lines, [
    "file '/a.png'",
    'duration 2.5',
    "file '/motion.mp4'",
    'duration 2.5'
  ]);
});

test('concat list escapes single quotes in paths', () => {
  const lines = buildConcatList([seg({ location: "/media/it's.png" })]).trimEnd().split('\n');
  assert.equal(lines[0], "file '/media/it'\\''s.png'");
});

test('concat list rejects an empty timeline', () => {
  assert.throws(() => buildConcatList([]), /at least one visual timing segment/);
});
