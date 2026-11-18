import { test } from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'fs';
import { PINNED_IMAGE_MANIFEST, KERNEL_FILES } from './config.js';
import { sumsFor } from './commands/base.js';

// The pinned guest image is part of the build contract: a fresh install must
// fetch the same Omarchy the fork was developed against, not whatever
// `latest.json` happens to point at that morning. These fail loudly if someone
// repoints the pin at a channel manifest or edits it into incoherence.
interface Pin {
  version: string;
  channel: string;
  vm: { url: string; sha256: string; size: number; unpacked: string };
}

function readPin(): Pin {
  return JSON.parse(fs.readFileSync(PINNED_IMAGE_MANIFEST, 'utf8')) as Pin;
}

test('the image pin resolves to a file in the repo', () => {
  assert.ok(fs.existsSync(PINNED_IMAGE_MANIFEST), PINNED_IMAGE_MANIFEST);
});

test('the image pin names a concrete build, not a channel', () => {
  const pin = readPin();
  assert.match(pin.version, /^\d+\.\d+\.\d+$/);
  assert.match(pin.vm.url, /\/(stable|edge)\/\d+\.\d+\.\d+\/\d+\//);
  assert.doesNotMatch(pin.vm.url, /latest\.json/);
});

test('the image pin carries a checksum and a size', () => {
  const pin = readPin();
  assert.match(pin.vm.sha256, /^[0-9a-f]{64}$/);
  assert.ok(pin.vm.size > 1e9, 'an Omarchy image is gigabytes, not megabytes');
});

test('the unpacked kernel path sits beside the image it belongs to', () => {
  const pin = readPin();
  const imageDir = pin.vm.url.replace(/\/[^/]+$/, '/');
  assert.equal(pin.vm.unpacked, `${imageDir}unpacked/`);
});

// SHA256SUMS is what stops a stale vmlinuz from being booted beside a current
// disk. These cover the parser rather than the download.
const H = (c: string) => c.repeat(64);

test('SHA256SUMS entries are matched by file name', () => {
  const text = [
    `${H('a')}  vmlinuz`,
    `${H('b')} *initrd`,
    `${H('c')}  unpacked/cmdline`,
    'not a checksum line',
  ].join('\n');
  const { found, missing } = sumsFor(text, KERNEL_FILES);
  assert.deepEqual(missing, []);
  assert.equal(found.vmlinuz, H('a'), 'plain two-space form');
  assert.equal(found.initrd, H('b'), 'binary-mode asterisk form');
  assert.equal(found.cmdline, H('c'), 'path-prefixed name');
});

test('a kernel file with no checksum is reported, not assumed good', () => {
  const { found, missing } = sumsFor(`${H('a')}  vmlinuz`, KERNEL_FILES);
  assert.deepEqual(missing.sort(), ['cmdline', 'initrd']);
  assert.equal(found.vmlinuz, H('a'));
});

test('uppercase digests and trailing whitespace are normalised', () => {
  const { found } = sumsFor(`${H('d').toUpperCase()}  vmlinuz   \r\n`, ['vmlinuz']);
  assert.equal(found.vmlinuz, H('d'));
});
