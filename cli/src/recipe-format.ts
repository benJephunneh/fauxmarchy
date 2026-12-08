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

export type RecipeFileKind = 'configuration' | 'skills' | 'integrations' | 'artifacts';

export interface RecipeFile {
  source: string;
  target: string;
  sha256: string;
  mode?: number;
}

export interface RecipeDependency {
  manager: 'pacman' | 'flatpak' | 'npm';
  name: string;
  version: string;
  scope?: 'system' | 'user' | 'home';
  source?: string;
  /** Home-relative npm prefix used for user-local global packages. */
  prefix?: string;
  verify?: string;
}

export interface RecipeCheck {
  name: string;
  command: string;
  timeout_ms?: number;
}

export interface RecipeManifest {
  format: 'fauxmarchy-shareable-recipe';
  version: 1 | 2;
  id: string;
  name: string;
  entries: RecipeEntry[];
  /** Content-addressed journal blobs retained for v1 shareable recipes. */
  artifacts: string[];
  /** Operational fields are present on directory recipes (v2). */
  dependencies?: RecipeDependency[];
  files?: Record<RecipeFileKind, RecipeFile[]>;
  verify?: RecipeCheck[];
  discovered?: unknown[];
  unresolved?: unknown[];
}

const FORMAT = 'fauxmarchy-shareable-recipe';
const SECRET_KEY = /^(password|passwd|pass|token|secret|api[_-]?key|apikey|auth|authorization|cookie|session[_-]?token|private[_-]?key)$/i;
const SECRET_VALUE = [
  /\b(?:sk|pk|am|pds|ghp|gho|xox[baprs])[-_][A-Za-z0-9_-]{16,}/,
  /\bAKIA[0-9A-Z]{16}\b/,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/,
  /^eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/,
];
const FILE_KINDS: RecipeFileKind[] = ['configuration', 'skills', 'integrations', 'artifacts'];
const RECIPE_REPOSITORY_METADATA = new Set([
  '.gitignore', '.gitattributes', '.gitmodules', 'README', 'README.md',
  'LICENSE', 'LICENSE.md', 'CHANGELOG.md',
]);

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

function safeRelative(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value || path.posix.isAbsolute(value) || value.includes('\\')) {
    throw new Error(`${label} must be a relative POSIX path`);
  }
  const normalized = path.posix.normalize(value);
  if (normalized === '.' || normalized.startsWith('../') || normalized.includes('/../') || normalized !== value) {
    throw new Error(`${label} contains an unsafe path: ${value}`);
  }
  return normalized;
}

function safeTarget(value: unknown, label: string): string {
  if (typeof value !== 'string' || !value.startsWith('~/')) throw new Error(`${label} must be below the guest home directory`);
  const relative = safeRelative(value.slice(2), label);
  if (relative === '.fauxmarchy' || relative.startsWith('.fauxmarchy/')) throw new Error(`${label} cannot target the recipe state directory`);
  return `~/${relative}`;
}

function validateFileSpec(raw: unknown, kind: RecipeFileKind, directory?: string): RecipeFile {
  if (!raw || typeof raw !== 'object') throw new Error(`${kind} entries must be objects`);
  const file = raw as Partial<RecipeFile>;
  const source = safeRelative(file.source, `${kind}.source`);
  const target = safeTarget(file.target, `${kind}.target`);
  if (!source.startsWith(`${kind}/`)) throw new Error(`${kind}.source must live below ${kind}/`);
  if (typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)) throw new Error(`${kind}.${source} has an invalid sha256`);
  if (file.mode !== undefined && (!Number.isInteger(file.mode) || file.mode < 0 || file.mode > 0o777)) throw new Error(`${kind}.${source} has an invalid mode`);
  const result: RecipeFile = { source, target, sha256: file.sha256 };
  if (file.mode !== undefined) result.mode = file.mode;
  if (directory) {
    const full = path.join(directory, source);
    if (!fs.existsSync(full) || !fs.lstatSync(full).isFile()) throw new Error(`recipe is missing ${source}`);
    if (digest(full) !== file.sha256) throw new Error(`recipe file digest does not match ${source}`);
    const text = fs.readFileSync(full).toString('utf8');
    if (SECRET_VALUE.some((re) => re.test(text))) throw new Error(`recipe file ${source} contains credential-shaped data`);
  }
  return result;
}

function validateChecks(raw: unknown): RecipeCheck[] {
  if (raw === undefined) return [];
  if (!Array.isArray(raw)) throw new Error('recipe verify must be an array');
  return raw.map((item) => {
    if (!item || typeof item !== 'object') throw new Error('recipe verify entries must be objects');
    const check = item as Partial<RecipeCheck>;
    if (typeof check.name !== 'string' || !/^[A-Za-z0-9_.:-]{1,128}$/.test(check.name)) throw new Error('recipe verification name is invalid');
    if (typeof check.command !== 'string' || !check.command.trim() || check.command.length > 1000) throw new Error(`recipe verification ${check.name} has an invalid command`);
    if (check.timeout_ms !== undefined && (!Number.isInteger(check.timeout_ms) || check.timeout_ms < 1 || check.timeout_ms > 120000)) throw new Error(`recipe verification ${check.name} has an invalid timeout`);
    if (containsSecret(check.command, 'command')) throw new Error(`recipe verification ${check.name} contains credential-shaped data`);
    return { name: check.name, command: check.command, ...(check.timeout_ms === undefined ? {} : { timeout_ms: check.timeout_ms }) };
  });
}

export function validateRecipeManifest(manifest: unknown, directory?: string): RecipeManifest {
  if (!manifest || typeof manifest !== 'object') throw new Error('recipe.json must contain an object');
  const value = manifest as Partial<RecipeManifest>;
  if (value.format !== FORMAT || (value.version !== 1 && value.version !== 2)) throw new Error(`unsupported recipe format (expected ${FORMAT} v1 or v2)`);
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
    if (containsSecret(entry.value) || containsSecret(entry.why, 'why') || containsSecret(entry.verify, 'verify')) throw new Error(`recipe entry ${entry.area}.${entry.key} contains credential-shaped data`);
  }

  if (value.version === 2) {
    if (!Array.isArray(value.dependencies)) throw new Error('directory recipes must contain dependencies');
    for (const raw of value.dependencies) {
      if (!raw || typeof raw !== 'object') throw new Error('recipe dependencies must be objects');
      const dep = raw as Partial<RecipeDependency>;
      if (dep.manager !== 'pacman' && dep.manager !== 'flatpak' && dep.manager !== 'npm') throw new Error('recipe dependencies use a supported package manager');
      const namePattern = dep.manager === 'npm' ? /^@?[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)?$/ : /^[A-Za-z0-9@+_.-]+$/;
      if (typeof dep.name !== 'string' || !namePattern.test(dep.name) || typeof dep.version !== 'string' || !/^[A-Za-z0-9@+_.:-]+$/.test(dep.version)) throw new Error('recipe dependencies must contain exact name/version pairs');
      if (dep.scope !== undefined && dep.scope !== 'system' && dep.scope !== 'user' && dep.scope !== 'home') throw new Error(`recipe dependency ${dep.name} has an invalid scope`);
      if (dep.source !== undefined && (typeof dep.source !== 'string' || !/^[A-Za-z0-9_.:@+/-]{1,200}$/.test(dep.source))) throw new Error(`recipe dependency ${dep.name} has an invalid source`);
      if (dep.prefix !== undefined && (dep.manager !== 'npm' || typeof dep.prefix !== 'string' || !dep.prefix.startsWith('~/') || dep.prefix.includes('..') || dep.prefix === '~/')) throw new Error(`recipe dependency ${dep.name} has an invalid npm prefix`);
      if (dep.verify !== undefined && (typeof dep.verify !== 'string' || containsSecret(dep.verify, 'verify'))) throw new Error(`recipe dependency ${dep.name} has an invalid verification command`);
    }
    if (!value.files || typeof value.files !== 'object') throw new Error('directory recipes must contain configuration, skills, integrations and artifacts file lists');
    for (const kind of FILE_KINDS) {
      const rawFiles = (value.files as Partial<Record<RecipeFileKind, unknown>>)[kind];
      if (!Array.isArray(rawFiles)) throw new Error(`recipe files.${kind} must be an array`);
      for (const raw of rawFiles) validateFileSpec(raw, kind, directory);
    }
    validateChecks(value.verify);
    for (const field of ['discovered', 'unresolved'] as const) {
      if (value[field] !== undefined && (!Array.isArray(value[field]) || containsSecret(value[field], field))) throw new Error(`recipe ${field} must be a non-secret array`);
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

function archiveNames(file: string): string[] {
  const list = spawnSync('tar', ['--zstd', '--list', '--file', file], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (list.status !== 0) throw new Error(`could not inspect recipe archive: ${String(list.stderr || 'tar failed').trim()}`);
  return String(list.stdout).split('\n').map((line) => line.trim()).filter(Boolean);
}

function allowedArchiveName(name: string): boolean {
  if (name.startsWith('/') || name.split('/').includes('..')) return false;
  return name === 'recipe.json' || name === 'blobs' || name === 'blobs/' || /^blobs\/[0-9a-f]{64}$/.test(name) || FILE_KINDS.some((kind) => name === kind || name === `${kind}/` || name.startsWith(`${kind}/`));
}

export function verifyRecipeArchive(file: string): RecipeManifest {
  if (!fs.existsSync(file) || !fs.lstatSync(file).isFile()) throw new Error(`recipe archive not found: ${file}`);
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'fauxmarchy-recipe-'));
  const extracted = path.join(root, 'recipe');
  fs.mkdirSync(extracted, { mode: 0o700 });
  try {
    const names = archiveNames(file);
    for (const name of names) if (!allowedArchiveName(name)) throw new Error(`recipe archive contains an unsupported or unsafe path: ${name}`);
    const extract = spawnSync('tar', ['--zstd', '--extract', '--file', file, '--directory', extracted, '--no-same-owner', '--no-same-permissions', '--no-overwrite-dir'], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    if (extract.status !== 0) throw new Error(`could not extract recipe archive: ${String(extract.stderr || 'tar failed').trim()}`);
    const manifestPath = path.join(extracted, 'recipe.json');
    if (!fs.existsSync(manifestPath)) throw new Error('recipe archive is missing recipe.json');
    let manifest: unknown;
    try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { throw new Error('recipe.json is not valid JSON'); }
    const result = validateRecipeManifest(manifest, extracted);
    if (result.version === 2) {
      const listed = new Set(['recipe.json']);
      for (const kind of FILE_KINDS) for (const fileSpec of result.files![kind]) listed.add(fileSpec.source);
      for (const name of names) {
        const clean = name.endsWith('/') ? name.slice(0, -1) : name;
        if (clean && FILE_KINDS.includes(clean as RecipeFileKind)) continue;
        if (clean && !clean.startsWith('blobs/') && clean !== 'recipe.json' && ![...listed].some((item) => item === clean || item.startsWith(`${clean}/`))) throw new Error(`recipe archive contains an unreferenced file: ${clean}`);
      }
    }
    return result;
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

export function readDirectoryRecipe(directory: string): RecipeManifest {
  const resolved = path.resolve(directory);
  if (!fs.existsSync(resolved) || !fs.lstatSync(resolved).isDirectory()) throw new Error(`recipe directory not found: ${directory}`);
  const manifestPath = path.join(resolved, 'recipe.json');
  if (!fs.existsSync(manifestPath) || !fs.lstatSync(manifestPath).isFile()) throw new Error(`recipe directory is missing ${manifestPath}`);
  let manifest: unknown;
  try { manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')); } catch { throw new Error('recipe.json is not valid JSON'); }
  const result = validateRecipeManifest(manifest, resolved);
  if (result.version !== 2) throw new Error('operational install requires a version 2 directory recipe');
  if (containsSecret({ id: result.id, name: result.name, dependencies: result.dependencies, files: result.files, verify: result.verify, discovered: result.discovered, unresolved: result.unresolved })) throw new Error('recipe directory contains credential-shaped data');
  const listed = new Set(['recipe.json']);
  for (const kind of FILE_KINDS) for (const file of result.files![kind]) listed.add(file.source);
  for (const hash of result.artifacts) listed.add(`blobs/${hash}`);
  function walk(current: string, relative: string): void {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const rel = relative ? `${relative}/${entry.name}` : entry.name;
      const full = path.join(current, entry.name);
      // A cloned recipe repository necessarily carries Git's control directory
      // (and often a small README/license). These are repository metadata, not
      // recipe payload; packRecipeDirectory still includes only manifest-listed
      // files, so none of them can cross the install boundary.
      if (rel === '.git' || rel.startsWith('.git/') || (!relative && RECIPE_REPOSITORY_METADATA.has(entry.name))) continue;
      if (entry.isSymbolicLink()) throw new Error(`recipe directory contains a symlink: ${rel}`);
      if (entry.isDirectory()) walk(full, rel);
      else if (entry.isFile() && !listed.has(rel)) throw new Error(`recipe directory contains an unreferenced file: ${rel}`);
    }
  }
  walk(resolved, '');
  return result;
}

export function packRecipeDirectory(directory: string, outputFile: string): RecipeManifest {
  const resolved = path.resolve(directory);
  const manifest = readDirectoryRecipe(resolved);
  const members = new Set<string>(['recipe.json']);
  for (const kind of FILE_KINDS) for (const file of manifest.files![kind]) members.add(file.source);
  if (manifest.artifacts.length) members.add('blobs');
  const result = spawnSync('tar', ['--zstd', '--create', '--file', outputFile, '--sort=name', '--directory', resolved, ...members], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  if (result.status !== 0) throw new Error(`could not pack recipe directory: ${String(result.stderr || 'tar failed').trim()}`);
  return manifest;
}
