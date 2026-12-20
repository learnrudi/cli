import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const MAX_FILES = 4096;
const MAX_FILE_BYTES = 32 * 1024 * 1024;
const MAX_STACK_BYTES = 128 * 1024 * 1024;
const GENERATED = /^(?:node_modules|build|coverage|runs|downloads|tmp|clips|outputs?|__pycache__|venv|cache|logs?)$/i;

// Reserved root names belong to installed stacks' local data. Neither a
// catalog declaration nor a package's statePaths may select arbitrary code.
const STATE_ROOTS = new Set([
  'runs', 'output', 'outputs', 'downloads', 'clips', '.chrome-profiles', '.state',
  'databases.json', 'accounts', 'state.json', 'token.json', 'credentials.json',
  'secrets.json', 'config.local.json',
]);

export function isStackStateRoot(name) {
  // Older clients shipped and checksummed this exact template. It must
  // match the old lock and must never migrate as private configuration.
  if (name === '.env.example') return false;
  return STATE_ROOTS.has(name) || /^\.env(?:\.|$)/.test(name);
}

function invalid(reason) {
  throw new Error('Invalid stack inventory: ' + reason);
}

// Mirror Registry's catalog-artifacts path policy. Old v2 listings may
// contain prebuilt dist directories, but never private or generated state.
function excludedPath(file, legacy) {
  const parts = file.toLowerCase().split('/');
  return isStackStateRoot(parts[0]) || /(?:^|\/)composer\/public\/media(?:\/|$)/.test(file.toLowerCase())
    || parts.some(name => name.startsWith('.') || GENERATED.test(name) || (!legacy && name === 'dist')
      || /^(?:credentials|token|state|secrets|client_secret.*)\.json$/.test(name)
      || name === 'id_rsa' || name === 'id_ed25519'
      || /\.(pem|key|p12|pfx|pyc|sqlite3?|db|log|tsbuildinfo)$/.test(name));
}

function validatePath(file, paths, legacyType) {
  if (typeof file !== 'string' || !file || file !== file.normalize('NFC') || !file.isWellFormed()) {
    invalid('expected a portable path');
  }
  const parts = file.split('/');
  if (!legacyType && excludedPath(file, false)) invalid('private or generated output');
  let prefix = '';
  for (const [i, part] of parts.entries()) {
    if ((!legacyType && !/^[a-zA-Z0-9_][a-zA-Z0-9_.-]{0,254}$/.test(part))
      || !part || part !== part.trim() || part.endsWith('.') || /[\\:*?"<>|\x00-\x1f\x7f]|%[0-9a-f]{2}/i.test(part)
      || /^(con|prn|aux|nul|com[1-9]|lpt[1-9])(\.|$)/i.test(part)) {
      invalid('unsafe file path');
    }
    prefix += '/' + part;
    const key = prefix.toUpperCase().toLowerCase().normalize('NFC');
    const directory = i < parts.length - 1 || legacyType === 'dir';
    const existing = paths.get(key);
    if (existing && (!directory || !existing.directory || existing.prefix !== prefix)) {
      invalid('ambiguous or duplicate path');
    }
    paths.set(key, { prefix, directory });
  }
}

function hasFields(value, fields) {
  return value && typeof value === 'object' && !Array.isArray(value)
    && Object.keys(value).length === fields.length && fields.every(key => Object.hasOwn(value, key));
}

export function hasStackInventory(pkg) {
  return Object.hasOwn(pkg, 'inventory') || Object.hasOwn(pkg, 'executablePaths');
}

export function validateStackInventory(pkg) {
  const { inventory, install } = pkg;
  const expected = 'catalog/stacks/' + pkg.id.slice(6);
  if (pkg.kind !== 'stack' || !/^stack:[a-z0-9][a-z0-9_-]*$/.test(pkg.id)
    || !pkg.delivery || install?.source !== 'catalog' || install.path !== expected
    || (pkg.path !== undefined && pkg.path !== expected) || pkg.source?.type === 'github') {
    invalid('expected a canonical catalog stack and matching install path');
  }
  if (!hasFields(inventory, ['version', 'files']) || inventory.version !== 1
    || !Array.isArray(inventory.files) || !inventory.files.length || inventory.files.length > MAX_FILES) {
    invalid('expected version 1 and 1–4096 files');
  }
  let total = 0;
  let previous = '';
  const paths = new Map();
  for (const file of inventory.files) {
    if (!hasFields(file, ['path', 'size', 'sha256']) || !Number.isSafeInteger(file.size)
      || file.size < 0 || file.size > MAX_FILE_BYTES
      || typeof file.sha256 !== 'string' || !/^[0-9a-f]{64}$/.test(file.sha256)) {
      invalid('invalid file record');
    }
    validatePath(file.path, paths);
    if (file.path <= previous) invalid('files must be strictly sorted');
    previous = file.path;
    total += file.size;
    if (total > MAX_STACK_BYTES) invalid('stack exceeds 128 MiB');
  }
  const listed = new Set(inventory.files.map(file => file.path));
  if (!listed.has('manifest.json')) invalid('missing manifest.json');
  if (!Object.hasOwn(pkg, 'executablePaths')) return;
  const scripts = pkg.executablePaths;
  if (!Array.isArray(scripts) || !scripts.length || scripts.length > listed.size) {
    invalid('expected a nonempty executablePaths list');
  }
  for (const [i, file] of scripts.entries()) {
    if (!listed.has(file) || (i && file <= scripts[i - 1])) {
      invalid('executablePaths must be sorted unique inventory paths');
    }
  }
}

function encoded(relative) {
  return relative.split('/').map(encodeURIComponent).join('/');
}

async function readRemote(url, file, limit) {
  const response = await fetch(url, {
    headers: { 'User-Agent': 'rudi-cli/2.0' },
    redirect: 'error',
    signal: AbortSignal.timeout(30000),
  });
  if (response.status !== 200 || !response.body) {
    throw new Error('Failed to download ' + file + ': HTTP ' + response.status);
  }
  const chunks = [];
  let length = 0;
  for await (const chunk of response.body) {
    length += chunk.length;
    if (length > limit) throw new Error('Size limit exceeded: ' + file);
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, length);
}

function localEntry(root, relative) {
  let target = root;
  let stat;
  for (const part of relative.split('/')) {
    target = path.join(target, part);
    stat = fs.lstatSync(target);
    if (stat.isSymbolicLink()) throw new Error('Refusing symbolic link: ' + relative);
  }
  return { target, stat };
}

function readLocal(root, relative, limit) {
  const { target, stat } = localEntry(root, relative);
  if (!stat.isFile() || stat.size > limit) throw new Error('Invalid file type or size: ' + relative);
  return fs.readFileSync(target);
}

async function listLegacyEntries(root, relative) {
  if (root) {
    const { target } = localEntry(root, relative);
    return fs.readdirSync(target, { withFileTypes: true }).map(entry => ({
      name: entry.name, type: entry.isDirectory() ? 'dir' : entry.isFile() ? 'file' : 'unsupported',
    }));
  }
  const url = 'https://api.github.com/repos/learnrudi/registry/contents/' + encoded(relative);
  const entries = JSON.parse(await readRemote(url, relative, 4 * 1024 * 1024));
  // GitHub Contents caps a directory at 1000 entries without a completeness flag.
  if (!Array.isArray(entries) || entries.length >= 1000) {
    throw new Error('Invalid or possibly truncated stack listing: ' + relative);
  }
  return entries;
}

async function legacyFiles(root, registryPath) {
  const files = [];
  const paths = new Map();
  const directories = [''];
  for (const dir of directories) {
    const entries = await listLegacyEntries(root, registryPath + (dir ? '/' + dir : ''));
    const names = new Set();
    for (const entry of entries) {
      const name = entry?.name;
      if (typeof name !== 'string' || name === '.' || name === '..' || name.includes('/') || names.has(name.toLowerCase())) {
        invalid('unsafe legacy entry');
      }
      names.add(name.toLowerCase());
      const relative = dir ? dir + '/' + name : name;
      if (excludedPath(relative, true)) continue;
      if (entry.type !== 'dir' && entry.type !== 'file') invalid('unsupported legacy entry');
      validatePath(relative, paths, entry.type);
      if (entry.type === 'dir') {
        if (directories.length >= 256 || relative.split('/').length > 32) invalid('too many directories');
        directories.push(relative);
      } else {
        const size = entry.size;
        if (size !== undefined && (!Number.isSafeInteger(size) || size < 0 || size > MAX_FILE_BYTES)) {
          invalid('invalid legacy file size');
        }
        files.push({ path: relative, size });
        if (files.length > MAX_FILES) invalid('too many files');
      }
    }
  }
  if (!files.some(file => file.path === 'manifest.json')) invalid('missing manifest.json');
  return files;
}

async function readStackFile(file, registryPath, rawBase, localRoot, remaining) {
  const relative = registryPath + '/' + file.path;
  const limit = Math.min(file.size ?? MAX_FILE_BYTES, remaining);
  const bytes = localRoot
    ? readLocal(localRoot, relative, limit)
    : await readRemote(rawBase + '/' + encoded(relative), relative, limit);
  if (file.size !== undefined && bytes.length !== file.size) throw new Error('Size mismatch: ' + relative);
  if (file.sha256 && createHash('sha256').update(bytes).digest('hex') !== file.sha256) {
    throw new Error('SHA256 mismatch: ' + relative);
  }
  return bytes;
}

export async function readInventoryManifest(pkg, rawBase, localRoot) {
  validateStackInventory(pkg);
  const file = pkg.inventory.files.find(entry => entry.path === 'manifest.json');
  return JSON.parse(await readStackFile(file, pkg.install.path, rawBase, localRoot, MAX_STACK_BYTES));
}

export async function downloadCatalogStack(pkg, dest, rawBase, localRoot, onProgress) {
  const verified = hasStackInventory(pkg);
  if (verified) validateStackInventory(pkg);
  const registryPath = pkg.install?.path ?? pkg.path;
  if (!/^stack:[a-z0-9][a-z0-9_-]*$/.test(pkg.id) || registryPath !== 'catalog/stacks/' + pkg.id.slice(6)
    || (pkg.path !== undefined && pkg.path !== registryPath)) invalid('stack path mismatch');
  const files = verified ? pkg.inventory.files : await legacyFiles(localRoot, registryPath);
  fs.mkdirSync(dest, { recursive: true });
  if (!fs.lstatSync(dest).isDirectory() || fs.readdirSync(dest).length) {
    throw new Error('Stack staging directory must be empty');
  }
  const scripts = new Set(pkg.executablePaths);
  let remaining = MAX_STACK_BYTES;
  for (const file of files) {
    const bytes = await readStackFile(file, registryPath, rawBase, localRoot, remaining);
    remaining -= bytes.length;
    const target = path.join(dest, file.path);
    fs.mkdirSync(path.dirname(target), { recursive: true });
    const script = scripts.has(file.path);
    if (script && !/^#![ \t]*\/[^\s\0]+/.test(bytes.toString('latin1', 0, 256))) {
      invalid('executable script requires a shebang: ' + file.path);
    }
    const mode = script && process.platform !== 'win32' ? 0o755 : 0o644;
    fs.writeFileSync(target, bytes, { flag: 'wx', mode });
    onProgress?.({ phase: 'downloading', file: file.path });
  }
  if (!verified) return null;
  const inventory = { version: 1, files: files.map(({ path, size, sha256 }) => ({ path, size, sha256 })) };
  return {
    version: 1,
    fileCount: files.length,
    sha256: createHash('sha256').update(JSON.stringify(inventory)).digest('hex'),
  };
}
