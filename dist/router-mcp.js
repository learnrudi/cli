#!/usr/bin/env node

// src/connectors/client.js
import { randomUUID } from "node:crypto";
var RESOURCE = "https://router.learnrudi.com/mcp";
var API = RESOURCE + "/connectors";
var protocol = "2025-11-25";
var namePattern = /^[a-z0-9-]+\.[A-Za-z0-9_-]+$/;
async function readReply(response) {
  if (response.status === 401) throw new Error("Sign in using rudi connectors login.");
  if (response.status === 403) throw new Error("Connector access denied.");
  if (response.status === 429) throw new Error("Connector quota reached.");
  if (!response.ok) throw new Error("Connector unavailable. Check your connection and setup.");
  if (response.status === 202 || response.status === 204) return null;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw new Error("Connector response too large.");
    chunks.push(chunk);
  }
  const value = Buffer.concat(chunks).toString("utf8");
  const stream = response.headers.get("content-type")?.startsWith("text/event-stream");
  const payload = stream ? value.split(/\r?\n/).filter((line) => line.startsWith("data:")).map((line) => line.slice(5)).join("\n") : value;
  try {
    return JSON.parse(payload);
  } catch {
    throw new Error("Invalid connector response.");
  }
}
function createConnectorClient(token, transport = fetch) {
  async function request(url, body, timeout = 6e3) {
    const access = await token();
    if (!access) throw new Error("Use rudi connectors login.");
    const headers = {
      authorization: "Bearer " + access,
      accept: "application/json, text/event-stream",
      "content-type": "application/json",
      "mcp-protocol-version": protocol
    };
    let response;
    try {
      response = await transport(url, {
        method: body ? "POST" : "GET",
        redirect: "error",
        headers,
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(timeout)
      });
    } catch {
      throw new Error("Admin unavailable. The outcome of a submitted request may be uncertain.");
    }
    return readReply(response);
  }
  async function rpc(method, params) {
    const id = randomUUID();
    const result = await request(
      RESOURCE,
      { jsonrpc: "2.0", id, method, params },
      method === "tools/call" ? 28e3 : 6e3
    );
    if (result?.id !== id || result.jsonrpc !== "2.0" || result.error || !result.result) {
      throw new Error("Remote tool unavailable. Check access and connector status.");
    }
    return result.result;
  }
  async function initialize() {
    const reply = await rpc("initialize", {
      protocolVersion: protocol,
      capabilities: {},
      clientInfo: { name: "rudi-connectors", version: "1.0.0" }
    });
    if (reply.protocolVersion !== protocol || !reply.capabilities?.tools)
      throw new Error("Unsupported connector gateway.");
    await request(RESOURCE, { jsonrpc: "2.0", method: "notifications/initialized" });
  }
  return {
    async catalog() {
      const data = await request(API);
      if (!Array.isArray(data?.connectors) || data.connectors.some(
        (c) => !/^[a-z0-9-]+$/.test(c.id) || !Array.isArray(c.tools) || c.tools.some((n) => !namePattern.test(n)) || typeof c.enabled !== "boolean" || typeof c.ready !== "boolean"
      ))
        throw new Error("Invalid connector catalog.");
      return data.connectors;
    },
    change: (action, id, account, extra = {}) => request(API, { action, id, account, ...extra }, 2e4),
    async list() {
      await initialize();
      const result = await rpc("tools/list", {});
      if (!Array.isArray(result.tools) || result.nextCursor || result.tools.some(
        (t) => !namePattern.test(t.name) || t.inputSchema?.type !== "object" || typeof t.description !== "string"
      )) {
        throw new Error("Invalid remote tool list.");
      }
      return result.tools;
    },
    async call(name, args) {
      await initialize();
      const result = await rpc("tools/call", { name, arguments: args });
      if (!Array.isArray(result.content)) throw new Error("Invalid tool result.");
      return result;
    }
  };
}

// src/connectors/session.js
import fs from "node:fs";
import path from "node:path";
import { randomUUID as randomUUID2 } from "node:crypto";
function deviceSession(home) {
  const dir = path.join(home, "state", "connectors");
  const file = path.join(dir, "session.json");
  function read() {
    try {
      const stat = fs.lstatSync(file);
      if (!stat.isFile() || stat.mode & 63 || stat.uid !== process.getuid?.() || stat.size > 262144 || fs.realpathSync(file) !== file)
        throw new Error();
      const data = JSON.parse(fs.readFileSync(file, "utf8"));
      if (!Array.isArray(data.reserved) || typeof data.access !== "string" || !Number.isSafeInteger(data.expires))
        throw new Error();
      return data;
    } catch (err) {
      if (err.code === "ENOENT") return null;
      throw new Error("Invalid private connector session. Sign in again.");
    }
  }
  function save(data) {
    fs.mkdirSync(dir, { recursive: true, mode: 448 });
    if (fs.realpathSync(dir) !== dir || fs.statSync(dir).mode & 63)
      throw new Error("Connector directory must be private.");
    const tmp = path.join(dir, randomUUID2());
    fs.writeFileSync(tmp, JSON.stringify(data), { mode: 384, flag: "wx" });
    fs.renameSync(tmp, file);
  }
  return {
    read,
    save,
    logout: () => fs.rmSync(file, { force: true }),
    token() {
      const data = read();
      if (!data || data.expires <= Date.now())
        throw new Error("Use rudi connectors login to renew your session.");
      return data.access;
    }
  };
}

// src/connectors/router.js
function createHybridRouter({
  client,
  localDiscovery,
  localCall,
  reserved = [],
  remember = () => {
  },
  warn = () => {
  }
}) {
  const managed = new Set(reserved);
  let routes = /* @__PURE__ */ new Map();
  let refresh;
  let attempted = false;
  async function update() {
    const catalog = await client.catalog();
    const enabled = /* @__PURE__ */ new Set();
    let changed = false;
    for (const entry of catalog) {
      if (!entry.enabled && entry.revision === 0) continue;
      for (const name of entry.tools) {
        if (!managed.has(name)) {
          managed.add(name);
          changed = true;
        }
        if (entry.ready && entry.enabled) enabled.add(name);
      }
    }
    if (changed) remember([...managed]);
    const next = /* @__PURE__ */ new Map();
    for (const tool of enabled.size ? await client.list() : []) {
      if (!enabled.has(tool.name) || next.has(tool.name)) throw new Error("Unexpected remote tool.");
      next.set(tool.name, tool);
    }
    routes = next;
  }
  function sync() {
    refresh ??= update().catch(() => {
      routes = /* @__PURE__ */ new Map();
      warn("Admin connectors unavailable. Check rudi connectors list.");
    }).finally(() => {
      attempted = true;
      refresh = void 0;
    });
    return refresh;
  }
  return {
    async discover() {
      const [local] = await Promise.all([localDiscovery(), sync()]);
      const stacks = /* @__PURE__ */ new Map();
      for (const stack of local) {
        const id = stack.stackId.replace(/^stack:/, "");
        stacks.set(
          stack.stackId,
          stack.tools.filter((t) => !managed.has(id + "." + t.name))
        );
      }
      for (const [full, tool] of routes) {
        const [id, name] = full.split(".");
        const key = "stack:" + id;
        if (!stacks.has(key)) stacks.set(key, []);
        stacks.get(key).push({ ...tool, name, description: "[Admin] " + tool.description });
      }
      return [...stacks].map(([stackId, tools]) => ({ stackId, tools }));
    },
    async call(request) {
      const name = request.stackId.replace(/^stack:/, "") + "." + request.toolName;
      if (!attempted || refresh || managed.has(name) && !routes.has(name)) await sync();
      if (!managed.has(name)) return localCall(request);
      if (!routes.has(name)) throw new Error("Remote connector disabled or unavailable.");
      return client.call(name, request.arguments);
    }
  };
}
function deviceRouter(home, localDiscovery, localCall, warn) {
  const local = { discover: localDiscovery, call: localCall };
  if (process.env.RUDI_ROUTER_LOCAL_ONLY === "1") return local;
  const session = deviceSession(home);
  const login = session.read();
  if (!login) return local;
  const client = createConnectorClient(() => {
    const access = session.token();
    if (access !== login.access) throw new Error("Connector session changed. Restart the router.");
    return access;
  });
  return createHybridRouter({
    client,
    localDiscovery,
    localCall,
    warn,
    reserved: login.reserved,
    remember(reserved) {
      const current = session.read();
      if (current?.access === login.access)
        session.save({ ...current, reserved: [.../* @__PURE__ */ new Set([...current.reserved, ...reserved])] });
    }
  });
}

// src/router-mcp.js
import { spawn } from "child_process";
import * as fs5 from "fs";
import * as path6 from "path";
import * as readline from "readline";
import * as os2 from "os";

// packages/secrets/src/index.js
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import * as fs2 from "fs";
import * as path3 from "path";

// packages/env/src/index.js
import path2 from "path";
import os from "os";
var RUDI_HOME = process.env.RUDI_HOME ? path2.resolve(process.env.RUDI_HOME) : path2.join(os.homedir(), ".rudi");
var CLAUDE_HOME = process.env.CLAUDE_HOME ? path2.resolve(process.env.CLAUDE_HOME) : path2.join(os.homedir(), ".claude");
var PATHS = {
  // Root
  home: RUDI_HOME,
  // Installed machine-local applications
  apps: path2.join(RUDI_HOME, "apps"),
  // Installed RUDI packages
  packages: path2.join(RUDI_HOME, "packages"),
  stacks: path2.join(RUDI_HOME, "stacks"),
  skills: path2.join(RUDI_HOME, "skills"),
  prompts: path2.join(RUDI_HOME, "skills"),
  // Backward compat alias -> skills
  workflows: path2.join(RUDI_HOME, "workflows"),
  // Durable generated artifacts. `output/` is retained only as a legacy
  // compatibility path while existing consumers migrate to `outputs/`.
  outputs: path2.join(RUDI_HOME, "outputs"),
  legacyOutput: path2.join(RUDI_HOME, "output"),
  // Runtimes (interpreters: node, python, deno, bun)
  runtimes: path2.join(RUDI_HOME, "runtimes"),
  // Binaries (utility CLIs: ffmpeg, imagemagick, ripgrep, etc.)
  binaries: path2.join(RUDI_HOME, "binaries"),
  // Legacy RUDI-managed agent metadata. Retained only for explicit migration
  // and removal; native Agent Hosts are discovered outside ~/.rudi.
  agents: path2.join(RUDI_HOME, "agents"),
  // Runtime binaries (content-addressed)
  store: path2.join(RUDI_HOME, "store"),
  // Shims (symlinks to store/)
  bins: path2.join(RUDI_HOME, "bins"),
  // Lockfiles
  locks: path2.join(RUDI_HOME, "locks"),
  // Secrets (OS Keychain preferred, encrypted file fallback)
  vault: path2.join(RUDI_HOME, "vault"),
  // Database (shared with Studio)
  db: RUDI_HOME,
  dbFile: path2.join(RUDI_HOME, "rudi.db"),
  // Cache
  cache: path2.join(RUDI_HOME, "cache"),
  registryCache: path2.join(RUDI_HOME, "cache", "registry.json"),
  // Config
  config: path2.join(RUDI_HOME, "config.json"),
  // Logs
  logs: path2.join(RUDI_HOME, "logs")
};

// packages/secrets/src/index.js
var runOp = promisify(execFile);
var SECRETS_FILE = path3.join(PATHS.home, "secrets.json");
function isSecretsObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function loadSecretsWithoutMutation() {
  try {
    if (!fs2.existsSync(SECRETS_FILE)) return {};
    const content = fs2.readFileSync(SECRETS_FILE, "utf-8");
    const secrets = JSON.parse(content);
    return isSecretsObject(secrets) ? secrets : {};
  } catch {
    return {};
  }
}
function validateLink(stack, name, reference) {
  const parts = typeof reference === "string" ? reference.slice(5).split("/") : [];
  if (typeof stack !== "string" || !/^[a-z0-9][a-z0-9_-]*$/.test(stack) || typeof name !== "string" || !/^[A-Z][A-Z0-9_]*$/.test(name) || !reference?.startsWith?.("op://") || reference.length > 2048 || ![3, 4].includes(parts.length) || parts.some((part) => !part.trim() || !/^[a-zA-Z0-9_. -]+$/.test(part))) {
    throw new Error("Expected stack, UPPER_CASE name and op://vault/item/[section/]field");
  }
}
async function resolveStackSecret(name, stackId, { discovery = false } = {}) {
  const entry = loadSecretsWithoutMutation()[name];
  if (typeof entry === "string") return entry || null;
  if (!entry) return null;
  if (discovery) throw new Error("Linked credentials require cached discovery. Run rudi index.");
  if (entry.provider !== "1password" || entry.stack !== stackId?.replace(/^stack:/, "")) {
    throw new Error("Credential is not bound to this stack");
  }
  validateLink(entry.stack, name, entry.reference);
  try {
    const { stdout } = await runOp("op", ["read", "--no-newline", entry.reference], {
      timeout: 6e4,
      killSignal: "SIGKILL",
      maxBuffer: 65536,
      windowsHide: true
    });
    if (stdout && !stdout.includes("\0")) return stdout;
  } catch {
  }
  throw new Error("1Password resolution failed. Check op installation, sign-in and vault access.");
}

// packages/mcp/src/tool-names.js
import { createHash } from "node:crypto";
var PORTABLE_TOOL_NAME_MAX_LENGTH = 54;
var PORTABLE_TOOL_NAME_PATTERN = /^[a-zA-Z0-9_-]{1,54}$/;
function isPortableToolName(value) {
  return typeof value === "string" && PORTABLE_TOOL_NAME_PATTERN.test(value);
}
function portableBase(canonicalName) {
  return canonicalName.replace(/[^a-zA-Z0-9_-]/g, "_") || "tool";
}
function portableHash(canonicalName) {
  return createHash("sha256").update(canonicalName).digest("hex").slice(0, 8);
}
function hashedAlias(base, canonicalName) {
  const suffix = `_${portableHash(canonicalName)}`;
  return `${base.slice(0, PORTABLE_TOOL_NAME_MAX_LENGTH - suffix.length)}${suffix}`;
}
function buildPortableToolNameMap(canonicalNames) {
  const uniqueNames = [...new Set(canonicalNames)];
  const groupedByBase = /* @__PURE__ */ new Map();
  for (const canonicalName of uniqueNames) {
    const base = portableBase(canonicalName);
    const group = groupedByBase.get(base) || [];
    group.push(canonicalName);
    groupedByBase.set(base, group);
  }
  const canonicalToPortable = /* @__PURE__ */ new Map();
  const portableToCanonical = /* @__PURE__ */ new Map();
  for (const canonicalName of uniqueNames) {
    const base = portableBase(canonicalName);
    const collides = groupedByBase.get(base).length > 1;
    const alias = collides || !isPortableToolName(base) ? hashedAlias(base, canonicalName) : base;
    canonicalToPortable.set(canonicalName, alias);
    portableToCanonical.set(alias, canonicalName);
  }
  return { canonicalToPortable, portableToCanonical };
}

// packages/mcp/src/router-core.js
function nonEmptyString(value, label) {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`${label} must be a non-empty string`);
  }
  return value;
}
function canonicalToolName(stackId, toolName) {
  const stack = nonEmptyString(stackId, "stackId");
  const tool = nonEmptyString(toolName, "toolName");
  if (stack.includes(".")) throw new Error("stackId cannot contain a dot");
  return `${stack}.${tool}`;
}
function parseCanonicalToolName(value) {
  const name = nonEmptyString(value, "tool name");
  const dotIndex = name.indexOf(".");
  if (dotIndex <= 0 || dotIndex === name.length - 1) {
    throw new Error(`Invalid tool name format: ${name} (expected: stack.tool_name)`);
  }
  return {
    stackId: name.slice(0, dotIndex),
    toolName: name.slice(dotIndex + 1)
  };
}
function namespaceTools(discovered) {
  if (!Array.isArray(discovered)) {
    throw new Error("discoverStackTools must return an array");
  }
  const names = /* @__PURE__ */ new Set();
  const tools = [];
  for (const entry of discovered) {
    const stackId = nonEmptyString(entry?.stackId, "stackId");
    if (!Array.isArray(entry?.tools)) {
      throw new Error(`tools for ${stackId} must be an array`);
    }
    for (const tool of entry.tools) {
      const name = canonicalToolName(stackId, tool?.name);
      if (names.has(name)) throw new Error(`Duplicate tool name: ${name}`);
      names.add(name);
      tools.push({
        name,
        description: `[${stackId}] ${tool.description || tool.name}`,
        inputSchema: tool.inputSchema || { type: "object", properties: {} }
      });
    }
  }
  return tools;
}
function createRouterDispatcher(options) {
  if (typeof options?.discoverStackTools !== "function") {
    throw new Error("discoverStackTools adapter is required");
  }
  if (typeof options?.executeStackTool !== "function") {
    throw new Error("executeStackTool adapter is required");
  }
  const protocolVersion = options.protocolVersion || "2024-11-05";
  const serverInfo = options.serverInfo || { name: "rudi-router", version: "1.0.0" };
  const toolNameStyle = options.toolNameStyle === "portable" ? "portable" : "canonical";
  const callPolicy = options.callPolicy === "adapter-authoritative" ? "adapter-authoritative" : "discovered-only";
  let canonicalNames = /* @__PURE__ */ new Set();
  let portableToCanonical = /* @__PURE__ */ new Map();
  async function listTools() {
    const tools = namespaceTools(await options.discoverStackTools());
    canonicalNames = new Set(tools.map((tool) => tool.name));
    if (toolNameStyle !== "portable") return tools;
    const mapping = buildPortableToolNameMap(tools.map((tool) => tool.name));
    portableToCanonical = mapping.portableToCanonical;
    return tools.map((tool) => ({
      ...tool,
      name: mapping.canonicalToPortable.get(tool.name)
    }));
  }
  async function callTool(requestedName, arguments_ = {}) {
    let name = requestedName;
    let parsed;
    if (toolNameStyle === "portable") {
      if (portableToCanonical.size === 0) await listTools();
      name = portableToCanonical.get(requestedName);
      if (!name) throw new Error(`Unknown portable tool name: ${requestedName}`);
    } else if (callPolicy === "discovered-only") {
      parsed = parseCanonicalToolName(requestedName);
      if (canonicalNames.size === 0) await listTools();
      if (!canonicalNames.has(requestedName)) {
        throw new Error(`Unknown canonical tool name: ${requestedName}`);
      }
    }
    parsed ||= parseCanonicalToolName(name);
    return options.executeStackTool({
      stackId: parsed.stackId,
      toolName: parsed.toolName,
      arguments: arguments_
    });
  }
  async function handleRequest2(request) {
    const response = { jsonrpc: "2.0", id: request.id ?? null };
    try {
      switch (request.method) {
        case "initialize":
          response.result = {
            protocolVersion,
            capabilities: { tools: {} },
            serverInfo
          };
          break;
        case "notifications/initialized":
          return null;
        case "tools/list":
          response.result = { tools: await listTools() };
          break;
        case "tools/call":
          response.result = await callTool(
            request.params.name,
            request.params.arguments || {}
          );
          break;
        case "ping":
          response.result = {};
          break;
        default:
          if (request.id === null || request.id === void 0) return null;
          response.error = {
            code: -32601,
            message: `Method not found: ${request.method}`
          };
      }
    } catch (error) {
      response.error = {
        code: -32603,
        message: error instanceof Error ? error.message : "Internal error"
      };
    }
    return response;
  }
  return Object.freeze({ listTools, callTool, handleRequest: handleRequest2 });
}

// src/router-settings.js
import fs3 from "node:fs";
import path4 from "node:path";
function invalid(detail) {
  throw new Error(`Invalid router-settings.json: ${detail}`);
}
function isObject(value) {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}
function allowedKeys(value, keys) {
  return Object.keys(value).every((key) => keys.includes(key));
}
function validateEnvironment(env) {
  if (!isObject(env)) invalid("env must be an object");
  for (const [name, value] of Object.entries(env)) {
    if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(name) || typeof value !== "string" || value.includes("\0")) {
      invalid("env requires valid variable names and string values without NUL bytes");
    }
  }
}
function validateTimeouts(timeouts) {
  if (!isObject(timeouts)) invalid("toolTimeoutMs must be an object");
  for (const [name, value] of Object.entries(timeouts)) {
    if (!name.trim() || /[\u0000-\u001f\u007f]/.test(name) || !Number.isSafeInteger(value) || value < 1 || value > 9e5) {
      invalid("toolTimeoutMs requires tool names and integer milliseconds from 1 to 900000");
    }
  }
}
function loadRouterSettings(rudiHome) {
  const file = path4.join(rudiHome, "router-settings.json");
  let raw;
  try {
    if (fs3.statSync(file).size > 1024 * 1024) invalid("file exceeds 1 MiB");
    raw = fs3.readFileSync(file, "utf8");
  } catch (error) {
    if (error.code === "ENOENT") return {};
    if (error.message.startsWith("Invalid router-settings.json:")) throw error;
    throw new Error("Cannot read router-settings.json");
  }
  let settings;
  try {
    settings = JSON.parse(raw);
  } catch {
    invalid("expected valid JSON");
  }
  if (!isObject(settings) || settings.schemaVersion !== 1 || !allowedKeys(settings, ["schemaVersion", "stacks"]) || !isObject(settings.stacks)) {
    invalid("expected schemaVersion 1 and a stacks object");
  }
  for (const [id, stack] of Object.entries(settings.stacks)) {
    if (!/^stack:[a-z0-9][a-z0-9_-]*$/.test(id) || !isObject(stack) || !allowedKeys(stack, ["env", "toolTimeoutMs"])) {
      invalid("expected stack:<id> entries with supported settings");
    }
    if (Object.hasOwn(stack, "env")) validateEnvironment(stack.env);
    if (Object.hasOwn(stack, "toolTimeoutMs")) validateTimeouts(stack.toolTimeoutMs);
  }
  return settings.stacks;
}
function toolTimeoutMs(stackId, toolName, overrides) {
  if (overrides && Object.hasOwn(overrides, toolName)) return overrides[toolName];
  if (stackId === "stack:1password") return 65e3;
  if (stackId === "stack:speech-generator" && toolName === "generate_speech") return 15e4;
  return 3e4;
}

// src/router-results.js
import fs4 from "node:fs";
import path5 from "node:path";
import { randomUUID as randomUUID3 } from "node:crypto";
function createResultReceipt(rudiHome, metadata) {
  const directory = path5.join(rudiHome, "outputs", "router-results");
  const file = path5.join(directory, `${randomUUID3()}.json`);
  const record = { schemaVersion: 1, routerPid: process.pid, ...metadata };
  return {
    file,
    write(state) {
      const temporary = `${file}.${randomUUID3()}.tmp`;
      try {
        fs4.mkdirSync(directory, { recursive: true, mode: 448 });
        if (!fs4.lstatSync(directory).isDirectory()) return false;
        fs4.chmodSync(directory, 448);
        fs4.writeFileSync(temporary, JSON.stringify({
          ...record,
          ...state,
          updatedAt: (/* @__PURE__ */ new Date()).toISOString()
        }) + "\n", { flag: "wx", mode: 384 });
        fs4.renameSync(temporary, file);
        return true;
      } catch {
        return false;
      } finally {
        try {
          fs4.unlinkSync(temporary);
        } catch {
        }
      }
    }
  };
}

// src/router-mcp.js
var RUDI_HOME2 = process.env.RUDI_HOME || path6.join(os2.homedir(), ".rudi");
var RUDI_JSON_PATH = path6.join(RUDI_HOME2, "rudi.json");
var TOOL_INDEX_PATH = path6.join(RUDI_HOME2, "cache", "tool-index.json");
var REQUEST_TIMEOUT_MS = 3e4;
var MAX_OUTSTANDING_REQUESTS = 128;
var PROTOCOL_VERSION = "2024-11-05";
var DEFAULT_IDLE_TTL_MS = 10 * 60 * 1e3;
var DEFAULT_MAX_SERVERS = 8;
var DEFAULT_CLEANUP_INTERVAL_MS = 3e4;
var DEFAULT_FORCE_KILL_MS = 2e3;
var IDLE_TTL_MS = readIntEnv("RUDI_ROUTER_IDLE_TTL_MS", DEFAULT_IDLE_TTL_MS);
var MAX_SERVERS = readIntEnv("RUDI_ROUTER_MAX_SERVERS", DEFAULT_MAX_SERVERS);
var CLEANUP_INTERVAL_MS = readIntEnv("RUDI_ROUTER_CLEANUP_INTERVAL_MS", DEFAULT_CLEANUP_INTERVAL_MS);
var FORCE_KILL_MS = readIntEnv("RUDI_ROUTER_FORCE_KILL_MS", DEFAULT_FORCE_KILL_MS);
var LIVE_TOOL_LIST = readBoolEnv("RUDI_ROUTER_LIVE_TOOL_LIST", false);
var TOOL_NAME_STYLE = process.env.RUDI_ROUTER_TOOL_NAMES === "portable" ? "portable" : "canonical";
var serverPool = /* @__PURE__ */ new Map();
var unsavedResults = /* @__PURE__ */ new Map();
var rudiConfig = null;
var routerSettings = {};
var toolIndex = null;
var cleanupTimer = null;
function log(msg) {
  process.stderr.write(`[rudi-router] ${msg}
`);
}
function debug(msg) {
  if (process.env.DEBUG) {
    process.stderr.write(`[rudi-router:debug] ${msg}
`);
  }
}
function readIntEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === void 0) return fallback;
  const value = Number(raw);
  return Number.isFinite(value) && value >= 0 ? value : fallback;
}
function readBoolEnv(name, fallback) {
  const raw = process.env[name];
  if (raw === void 0) return fallback;
  return ["1", "true", "yes", "on"].includes(String(raw).toLowerCase());
}
function hasProcessExited(proc) {
  return proc.exitCode !== null || proc.signalCode !== null;
}
function existingDirectory(dirPath) {
  return typeof dirPath === "string" && fs5.existsSync(dirPath) && fs5.statSync(dirPath).isDirectory();
}
function getRudiExecutionPathEntries() {
  const entries = [path6.join(RUDI_HOME2, "bins")];
  for (const runtimeBin of [
    path6.join(RUDI_HOME2, "runtimes", "node", "bin"),
    path6.join(RUDI_HOME2, "runtimes", "python", "bin")
  ]) {
    if (existingDirectory(runtimeBin)) {
      entries.push(runtimeBin);
    }
  }
  const binariesRoot = path6.join(RUDI_HOME2, "binaries");
  if (existingDirectory(binariesRoot)) {
    for (const entry of fs5.readdirSync(binariesRoot, { withFileTypes: true })) {
      if (entry.isDirectory()) {
        entries.push(path6.join(binariesRoot, entry.name));
      }
    }
  }
  return entries;
}
function prependRudiExecutionPath(env) {
  const seen = /* @__PURE__ */ new Set();
  const entries = [];
  for (const entry of [...getRudiExecutionPathEntries(), ...(env.PATH || "").split(path6.delimiter)]) {
    if (!entry || seen.has(entry)) continue;
    seen.add(entry);
    entries.push(entry);
  }
  env.PATH = entries.join(path6.delimiter);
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
    if (pending.receipt) saveResult(pending.receipt, { status: "interrupted", reason });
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
  rejectPending(server, `Stack ${stackId} stopped: ${reason}; outcome unknown`);
  try {
    server.process.kill("SIGTERM");
  } catch {
  }
  const killTimer = setTimeout(() => {
    if (!hasProcessExited(server.process)) {
      log(`Force killing stack ${stackId}`);
      try {
        server.process.kill("SIGKILL");
      } catch {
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
      terminateServer(stackId, server, "process-not-usable");
      continue;
    }
    if (server.pending.size > 0) continue;
    if (IDLE_TTL_MS > 0 && now - server.lastUsedAt > IDLE_TTL_MS) {
      terminateServer(stackId, server, `idle ${Math.round((now - server.lastUsedAt) / 1e3)}s`);
    }
  }
  if (MAX_SERVERS > 0 && serverPool.size > MAX_SERVERS) {
    const evictable = Array.from(serverPool.entries()).filter(([, server]) => !server.terminating && server.pending.size === 0).sort((a, b) => a[1].lastUsedAt - b[1].lastUsedAt);
    let index = 0;
    while (serverPool.size > MAX_SERVERS && index < evictable.length) {
      const [stackId, server] = evictable[index++];
      terminateServer(stackId, server, "pool-limit");
    }
  }
}
function loadRudiConfig() {
  try {
    const content = fs5.readFileSync(RUDI_JSON_PATH, "utf-8");
    return JSON.parse(content);
  } catch (err) {
    log(`Failed to load rudi.json: ${err.message}`);
    return { stacks: {}, runtimes: {}, binaries: {}, secrets: {} };
  }
}
function loadToolIndex() {
  try {
    const content = fs5.readFileSync(TOOL_INDEX_PATH, "utf-8");
    return JSON.parse(content);
  } catch {
    return null;
  }
}
async function getStackSecrets(stackId, discovery) {
  const stackConfig = rudiConfig?.stacks?.[stackId];
  if (!stackConfig?.secrets) return {};
  const result = {};
  for (const secretDef of stackConfig.secrets) {
    const name = typeof secretDef === "string" ? secretDef : secretDef.name || secretDef.key;
    if (!name) continue;
    const value = await resolveStackSecret(name, stackId, { discovery });
    if (value) result[name] = value;
  }
  return result;
}
function spawnStackServer(stackId, stackConfig, secrets) {
  const launch = stackConfig.launch;
  if (!launch || !launch.bin) {
    throw new Error(`Stack ${stackId} has no launch configuration`);
  }
  if (stackConfig.runtime === "binary") {
    if (!fs5.existsSync(launch.bin)) {
      throw new Error(`Binary not found for stack ${stackId}: ${launch.bin}`);
    }
  }
  const env = { ...process.env, ...routerSettings[stackId]?.env, ...secrets };
  prependRudiExecutionPath(env);
  debug(`Spawning stack ${stackId}: ${launch.bin} ${launch.args?.join(" ")}`);
  const childProcess = spawn(launch.bin, launch.args || [], {
    cwd: launch.cwd || stackConfig.path,
    stdio: ["pipe", "pipe", "pipe"],
    env
  });
  const rl = readline.createInterface({
    input: childProcess.stdout,
    terminal: false
  });
  const server = {
    process: childProcess,
    rl,
    pending: /* @__PURE__ */ new Map(),
    buffer: "",
    initialized: false,
    stackId,
    spawnedAt: Date.now(),
    lastUsedAt: Date.now(),
    terminating: false
  };
  rl.on("line", (line) => {
    try {
      const response = JSON.parse(line);
      debug(`<< ${stackId}: ${line.slice(0, 200)}`);
      if (response.id === null || response.id === void 0) {
        debug(`Notification from ${stackId}: ${response.method || "unknown"}`);
        return;
      }
      const pending = server.pending.get(response.id);
      if (pending) {
        clearTimeout(pending.timeout);
        markServerUsed(server);
        if (pending.receipt) {
          saveResult(pending.receipt, { status: "completed", response });
        } else {
          pending.resolve(response);
        }
        server.pending.delete(response.id);
      }
    } catch (err) {
      debug(`Failed to parse response from ${stackId}: ${err.message}`);
    }
  });
  childProcess.stderr?.on("data", (data) => {
    process.stderr.write(`[${stackId}] ${data}`);
  });
  childProcess.on("error", (err) => {
    log(`Stack process error (${stackId}): ${err.message}`);
    rejectPending(server, `Stack ${stackId} error: ${err.message}`);
    serverPool.delete(stackId);
  });
  childProcess.on("close", (code, signal) => {
    debug(`Stack ${stackId} exited: code=${code}, signal=${signal}`);
    rejectPending(server, `Stack ${stackId} exited (code=${code}, signal=${signal || "none"})`);
    rl.close();
    serverPool.delete(stackId);
  });
  return server;
}
var starting = /* @__PURE__ */ new Map();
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
    terminateServer(stackId, existing, "stale");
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
async function sendToStack(server, request, timeoutMs = REQUEST_TIMEOUT_MS) {
  return new Promise((resolve, reject) => {
    if (!isProcessUsable(server.process) || server.terminating) {
      reject(new Error(`Stack ${server.stackId} is not available`));
      return;
    }
    const outstanding = Array.from(serverPool.values()).reduce((total, active) => total + active.pending.size, unsavedResults.size);
    if (outstanding >= MAX_OUTSTANDING_REQUESTS) {
      reject(new Error(`Router capacity ${MAX_OUTSTANDING_REQUESTS} reached; request not dispatched. Inspect pending results before retrying.`));
      return;
    }
    const timeout = setTimeout(() => {
      if (request.method === "tools/call") {
        const label = `${server.stackId}.${request.params.name}`;
        const receipt = createResultReceipt(RUDI_HOME2, {
          requestId: request.id,
          stackId: server.stackId,
          tool: request.params.name,
          timeoutMs,
          timedOutAt: (/* @__PURE__ */ new Date()).toISOString()
        });
        server.pending.get(request.id).receipt = receipt;
        const saved = saveResult(receipt, { status: "pending" });
        const recovery = saved ? `Result file: ${receipt.file}` : `Result persistence unavailable; inspect outputs before retrying. Result file: ${receipt.file}`;
        log(`Tool timeout: ${label}, deadline=${timeoutMs}ms, request=${request.id}`);
        reject(new Error(`Tool ${label} timed out after ${timeoutMs} ms; downstream work may still be running. Do not retry until its outcome is checked. ${recovery}`));
      } else {
        server.pending.delete(request.id);
        reject(new Error(`Request timeout: ${request.method}`));
      }
    }, timeoutMs);
    server.pending.set(request.id, { resolve, reject, timeout });
    const line = JSON.stringify(request) + "\n";
    debug(`>> ${line.slice(0, 200)}`);
    markServerUsed(server);
    server.process.stdin?.write(line);
  });
}
async function initializeStack(server, stackId) {
  if (server.initialized) return;
  markServerUsed(server);
  const initRequest = {
    jsonrpc: "2.0",
    id: `init-${stackId}-${Date.now()}`,
    method: "initialize",
    params: {
      protocolVersion: PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: {
        name: "rudi-router",
        version: "1.0.0"
      }
    }
  };
  try {
    const response = await sendToStack(server, initRequest);
    if (!response.error) {
      server.initialized = true;
      debug(`Stack ${stackId} initialized`);
      server.process.stdin?.write(JSON.stringify({
        jsonrpc: "2.0",
        method: "notifications/initialized"
      }) + "\n");
    }
  } catch (err) {
    debug(`Failed to initialize ${stackId}: ${err.message}`);
  }
}
async function discoverStackTools() {
  const stacks = [];
  const skippedStacks = [];
  for (const [stackId, stackConfig] of Object.entries(rudiConfig?.stacks || {})) {
    if (!stackConfig.installed) continue;
    const indexEntry = toolIndex?.byStack?.[stackId];
    if (indexEntry?.tools && indexEntry.tools.length > 0 && !indexEntry.error) {
      stacks.push({ stackId, tools: indexEntry.tools });
      continue;
    }
    if (stackConfig.tools && stackConfig.tools.length > 0) {
      stacks.push({ stackId, tools: stackConfig.tools });
      continue;
    }
    if (!LIVE_TOOL_LIST) {
      skippedStacks.push(stackId);
      continue;
    }
    try {
      const server = await getOrSpawnServer(stackId, true);
      await initializeStack(server, stackId);
      const response = await sendToStack(server, {
        jsonrpc: "2.0",
        id: `list-${stackId}-${Date.now()}`,
        method: "tools/list"
      });
      if (!Array.isArray(response.result?.tools)) {
        throw new Error("tools/list result.tools must be an array");
      }
      stacks.push({ stackId, tools: response.result.tools });
    } catch (err) {
      log(`Failed to list tools from ${stackId}: ${err.message}`);
    }
  }
  if (skippedStacks.length > 0) {
    log(`Skipped live tools/list for ${skippedStacks.length} stacks (enable RUDI_ROUTER_LIVE_TOOL_LIST=1 or run "rudi index")`);
  }
  return stacks;
}
async function executeStackTool({ stackId, toolName, arguments: arguments_ }) {
  if (!rudiConfig?.stacks?.[stackId]) {
    throw new Error(`Stack not found: ${stackId}`);
  }
  const server = await getOrSpawnServer(stackId);
  await initializeStack(server, stackId);
  const timeoutMs = toolTimeoutMs(stackId, toolName, routerSettings[stackId]?.toolTimeoutMs);
  const response = await sendToStack(server, {
    jsonrpc: "2.0",
    id: `call-${Date.now()}-${Math.random().toString(36).slice(2)}`,
    method: "tools/call",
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
var hybrid = deviceRouter(RUDI_HOME2, discoverStackTools, executeStackTool, log);
var dispatcher = createRouterDispatcher({
  protocolVersion: PROTOCOL_VERSION,
  serverInfo: { name: "rudi-router", version: "1.0.0" },
  toolNameStyle: TOOL_NAME_STYLE,
  // Local stdio historically permits direct calls to installed stack tools
  // even when discovery is unavailable. Hosted consumers keep the shared
  // core's fail-closed discovered-only default.
  callPolicy: "adapter-authoritative",
  discoverStackTools: hybrid.discover,
  executeStackTool: hybrid.call
});
var { handleRequest } = dispatcher;
async function main() {
  log("Starting RUDI Router MCP Server");
  log(`Pool config: max=${MAX_SERVERS <= 0 ? "unlimited" : MAX_SERVERS}, idleTTL=${IDLE_TTL_MS}ms, cleanup=${CLEANUP_INTERVAL_MS}ms`);
  log(`Live tools/list: ${LIVE_TOOL_LIST ? "enabled" : "disabled"}`);
  log(`Tool name style: ${TOOL_NAME_STYLE}`);
  rudiConfig = loadRudiConfig();
  routerSettings = loadRouterSettings(RUDI_HOME2);
  const stackCount = Object.keys(rudiConfig.stacks || {}).length;
  log(`Loaded ${stackCount} stacks from rudi.json`);
  toolIndex = loadToolIndex();
  if (toolIndex) {
    const cachedStacks = Object.keys(toolIndex.byStack || {}).length;
    log(`Loaded tool index (${cachedStacks} stacks cached)`);
  } else {
    log("No tool index cache found (run: rudi index)");
  }
  const rl = readline.createInterface({
    input: process.stdin,
    terminal: false
  });
  rl.on("line", async (line) => {
    try {
      const request = JSON.parse(line);
      debug(`Received: ${line.slice(0, 200)}`);
      const response = await handleRequest(request);
      if (response !== null) {
        const responseStr = JSON.stringify(response);
        debug(`Sending: ${responseStr.slice(0, 200)}`);
        process.stdout.write(responseStr + "\n");
      }
    } catch (err) {
      const errorResponse = {
        jsonrpc: "2.0",
        id: null,
        error: {
          code: -32700,
          message: `Parse error: ${err.message}`
        }
      };
      process.stdout.write(JSON.stringify(errorResponse) + "\n");
    }
  });
  rl.on("close", () => {
    log("stdin closed, shutting down");
    for (const [stackId, server] of serverPool) {
      debug(`Killing stack ${stackId}`);
      terminateServer(stackId, server, "stdin-closed");
    }
    if (cleanupTimer) clearInterval(cleanupTimer);
    process.exit(0);
  });
  process.on("SIGTERM", () => {
    log("SIGTERM received, shutting down");
    for (const [stackId, server] of serverPool) {
      terminateServer(stackId, server, "sigterm");
    }
    if (cleanupTimer) clearInterval(cleanupTimer);
    process.exit(0);
  });
  process.on("SIGINT", () => {
    log("SIGINT received, shutting down");
    for (const [stackId, server] of serverPool) {
      terminateServer(stackId, server, "sigint");
    }
    if (cleanupTimer) clearInterval(cleanupTimer);
    process.exit(0);
  });
  cleanupTimer = setInterval(cleanupServerPool, CLEANUP_INTERVAL_MS);
  if (cleanupTimer.unref) cleanupTimer.unref();
}
main().catch((err) => {
  log(`Fatal error: ${err.message}`);
  process.exit(1);
});
