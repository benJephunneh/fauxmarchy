import { test } from 'node:test';
import assert from 'node:assert/strict';
import { imageStamp, buildFromUrl } from './stamp.js';

// The stamp is what decides whether a baseline is still describing this machine.
// It read `meta.vm.sha256` once, which the manifest does not have, so the guest
// got a stamp of just the release name — identical across builds.

const manifest = {
  version: '4.5.0',
  omarchy_version: '4.5.0-3',
  image_url: 'https://nightly.omarchy.org/stable/4.5.0/479/omarchy-4.5.0.qcow2',
  image_sha256: 'dcb401aabf1b01bf3c983a1b048bcd0ac7d66e4f5a755acd9452bf66e18cd5c4',
};

test('stamp: names the release, the build and the image checksum', () => {
  assert.equal(imageStamp(manifest), '4.5.0-3 479 dcb401aabf1b');
});

test('stamp: a different upstream build changes the stamp', () => {
  const next = { ...manifest, image_url: manifest.image_url.replace('/479/', '/480/') };
  assert.notEqual(imageStamp(next), imageStamp(manifest));
});

test('stamp: a re-fetched image with the same name still differs by checksum', () => {
  const refetched = { ...manifest, image_sha256: 'aaaaaaaaaaaaaaaaaaaa' };
  assert.notEqual(imageStamp(refetched), imageStamp(manifest));
});

test('stamp: missing fields degrade to what is known rather than to nothing', () => {
  assert.equal(imageStamp({ version: '4.5.0' }), '4.5.0');
  assert.equal(imageStamp({}), 'unknown');
});

test('stamp: the build number comes from the pinned URL, both layouts', () => {
  assert.equal(buildFromUrl(manifest.image_url), '479');
  assert.equal(buildFromUrl('https://example.org/omarchy/479/omarchy-4.5.0.qcow2'), '479');
  assert.equal(buildFromUrl(undefined), '');
});
