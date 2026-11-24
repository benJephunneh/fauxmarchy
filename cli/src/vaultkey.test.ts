import { describe, it } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  VAULT_TOKEN_GUEST_PATH,
  VAULT_BROKER_PORT,
  vaultTokenSource,
  isPlausibleToken,
  installVaultTokenCommand,
  generateToken,
} from './vaultkey.js';

function tmpHomeWith(file?: string, contents = '') {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'fx-vault-key-'));
  if (file) {
    fs.mkdirSync(path.dirname(path.join(home, file)), { recursive: true });
    fs.writeFileSync(path.join(home, file), contents);
  }
  return home;
}

describe('vaultkey', () => {
  it('is injected into tmpfs, not onto a disk image', () => {
    assert.equal(VAULT_TOKEN_GUEST_PATH, '/run/fauxmarchy/vault.token');
    assert.match(installVaultTokenCommand(), /install -D -m 0440 -o root -g omarchy \/dev\/stdin \/run\/fauxmarchy\/vault\.token/);
  });

  it('finds the token by the conventional path', () => {
    const home = tmpHomeWith('.config/fauxmarchy/vault.token', 'x');
    assert.equal(vaultTokenSource({}, home), path.join(home, '.config/fauxmarchy/vault.token'));
  });

  it('prefers an explicit token from the environment', () => {
    const home = tmpHomeWith('.config/fauxmarchy/vault.token', 'x');
    assert.equal(vaultTokenSource({ FX_VAULT_TOKEN: '/elsewhere/token' }, home), '/elsewhere/token');
  });

  it('returns null when the host has never set one up', () => {
    assert.equal(vaultTokenSource({}, tmpHomeWith()), null);
  });

  it('refuses text that is not one token, without quoting it', () => {
    assert.equal(isPlausibleToken(generateToken()), true);
    assert.equal(isPlausibleToken(''), false);
    assert.equal(isPlausibleToken('short'), false);
    assert.equal(isPlausibleToken('two lines\nof things'), false);
    assert.equal(isPlausibleToken('pasted $ console transcript with spaces'), false);
  });

  it('generates a token long enough to be worth calling a secret', () => {
    const a = generateToken();
    const b = generateToken();
    assert.equal(a.length, 44);
    assert.notEqual(a, b);
  });

  it('names the broker port the client expects', () => {
    assert.equal(VAULT_BROKER_PORT, 7788);
  });
});
