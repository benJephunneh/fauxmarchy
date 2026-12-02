import { test } from 'node:test';
import assert from 'node:assert/strict';
import { parseSize, usedPercent, gib } from './volume.js';

const G = 1024 * 1024 * 1024;

test('parseSize: absolute sizes, deltas, and a bare number as GiB', () => {
  assert.equal(parseSize('24G', 16 * G), 24 * G);
  assert.equal(parseSize('16', 20 * G), 16 * G);
  assert.equal(parseSize('512M', 16 * G), 512 * 1024 * 1024);
  assert.equal(parseSize('+1G', 16 * G), 17 * G);
  assert.equal(parseSize('-1G', 16 * G), 15 * G);
  assert.equal(parseSize('+0.5G', 16 * G), 16 * G + G / 2);
});

test('parseSize: refuses anything that is not a size', () => {
  for (const bad of ['', 'big', '1X', '1 G', '+', '--1G', '1G2']) {
    assert.throws(() => parseSize(bad, 16 * G), /invalid size/, bad);
  }
});

test('usedPercent: null in, null out; never divides by zero', () => {
  assert.equal(usedPercent(null, 16 * G), null);
  assert.equal(usedPercent(8 * G, null), null);
  assert.equal(usedPercent(8 * G, 0), null);
  assert.equal(usedPercent(8 * G, 16 * G), 50);
  assert.equal(usedPercent(15 * G, 16 * G), 94);
});

test('gib: one decimal, so 15.58 GiB does not read as 16', () => {
  assert.equal(gib(16 * G), '16.0');
  assert.equal(gib(16729894912), '15.6');
});
