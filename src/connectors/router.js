import { createConnectorClient } from './client.js';
import { deviceSession } from './session.js';

export function createHybridRouter({
  client,
  localDiscovery,
  localCall,
  reserved = [],
  remember = () => {},
  warn = () => {},
}) {
  const managed = new Set(reserved);
  let routes = new Map();
  let refresh;
  let attempted = false;
  async function update() {
    const catalog = await client.catalog();
    const enabled = new Set();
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
    const next = new Map();
    for (const tool of enabled.size ? await client.list() : []) {
      if (!enabled.has(tool.name) || next.has(tool.name)) throw new Error('Unexpected remote tool.');
      next.set(tool.name, tool);
    }
    routes = next;
  }
  function sync() {
    refresh ??= update()
      .catch(() => {
        routes = new Map();
        warn('Admin connectors unavailable. Check rudi connectors list.');
      })
      .finally(() => {
        attempted = true;
        refresh = undefined;
      });
    return refresh;
  }
  return {
    async discover() {
      const [local] = await Promise.all([localDiscovery(), sync()]);
      const stacks = new Map();
      for (const stack of local) {
        const id = stack.stackId.replace(/^stack:/, '');
        stacks.set(
          stack.stackId,
          stack.tools.filter((t) => !managed.has(id + '.' + t.name))
        );
      }
      for (const [full, tool] of routes) {
        const [id, name] = full.split('.');
        const key = 'stack:' + id;
        if (!stacks.has(key)) stacks.set(key, []);
        stacks.get(key).push({ ...tool, name, description: '[Admin] ' + tool.description });
      }
      return [...stacks].map(([stackId, tools]) => ({ stackId, tools }));
    },
    async call(request) {
      const name = request.stackId.replace(/^stack:/, '') + '.' + request.toolName;
      if (!attempted || refresh || (managed.has(name) && !routes.has(name))) await sync();
      if (!managed.has(name)) return localCall(request);
      if (!routes.has(name)) throw new Error('Remote connector disabled or unavailable.');
      return client.call(name, request.arguments);
    },
  };
}

export function deviceRouter(home, localDiscovery, localCall, warn) {
  const local = { discover: localDiscovery, call: localCall };
  if (process.env.RUDI_ROUTER_LOCAL_ONLY === '1') return local;
  const session = deviceSession(home);
  const login = session.read();
  if (!login) return local;
  const client = createConnectorClient(() => {
    const access = session.token();
    if (access !== login.access) throw new Error('Connector session changed. Restart the router.');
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
        session.save({ ...current, reserved: [...new Set([...current.reserved, ...reserved])] });
    },
  });
}
