/**
 * Secrets Store - Simple file-based secret storage
 *
 * Uses ~/.rudi/secrets.json with file permissions (0600) for protection.
 * This is the same approach used by AWS CLI, SSH, GitHub CLI, etc.
 */

import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import * as fs from 'fs';
import * as path from 'path';
import { PATHS } from '@learnrudi/env';

const runOp = promisify(execFile);
const SECRETS_FILE = path.join(PATHS.home, 'secrets.json');

function isSecretsObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

export function getSecretsFilePath() {
  return SECRETS_FILE;
}

/**
 * Ensure secrets file exists with correct permissions (600)
 */
function ensureSecretsFile() {
  const dir = path.dirname(SECRETS_FILE);
  if (!fs.existsSync(dir)) {
    fs.mkdirSync(dir, { recursive: true });
  }

  if (!fs.existsSync(SECRETS_FILE)) {
    // Create empty file with restrictive permissions (Read/Write by owner only)
    fs.writeFileSync(SECRETS_FILE, '{}', { mode: 0o600 });
  } else {
    // Enforce permissions on existing file
    try {
      fs.chmodSync(SECRETS_FILE, 0o600);
    } catch {
      // May fail on Windows, that's okay
    }
  }
}

/**
 * Load secrets from file
 */
export function loadSecrets() {
  ensureSecretsFile();
  try {
    const content = fs.readFileSync(SECRETS_FILE, 'utf-8');
    const secrets = JSON.parse(content);
    return isSecretsObject(secrets) ? secrets : {};
  } catch {
    return {};
  }
}

function loadSecretsWithoutMutation() {
  try {
    if (!fs.existsSync(SECRETS_FILE)) return {};
    const content = fs.readFileSync(SECRETS_FILE, 'utf-8');
    const secrets = JSON.parse(content);
    return isSecretsObject(secrets) ? secrets : {};
  } catch {
    return {};
  }
}

/**
 * Save secrets to file (atomic write)
 */
export function saveSecrets(secrets) {
  ensureSecretsFile();
  const normalized = isSecretsObject(secrets) ? secrets : {};
  const tempFile = `${SECRETS_FILE}.${process.pid}.${Date.now()}.tmp`;

  try {
    fs.writeFileSync(tempFile, JSON.stringify(normalized, null, 2), {
      encoding: 'utf-8',
      mode: 0o600
    });
    fs.renameSync(tempFile, SECRETS_FILE);
    try {
      fs.chmodSync(SECRETS_FILE, 0o600);
    } catch {
      // May fail on Windows, that's okay
    }
  } finally {
    if (fs.existsSync(tempFile)) {
      fs.rmSync(tempFile, { force: true });
    }
  }
}

// =============================================================================
// Public API
// =============================================================================

/**
 * Get a secret value
 */
export async function getSecret(name) {
  const secrets = loadSecrets();
  return typeof secrets[name] === 'string' ? secrets[name] || null : null;
}

/**
 * Set a secret value
 */
export async function setSecret(name, value) {
  const secrets = loadSecrets();
  secrets[name] = value;
  saveSecrets(secrets);
  return true;
}

/**
 * Remove a secret
 */
export async function removeSecret(name) {
  const secrets = loadSecrets();
  delete secrets[name];
  saveSecrets(secrets);
  return true;
}

/**
 * List all secret names
 */
export async function listSecrets() {
  const secrets = loadSecrets();
  return Object.keys(secrets).sort();
}

/**
 * Check if a secret exists
 */
export async function hasSecret(name, stackId) {
  const secrets = loadSecretsWithoutMutation();
  const value = secrets[name];
  if (value?.provider === '1password') {
    return stackId === undefined || value.stack === stackId.replace(/^stack:/, '');
  }
  return typeof value === 'string' && value.trim() !== '';
}

/**
 * Get masked version of secrets (for display)
 */
export async function getMaskedSecrets() {
  const secrets = loadSecrets();
  const masked = {};

  for (const [name, value] of Object.entries(secrets)) {
    if (value?.provider === '1password') {
      masked[name] = '1password';
    } else if (typeof value !== 'string' || value.trim() === '') {
      masked[name] = '(pending)';
    } else if (value.length > 8) {
      masked[name] = value.slice(0, 4) + '...' + value.slice(-4);
    } else {
      masked[name] = '****';
    }
  }

  return masked;
}

/**
 * Get storage backend info
 */
export function getStorageInfo() {
  return {
    backend: 'file',
    file: getSecretsFilePath(),
    permissions: '0600 (owner read/write only)'
  };
}

/**
 * Get all secrets (for internal use by rudi mcp)
 */
export function getAllSecrets() {
  return loadSecrets();
}

function validateLink(stack, name, reference) {
  const parts = typeof reference === 'string' ? reference.slice(5).split('/') : [];
  if (typeof stack !== 'string' || !/^[a-z0-9][a-z0-9_-]*$/.test(stack)
    || typeof name !== 'string' || !/^[A-Z][A-Z0-9_]*$/.test(name)
    || !reference?.startsWith?.('op://') || reference.length > 2048
    || ![3, 4].includes(parts.length)
    || parts.some(part => !part.trim() || !/^[a-zA-Z0-9_. -]+$/.test(part))) {
    throw new Error('Expected stack, UPPER_CASE name and op://vault/item/[section/]field');
  }
}

export function linkOnePassword(stack, name, reference, force = false) {
  validateLink(stack, name, reference);
  ensureSecretsFile();
  let secrets;
  try {
    secrets = JSON.parse(fs.readFileSync(SECRETS_FILE, 'utf8'));
  } catch {
    throw new Error('Invalid secrets file');
  }
  if (!isSecretsObject(secrets)) throw new Error('Invalid secrets file');
  if (secrets[name] && !force) throw new Error('Secret already exists. Use --force to replace.');
  secrets[name] = { provider: '1password', stack, reference };
  saveSecrets(secrets);
}

// Only a trusted launch path supplies the target stack. Inspection never resolves links.
export async function resolveStackSecret(name, stackId, { discovery = false } = {}) {
  const entry = loadSecretsWithoutMutation()[name];
  if (typeof entry === 'string') return entry || null;
  if (!entry) return null;
  if (discovery) throw new Error('Linked credentials require cached discovery. Run rudi index.');
  if (entry.provider !== '1password' || entry.stack !== stackId?.replace(/^stack:/, '')) {
    throw new Error('Credential is not bound to this stack');
  }
  validateLink(entry.stack, name, entry.reference);
  try {
    const { stdout } = await runOp('op', ['read', '--no-newline', entry.reference], {
      timeout: 60_000, killSignal: 'SIGKILL', maxBuffer: 65536, windowsHide: true
    });
    if (stdout && !stdout.includes('\0')) return stdout;
  } catch {
    // execFile errors contain argv and provider output. Never forward them.
  }
  throw new Error('1Password resolution failed. Check op installation, sign-in and vault access.');
}
