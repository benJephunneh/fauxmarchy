import * as crypto from 'crypto';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { spawnSync } from 'child_process';

export interface RecipeEntry {
  area: string;
  key: string;
  value: unknown;
  why: string;
  verify: string | null;
  artifact: string | null;
}

export interface RecipeManifest {
  format: 'fauxmarchy-shareable-recipe';
  version: 1;
  id: string;
  name: string;
  entries: RecipeEntry[];
  artifacts: string[];
}

const FORMAT = 'fauxmarchy-shareable-recipe';
const SECRET_KEY = /^(password|passwd|pass|token|secret|api[_-]?key|apikey|auth|authorization|cookie|session[_-]?token|private[_-]?key)$/i;
const SECRET_VALUE = [
  /\b(?:sk|pk|am|pds|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];

function digest(file: string): string {
  return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex');
}

function containsSecret(value: unknown, key = 'value'): boolean {
  if (typeof value === 'string') return SECRET_KEY.test(key) || SECRET_VALUE.some((re) => re.test(value));
  if (Array.isArray(value)) return value.some((item) => containsSecret(item, key));
  if (value && typeof value === 'object') {
    return Object.entries(value).some(([childKey, childValue]) => containsSecret(childValue, childKey));
  }
  return false;
}

export function validateRecipeManifest(manifest: unknown, directory?: string): RecipeManifest {
  if (!manifest || typeof manifest !== 'object') throw new Error('recipe.json must contain an object');
  const value = manifest as Partial<RecipeManifest>;
  if (value.format !== FORMAT || value.version !== 1) throw new Error(`unsupported recipe format (expected ${FORMAT} v1)`);
  if (typeof value.id !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(value.id)) throw new Error('recipe id is invalid');
  if (typeof value.name !== 'string' || !value.name.trim() || value.name.length > 200) throw new Error('recipe name is invalid');
  if (!Array.isArray(value.entries) || !Array.isArray(value.artifacts)) throw new Error('recipe must contain entries and artifacts arrays');

  const artifactSet = new Set<string>();
  for (const hash of value.artifacts) {
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash) || artifactSet.has(hash)) throw new Error(`invalid or duplicate recipe artifact: ${String(hash)}`);
    artifactSet.add(hash);
  }
  const keys = new Set<string>();
  for (const raw of value.entries) {
    const entry = raw as RecipeEntry;
    if (!entry || typeof entry !== 'object' || typeof entry.area !== 'string' || typeof entry.key !== 'string') throw new Error('recipe entries need area and key');
    if (!/^[A-Za-z0-9_.:-]{1,128}$/.test(entry.area) || !/^[A-Za-z0-9_.:-]{1,128}$/.test(entry.key)) throw new Error(`unsafe recipe entry ${entry.area}.${entry.key}`);
    const identity = `${entry.area}\u0000${entry.key}`;
    if (keys.has(identity)) throw new Error(`duplicate recipe entry ${entry.area}.${entry.key}`);
    keys.add(identity);
    if (typeof entry.why !== 'string' || !entry.why.trim()) throw new Error(`recipe entry ${entry.area}.${entry.key} needs a why`);
    if (entry.verify !== null && typeof entry.verify !== 'string') throw new Error(`recipe entry ${entry.area}.${entry.key} has an invalid verify command`);
    if (entry.artifact !== null && entry.artifact !== undefined) {
      const match = /^blob:sha256:([0-9a-f]{64})$/.exec(entry.artifact || '');
      if (!match || !artifactSet.has(match[1])) throw new Error(`recipe entry ${entry.area}.${entry.key} has an invalid artifact`);
    }
    if (containsSecret(entry.value) || containsSecret(entry.why, 'why') || containsSecret(entry.verify, 'verify')) {
      throw new Error(`recipe entry ${entry.area}.${entry.key} contains credential-shaped data`);
    }
  }

  if (directory) {
    const blobs = path.join(directory, 'blobs');
    if (fs.existsSync(blobs)) {
      if (!fs.lstatSync(blobs).isDirectory()) throw new Error('recipe blobs is not a directory');
      for (const name of fs.readdirSync(blobs)) {
        if (!artifactSet.has(name)) throw new Error(`recipe contains an unreferenced artifact: ${name}`);
        const file = path.join(blobs, name);
        if (!/^[0-9a-f]{64}$/.test(name) || !fs.lstatSync(file).isFile()) throw new Error(`invalid recipe artifact: ${name}`);
        if (digest(file) !== name) throw new Error(`recipe artifact digest does not match its name: ${name}`);
      }
    }
    for (const hash of artifactSet) {
      const file = path.join(blobs, hash);
      if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) throw new Error(`recipe is missing artifact: ${hash}`);
      if (digest(file) !== hash) throw new Error(`recipe artifact digest does not match its name: ${hash}`);
    }
  }
  return value as RecipeManifest;
}

export function verifyRecipeArchive(file: string): RecipeManifest {
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) throw new Error(`recipe archive not found: ${file}`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fauxmarchy-recipe-'));
  const extracted = path.join(root, 'recipe');
  fs.mkdirSync(extracted, { mode: 0o700 });
  try {
    const list = spawnSync('tar', ['--zstd', '--list', '--file', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (list.status !== 0) throw new Error(`could not inspect recipe archive: ${String(list.stderr || 'tar failed').trim()}`);
    const names = String(list.stdout).split('\n').map((line) => line.trim()).filter(Boolean);
    for (const name of names) {
      if (name !== 'recipe.json' && name !== 'blobs' && name !== 'blobs/' && !/^blobs\/[0-9a-f]{64}$/.test(name)) {
        throw new Error(`recipe archive contains an unsupported or unsafe path: ${name}`);
      }
    }
    const extract = spawnSync('tar', [
      '--zstd', '--extract', '--file', file, '--directory', extracted,
      '--no-same-owner', '--no-same-permissions', '--no-overwrite-dir',
    ], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (extract.status !== 0) throw new Error(`could not extract recipe archive: ${String(extract.stderr || 'tar failed').trim()}`);
    for (const name of fs.readdirSync(extracted)) {
      const full = path.join(extracted, name);
      if (name === 'blobs') {
        if (!fs.lstatSync(full).isDirectory()) throw new Error('recipe blobs is not a directory');
      } else if (name !== 'recipe.json' || !fs.lstatSync(full).isFile()) {
        throw new Error(`recipe archive contains an invalid entry: ${name}`);
      }
    }
    const manifestPath = path.join(extracted, 'recipe.json');
    if (!fs.existsSync(manifestPath)) throw new Error('recipe archive is missing recipe.json');
    let manifest: unknown;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { throw new Error('recipe.json is not valid JSON'); }
    return validateRecipeManifest(manifest, extracted);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}
