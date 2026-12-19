import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rudi-op-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const op = path.join(home, 'op');
  fs.writeFileSync(op, '#!/bin/sh\necho called >> "$RUDI_HOME/log"\n[ "$*" = "read --no-newline op://Testing/My Item/password" ] || exit 2\nprintf fixture-only', { mode: 0o700 });
  const env = { RUDI_HOME: home, HOME: home, PATH: home + path.delimiter + process.env.PATH };
  const run = (...args) => spawnSync(process.execPath, args, { encoding: 'utf8', env });
  const cli = (...args) => run('src/index.js', 'secrets', ...args);
  const link = () => cli('link', 'demo', 'DEMO_KEY', 'op://Testing/My Item/password');
  return { home, op, cli, run, link };
}

test('link stores only a scoped reference and inspection never calls op', t => {
  const { home, cli, link } = fixture(t);
  const result = link();
  assert.equal(result.status, 0, result.stderr);
  assert.match(cli('list', '--json').stdout, /"DEMO_KEY": "1password"/);
  assert.equal(cli('get', 'DEMO_KEY').status, 1);
  assert.equal(fs.existsSync(path.join(home, 'log')), false);
  assert.doesNotMatch(fs.readFileSync(path.join(home, 'secrets.json'), 'utf8'), /fixture-only/);
  assert.equal(cli('link', 'demo', 'OTHER', 'op://broken').status, 1);
});

test('direct MCP resolves only on the bound launch and suppresses provider errors', t => {
  const { home, op, run, link } = fixture(t);
  assert.equal(link().status, 0);
  for (const id of ['demo', 'other']) {
    const dir = path.join(home, 'stacks', id);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({
      id: 'stack:demo', requires: { secrets: [{ key: 'DEMO_KEY' }] },
      command: [process.execPath, 'probe.cjs']
    }));
    fs.writeFileSync(path.join(dir, 'probe.cjs'), "console.log(process.env.DEMO_KEY === 'fixture-only' ? 'ready' : 'missing')");
  }
  const launch = id => run('src/index.js', 'mcp', id);
  assert.notEqual(launch('other').status, 0);
  assert.equal(fs.existsSync(path.join(home, 'log')), false);
  assert.equal(launch('demo').stdout.trim(), 'ready');
  fs.writeFileSync(op, '#!/bin/sh\necho private-diagnostic >&2\nexit 1');
  const failed = launch('demo');
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /1Password/);
  assert.doesNotMatch(failed.stderr, /private-diagnostic|op:\/\//);
});

test('runner, OAuth and router use the same scoped credential, indexing stays offline', t => {
  const { home, link, run } = fixture(t);
  assert.equal(link().status, 0);
  const file = path.join(home, 'stack.cjs');
  fs.writeFileSync(file, `
    require('readline').createInterface({ input: process.stdin }).on('line', line => {
      const { id, method } = JSON.parse(line);
      if (id == null) return;
      const result = method === 'tools/list' ? { tools: [{ name: 'check' }] }
        : { content: [{ type: 'text', text: process.env.DEMO_KEY === 'fixture-only' ? 'ready' : 'wrong' }] };
      console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
    });`);
  const stack = { id: 'stack:demo', installed: true, path: home, secrets: [{ key: 'DEMO_KEY' }],
    tools: [{ name: 'check' }], launch: { bin: process.execPath, args: [file] } };
  fs.writeFileSync(path.join(home, 'rudi.json'), JSON.stringify({ stacks: { demo: stack } }));
  const probe = run('--input-type=module', '-e', `
    import { discoverStackTools } from './packages/core/src/tool-index.js';
    import { getSecrets } from './packages/runner/src/secrets.js';
    import { buildAuthEnvironment } from './src/commands/auth.js';
    import { spawn } from 'node:child_process';
    import assert from 'node:assert/strict';
    import fs from 'node:fs';
    const stack = ${JSON.stringify(stack)};
    const indexed = await discoverStackTools(stack.id, stack);
    assert.equal(indexed.error, null);
    assert.ok(!fs.existsSync(process.env.RUDI_HOME + '/log'));
    assert.ok((await getSecrets(stack.secrets, stack.id)).DEMO_KEY === 'fixture-only');
    assert.ok((await buildAuthEnvironment({ stack })).DEMO_KEY === 'fixture-only');
    const router = spawn(process.execPath, ['src/router-mcp.js']);
    router.stdin.write(JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'demo.check', arguments: {} } }) + '\\n');
    router.stdout.once('data', data => {
      router.stdin.end();
      assert.equal(JSON.parse(data).result.content[0].text, 'ready');
    });
    setTimeout(() => router.kill(), 5000).unref();
  `);
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(fs.readFileSync(path.join(home, 'log'), 'utf8').trim().split('\n').length, 3);
});

test('malformed storage is preserved and never quoted by link diagnostics', t => {
  const { home, cli } = fixture(t);
  const file = path.join(home, 'secrets.json');
  const malformed = '{"KEY":"private-fragment",bad}';
  fs.writeFileSync(file, malformed);
  for (const flags of [[], ['--json']]) {
    const result = cli('link', 'demo', 'KEY', 'op://a/b/c', ...flags);
    assert.equal(result.status, 1);
    assert.match(result.stderr + result.stdout, /Invalid secrets file/);
    assert.doesNotMatch(result.stderr + result.stdout, /private-fragment/);
    assert.equal(fs.readFileSync(file, 'utf8'), malformed);
  }
});

test('OAuth verifies the installed directory before trusting a stack ID', t => {
  const { home, link, run } = fixture(t);
  assert.equal(link().status, 0);
  const dir = path.join(home, 'stacks', 'other');
  fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
  fs.writeFileSync(path.join(dir, 'manifest.json'), JSON.stringify({ id: 'stack:demo', secrets: ['DEMO_KEY'] }));
  fs.writeFileSync(path.join(dir, 'dist', 'auth.js'), '// findAvailablePort');
  const result = run('src/index.js', 'auth', 'demo');
  assert.match(result.stderr, /does not match/);
  assert.equal(fs.existsSync(path.join(home, 'log')), false);
});

test('offline readiness rejects a link belonging to a different stack', t => {
  const { link, run } = fixture(t);
  assert.equal(link().status, 0);
  const result = run('--input-type=module', '-e', `
    import { checkSecretsReady } from './packages/core/src/stack-lifecycle.js';
    const config = { secrets: [{ key: 'DEMO_KEY' }] };
    for (const id of ['stack:demo', 'stack:other']) console.log((await checkSecretsReady(id, config)).passed);
  `);
  assert.equal(result.stdout.trim(), 'true\nfalse');
});

test('live router discovery never unlocks a linked credential', async t => {
  const { home, link } = fixture(t);
  assert.equal(link().status, 0);
  const config = { installed: true, path: home, secrets: ['DEMO_KEY'],
    launch: { bin: process.execPath, args: ['-e', 'process.exit(0)'] } };
  fs.writeFileSync(path.join(home, 'rudi.json'), JSON.stringify({ stacks: { demo: config } }));
  const router = spawn(process.execPath, ['src/router-mcp.js'], {
    timeout: 5000,
    env: { RUDI_HOME: home, HOME: home, PATH: home, RUDI_ROUTER_LIVE_TOOL_LIST: '1' }
  });
  router.stdin.write(JSON.stringify({ jsonrpc: '2.0', method: 'tools/list', id: 1 }) + '\n');
  const result = await new Promise((resolve, reject) => {
    router.stdout.once('data', resolve);
    router.once('exit', () => reject(new Error('Router exited without response')));
  });
  router.stdin.end();
  assert.equal(fs.existsSync(path.join(home, 'log')), false);
  assert.deepEqual(JSON.parse(result).result.tools, []);
});

test('linked credential reads give the approval dialog 60 seconds', t => {
  const { link, run } = fixture(t);
  assert.equal(link().status, 0);
  const probe = run('--input-type=module', '-e', `
    import cp from 'node:child_process';
    import { syncBuiltinESMExports } from 'node:module';
    import { promisify } from 'node:util';
    cp.execFile = () => {};
    cp.execFile[promisify.custom] = async (bin, args, options) => {
      if (bin === 'op' && args[0] === 'read') console.log(options.timeout);
      return { stdout: 'synthetic' };
    };
    syncBuiltinESMExports();
    const { resolveStackSecret } = await import('@learnrudi/secrets');
    await resolveStackSecret('DEMO_KEY', 'stack:demo');
  `);
  assert.equal(probe.status, 0, probe.stderr);
  assert.equal(probe.stdout.trim(), '60000');
});

test('router allows time for a 60-second approval and preserves explicit limits', async () => {
  const { toolTimeoutMs } = await import('../../router-settings.js');
  const stack = 'stack:1password';
  assert.equal(toolTimeoutMs(stack, 'onepassword_status'), 65000);
  assert.equal(toolTimeoutMs(stack, 'onepassword_item_search', { onepassword_item_search: 80000 }), 80000);
  assert.equal(toolTimeoutMs('stack:other', 'onepassword_status'), 30000);
  assert.equal(toolTimeoutMs('stack:speech-generator', 'generate_speech'), 150000);
});
