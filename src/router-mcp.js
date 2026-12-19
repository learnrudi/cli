#!/usr/bin/env node
/**
 * RUDI Router MCP Server
 *
 * Central MCP dispatcher that:
 * - Reads ~/.rudi/rudi.json
 * - Lists all installed stack tools (namespaced)
 * - Proxies tool calls to correct stack subprocess
 * - Maintains connection pool per stack
 *
 * Design decisions:
 * - Cached tool index: Fast tools/list without spawning all stacks
 * - Lazy spawn: Only spawn stack servers when needed
 * - stdout = protocol only: All logging goes to stderr
 * - Handle null IDs: MCP notifications have id: null
 */

import { spawn } from 'child_process';
import * as fs from 'fs';
import * as path from 'path';
import * as readline from 'readline';
import * as os from 'os';

import { resolveStackSecret } from '@learnrudi/secrets';
import { createRouterDispatcher } from '@learnrudi/mcp/router-core';
import { loadRouterSettings } from './router-settings.js';
import { createResultReceipt } from './router-results.js';

// =============================================================================
// CONSTANTS
// =============================================================================

const RUDI_HOME = process.env.RUDI_HOME || path.join(os.homedir(), '.rudi');
const RUDI_JSON_PATH = path.join(RUDI_HOME, 'rudi.json');
const TOOL_INDEX_PATH = path.join(RUDI_HOME, 'cache', 'tool-index.json');

const REQUEST_TIMEOUT_MS = 30000;
// Speech allows 120 seconds at the provider plus a 5-second outer allowance.
const SPEECH_TIMEOUT_MS = 150000;
const MAX_OUTSTANDING_REQUESTS = 128;
const PROTOCOL_VERSION = '2024-11-05';
const DEFAULT_IDLE_TTL_MS = 10 * 60 * 1000;
const DEFAULT_MAX_SERVERS = 8;
const DEFAULT_CLEANUP_INTERVAL_MS = 30000;
const DEFAULT_FORCE_KILL_MS = 2000;

const IDLE_TTL_MS = readIntEnv('RUDI_ROUTER_IDLE_TTL_MS', DEFAULT_IDLE_TTL_MS);
const MAX_SERVERS = readIntEnv('RUDI_ROUTER_MAX_SERVERS', DEFAULT_MAX_SERVERS);
const CLEANUP_INTERVAL_MS = readIntEnv('RUDI_ROUTER_CLEANUP_INTERVAL_MS', DEFAULT_CLEANUP_INTERVAL_MS);
const FORCE_KILL_MS = readIntEnv('RUDI_ROUTER_FORCE_KILL_MS', DEFAULT_FORCE_KILL_MS);
const LIVE_TOOL_LIST = readBoolEnv('RUDI_ROUTER_LIVE_TOOL_LIST', false);
const TOOL_NAME_STYLE = process.env.RUDI_ROUTER_TOOL_NAMES === 'portable'
  ? 'portable'
  : 'canonical';

// =============================================================================
// STATE
// =============================================================================

/** @type {Map<string, StackServer>} */
const serverPool = new Map();
// Failed disk writes retain only the latest state; never resubmit a provider call.
const unsavedResults = new Map();

/** @type {RudiConfig | null} */
let rudiConfig = null;
let routerSettings = {};

/** @type {Object | null} */
let toolIndex = null;
let cleanupTimer = null;

// =============================================================================
// TYPES (JSDoc)
// =============================================================================

/**
 * @typedef {Object} StackServer
 * @property {import('child_process').ChildProcess} process
 * @property {readline.Interface} rl
 * @property {Map<string|number, PendingRequest>} pending
 * @property {string} buffer
 * @property {boolean} initialized
 * @property {string} stackId
 * @property {number} spawnedAt
 * @property {number} lastUsedAt
 * @property {boolean} terminating
 */

/**
 * @typedef {Object} PendingRequest
 * @property {(value: JsonRpcResponse) => void} resolve
 * @property {(error: Error) => void} reject
 * @property {NodeJS.Timeout} timeout
 * @property {{file: string, write: (state: Object) => boolean}} [receipt]
 */

/**
 * @typedef {Object} JsonRpcRequest
 * @property {'2.0'} jsonrpc
 * @property {string|number|null} [id]
 * @property {string} method
 * @property {Object} [params]
 */

/**
 * @typedef {Object} JsonRpcResponse
 * @property {'2.0'} jsonrpc
 * @property {string|number|null} id
 * @property {*} [result]
 * @property {{code: number, message: string, data?: *}} [error]
 */

// =============================================================================
// LOGGING (all to stderr to keep stdout clean for MCP protocol)
// =============================================================================

function log(msg) {
  process.stderr.write(`[rudi-router] ${msg}\n`);
}

function debug(msg) {
  if (process.env.DEBUG) {
    process.stderr.write(`[rudi-router:debug] ${msg}\n`);
  }
}

// =============================================================================
// ENV & PROCESS HELPERS
// =============================================================================

function readIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}

function readBoolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === undefined) return fallback;
  return ['1', 'true', 'yes', 'on'].includes(String(raw).toLowerCase());
}

function hasProcessExited(proc) {
  return proc.exitCode !== null || proc.signalCode !== null;
}

function existingDirectory(dirPath) {
  return typeof dirPath === 'string' && fs.existsSync(dirPath) && fs.statSync(dirPath).isDirectory();
}

function getRudiExecutionPathEntries() {
  const entries = [path.join(RUDI_HOME, 'bins')];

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

function isProcessUsable(proc) {
  return proc && !hasProcessExited(proc) && !proc.killed;
}

function markServerUsed(server) {
  server.lastUsedAt = Date.now();
}

function saveResult(receipt, state) {
  if (receipt.write(state)) {
    unsavedResults.delete(receipt.file);
    return true;
  }
  if (!unsavedResults.has(receipt.file)) {
    log(`Result persistence failed; retaining in memory: file=${receipt.file}`);
  }
  unsavedResults.set(receipt.file, { receipt, state });
  return false;
}

function flushResults() {
  for (const { receipt, state } of unsavedResults.values()) saveResult(receipt, state);
}

function rejectPending(server, reason) {
  for (const [, pending] of server.pending) {
    clearTimeout(pending.timeout);
    if (pending.receipt) saveResult(pending.receipt, { status: 'interrupted', reason });
    pending.reject(new Error(reason));
  }
  server.pending.clear();
}

function terminateServer(stackId, server, reason) {
  if (!server || server.terminating) return;

  server.terminating = true;
  serverPool.delete(stackId);

  if (hasProcessExited(server.process)) {
    rejectPending(server, `Stack ${stackId} exited`);
    return;
  }

  log(`Stopping stack ${stackId}: ${reason}`);
  // Shutdown exits the router before the child's close event can run.
  rejectPending(server, `Stack ${stackId} stopped: ${reason}; outcome unknown`);
  try {
    server.process.kill('SIGTERM');
  } catch {
    // Ignore kill errors; process may already be gone.
  }

  const killTimer = setTimeout(() => {
    if (!hasProcessExited(server.process)) {
      log(`Force killing stack ${stackId}`);
      try {
        server.process.kill('SIGKILL');
      } catch {
        // Ignore kill errors; process may already be gone.
      }
    }
  }, FORCE_KILL_MS);
  if (killTimer.unref) killTimer.unref();
}

function cleanupServerPool() {
  flushResults();
  const now = Date.now();

  for (const [stackId, server] of serverPool) {
    if (server.terminating) continue;
    if (!isProcessUsable(server.process)) {
      terminateServer(stackId, server, 'process-not-usable');
      continue;
    }
    if (server.pending.size > 0) continue;
    if (IDLE_TTL_MS > 0 && now - server.lastUsedAt > IDLE_TTL_MS) {
      terminateServer(stackId, server, `idle ${Math.round((now - server.lastUsedAt) / 1000)}s`);
    }
  }

  if (MAX_SERVERS > 0 && serverPool.size > MAX_SERVERS) {
    const evictable = Array.from(serverPool.entries())
      .filter(([, server]) => !server.terminating && server.pending.size === 0)
      .sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);

    let index = 0;
    while (serverPool.size > MAX_SERVERS && index < evictable.length) {
      const [stackId, server] = evictable[index++];
      terminateServer(stackId, server, 'pool-limit');
    }
  }
}

// =============================================================================
// CONFIG & SECRETS
// =============================================================================

/**
 * Load rudi.json
 * @returns {Object}
 */
function loadRudiConfig() {
  try {
    const content = fs.readFileSync(RUDI_JSON_PATH, 'utf-8');
    return JSON.parse(content);
  } catch (err) {
    log(`Failed to load rudi.json: ${err.message}`);
    return { stacks: {}, runtimes: {}, binaries: {}, secrets: {} };
  }
}

/**
 * Load tool index from cache file
 * @returns {Object | null}
 */
function loadToolIndex() {
  try {
    const content = fs.readFileSync(TOOL_INDEX_PATH, 'utf-8');
    return JSON.parse(content);
  } catch {
    return null;
  }
}

/**
 * Get secrets for a specific stack
 * @param {string} stackId
 * @returns {Object<string, string>}
 */
async function getStackSecrets(stackId, discovery) {
  const stackConfig = rudiConfig?.stacks?.[stackId];
  if (!stackConfig?.secrets) return {};

  const result = {};
  for (const secretDef of stackConfig.secrets) {
    const name = typeof secretDef === 'string' ? secretDef : (secretDef.name || secretDef.key);
    if (!name) continue;
    const value = await resolveStackSecret(name, stackId, { discovery });
    if (value) result[name] = value;
  }
  return result;
}

// =============================================================================
// STACK SERVER MANAGEMENT
// =============================================================================

/**
 * Spawn a stack MCP server as subprocess
 * @param {string} stackId
 * @param {Object} stackConfig
 * @returns {StackServer}
 */
function spawnStackServer(stackId, stackConfig, secrets) {
  const launch = stackConfig.launch;
  if (!launch || !launch.bin) {
    throw new Error(`Stack ${stackId} has no launch configuration`);
  }

  // Validate binary exists before attempting spawn
  if (stackConfig.runtime === 'binary') {
    if (!fs.existsSync(launch.bin)) {
      throw new Error(`Binary not found for stack ${stackId}: ${launch.bin}`);
    }
  }

  const env = { ...process.env, ...routerSettings[stackId]?.env, ...secrets };
  prependRudiExecutionPath(env);

  debug(`Spawning stack ${stackId}: ${launch.bin} ${launch.args?.join(' ')}`);

  const childProcess = spawn(launch.bin, launch.args || [], {
    cwd: launch.cwd || stackConfig.path,
    stdio: ['pipe', 'pipe', 'pipe'],
    env
  });

  const rl = readline.createInterface({
    input: childProcess.stdout,
    terminal: false
  });

  /** @type {StackServer} */
  const server = {
    process: childProcess,
    rl,
    pending: new Map(),
    buffer: '',
    initialized: false,
    stackId,
    spawnedAt: Date.now(),
    lastUsedAt: Date.now(),
    terminating: false
  };

  // Handle responses from stack
  rl.on('line', (line) => {
    try {
      const response = JSON.parse(line);
      debug(`<< ${stackId}: ${line.slice(0, 200)}`);

      // Handle notifications (id is null or missing)
      if (response.id === null || response.id === undefined) {
        debug(`Notification from ${stackId}: ${response.method || 'unknown'}`);
        return;
      }

      const pending = server.pending.get(response.id);
      if (pending) {
        clearTimeout(pending.timeout);
        markServerUsed(server);
        if (pending.receipt) {
          saveResult(pending.receipt, { status: 'completed', response });
        } else {
          pending.resolve(response);
        }
        server.pending.delete(response.id);
      }
    } catch (err) {
      debug(`Failed to parse response from ${stackId}: ${err.message}`);
    }
  });

  // Pipe stack stderr to our stderr
  childProcess.stderr?.on('data', (data) => {
    process.stderr.write(`[${stackId}] ${data}`);
  });

  childProcess.on('error', (err) => {
    log(`Stack process error (${stackId}): ${err.message}`);
    rejectPending(server, `Stack ${stackId} error: ${err.message}`);
    serverPool.delete(stackId);
  });

  // Wait for stdout to drain so a final response written before exit is retained.
  childProcess.on('close', (code, signal) => {
    debug(`Stack ${stackId} exited: code=${code}, signal=${signal}`);
    rejectPending(server, `Stack ${stackId} exited (code=${code}, signal=${signal || 'none'})`);
    rl.close();
    serverPool.delete(stackId);
  });

  return server;
}

/**
 * Get or spawn a stack server
 * @param {string} stackId
 * @returns {StackServer}
 */
const starting = new Map();

async function getOrSpawnServer(stackId, discovery = false) {
  if (starting.has(stackId)) return starting.get(stackId);
  const pending = startServer(stackId, discovery);
  starting.set(stackId, pending);
  try {
    return await pending;
  } finally {
    starting.delete(stackId);
  }
}

async function startServer(stackId, discovery) {
  const existing = serverPool.get(stackId);
  if (existing && isProcessUsable(existing.process) && !existing.terminating) {
    markServerUsed(existing);
    return existing;
  }
  if (existing) {
    terminateServer(stackId, existing, 'stale');
  }

  const stackConfig = rudiConfig?.stacks?.[stackId];
  if (!stackConfig) {
    throw new Error(`Stack not found: ${stackId}`);
  }

  if (!stackConfig.installed) {
    throw new Error(`Stack not installed: ${stackId}`);
  }

  const server = spawnStackServer(stackId, stackConfig, await getStackSecrets(stackId, discovery));
  serverPool.set(stackId, server);
  return server;
}

/**
 * Send JSON-RPC request to stack server
 * @param {StackServer} server
 * @param {JsonRpcRequest} request
 * @param {number} [timeoutMs]
 * @returns {Promise<JsonRpcResponse>}
 */
async function sendToStack(server, request, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (!isProcessUsable(server.process) || server.terminating) {
      reject(new Error(`Stack ${server.stackId} is not available`));
      return;
    }

    const outstanding = Array.from(serverPool.values())
      .reduce((total, active) => total + active.pending.size, unsavedResults.size);
    if (outstanding >= MAX_OUTSTANDING_REQUESTS) {
      reject(new Error(`Router capacity ${MAX_OUTSTANDING_REQUESTS} reached; request not dispatched. Inspect pending results before retrying.`));
      return;
    }

    const timeout = setTimeout(() => {
      if (request.method === 'tools/call') {
        const label = `${server.stackId}.${request.params.name}`;
        const receipt = createResultReceipt(RUDI_HOME, {
          requestId: request.id, stackId: server.stackId, tool: request.params.name,
          timeoutMs, timedOutAt: new Date().toISOString(),
        });
        server.pending.get(request.id).receipt = receipt;
        const saved = saveResult(receipt, { status: 'pending' });
        const recovery = saved
          ? `Result file: ${receipt.file}`
          : `Result persistence unavailable; inspect outputs before retrying. Result file: ${receipt.file}`;
        log(`Tool timeout: ${label}, deadline=${timeoutMs}ms, request=${request.id}`);
        reject(new Error(`Tool ${label} timed out after ${timeoutMs} ms; downstream work may still be running. Do not retry until its outcome is checked. ${recovery}`));
      } else {
        server.pending.delete(request.id);
        reject(new Error(`Request timeout: ${request.method}`));
      }
    }, timeoutMs);

    server.pending.set(request.id, { resolve, reject, timeout });

    const line = JSON.stringify(request) + '\n';
    debug(`>> ${line.slice(0, 200)}`);
    markServerUsed(server);
    server.process.stdin?.write(line);
  });
}

/**
 * Initialize a stack server (MCP handshake)
 * @param {StackServer} server
 * @param {string} stackId
 */
async function initializeStack(server, stackId) {
  if (server.initialized) return;
  markServerUsed(server);

  const initRequest = {
    jsonrpc: '2.0',
    id: `init-${stackId}-${Date.now()}`,
    method: 'initialize',
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: {
        name: 'rudi-router',
        version: '1.0.0'
      }
    }
  };

  try {
    const response = await sendToStack(server, initRequest);
    if (!response.error) {
      server.initialized = true;
      debug(`Stack ${stackId} initialized`);

      // Send initialized notification
      server.process.stdin?.write(JSON.stringify({
        jsonrpc: '2.0',
        method: 'notifications/initialized'
      }) + '\n');
    }
  } catch (err) {
    debug(`Failed to initialize ${stackId}: ${err.message}`);
  }
}

// =============================================================================
// MCP HANDLERS
// =============================================================================

/**
 * List all tools from all installed stacks (namespaced)
 * Priority: 1. tool-index.json cache, 2. rudi.json inline tools, 3. live query
 * @returns {Promise<Array<{name: string, description: string, inputSchema: Object}>>}
 */
async function discoverStackTools() {
  const stacks = [];
  const skippedStacks = [];

  for (const [stackId, stackConfig] of Object.entries(rudiConfig?.stacks || {})) {
    if (!stackConfig.installed) continue;

    // 1. Check tool-index.json cache (from `rudi index` command)
    const indexEntry = toolIndex?.byStack?.[stackId];
    if (indexEntry?.tools && indexEntry.tools.length > 0 && !indexEntry.error) {
      stacks.push({ stackId, tools: indexEntry.tools });
      continue;
    }

    // 2. Check inline tools in rudi.json (legacy/fallback)
    if (stackConfig.tools && stackConfig.tools.length > 0) {
      stacks.push({ stackId, tools: stackConfig.tools });
      continue;
    }

    // 3. Fall back to querying the stack (slow, spawns server)
    if (!LIVE_TOOL_LIST) {
      skippedStacks.push(stackId);
      continue;
    }
    try {
      const server = await getOrSpawnServer(stackId, true);
      await initializeStack(server, stackId);

      const response = await sendToStack(server, {
        jsonrpc: '2.0',
        id: `list-${stackId}-${Date.now()}`,
        method: 'tools/list'
      });

      if (!Array.isArray(response.result?.tools)) {
        throw new Error('tools/list result.tools must be an array');
      }
      stacks.push({ stackId, tools: response.result.tools });
    } catch (err) {
      log(`Failed to list tools from ${stackId}: ${err.message}`);
      // Continue with other stacks
    }
  }

  if (skippedStacks.length > 0) {
    log(`Skipped live tools/list for ${skippedStacks.length} stacks (enable RUDI_ROUTER_LIVE_TOOL_LIST=1 or run "rudi index")`);
  }

  return stacks;
}

/**
 * Call a tool on the appropriate stack
 * @param {string} toolName - Namespaced tool name (e.g., "slack.send_message")
 * @param {Object} arguments_
 * @returns {Promise<*>}
 */
async function executeStackTool({ stackId, toolName, arguments: arguments_ }) {
  if (!rudiConfig?.stacks?.[stackId]) {
    throw new Error(`Stack not found: ${stackId}`);
  }

  const server = await getOrSpawnServer(stackId);
  await initializeStack(server, stackId);
  const deadlines = routerSettings[stackId]?.toolTimeoutMs;
  const timeoutMs = deadlines && Object.hasOwn(deadlines, toolName)
    ? deadlines[toolName]
    : (stackId === 'stack:speech-generator' && toolName === 'generate_speech'
      ? SPEECH_TIMEOUT_MS : REQUEST_TIMEOUT_MS);

  const response = await sendToStack(server, {
    jsonrpc: '2.0',
    id: `call-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    method: 'tools/call',
    params: {
      name: toolName,
      arguments: arguments_
    }
  }, timeoutMs);

  if (response.error) {
    throw new Error(`Tool error: ${response.error.message}`);
  }

  return response.result;
}

// =============================================================================
// MAIN MCP PROTOCOL LOOP
// =============================================================================

/**
 * Handle incoming JSON-RPC request
 * @param {JsonRpcRequest} request
 * @returns {Promise<JsonRpcResponse>}
 */
const dispatcher = createRouterDispatcher({
  protocolVersion: PROTOCOL_VERSION,
  serverInfo: { name: 'rudi-router', version: '1.0.0' },
  toolNameStyle: TOOL_NAME_STYLE,
  // Local stdio historically permits direct calls to installed stack tools
  // even when discovery is unavailable. Hosted consumers keep the shared
  // core's fail-closed discovered-only default.
  callPolicy: 'adapter-authoritative',
  discoverStackTools,
  executeStackTool,
});
const { handleRequest } = dispatcher;

/**
 * Main entry point
 */
async function main() {
  log('Starting RUDI Router MCP Server');
  log(`Pool config: max=${MAX_SERVERS <= 0 ? 'unlimited' : MAX_SERVERS}, idleTTL=${IDLE_TTL_MS}ms, cleanup=${CLEANUP_INTERVAL_MS}ms`);
  log(`Live tools/list: ${LIVE_TOOL_LIST ? 'enabled' : 'disabled'}`);
  log(`Tool name style: ${TOOL_NAME_STYLE}`);

  // Load config
  rudiConfig = loadRudiConfig();
  routerSettings = loadRouterSettings(RUDI_HOME);
  const stackCount = Object.keys(rudiConfig.stacks || {}).length;
  log(`Loaded ${stackCount} stacks from rudi.json`);

  // Load tool index cache
  toolIndex = loadToolIndex();
  if (toolIndex) {
    const cachedStacks = Object.keys(toolIndex.byStack || {}).length;
    log(`Loaded tool index (${cachedStacks} stacks cached)`);
  } else {
    log('No tool index cache found (run: rudi index)');
  }

  // Set up stdin/stdout for MCP protocol
  const rl = readline.createInterface({
    input: process.stdin,
    terminal: false
  });

  rl.on('line', async (line) => {
    try {
      const request = JSON.parse(line);
      debug(`Received: ${line.slice(0, 200)}`);

      const response = await handleRequest(request);

      // Don't respond to notifications
      if (response !== null) {
        const responseStr = JSON.stringify(response);
        debug(`Sending: ${responseStr.slice(0, 200)}`);
        process.stdout.write(responseStr + '\n');
      }
    } catch (err) {
      // Parse error
      const errorResponse = {
        jsonrpc: '2.0',
        id: null,
        error: {
          code: -32700,
          message: `Parse error: ${err.message}`
        }
      };
      process.stdout.write(JSON.stringify(errorResponse) + '\n');
    }
  });

  rl.on('close', () => {
    log('stdin closed, shutting down');
    // Clean up all spawned servers
    for (const [stackId, server] of serverPool) {
      debug(`Killing stack ${stackId}`);
      terminateServer(stackId, server, 'stdin-closed');
    }
    if (cleanupTimer) clearInterval(cleanupTimer);
    process.exit(0);
  });

  // Handle process termination
  process.on('SIGTERM', () => {
    log('SIGTERM received, shutting down');
    for (const [stackId, server] of serverPool) {
      terminateServer(stackId, server, 'sigterm');
    }
    if (cleanupTimer) clearInterval(cleanupTimer);
    process.exit(0);
  });

  process.on('SIGINT', () => {
    log('SIGINT received, shutting down');
    for (const [stackId, server] of serverPool) {
      terminateServer(stackId, server, 'sigint');
    }
    if (cleanupTimer) clearInterval(cleanupTimer);
    process.exit(0);
  });

  // Periodic pool cleanup (idle eviction, LRU capping)
  cleanupTimer = setInterval(cleanupServerPool, CLEANUP_INTERVAL_MS);
  if (cleanupTimer.unref) cleanupTimer.unref();
}

// Run
main().catch(err => {
  log(`Fatal error: ${err.message}`);
  process.exit(1);
});
