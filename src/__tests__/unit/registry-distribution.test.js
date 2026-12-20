import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { stackFixture } from '../../../packages/registry-client/src/__tests__/stack-fixture.js';

const repo = fileURLToPath(new URL('../../../', import.meta.url));
const cli = path.resolve(repo, process.env.RUDI_TEST_BUILT_CLI === '1' ? 'dist/index.cjs' : 'src/index.js');
const server = `
  const fs = require('node:fs');
  const { name } = JSON.parse(fs.readFileSync('shared/config.json'));
  if (fs.readFileSync('editor/assets/bytes.bin')[0] !== 255) process.exit(2);
  let initialized = false;
  require('node:readline').createInterface({ input: process.stdin }).on('line', line => {
    const { method, id, params } = JSON.parse(line);
    if (method === 'notifications/initialized') { initialized = true; return; }
    const result = method === 'initialize'
      ? { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name, version: '1' } }
      : method === 'tools/list' && initialized ? { tools: [{ name }] } : null;
    console.log(JSON.stringify({ jsonrpc: '2.0', id, result }));
  });
`;

function registry(t, local = false) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-cli-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, '.rudi');
  const bin = path.join(home, 'runtimes/node/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.symlinkSync(process.execPath, path.join(bin, 'node'));
  const dest = path.join(home, 'stacks/demo');
  const lock = path.join(home, 'locks/stacks/demo.lock.yaml');
  const hook = path.join(root, 'fetch.mjs');
  fs.writeFileSync(hook, `
    import fs from 'node:fs';
    import path from 'node:path';
    const base = 'https://raw.githubusercontent.com/learnrudi/registry/main/';
    globalThis.fetch = async url => {
      if (process.env.USE_LOCAL_REGISTRY || !url.startsWith(base)) throw new Error('unexpected fetch: ' + url);
      const file = path.join(process.env.HOME, decodeURIComponent(url.slice(base.length)));
      return fs.existsSync(file) ? new Response(fs.readFileSync(file)) : new Response('missing', { status: 404 });
    };
  `);
  const env = {
    HOME: root, RUDI_HOME: home, PATH: [path.dirname(process.execPath), '/usr/bin', '/bin'].join(path.delimiter),
    npm_config_offline: 'true', npm_config_update_notifier: 'false',
    ...(local ? { USE_LOCAL_REGISTRY: 'true', RUDI_REGISTRY_ROOT: root } : {}),
  };
  const write = (file, bytes) => {
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, bytes);
  };
  function publish(version, extra = {}, overrides = {}, executablePaths) {
    const { index, pkg, contents } = stackFixture({
      'src/index.cjs': server,
      'editor/assets/bytes.bin': Buffer.from([255, 0, 128]),
      'shared/config.json': JSON.stringify({ name: 'demo_' + version }),
      ...extra,
    }, { version, mcp: { command: 'node', args: ['src/index.cjs'] }, ...overrides });
    if (executablePaths) pkg.executablePaths = executablePaths;
    write(path.join(root, 'index.json'), JSON.stringify(index));
    write(path.join(root, 'catalog/skills/demo.md'), '---\nname: demo\ndescription: Demo operator\n---\nDemo');
    for (const [file, bytes] of Object.entries(contents)) write(path.join(root, pkg.install.path, file), bytes);
  }
  function run(args, failure) {
    const result = spawnSync(process.execPath, args, { env, cwd: repo, encoding: 'utf8', timeout: 30000 });
    const output = result.stdout + result.stderr;
    assert.equal(result.status, failure ? 1 : 0, output + (result.error?.message ?? ''));
    if (failure) assert.match(output, failure);
    return output;
  }
  const command = (args, failure) => run(['--import', hook, cli, ...args], failure);
  const tools = () => JSON.parse(fs.readFileSync(path.join(home, 'cache/tool-index.json'))).byStack['stack:demo'].tools;
  const verify = () => run(['--input-type=module', '-e', `
    import { verifyLockfile } from '@learnrudi/core';
    const result = await verifyLockfile('stack:demo');
    if (!result.valid) throw Error(result.errors.join(', '));
  `]);
  return { root, home, dest, lock, write, publish, command, run, tools, verify };
}

test('remote CLI indexes delivered assets and rolls back a forced install with a missing entry', t => {
  const { home, dest, lock, write, publish, command, tools, verify } = registry(t);
  publish('1');
  command(['install', 'stack:demo']);
  assert.equal(tools()[0].name, 'demo_1');
  verify();
  const original = fs.readFileSync(lock);
  write(path.join(dest, 'runs/user'), 'keep');
  publish('2', {}, { mcp: { command: 'node', args: ['src/missing.js'] } });
  command(['install', 'stack:demo', '--force'], /Entry point not found/);
  assert.equal(fs.readFileSync(path.join(dest, 'runs/user'), 'utf8'), 'keep');
  assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'rudi.json'))).stacks['stack:demo'].version, '1');
  assert.deepEqual(fs.readFileSync(lock), original);
  assert.equal(tools()[0].name, 'demo_1');
  verify();
});

test('local CLI update locks the final build and migrates runs after entry validation', t => {
  const { dest, home, lock, write, publish, command, tools, verify } = registry(t, true);
  publish('1');
  command(['install', 'stack:demo']);
  write(path.join(dest, 'runs/user'), 'keep');
  const project = buildProject("require('node:fs').copyFileSync('src/index.cjs', 'built.cjs')");
  publish('2', project, { mcp: { command: 'node', args: ['built.cjs'] } });
  command(['update', 'stack:demo']);
  assert.equal(tools()[0].name, 'demo_2');
  assert.equal(fs.readFileSync(path.join(home, 'state/stacks/demo/runs/user'), 'utf8'), 'keep');
  assert.match(fs.readFileSync(lock, 'utf8'), /inventory:/);
  verify();
});

for (const args of [
  ['install', 'stack:demo', '--force'],
  ['update', 'stack:demo'],
  ['update', 'stack:demo', '--preserve-state'],
]) {
  test('MCP startup failure preserves the original runs and registration for ' + args.join(' '), t => {
    const { home, dest, lock, write, publish, command, tools, verify } = registry(t);
    publish('1');
    command(['install', 'stack:demo']);
    const original = fs.readFileSync(lock);
    const external = path.join(home, 'state/stacks/demo/runs');
    const preserve = args.includes('--preserve-state');
    const merge = args[0] === 'update';
    if (merge) write(path.join(external, 'nested/prior'), 'unrelated');
    write(path.join(dest, 'runs/user'), 'keep');
    write(path.join(dest, 'runs/nested/remove.bin'), Buffer.from([0, 255, 123]));
    write(path.join(dest, 'databases.json'), 'old');
    write(path.join(dest, 'accounts/user.json'), 'old');
    publish('2', { 'src/index.cjs': `
      const fs = require('node:fs');
      const path = require('node:path');
      const home = process.env.RUDI_HOME;
      const runs = fs.existsSync('runs/user') ? path.resolve('runs') : path.join(home, 'state/stacks/demo/runs');
      fs.writeFileSync('databases.json', 'changed');
      fs.writeFileSync('accounts/user.json', 'changed');
      fs.writeFileSync(path.join(runs, 'user'), 'changed at startup');
      fs.unlinkSync(path.join(runs, 'nested/remove.bin'));
      fs.writeFileSync(path.join(home, 'startup-write'), runs);
      process.exit(7);
    ` });

    const output = command(args, /indexing failed/i);
    assert.equal(fs.readFileSync(path.join(home, 'startup-write'), 'utf8'),
      preserve ? fs.realpathSync(path.join(dest, 'runs')) : external);
    assert.doesNotMatch(output, /rollback (also )?failed/);
    assert.equal(fs.readFileSync(path.join(dest, 'runs/user'), 'utf8'), 'keep');
    assert.deepEqual(fs.readFileSync(path.join(dest, 'runs/nested/remove.bin')), Buffer.from([0, 255, 123]));
    if (merge) {
      assert.deepEqual(fs.readdirSync(external), ['nested']);
      assert.deepEqual(fs.readdirSync(path.join(external, 'nested')), ['prior']);
      assert.equal(fs.readFileSync(path.join(external, 'nested/prior'), 'utf8'), 'unrelated');
    } else {
      assert.equal(fs.existsSync(external), false);
    }
    assert.equal(fs.readFileSync(path.join(dest, 'databases.json'), 'utf8'), 'old');
    assert.equal(fs.readFileSync(path.join(dest, 'accounts/user.json'), 'utf8'), 'old');
    assert.equal(tools()[0].name, 'demo_1');
    assert.equal(JSON.parse(fs.readFileSync(path.join(home, 'rudi.json'))).stacks['stack:demo'].version, '1');
    assert.deepEqual(fs.readFileSync(lock), original);
    verify();
  });
}

test('remote update rejects missing and corrupt bytes without rewriting the previous tree', t => {
  const { dest, root, lock, write, publish, command, tools, verify } = registry(t);
  publish('1');
  command(['install', 'stack:demo']);
  const original = fs.readFileSync(lock);
  write(path.join(dest, 'runs/user'), 'keep');
  const before = fs.statSync(dest);
  publish('2');
  const binary = path.join(root, 'catalog/stacks/demo/editor/assets/bytes.bin');
  write(binary, Buffer.from([255, 0, 127]));
  command(['update', 'stack:demo'], /SHA256 mismatch/);
  fs.unlinkSync(binary);
  command(['update', 'stack:demo'], /HTTP 404/);
  assert.equal(fs.statSync(dest).ino, before.ino);
  assert.equal(fs.readFileSync(path.join(dest, 'runs/user'), 'utf8'), 'keep');
  assert.deepEqual(fs.readFileSync(lock), original);
  assert.equal(tools()[0].name, 'demo_1');
  verify();
});

test('a persistent tool-cache write failure restores the prior launch registration independently', t => {
  const { home, dest, lock, publish, command, tools, verify } = registry(t);
  publish('1');
  command(['install', 'stack:demo']);
  const config = () => JSON.parse(fs.readFileSync(path.join(home, 'rudi.json')));
  const before = config();
  const original = fs.readFileSync(lock);
  const oldTools = tools();
  fs.mkdirSync(path.join(home, 'cache/tool-index.json.tmp'));
  publish('2', { 'src/new.cjs': server }, { mcp: { command: 'node', args: ['src/new.cjs'] } });
  for (const args of [['update', 'stack:demo'], ['install', 'stack:demo', '--force']]) {
    const output = command(args, /EISDIR/);
    // updateRudiConfig timestamps every write, including restoration.
    assert.deepEqual(config(), { ...before, updatedAt: config().updatedAt });
    assert.deepEqual(config().stacks['stack:demo'].launch.args, ['src/index.cjs']);
    assert.doesNotMatch(output, /rollback (also )?failed/);
    assert.deepEqual(tools(), oldTools);
    assert.deepEqual(fs.readFileSync(lock), original);
    assert.equal(fs.existsSync(path.join(dest, 'src/new.cjs')), false);
    const { bin, args: launchArgs } = config().stacks['stack:demo'].launch;
    const launch = spawnSync(bin, launchArgs, {
      cwd: dest, encoding: 'utf8', input: '{"method":"notifications/initialized"}\n{"method":"tools/list","id":1}\n',
    });
    assert.equal(launch.status, 0, launch.stderr);
    assert.equal(JSON.parse(launch.stdout).result.tools[0].name, 'demo_1');
    verify();
  }
});

test('install-local data survives update, --preserve-state and forced reinstall', t => {
  const { dest, home, write, publish, command, verify } = registry(t, true);
  publish('1');
  command(['install', 'stack:demo']);
  const local = {
    'databases.json': '[{"id":"fixture","name":"Docs"}]',
    'accounts/work/token.json': '{}', 'state.json': '{}', 'token.json': '{}',
    '.env': 'DEMO=1', '.chrome-profiles/Default/Preferences': '{}', 'outputs/artifact': 'user',
  };
  for (const [file, value] of Object.entries(local)) write(path.join(dest, file), value);
  for (const [version, args] of [
    ['2', ['update', 'stack:demo']],
    ['3', ['update', 'stack:demo', '--preserve-state']],
    ['4', ['install', 'stack:demo', '--force']],
  ]) {
    write(path.join(dest, 'runs', version), version);
    publish(version);
    command(args);
    for (const [file, value] of Object.entries(local)) {
      assert.equal(fs.readFileSync(path.join(dest, file), 'utf8'), value);
    }
    const runs = args.includes('--preserve-state') ? dest : path.join(home, 'state/stacks/demo');
    assert.equal(fs.readFileSync(path.join(runs, 'runs', version), 'utf8'), version);
    local['databases.json'] = JSON.stringify([{ id: version }]);
    write(path.join(dest, 'databases.json'), local['databases.json']);
    verify();
  }
});

for (const local of [true, false]) {
  test((local ? 'local' : 'remote') + ' delivery executes only declared scripts and rejects invalid replacements', t => {
    const { dest, lock, publish, command, verify } = registry(t, local);
    const file = 'scripts/status.sh';
    const script = '#!/bin/sh\necho ready\n';
    const installed = path.join(dest, file);
    publish('1', { [file]: script, 'bin/unlisted': script }, {}, [file]);
    command(['install', 'stack:demo']);
    if (process.platform !== 'win32') {
      assert.equal(fs.statSync(installed).mode & 0o777, 0o755 & ~process.umask());
      assert.equal(fs.statSync(path.join(dest, 'bin/unlisted')).mode & 0o111, 0);
      const result = spawnSync(installed, [], { cwd: dest, encoding: 'utf8' });
      assert.equal(result.status, 0, result.stderr);
      assert.equal(result.stdout, 'ready\n');
    }
    const old = fs.readFileSync(lock);
    publish('2', { [file]: '#!no-interpreter\n' }, {}, [file]);
    command(['update', 'stack:demo'], /shebang/i);
    assert.equal(fs.readFileSync(installed, 'utf8'), script);
    assert.deepEqual(fs.readFileSync(lock), old);
    verify();
  });
}

function buildProject(script) {
  return {
    'package.json': JSON.stringify({ name: 'demo', version: '1.0.0', scripts: { build: 'node build.cjs' } }),
    'build.cjs': script,
  };
}

const compiled = { mcp: { command: 'node', args: ['dist/index.cjs'] } };

test('skill dependency builds its executable entrypoint before the lock and subsequent direct install', t => {
  const { dest, publish, command, verify } = registry(t);
  const executable = 'scripts/inspect';
  publish('1', { [executable]: '#!/bin/sh\necho ready\n', ...buildProject(`
    const fs = require('node:fs');
    fs.mkdirSync('dist');
    fs.copyFileSync('src/index.cjs', 'dist/index.cjs');
  `) }, compiled, [executable]);
  command(['install', 'skill:demo', '--no-sync-skills']);
  if (process.platform !== 'win32') fs.accessSync(path.join(dest, executable), fs.constants.X_OK);
  assert.equal(fs.readFileSync(path.join(dest, 'dist/index.cjs'), 'utf8'), server);
  verify();
  command(['install', 'stack:demo']);
  verify();
});

test('a failed or incomplete dependency build leaves neither a stack lock nor a partial skill', t => {
  const { dest, home, lock, publish, command } = registry(t, true);
  for (const [script, reason] of [
    ['process.exit(17)', /Build failed/],
    ['process.exit(0)', /Entry point not found/],
    ["require('node:fs').mkdirSync('dist/index.cjs', {recursive:true})", /Entry point not found/],
  ]) {
    publish('1', buildProject(script), compiled);
    command(['install', 'skill:demo', '--no-sync-skills'], reason);
    for (const file of [
      dest, lock, path.join(home, 'stacks/.demo.install-lock'),
      path.join(home, 'skills/demo.md'), path.join(home, 'locks/skills/demo.lock.yaml'),
    ]) assert.equal(fs.existsSync(file), false, file);
  }
});

test('rollback reports all failing stores even after package restoration fails', t => {
  const { home, write, run } = registry(t);
  fs.mkdirSync(path.join(home, 'rudi.json.tmp'));
  fs.mkdirSync(path.join(home, 'cache/tool-index.json.tmp'), { recursive: true });
  write(path.join(home, 'cache/tool-index.json'), JSON.stringify({ byStack: { 'stack:demo': {} } }));
  run(['--input-type=module', '-e', `
    import assert from 'node:assert/strict';
    import { rollbackStackInstall } from './src/commands/install.js';
    await assert.rejects(rollbackStackInstall({ stackId: 'stack:demo', secrets: [] }, () => {
      throw new Error('fixture package failure');
    }), /packages: fixture package failure.*registration: EISDIR.*tools: EISDIR/);
  `]);
});

test('a legacy pre-build lock blocks unverified output until the user sets it aside', t => {
  const { root, dest, home, lock, write, publish, command, verify, tools } = registry(t, true);
  publish('1');
  command(['install', 'stack:demo']);
  // Model an older CLI that wrote the lock, then built the dist directory.
  const old = fs.readFileSync(lock, 'utf8')
    .replace('checksumMode: catalog-stack-v1\n', '')
    .replace(/^inventory:\n(?:  .*\n)+/m, '');
  assert.doesNotMatch(old, /inventory:|checksumMode:/);
  write(lock, old);
  write(path.join(dest, 'dist/index.cjs'), server);
  write(path.join(dest, 'databases.json'), '[{"id":"keep"}]');
  const config = fs.readFileSync(path.join(home, 'rudi.json'));
  publish('2');
  for (const args of [['update', 'stack:demo', '--preserve-state'], ['install', 'stack:demo', '--force']]) {
    command(args, /legacy lock.*build/i);
    assert.equal(fs.readFileSync(lock, 'utf8'), old);
    assert.equal(fs.readFileSync(path.join(dest, 'dist/index.cjs'), 'utf8'), server);
    assert.equal(fs.readFileSync(path.join(dest, 'databases.json'), 'utf8'), '[{"id":"keep"}]');
    assert.deepEqual(fs.readFileSync(path.join(home, 'rudi.json')), config);
    assert.equal(tools()[0].name, 'demo_1');
  }
  fs.renameSync(path.join(dest, 'dist'), path.join(root, 'retained-dist'));
  command(['update', 'stack:demo', '--preserve-state']);
  assert.equal(fs.readFileSync(path.join(root, 'retained-dist/index.cjs'), 'utf8'), server);
  assert.equal(fs.readFileSync(path.join(dest, 'databases.json'), 'utf8'), '[{"id":"keep"}]');
  assert.equal(tools()[0].name, 'demo_2');
  verify();
});

test('a legacy shipped template verifies separately from Notion data and private environment files', t => {
  const { dest, lock, publish, command, run, tools, verify, write } = registry(t, true);
  publish('1');
  command(['install', 'stack:demo']);
  const example = path.join(dest, '.env.example');
  const template = 'DEMO=\n';
  write(example, template);
  // Reproduce the original lock with the ordinary tree checksum, before
  // any private state was created. Old installs had no catalog checksum mode.
  run(['--input-type=module', '-e', `
    import { writeLockfile } from '@learnrudi/core';
    await writeLockfile({ id: 'stack:demo', kind: 'stack', name: 'Demo', version: '1' });
  `]);
  const prior = fs.readFileSync(lock, 'utf8');
  assert.doesNotMatch(prior, /inventory:|checksumMode:/);
  verify();

  const local = {
    'databases.json': '[{"id":"fixture","name":"Docs"}]',
    '.env': 'DEMO=one', '.env.local': 'DEMO=two', '.env.example.local': 'DEMO=three',
  };
  for (const [file, value] of Object.entries(local)) write(path.join(dest, file), value);
  publish('2');
  const update = ['update', 'stack:demo', '--preserve-state'];
  write(example, 'local edit');
  command(update, /unverified local changes/);
  assert.equal(fs.readFileSync(lock, 'utf8'), prior);
  assert.equal(fs.readFileSync(example, 'utf8'), 'local edit');
  assert.equal(tools()[0].name, 'demo_1');

  write(example, template);
  command(update);
  assert.equal(fs.existsSync(example), false);
  for (const [file, value] of Object.entries(local)) {
    assert.equal(fs.readFileSync(path.join(dest, file), 'utf8'), value);
  }
  assert.match(fs.readFileSync(lock, 'utf8'), /checksumMode: catalog-stack-v1/);
  assert.equal(tools()[0].name, 'demo_2');
  verify();
});
