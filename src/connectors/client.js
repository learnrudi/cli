import { randomUUID } from 'node:crypto';

export const RESOURCE = 'https://router.learnrudi.com/mcp';
export const API = RESOURCE + '/connectors';
const protocol = '2025-11-25';
const namePattern = /^[a-z0-9-]+\.[A-Za-z0-9_-]+$/;

async function readReply(response) {
  if (response.status === 401) throw new Error('Sign in using rudi connectors login.');
  if (response.status === 403) throw new Error('Connector access denied.');
  if (response.status === 429) throw new Error('Connector quota reached.');
  if (!response.ok) throw new Error('Connector unavailable. Check your connection and setup.');
  if (response.status === 202 || response.status === 204) return null;
  const chunks = [];
  let bytes = 0;
  for await (const chunk of response.body) {
    bytes += chunk.length;
    if (bytes > 2 * 1024 * 1024) throw new Error('Connector response too large.');
    chunks.push(chunk);
  }
  const value = Buffer.concat(chunks).toString('utf8');
  const stream = response.headers.get('content-type')?.startsWith('text/event-stream');
  const payload = stream
    ? value
        .split(/\r?\n/)
        .filter((line) => line.startsWith('data:'))
        .map((line) => line.slice(5))
        .join('\n')
    : value;
  try {
    return JSON.parse(payload);
  } catch {
    throw new Error('Invalid connector response.');
  }
}

export function createConnectorClient(token, transport = fetch) {
  async function request(url, body, timeout = 6000) {
    const access = await token();
    if (!access) throw new Error('Use rudi connectors login.');
    const headers = {
      authorization: 'Bearer ' + access,
      accept: 'application/json, text/event-stream',
      'content-type': 'application/json',
      'mcp-protocol-version': protocol,
    };
    let response;
    try {
      response = await transport(url, {
        method: body ? 'POST' : 'GET',
        redirect: 'error',
        headers,
        body: body && JSON.stringify(body),
        signal: AbortSignal.timeout(timeout),
      });
    } catch {
      throw new Error('Admin unavailable. The outcome of a submitted request may be uncertain.');
    }
    return readReply(response);
  }

  async function rpc(method, params) {
    const id = randomUUID();
    const result = await request(
      RESOURCE,
      { jsonrpc: '2.0', id, method, params },
      method === 'tools/call' ? 28000 : 6000
    );
    if (result?.id !== id || result.jsonrpc !== '2.0' || result.error || !result.result) {
      throw new Error('Remote tool unavailable. Check access and connector status.');
    }
    return result.result;
  }

  async function initialize() {
    const reply = await rpc('initialize', {
      protocolVersion: protocol,
      capabilities: {},
      clientInfo: { name: 'rudi-connectors', version: '1.0.0' },
    });
    if (reply.protocolVersion !== protocol || !reply.capabilities?.tools)
      throw new Error('Unsupported connector gateway.');
    await request(RESOURCE, { jsonrpc: '2.0', method: 'notifications/initialized' });
  }
  return {
    async catalog() {
      const data = await request(API);
      if (
        !Array.isArray(data?.connectors) ||
        data.connectors.some(
          (c) =>
            !/^[a-z0-9-]+$/.test(c.id) ||
            !Array.isArray(c.tools) ||
            c.tools.some((n) => !namePattern.test(n)) ||
            typeof c.enabled !== 'boolean' ||
            typeof c.ready !== 'boolean'
        )
      )
        throw new Error('Invalid connector catalog.');
      return data.connectors;
    },
    change: (action, id, account, extra = {}) => request(API, { action, id, account, ...extra }, 20000),
    async list() {
      await initialize();
      const result = await rpc('tools/list', {});
      if (
        !Array.isArray(result.tools) ||
        result.nextCursor ||
        result.tools.some(
          (t) =>
            !namePattern.test(t.name) ||
            t.inputSchema?.type !== 'object' ||
            typeof t.description !== 'string'
        )
      ) {
        throw new Error('Invalid remote tool list.');
      }
      return result.tools;
    },
    async call(name, args) {
      await initialize();
      const result = await rpc('tools/call', { name, arguments: args });
      if (!Array.isArray(result.content)) throw new Error('Invalid tool result.');
      return result;
    },
  };
}
