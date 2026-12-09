import { test } from 'node:test';
import assert from 'node:assert/strict';
import { fauxmarchyEnv } from './identity.js';

test('canonical host settings override legacy names without losing compatibility', () => {
  assert.equal(fauxmarchyEnv('AGENTS_DIR', {}), undefined);
  assert.equal(fauxmarchyEnv('AGENTS_DIR', { OPEN_COMPUTER_AGENTS_DIR: '/old' }), '/old');
  assert.equal(fauxmarchyEnv('AGENTS_DIR', { FAUXMARCHY_AGENTS_DIR: '/new', OPEN_COMPUTER_AGENTS_DIR: '/old' }), '/new');
  assert.equal(fauxmarchyEnv('AGENTS_DIR', { FAUXMARCHY_AGENTS_DIR: '', OPEN_COMPUTER_AGENTS_DIR: '/old' }), '');
  assert.equal(fauxmarchyEnv('AGENTMAIL_KEY', { OPEN_COMPUTER_AGENTMAIL_KEY: '/legacy-key' }), '/legacy-key');
  assert.equal(fauxmarchyEnv('SSH_CONFIG', { FAUXMARCHY_SSH_CONFIG: '/new' }), '/new');
});
