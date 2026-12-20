import { test } from 'node:test';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { downloadPackage, resolveRegistryPackageForPlatform } from '../../index.js';
import { stackFixture } from '../stack-fixture.js';

test('platform resolution rejects invalid inventories and conflicting sources before delivery', () => {
  const { pkg } = stackFixture();
  const [manifest, src] = pkg.inventory.files;
  const reject = candidate => assert.throws(
    () => resolveRegistryPackageForPlatform(candidate, 'darwin-arm64'), /inventory/i,
  );
  for (const inventory of [
    null, [], {}, { ...pkg.inventory, version: 2 }, { ...pkg.inventory, url: 'https://example.org' },
  ]) reject({ ...pkg, inventory });
  for (const files of [
    [], [src], [src, manifest], [manifest, manifest], [manifest, null],
    [manifest, { ...src, url: 'https://example.org' }],
    [manifest, { ...src, sha256: src.sha256.toUpperCase() }],
    ...[-1, 1.5, '1', 33554433].map(size => [manifest, { ...src, size }]),
    [manifest, ...Array.from({ length: 4096 }, (_, i) => ({ ...src, path: 's' + (10000 + i) }))],
    [manifest, ...['q', 'r', 's', 't'].map(path => ({ ...src, path, size: 33554432 }))],
    [manifest, src, { ...src, path: 'src/index.js/sub' }],
    [manifest, { ...src, path: 'sRC/other' }, src],
    [manifest, { ...src, path: 'src/INDEX.js' }, src],
  ]) reject({ ...pkg, inventory: { version: 1, files } });
  for (const unsafe of [
    '/absolute', '../escape', 'a//b', 'a/./b', 'x\\y', 'x\0y', 'C:bad', 'url?foo',
    'x/CON.txt', 'file.', 'path ', '%2e%2e/file', '.env', '.env.local', 'secrets.json',
    'node_modules/pkg', 'runs/data', '.git/config', 'dist/out', 'output/temp', 'key.pem',
  ]) {
    const files = [manifest, { ...src, path: unsafe }].sort((a, b) => a.path < b.path ? -1 : 1);
    reject({ ...pkg, inventory: { version: 1, files } });
  }
  reject({ ...pkg, path: 'catalog/stacks/other' });
  reject({ ...pkg, install: { ...pkg.install, path: 'catalog/stacks/other' } });
  reject({ ...pkg, source: { type: 'github' } });
  reject({ ...pkg, id: 'stack:../demo', install: { source: 'catalog', path: 'catalog/stacks/../demo' } });
  reject({ ...pkg, install: { ...pkg.install, platforms: { default: { path: 'catalog/stacks/other' } } } });
});

function fixtureRoot(t) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'stack-files-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const env = { ...process.env };
  delete process.env.USE_LOCAL_REGISTRY;
  t.after(() => { process.env = env; });
  return root;
}

const raw = 'https://raw.githubusercontent.com/learnrudi/registry/main/catalog/stacks/demo/';

test('official remote delivery uses encoded raw paths and original binary bytes, then normalizes', async t => {
  const dest = path.join(fixtureRoot(t), 'stage');
  const { pkg, contents } = stackFixture({
    'editor/theme/app.css': 'body {}', 'assets/q_1.bin': Buffer.from([255, 0, 128]),
    'data/query.sql': 'SELECT 1', 'package-lock.json': '{}', 'empty': '',
  });
  const calls = [];
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    calls.push(url);
    assert.equal(options.redirect, 'error');
    return new Response(contents[decodeURIComponent(url.slice(raw.length))]);
  });
  await downloadPackage({ ...pkg, path: pkg.install.path }, dest);
  assert.deepEqual(calls, pkg.inventory.files.map(file => raw + file.path.split('/').map(encodeURIComponent).join('/')));
  for (const [file, content] of Object.entries(contents)) {
    const bytes = fs.readFileSync(path.join(dest, file));
    if (file === 'manifest.json') {
      assert.deepEqual(JSON.parse(bytes).command, ['node', 'src/index.js']);
      assert.equal(JSON.parse(bytes).inventory, undefined);
    } else assert.deepEqual(bytes, Buffer.from(content));
  }
});

test('corrupt, truncated, oversized and missing raw responses fail without fallback or normalization', async t => {
  const root = fixtureRoot(t);
  const { pkg, contents } = stackFixture();
  const calls = [];
  let response;
  t.mock.method(globalThis, 'fetch', async url => {
    calls.push(url);
    return url === raw + 'manifest.json' ? new Response(contents['manifest.json']) : response;
  });
  for (const [body, error] of [
    [new Response('x'.repeat(pkg.inventory.files[1].size)), /sha256/i],
    [new Response('too short'), /size/i],
    [new Response('x'.repeat(100)), /size/i],
    [new Response('missing', { status: 404 }), /HTTP 404/],
    [new Response('partial', { status: 206 }), /HTTP 206/],
  ]) {
    response = body;
    const stage = fs.mkdtempSync(path.join(root, 'stage'));
    calls.length = 0;
    await assert.rejects(downloadPackage({ ...pkg, path: pkg.install.path }, stage), error);
    assert.deepEqual(calls, [raw + 'manifest.json', raw + 'src/index.js']);
    assert.equal(fs.readFileSync(path.join(stage, 'manifest.json'), 'utf8'), contents['manifest.json']);
  }
});

test('even correctly hashed manifests must identify the selected stack, path and version', async t => {
  const root = fixtureRoot(t);
  const { pkg } = stackFixture();
  let bytes;
  t.mock.method(globalThis, 'fetch', async url => new Response(bytes[url.slice(raw.length)]));
  for (const overrides of [
    { id: 'stack:other' }, { version: '2' }, { install: { source: 'catalog', path: 'catalog/stacks/other' } },
    { source: { type: 'github' } }, { path: 'elsewhere' }, { executablePaths: ['src/index.js'] },
  ]) {
    const fixture = stackFixture({}, overrides);
    bytes = fixture.contents;
    await assert.rejects(downloadPackage({ ...pkg, inventory: fixture.pkg.inventory },
      fs.mkdtempSync(path.join(root, 'stage'))), /manifest.*mismatch/i);
  }
});

test('an explicit local index refreshes only the selected home and respects persist false', t => {
  const root = fixtureRoot(t);
  const home = path.join(root, 'selected');
  const cache = path.join(home, 'cache/registry.json');
  const source = path.join(root, 'index.json');
  const { index } = stackFixture();
  fs.writeFileSync(source, JSON.stringify(index));
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  const stale = JSON.stringify({ schemaVersion: '2', packages: {} });
  fs.writeFileSync(cache, stale);
  const client = new URL('../../index.js', import.meta.url).href;
  const read = persist => JSON.parse(execFileSync(process.execPath, ['--input-type=module', '-e', `
    import { fetchIndex } from ${JSON.stringify(client)};
    console.log(JSON.stringify(await fetchIndex({ persist: ${persist} })));
  `], {
    encoding: 'utf8',
    env: { ...process.env, HOME: root, RUDI_HOME: home, USE_LOCAL_REGISTRY: 'true', RUDI_REGISTRY_ROOT: root },
  }));
  assert.deepEqual(read(false), index);
  assert.equal(fs.readFileSync(cache, 'utf8'), stale);
  assert.deepEqual(read(true), index);
  assert.deepEqual(JSON.parse(fs.readFileSync(cache, 'utf8')), index);
  assert.equal(fs.existsSync(path.join(root, '.rudi/cache/registry.json')), false);
});

test('local inventory copies only listed bytes and rejects links, drift and missing files offline', async t => {
  const root = fixtureRoot(t);
  process.env.USE_LOCAL_REGISTRY = 'true';
  process.env.RUDI_REGISTRY_ROOT = root;
  const { pkg, contents } = stackFixture();
  const source = path.join(root, pkg.install.path);
  const stage = () => fs.mkdtempSync(path.join(root, 'stage'));
  fs.mkdirSync(path.join(source, 'src'), { recursive: true });
  fs.writeFileSync(path.join(source, 'manifest.json'), contents['manifest.json']);
  fs.writeFileSync(path.join(source, 'extra'), 'untracked');
  const entry = path.join(source, 'src/index.js');
  fs.writeFileSync(entry, contents['src/index.js']);
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected fetch'));
  const dest = stage();
  await downloadPackage(pkg, dest);
  assert.deepEqual(fs.readdirSync(dest).sort(), ['manifest.json', 'src']);
  fs.writeFileSync(entry, 'x'.repeat(contents['src/index.js'].length));
  await assert.rejects(downloadPackage(pkg, stage()), /sha256/i);
  fs.renameSync(entry, path.join(root, 'other'));
  await assert.rejects(downloadPackage(pkg, stage()), /ENOENT/);
  fs.symlinkSync(path.join(root, 'other'), entry);
  await assert.rejects(downloadPackage(pkg, stage()), /symbolic link/i);
  fs.renameSync(path.join(source, 'src'), path.join(root, 'dir'));
  fs.symlinkSync(path.join(root, 'dir'), path.join(source, 'src'), 'dir');
  await assert.rejects(downloadPackage(pkg, stage()), /symbolic link/i);
  assert.equal(fetch.mock.callCount(), 0);
});

test('legacy v2 follows bounded listings on official hosts and fails on any incomplete subtree', async t => {
  const root = fixtureRoot(t);
  const { pkg, contents } = stackFixture();
  delete pkg.inventory;
  pkg.path = pkg.install.path;
  const api = 'https://api.github.com/repos/learnrudi/registry/contents/' + pkg.path;
  let failure;
  const listing = [{ type: 'file', name: 'manifest.json' }, { type: 'dir', name: 'editor' }];
  t.mock.method(globalThis, 'fetch', async url => {
    if (url === api) return Response.json(listing);
    if (url === api + '/editor') return Response.json([{ type: 'file', name: 'data #1.bin' }]);
    if (url === raw + 'manifest.json') return new Response(contents['manifest.json']);
    if (url === raw + 'editor/data%20%231.bin' && !failure) return new Response(Buffer.from([255, 0]));
    return new Response('missing', { status: 404 });
  });
  const stage = () => fs.mkdtempSync(path.join(root, 'legacy'));
  const dest = stage();
  await downloadPackage(pkg, dest);
  assert.deepEqual(fs.readFileSync(path.join(dest, 'editor/data #1.bin')), Buffer.from([255, 0]));
  failure = true;
  await assert.rejects(downloadPackage(pkg, stage()), /editor.*404/);
  listing[1].name = '../escape';
  await assert.rejects(downloadPackage(pkg, stage()), /unsafe/i);
  listing[1] = { type: 'symlink', name: 'link' };
  await assert.rejects(downloadPackage(pkg, stage()), /unsupported/i);
  listing.length = 1000;
  await assert.rejects(downloadPackage(pkg, stage()), /listing/i);
});

test('a catalog index cannot impersonate an explicit pinned GitHub source or redirect legacy stack lookup', async () => {
  const { getRegistryPackage } = await import('../../registry-contract.js');
  const { pkg, index } = stackFixture();
  delete pkg.inventory;
  pkg.source = { type: 'github' };
  assert.throws(() => getRegistryPackage(index, pkg.id), /source/i);
  delete pkg.source;
  pkg.install.path = 'catalog/stacks/other';
  assert.throws(() => getRegistryPackage(index, pkg.id), /path/i);
});

test('a short legacy response cannot silently replace a listed file', async t => {
  const root = fixtureRoot(t);
  const { pkg, contents } = stackFixture();
  delete pkg.inventory;
  const manifest = contents['manifest.json'];
  t.mock.method(globalThis, 'fetch', async url => url.includes('/contents/')
    ? Response.json([{ type: 'file', name: 'manifest.json', size: Buffer.byteLength(manifest) + 10 }])
    : new Response(manifest));
  await assert.rejects(downloadPackage(pkg, path.join(root, 'stage')), /size/i);
});

test('direct manifest lookup verifies raw bytes against the same selected inventory', async t => {
  fixtureRoot(t);
  const { getManifest } = await import('../../index.js');
  const { pkg, contents } = stackFixture();
  const lookup = { ...pkg, path: pkg.install.path };
  let bytes = contents['manifest.json'].replace('Demo', 'Demo'.toUpperCase());
  t.mock.method(globalThis, 'fetch', async url => {
    assert.equal(url, raw + 'manifest.json');
    return new Response(bytes);
  });
  await assert.rejects(getManifest(lookup), /SHA256 mismatch/);
  bytes = contents['manifest.json'];
  assert.deepEqual((await getManifest(lookup)).command, ['node', 'src/index.js']);
});

const excluded = [
  'state.json', 'src/token.json', 'client_secret.example.JSON', 'downloads/temp.txt',
  'src/build/test.js', 'src/coverage/file', 'src/clips/media', 'src/Cache/data',
  'src/logs/a', 'src/log/b', 'tmp/data', 'src/output/public', 'data/cache.tsbuildinfo',
  'nested/composer/public/media/file', 'src/.private/file', '.env.example',
  'accounts/work/session.json', 'databases.json', 'src/.gitignore',
];

test('inventory rejects local, hidden and generated entries at any depth', () => {
  for (const file of [...excluded, 'src/dist/old.js', 'src/path #1', 'a'.repeat(256)]) {
    const { pkg } = stackFixture({ [file]: 'private' });
    assert.throws(() => resolveRegistryPackageForPlatform(pkg, 'linux-x64'), /inventory/i, file);
  }
});

test('legacy listings skip excluded paths before reading bytes while retaining dist', async t => {
  const root = fixtureRoot(t);
  process.env.USE_LOCAL_REGISTRY = 'true';
  process.env.RUDI_REGISTRY_ROOT = root;
  const { pkg, contents } = stackFixture({ 'dist/entry.js': 'compiled' });
  delete pkg.inventory;
  const source = path.join(root, pkg.install.path);
  for (const file of [...excluded, ...Object.keys(contents)]) {
    const entry = path.join(source, file);
    fs.mkdirSync(path.dirname(entry), { recursive: true });
    fs.writeFileSync(entry, contents[file] ?? 'private');
  }
  const read = fs.readFileSync;
  t.mock.method(fs, 'readFileSync', (file, ...args) => {
    assert.ok(!excluded.includes(path.relative(source, file).split(path.sep).join('/')), file);
    return read(file, ...args);
  });
  const dest = path.join(root, 'stage');
  await downloadPackage(pkg, dest);
  for (const file of excluded) assert.equal(fs.existsSync(path.join(dest, file)), false, file);
  assert.equal(fs.readFileSync(path.join(dest, 'dist/entry.js'), 'utf8'), 'compiled');
});

test('executablePaths is an optional sorted unique subset of an official stack inventory', () => {
  const { pkg, index } = stackFixture({ 'bin/run': '#!/bin/sh\n' });
  const resolve = value => resolveRegistryPackageForPlatform(value, 'darwin-arm64');
  const valid = { ...pkg, executablePaths: ['bin/run'] };
  assert.deepEqual(resolve(valid).executablePaths, ['bin/run']);
  for (const executablePaths of [
    null, [], 'bin/run', ['bin/run', 'bin/run'], ['src/index.js', 'bin/run'],
    ['../outside'], ['bin/Run'], ['unlisted'], [{ path: 'bin/run', mode: 0o777 }],
  ]) assert.throws(() => resolve({ ...pkg, executablePaths }), /inventory|executablePaths/i);
  assert.throws(() => resolve({ ...index.packages['skill:demo'], executablePaths: ['bin/run'] }), /inventory/i);
  delete valid.inventory;
  assert.throws(() => resolve(valid), /inventory/i);
});
