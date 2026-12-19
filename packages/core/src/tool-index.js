/**
 * @learnrudi/core/tool-index
 *
 * Tool discovery and indexing for RUDI stacks.
 * Used by both `rudi index` command and router lazy-cache.
 *
 * Design decisions:
 * - Separate cache file: ~/.rudi/cache/tool-index.json
 * - Doesn't pollute main rudi.json with volatile data
 * - Easy to invalidate (just delete)
 * - Router reads this, falls back to live query if missing
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import { RUDI_HOME, PATHS } from '@learnrudi/env';
import { readRudiConfig } from './rudi-config.js';

// =============================================================================
// PATHS
// =============================================================================

const TOOL_INDEX_PATH = path.join(RUDI_HOME, 'cache', 'tool-index.json');
const TOOL_INDEX_TMP = path.join(RUDI_HOME, 'cache', 'tool-index.json.tmp');
const SECRETS_PATH = path.join(RUDI_HOME, 'secrets.json');

const REQUEST_TIMEOUT_MS = 15000;
const PROTOCOL_VERSION = '2024-11-05';
const WINDOWS_CLEANUP_TIMEOUT_MS = 2000;
const WINDOWS_DESCENDANT_SWEEP_SCRIPT = `
$ErrorActionPreference = 'SilentlyContinue'
$rootProcessId = 0
$notBeforeMs = 0L
$rootProcessIdText = [Environment]::GetEnvironmentVariable('RUDI_TOOL_INDEX_SWEEP_ROOT_PID')
$notBeforeText = [Environment]::GetEnvironmentVariable('RUDI_TOOL_INDEX_SWEEP_NOT_BEFORE_MS')
if (-not [int]::TryParse($rootProcessIdText, [ref]$rootProcessId)) { exit 2 }
if (-not [long]::TryParse($notBeforeText, [ref]$notBeforeMs)) { exit 2 }
$force = [Environment]::GetEnvironmentVariable('RUDI_TOOL_INDEX_SWEEP_MODE') -eq 'force'
$notBefore = [DateTimeOffset]::FromUnixTimeMilliseconds($notBeforeMs).UtcDateTime
$pending = [System.Collections.Generic.Queue[int]]::new()
$visited = [System.Collections.Generic.HashSet[int]]::new()
$descendants = [System.Collections.Generic.List[int]]::new()
$pending.Enqueue($rootProcessId)
$visited.Add($rootProcessId) | Out-Null
while ($pending.Count -gt 0) {
  $parentProcessId = $pending.Dequeue()
  Get-CimInstance Win32_Process -Filter "ParentProcessId = $parentProcessId" | ForEach-Object {
    $childProcessId = [int]$_.ProcessId
    $createdAt = $_.CreationDate.ToUniversalTime()
    if ($createdAt -ge $notBefore -and $visited.Add($childProcessId)) {
      $descendants.Add($childProcessId)
      $pending.Enqueue($childProcessId)
    }
  }
}
for ($index = $descendants.Count - 1; $index -ge 0; $index -= 1) {
  Stop-Process -Id $descendants[$index] -Force:$force
}
`.trim();

// =============================================================================
// TYPES (JSDoc)
// =============================================================================

/**
 * @typedef {Object} CachedTool
 * @property {string} name - Tool name (without namespace)
 * @property {string} description - Tool description
 * @property {Object} inputSchema - JSON Schema for inputs
 */

/**
 * @typedef {Object} StackIndexEntry
 * @property {string} indexedAt - ISO timestamp
 * @property {CachedTool[]} tools - Discovered tools
 * @property {string|null} error - Error message if indexing failed
 * @property {string[]} [missingSecrets] - Secrets needed but not configured
 */

/**
 * @typedef {Object} ToolIndex
 * @property {number} version - Index schema version
 * @property {string} updatedAt - ISO timestamp of last update
 * @property {Object.<string, StackIndexEntry>} byStack - Per-stack index data
 */

// =============================================================================
// SECRETS
// =============================================================================

/**
 * Load secrets.json
 * @returns {Object<string, string>}
 */
function loadSecrets() {
  try {
    const content = fs.readFileSync(SECRETS_PATH, 'utf-8');
    return JSON.parse(content);
  } catch {
    return {};
  }
}

/**
 * Get secrets for a specific stack
 * @param {Object} stackConfig - Stack config from rudi.json
 * @returns {{ secrets: Object<string, string>, missing: string[] }}
 */
function getStackSecrets(stackConfig) {
  const allSecrets = loadSecrets();
  const secrets = {};
  const missing = [];

  for (const secretDef of stackConfig.secrets || []) {
    const name = typeof secretDef === 'string' ? secretDef : (secretDef?.name || secretDef?.key);
    const required = typeof secretDef === 'object' ? secretDef.required !== false : true;
    if (!name) continue;

    // Tool discovery must never unlock a vault or forward a reference.
    if (allSecrets[name]?.provider === '1password') continue;
    if (typeof allSecrets[name] === 'string' && allSecrets[name].trim() !== '') {
      secrets[name] = allSecrets[name];
    } else if (required) {
      missing.push(name);
    }
  }

  return { secrets, missing };
}

function existingDirectory(dirPath) {
  return typeof dirPath === 'string' && fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
}

function getRudiExecutionPathEntries() {
  const entries = [PATHS.bins];

  for (const runtimeBin of [
    path.join(RUDI_HOME, 'runtimes', 'node', 'bin'),
    path.join(RUDI_HOME, 'runtimes', 'python', 'bin'),
  ]) {
    if (existingDirectory(runtimeBin)) {
      entries.push(runtimeBin);
    }
  }

  const binariesRoot = path.join(RUDI_HOME, 'binaries');
  if (existingDirectory(binariesRoot)) {
    for (const entry of fs.readdirSync(binariesRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        entries.push(path.join(binariesRoot, entry.name));
      }
    }
  }

  return entries;
}

function prependRudiExecutionPath(env) {
  const seen = new Set();
  const entries = [];
  for (const entry of [...getRudiExecutionPathEntries(), ...(env.PATH || '').split(path.delimiter)]) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    entries.push(entry);
  }
  env.PATH = entries.join(path.delimiter);
}

// =============================================================================
// STACK TOOL DISCOVERY
// =============================================================================

/**
 * Discover tools from a single stack by spawning and querying it
 * @param {string} stackId - Stack identifier
 * @param {Object} stackConfig - Stack config from rudi.json
 * @param {Object} [options]
 * @param {number} [options.timeout=15000] - Timeout in ms
 * @param {(msg: string) => void} [options.log] - Log function
 * @returns {Promise<{ tools: CachedTool[], error: string|null, missingSecrets: string[] }>}
 */
export async function discoverStackTools(stackId, stackConfig, options = {}) {
  const { timeout = REQUEST_TIMEOUT_MS, log = () => {} } = options;

  // Check launch config
  const launch = stackConfig.launch;
  if (!launch || !launch.bin) {
    return {
      tools: [],
      error: 'No launch configuration',
      missingSecrets: []
    };
  }

  // Check secrets
  const { secrets, missing } = getStackSecrets(stackConfig);
  if (missing.length > 0) {
    return {
      tools: [],
      error: `Missing required secrets: ${missing.join(', ')}`,
      missingSecrets: missing
    };
  }

  // Build environment
  const env = { ...process.env, ...secrets };
  prependRudiExecutionPath(env);

  log(`  Spawning ${stackId}...`);

  return new Promise((resolve) => {
    let resolved = false;
    let childProcess;
    let childProcessStartedAtMs = null;
    let forceKillTimer = null;
    let rl = null;
    const usePosixProcessGroup = process.platform !== 'win32';

    const releaseProcessHandles = () => {
      rl?.close();
      rl = null;
      childProcess?.stdin?.destroy();
      childProcess?.stdout?.destroy();
      childProcess?.stderr?.destroy();
    };

    const signalDirectChild = (signal) => {
      if (
        !childProcess
        || childProcess.exitCode !== null
        || childProcess.signalCode !== null
      ) {
        return false;
      }
      try {
        return childProcess.kill(signal);
      } catch {
        return false;
      }
    };

    const sweepWindowsDescendants = (signal) => {
      try {
        const sweep = spawn('powershell.exe', [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          WINDOWS_DESCENDANT_SWEEP_SCRIPT,
        ], {
          env: {
            ...process.env,
            RUDI_TOOL_INDEX_SWEEP_ROOT_PID: String(childProcess.pid),
            RUDI_TOOL_INDEX_SWEEP_MODE: signal === 'SIGKILL' ? 'force' : 'graceful',
            RUDI_TOOL_INDEX_SWEEP_NOT_BEFORE_MS: String(childProcessStartedAtMs),
          },
          stdio: 'ignore',
          windowsHide: true,
        });
        const sweepTimeout = setTimeout(() => {
          sweep.kill();
          log(`  Windows descendant sweep timed out for ${stackId}`);
        }, WINDOWS_CLEANUP_TIMEOUT_MS);
        sweep.once('error', (err) => {
          clearTimeout(sweepTimeout);
          log(`  Windows descendant sweep failed for ${stackId}: ${err.message}`);
        });
        sweep.once('close', (code) => {
          clearTimeout(sweepTimeout);
          if (code !== 0) {
            log(`  Windows descendant sweep exited with code ${code} for ${stackId}`);
          }
        });
        return true;
      } catch (err) {
        log(`  Windows descendant sweep failed for ${stackId}: ${err.message}`);
        return false;
      }
    };

    const signalProcessTree = (signal) => {
      if (!childProcess?.pid) return false;

      if (usePosixProcessGroup) {
        try {
          process.kill(-childProcess.pid, signal);
          return true;
        } catch (err) {
          if (err.code === 'ESRCH') return false;
          log(`  Failed to signal process group for ${stackId}: ${err.message}`);
        }
      } else {
        try {
          const args = ['/pid', String(childProcess.pid), '/t'];
          if (signal === 'SIGKILL') args.push('/f');
          const taskkill = spawn('taskkill', args, {
            stdio: 'ignore',
            windowsHide: true,
          });
          let fallbackHandled = false;
          const fallbackToDirectChild = () => {
            if (fallbackHandled) return;
            fallbackHandled = true;
            signalDirectChild(signal);
            sweepWindowsDescendants(signal);
          };
          const taskkillTimeout = setTimeout(() => {
            taskkill.kill();
            log(`  taskkill timed out for ${stackId}`);
            fallbackToDirectChild();
          }, WINDOWS_CLEANUP_TIMEOUT_MS);
          taskkill.once('error', () => {
            clearTimeout(taskkillTimeout);
            fallbackToDirectChild();
          });
          taskkill.once('close', (code) => {
            clearTimeout(taskkillTimeout);
            if (code !== 0) {
              log(`  taskkill exited with code ${code} for ${stackId}`);
              fallbackToDirectChild();
            }
          });
          return true;
        } catch {
          // Fall through to direct-child termination.
        }
      }

      return signalDirectChild(signal);
    };

    const cleanup = () => {
      releaseProcessHandles();
      if (signalProcessTree('SIGTERM') && forceKillTimer === null) {
        forceKillTimer = setTimeout(() => {
          signalProcessTree('SIGKILL');
          forceKillTimer = null;
        }, 250);
      }
    };

    // Timeout
    const timeoutId = setTimeout(() => {
      if (!resolved) {
        resolved = true;
        cleanup();
        resolve({
          tools: [],
          error: `Timeout after ${timeout}ms`,
          missingSecrets: []
        });
      }
    }, timeout);

    try {
      childProcessStartedAtMs = Date.now();
      childProcess = spawn(launch.bin, launch.args || [], {
        cwd: launch.cwd || stackConfig.path,
        stdio: ['pipe', 'pipe', 'pipe'],
        env,
        detached: usePosixProcessGroup,
      });

      rl = readline.createInterface({
        input: childProcess.stdout,
        terminal: false
      });

      let requestId = 0;
      const pending = new Map();

      // Send JSON-RPC request
      const send = (method, params = {}) => {
        return new Promise((resolveReq, rejectReq) => {
          const id = ++requestId;
          pending.set(id, { resolve: resolveReq, reject: rejectReq });

          const msg = JSON.stringify({
            jsonrpc: '2.0',
            id,
            method,
            params
          }) + '\n';

          childProcess.stdin.write(msg);
        });
      };

      // Handle responses
      rl.on('line', (line) => {
        try {
          const response = JSON.parse(line);
          if (response.id !== null && response.id !== undefined) {
            const p = pending.get(response.id);
            if (p) {
              pending.delete(response.id);
              if (response.error) {
                p.reject(new Error(response.error.message || 'RPC error'));
              } else {
                p.resolve(response.result);
              }
            }
          }
        } catch {
          // Ignore parse errors
        }
      });

      // Handle errors
      childProcess.on('error', (err) => {
        if (!resolved) {
          resolved = true;
          clearTimeout(timeoutId);
          cleanup();
          resolve({
            tools: [],
            error: `Spawn error: ${err.message}`,
            missingSecrets: []
          });
        }
      });

      childProcess.on('exit', (code) => {
        releaseProcessHandles();
        if (!resolved && code !== 0) {
          resolved = true;
          clearTimeout(timeoutId);
          cleanup();
          resolve({
            tools: [],
            error: `Process exited with code ${code}`,
            missingSecrets: []
          });
        }
      });

      // Run MCP handshake and query tools
      (async () => {
        try {
          // Initialize
          await send('initialize', {
            protocolVersion: PROTOCOL_VERSION,
            capabilities: {},
            clientInfo: { name: 'rudi-index', version: '1.0.0' }
          });

          // Send initialized notification
          childProcess.stdin.write(JSON.stringify({
            jsonrpc: '2.0',
            method: 'notifications/initialized'
          }) + '\n');

          // Query tools
          const result = await send('tools/list');
          const tools = (result?.tools || []).map(t => ({
            name: t.name,
            description: t.description || t.name,
            inputSchema: t.inputSchema || { type: 'object', properties: {} }
          }));

          if (!resolved) {
            resolved = true;
            clearTimeout(timeoutId);
            cleanup();
            resolve({
              tools,
              error: null,
              missingSecrets: []
            });
          }
        } catch (err) {
          if (!resolved) {
            resolved = true;
            clearTimeout(timeoutId);
            cleanup();
            resolve({
              tools: [],
              error: err.message,
              missingSecrets: []
            });
          }
        }
      })();

    } catch (err) {
      if (!resolved) {
        resolved = true;
        clearTimeout(timeoutId);
        resolve({
          tools: [],
          error: `Failed to spawn: ${err.message}`,
          missingSecrets: []
        });
      }
    }
  });
}

// =============================================================================
// TOOL INDEX READ/WRITE
// =============================================================================

/**
 * Read tool index from cache file
 * @returns {ToolIndex | null}
 */
export function readToolIndex() {
  try {
    const content = fs.readFileSync(TOOL_INDEX_PATH, 'utf-8');
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/**
 * Write tool index atomically
 * @param {ToolIndex} index
 */
export function writeToolIndex(index) {
  // Ensure cache directory exists
  const cacheDir = path.dirname(TOOL_INDEX_PATH);
  if (!fs.existsSync(cacheDir)) {
    fs.mkdirSync(cacheDir, { recursive: true });
  }

  index.updatedAt = new Date().toISOString();
  const content = JSON.stringify(index, null, 2);

  // Atomic write
  fs.writeFileSync(TOOL_INDEX_TMP, content, { mode: 0o600 });
  fs.renameSync(TOOL_INDEX_TMP, TOOL_INDEX_PATH);
}

/**
 * Create empty tool index
 * @returns {ToolIndex}
 */
export function createToolIndex() {
  return {
    version: 1,
    updatedAt: new Date().toISOString(),
    byStack: {}
  };
}

/**
 * Remove one stack entry from the cached tool index.
 * @param {string} stackId - Stack identifier, e.g. "stack:slack"
 * @returns {boolean} Whether a cached entry was removed
 */
export function removeStackFromToolIndex(stackId) {
  const normalizedStackId = typeof stackId === 'string' ? stackId.trim() : '';
  if (!normalizedStackId) {
    throw new Error('stackId is required to remove a stack from the tool index');
  }

  const index = readToolIndex();
  if (!index?.byStack || !Object.prototype.hasOwnProperty.call(index.byStack, normalizedStackId)) {
    return false;
  }

  delete index.byStack[normalizedStackId];
  writeToolIndex(index);
  return true;
}

// =============================================================================
// INDEX ALL STACKS
// =============================================================================

/**
 * Index all installed stacks
 * @param {Object} [options]
 * @param {string[]} [options.stacks] - Specific stacks to index (default: all)
 * @param {(msg: string) => void} [options.log] - Log function
 * @param {number} [options.timeout] - Per-stack timeout
 * @returns {Promise<{ indexed: number, failed: number, index: ToolIndex }>}
 */
export async function indexAllStacks(options = {}) {
  const { stacks: stackFilter, log = console.log, timeout } = options;

  const config = readRudiConfig();
  if (!config) {
    throw new Error('rudi.json not found');
  }

  const index = readToolIndex() || createToolIndex();
  let indexed = 0;
  let failed = 0;

  const stackIds = stackFilter || Object.keys(config.stacks || {});

  for (const stackId of stackIds) {
    const stackConfig = config.stacks[stackId];
    if (!stackConfig) {
      log(`  ⚠ Stack not found: ${stackId}`);
      failed++;
      continue;
    }

    if (!stackConfig.installed) {
      log(`  ⚠ Stack not installed: ${stackId}`);
      failed++;
      continue;
    }

    log(`Indexing ${stackId}...`);

    const result = await discoverStackTools(stackId, stackConfig, { timeout, log });

    index.byStack[stackId] = {
      indexedAt: new Date().toISOString(),
      tools: result.tools,
      error: result.error,
      missingSecrets: result.missingSecrets.length > 0 ? result.missingSecrets : undefined
    };

    if (result.error) {
      log(`  ✗ ${result.error}`);
      failed++;
    } else {
      log(`  ✓ ${result.tools.length} tools`);
      indexed++;
    }
  }

  // Write updated index
  writeToolIndex(index);

  return { indexed, failed, index };
}

// =============================================================================
// EXPORTS
// =============================================================================

export { TOOL_INDEX_PATH };
