import assert from 'node:assert/strict';
import test from 'node:test';
import { SUPPORTING_UTILS } from './commands/build.js';

test('the guest artifact manifest includes the credential-fill helper', () => {
  assert.deepEqual(SUPPORTING_UTILS, [
    'cdp-eval.js',
    'cdp-input.js',
    'cdp-fill.js',
    'browser-harvest.js',
    'html-to-markdown.js',
  ]);
});
