import test from 'node:test';
import { mkdtempSync, realpathSync, statSync, rmSync, chmodSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deviceSession } from '../../connectors/session.js';
import { deviceRouter } from '../../connectors/router.js';
import assert from 'node:assert/strict';
import { createHybridRouter } from '../../connectors/router.js';
import { createConnectorClient } from '../../connectors/client.js';

const local = [{ stackId: 'stack:cagis', tools: [{ name: 'lookup' }, { name: 'local' }] }];
const remote = { name: 'cagis.lookup', description: 'remote', inputSchema: { type: 'object' } };
const request = { stackId: 'stack:cagis', toolName: 'lookup', arguments: { address: 'test' } };
test('Admin wins exact duplicates, disabled and unreachable do not fall back', async () => {
  let enabled = true;
  let offline = false;
  const client = {
    catalog: async () => {
      if (offline) throw Error('down');
      return [{ id: 'cagis', tools: ['cagis.lookup'], enabled, ready: true }];
    },
    list: async () => (enabled ? [remote] : []),
    call: async (name, args) => ({ name, args }),
  };
  const router = createHybridRouter({
    client,
    localDiscovery: async () => local,
    localCall: async () => 'local',
  });
  const found = (await router.discover()).flatMap((s) => s.tools);
  assert.equal(found.filter((t) => t.name === 'lookup').length, 1);
  assert.deepEqual(await router.call(request), { name: remote.name, args: request.arguments });
  assert.equal(await router.call({ ...request, toolName: 'local' }), 'local');
  offline = true;
  assert.equal((await router.discover()).flatMap((s) => s.tools).length, 1);
  await assert.rejects(router.call(request), /unavailable/i);
  offline = false;
  enabled = false;
  await router.discover();
  await assert.rejects(router.call(request), /disabled|unavailable/i);
});

test('remote requests use hosted MCP names and never retry a call', async () => {
  const requests = [];
  const client = createConnectorClient(
    async () => 'synthetic',
    async (url, init) => {
      const body = JSON.parse(init.body);
      requests.push(body);
      if (body.method === 'tools/call') throw Error('private error');
      if (!body.id) return new Response(null, { status: 202 });
      return Response.json({
        jsonrpc: '2.0',
        id: body.id,
        result:
          body.method === 'initialize'
            ? { protocolVersion: '2025-11-25', capabilities: { tools: {} } }
            : { tools: [remote] },
      });
    }
  );
  assert.deepEqual(await client.list(), [remote]);
  await assert.rejects(client.call(remote.name, {}), /unavailable|uncertain/i);
  assert.equal(requests.filter((r) => r.method === 'tools/call').length, 1);
  assert.equal(requests.at(-1).params.name, remote.name);
});

test('a new grant stays local until selected, including when a second device calls before listing', async () => {
  let enabled = false;
  const options = {
    client: {
      catalog: async () => [
        { id: 'cagis', tools: ['cagis.lookup'], enabled, ready: true, revision: enabled ? 1 : 0 },
      ],
      list: async () => [remote],
      call: async () => 'Admin',
    },
    localDiscovery: async () => local,
    localCall: async () => 'local',
  };
  const first = createHybridRouter(options);
  await first.discover();
  assert.equal(await first.call(request), 'local');
  enabled = true;
  assert.equal(await createHybridRouter(options).call(request), 'Admin');
  await first.discover();
  assert.equal(await first.call(request), 'Admin');
});

test('an expired device login never calls the provider, keeps reserved tools closed and permits device tools', async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rudi-session-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const session = deviceSession(home);
  const path = join(home, 'state', 'connectors', 'session.json');
  session.save({ access: 'expired-test-bearer', expires: Date.now() - 1, reserved: ['cagis.lookup'] });
  assert.equal(statSync(path).mode & 0o777, 0o600);
  assert.throws(() => session.token(), /renew/);
  const router = deviceRouter(
    home,
    async () => local,
    async () => 'local',
    () => {}
  );
  assert.deepEqual((await router.discover())[0].tools, [{ name: 'local' }]);
  await assert.rejects(router.call(request), /unavailable/);
  assert.equal(await router.call({ ...request, toolName: 'local' }), 'local');
  chmodSync(path, 0o644);
  assert.throws(() => session.read(), /private connector session/);
  session.logout();
  assert.equal(session.read(), null);
});

test('a connector session cannot silently switch signed-in users in a running router', async (t) => {
  const home = realpathSync(mkdtempSync(join(tmpdir(), 'rudi-session-')));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const session = deviceSession(home);
  const data = { access: 'first-fixture', expires: Date.now() + 60000, reserved: ['cagis.lookup'] };
  session.save(data);
  t.mock.method(globalThis, 'fetch', async () => assert.fail('no network'));
  const router = deviceRouter(
    home,
    async () => local,
    async () => assert.fail('no local execution'),
    () => {}
  );
  session.save({ ...data, access: 'second-fixture' });
  await assert.rejects(router.call(request), /unavailable/);
  assert.equal(globalThis.fetch.mock.callCount(), 0);
});
