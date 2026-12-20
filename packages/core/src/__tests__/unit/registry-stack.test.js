import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { stackFixture } from '../../../../registry-client/src/__tests__/stack-fixture.js';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'registry-stack-'));
process.env.RUDI_HOME = path.join(root, 'home');
process.env.USE_LOCAL_REGISTRY = 'true';
process.env.RUDI_REGISTRY_ROOT = root;
const { resolvePackage } = await import('../../resolver.js');
const {
  installPackage, updatePackage, prepareDeferredInstall, rollbackDeferredInstall,
} = await import('../../installer.js');
const { readLockfile, verifyLockfile } = await import('../../lockfile.js');
const { getPackagePath, getLockfilePath } = await import('@learnrudi/env');
after(() => fs.rmSync(root, { recursive: true, force: true }));

test('registry resolution keeps inventory for a stack and as a skill dependency', async () => {
  const { index, pkg } = stackFixture();
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify(index));
  const resolved = await resolvePackage(pkg.id);
  assert.deepEqual(resolved.inventory, pkg.inventory);
  const skill = await resolvePackage('skill:demo');
  assert.deepEqual(skill.dependencies[0].inventory, pkg.inventory);
});

test('a newer cache without inventory cannot downgrade explicit local resolution', async () => {
  const { pkg, index } = stackFixture();
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify(index));
  const expected = pkg.inventory;
  delete index.packages[pkg.id].inventory;
  const { PATHS } = await import('@learnrudi/env');
  const cache = PATHS.registryCache;
  fs.mkdirSync(path.dirname(cache), { recursive: true });
  fs.writeFileSync(cache, JSON.stringify(index));
  fs.utimesSync(path.join(root, 'index.json'), 1, 1);
  assert.equal(JSON.parse(fs.readFileSync(cache)).packages[pkg.id].inventory, undefined);
  const { fetchIndex } = await import('@learnrudi/registry-client');
  assert.deepEqual((await fetchIndex()).packages[pkg.id].inventory, expected);
  assert.deepEqual((await resolvePackage(pkg.id)).inventory, expected);
});

test('an unreadable explicit index must not fall back to cached registry metadata', async t => {
  const { fetchIndex } = await import('@learnrudi/registry-client');
  fs.writeFileSync(path.join(root, 'index.json'), '{');
  t.mock.method(globalThis, 'fetch', () => assert.fail('unexpected remote request'));
  await assert.rejects(fetchIndex(), /local registry/i);
});

function localStack(t, extra = {}, overrides = {}) {
  const fixture = stackFixture(extra, overrides);
  const { pkg, contents, index } = fixture;
  const source = path.join(root, pkg.install.path);
  const dest = getPackagePath(pkg.id);
  const lock = getLockfilePath(pkg.id);
  const state = path.join(process.env.RUDI_HOME, 'state/stacks/demo');
  t.after(() => {
    for (const dir of [source, dest, lock, state]) fs.rmSync(dir, { recursive: true, force: true });
  });
  fs.writeFileSync(path.join(root, 'index.json'), JSON.stringify(index));
  for (const [file, value] of Object.entries(contents)) {
    fs.mkdirSync(path.dirname(path.join(source, file)), { recursive: true });
    fs.writeFileSync(path.join(source, file), value);
  }
  return { ...fixture, source, dest, lock, state };
}

test('failed updates leave the old stack, lock bytes and install-local runs in place', async t => {
  const { pkg, source, dest, lock, state } = localStack(t);
  const first = await installPackage(pkg.id);
  assert.equal(first.success, true, first.error);
  const old = fs.readFileSync(lock);
  fs.mkdirSync(path.join(dest, 'runs'));
  fs.writeFileSync(path.join(dest, 'runs/user'), 'keep');
  fs.writeFileSync(path.join(source, 'src/index.js'), 'corrupt');
  const result = await updatePackage(pkg.id);
  assert.equal(result.success, false);
  assert.match(result.error, /size mismatch/i);
  assert.equal(fs.readFileSync(path.join(dest, 'runs/user'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(state), false);
  assert.deepEqual(fs.readFileSync(lock), old);
  assert.deepEqual(await verifyLockfile(pkg.id), { valid: true, errors: [] });
  assert.deepEqual(fs.readdirSync(path.dirname(dest)), ['demo']);
});

test('rollback after lock preparation restores exact prior bytes and removes only our state copies', async t => {
  const { pkg, dest, state, lock } = localStack(t);
  const result = await installPackage(pkg.id);
  assert.equal(result.success, true, result.error);
  fs.appendFileSync(lock, '# prior lock\n');
  const oldLock = fs.readFileSync(lock);
  fs.mkdirSync(path.join(dest, 'runs'));
  fs.writeFileSync(path.join(dest, 'runs/user'), 'mine');
  fs.mkdirSync(path.join(state, 'runs'), { recursive: true });
  fs.writeFileSync(path.join(state, 'runs/prior'), 'prior');
  for (const preserveState of [false, true]) {
    const update = await updatePackage(pkg.id, { deferFinalize: true, preserveState });
    assert.equal(update.success, true, update.error);
    fs.writeFileSync(path.join(dest, 'generated'), 'after build');
    await prepareDeferredInstall(update.transaction);
    assert.deepEqual(await verifyLockfile(pkg.id), { valid: true, errors: [] });
    await rollbackDeferredInstall(update.transaction);
    assert.deepEqual(fs.readdirSync(path.join(state, 'runs')), ['prior']);
    assert.equal(fs.readFileSync(path.join(dest, 'runs/user'), 'utf8'), 'mine');
    assert.equal(fs.existsSync(path.join(dest, 'generated')), false);
    assert.deepEqual(fs.readFileSync(lock), oldLock);
  }
});

test('a stack installed for a skill records verified source separately from the installed checksum', async t => {
  const { pkg, dest } = localStack(t, { 'assets/demo.bin': Buffer.from([255, 0, 128]) });
  const skill = path.join(root, 'catalog/skills/demo.md');
  fs.mkdirSync(path.dirname(skill), { recursive: true });
  fs.writeFileSync(skill, '---\nname: demo\ndescription: Demo operator\n---\nUse demo.');
  t.after(() => {
    fs.rmSync(getPackagePath('skill:demo'), { force: true });
    fs.rmSync(getLockfilePath('skill:demo'), { force: true });
  });
  const result = await installPackage('skill:demo');
  assert.equal(result.success, true, result.error);
  const lock = readLockfile(pkg.id);
  const { createHash } = await import('node:crypto');
  assert.deepEqual(lock.inventory, {
    version: 1, fileCount: 3,
    sha256: createHash('sha256').update(JSON.stringify(pkg.inventory)).digest('hex'),
  });
  assert.deepEqual(await verifyLockfile(pkg.id), { valid: true, errors: [] });
  fs.writeFileSync(path.join(dest, 'assets/demo.bin'), 'changed');
  assert.equal((await verifyLockfile(pkg.id)).valid, false);
});

test('a second writer cannot replace an uncommitted registry stack during CLI validation', async t => {
  const { pkg, dest } = localStack(t);
  const pending = await installPackage(pkg.id, { deferFinalize: true });
  assert.equal(pending.success, true, pending.error);
  const second = await updatePackage(pkg.id);
  assert.equal(second.success, false);
  assert.match(second.error, /already in progress/);
  await rollbackDeferredInstall(pending.transaction);
  assert.equal(fs.existsSync(dest), false);
  assert.deepEqual(fs.readdirSync(path.dirname(dest)), []);
});

test('replacement keeps existing user outputs separate from new delivered content', async t => {
  const { pkg, dest } = localStack(t, { 'stale.js': 'old version' });
  const first = await installPackage(pkg.id);
  assert.equal(first.success, true, first.error);
  fs.mkdirSync(path.join(dest, 'outputs'));
  fs.writeFileSync(path.join(dest, 'outputs/artifact'), 'user output');
  localStack(t, {}, { version: '2' });
  const updated = await updatePackage(pkg.id);
  assert.equal(updated.success, true, updated.error);
  assert.equal(fs.readFileSync(path.join(dest, 'outputs/artifact'), 'utf8'), 'user output');
  assert.equal(fs.existsSync(path.join(dest, 'stale.js')), false);
  assert.deepEqual(await verifyLockfile(pkg.id), { valid: true, errors: [] });
});

test('failure to replace the lock restores the old tree and any partially migrated state', async t => {
  const { pkg, dest, lock, state } = localStack(t);
  const first = await installPackage(pkg.id);
  assert.equal(first.success, true, first.error);
  fs.mkdirSync(path.join(dest, 'runs'));
  fs.writeFileSync(path.join(dest, 'runs/mine'), 'keep');
  const bytes = fs.readFileSync(lock);
  const rename = fs.renameSync;
  t.mock.method(fs, 'renameSync', (from, to) => {
    if (to === lock && from.endsWith('.pending')) throw new Error('fixture lock write failed');
    return rename(from, to);
  });
  const update = await updatePackage(pkg.id);
  assert.equal(update.success, false);
  assert.match(update.error, /fixture lock write failed/);
  assert.deepEqual(fs.readFileSync(lock), bytes);
  assert.equal(fs.readFileSync(path.join(dest, 'runs/mine'), 'utf8'), 'keep');
  assert.equal(fs.existsSync(state), false);
  assert.deepEqual(fs.readdirSync(path.dirname(dest)), ['demo']);
});

test('dependency preparation fails in staging before the existing stack is moved', async t => {
  const { pkg, dest, lock } = localStack(t, { 'package.json': '{"name":"demo"}' });
  const bin = path.join(process.env.RUDI_HOME, 'runtimes/node/bin');
  fs.mkdirSync(bin, { recursive: true });
  fs.mkdirSync(dest, { recursive: true });
  fs.writeFileSync(path.join(dest, 'manifest.json'), '{"id":"stack:demo"}');
  const log = path.join(root, 'cwd');
  t.after(() => fs.rmSync(bin, { recursive: true, force: true }));
  for (const tool of ['pnpm', 'npm']) {
    fs.writeFileSync(path.join(bin, tool), `#!/bin/sh
test -f "$RUDI_HOME/stacks/demo/manifest.json" || exit 50
pwd >> "$RUDI_REGISTRY_ROOT/cwd"
exit 51
`, { mode: 0o755 });
  }
  const update = await updatePackage(pkg.id);
  assert.equal(update.success, false);
  const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
  assert.equal(calls.length, 2);
  for (const cwd of calls) assert.match(cwd, /[.]demo[.]install-lock\/next$/);
  assert.equal(fs.readFileSync(path.join(dest, 'manifest.json'), 'utf8'), '{"id":"stack:demo"}');
  assert.equal(fs.existsSync(lock), false);
  assert.deepEqual(fs.readdirSync(path.dirname(dest)), ['demo']);
});

test('ambiguous local files block replacement even when a new package claims their paths', async t => {
  const { pkg, dest, lock } = localStack(t);
  assert.equal((await installPackage(pkg.id)).success, true);
  const old = fs.readFileSync(lock);
  const local = path.join(dest, 'notes.json');
  fs.writeFileSync(local, 'personal');
  localStack(t, { 'notes.json': 'replacement' }, { version: '2' });
  const result = await updatePackage(pkg.id);
  assert.equal(result.success, false);
  assert.match(result.error, /unverified local changes/i);
  assert.equal(fs.readFileSync(local, 'utf8'), 'personal');
  assert.deepEqual(fs.readFileSync(lock), old);
});

test('build output cannot populate or merge into protected user state', async t => {
  const { pkg, dest, lock } = localStack(t);
  assert.equal((await installPackage(pkg.id)).success, true);
  const old = fs.readFileSync(lock);
  fs.mkdirSync(path.join(dest, 'accounts'));
  fs.writeFileSync(path.join(dest, 'accounts/user.json'), 'mine');
  const update = await updatePackage(pkg.id, { deferFinalize: true });
  fs.mkdirSync(path.join(dest, 'accounts'));
  fs.writeFileSync(path.join(dest, 'accounts/supplied.json'), 'package');
  await assert.rejects(prepareDeferredInstall(update.transaction), /reserved stack state/i);
  await rollbackDeferredInstall(update.transaction);
  assert.deepEqual(fs.readdirSync(path.join(dest, 'accounts')), ['user.json']);
  assert.deepEqual(fs.readFileSync(lock), old);
});

test('a new stack cannot create reserved user files during its build', async t => {
  const { pkg, dest, lock } = localStack(t);
  const staged = await installPackage(pkg.id, { deferFinalize: true });
  fs.writeFileSync(path.join(dest, 'databases.json'), 'untrusted');
  await assert.rejects(prepareDeferredInstall(staged.transaction), /reserved stack state/i);
  await rollbackDeferredInstall(staged.transaction);
  assert.equal(fs.existsSync(dest), false);
  assert.equal(fs.existsSync(lock), false);
});

test('private Git metadata is never discarded as an ignored dependency on replacement', async t => {
  const { pkg, dest, lock } = localStack(t);
  assert.equal((await installPackage(pkg.id)).success, true);
  const original = fs.readFileSync(lock);
  fs.mkdirSync(path.join(dest, '.git'));
  const local = path.join(dest, '.git/HEAD');
  fs.writeFileSync(local, 'local');
  const result = await installPackage(pkg.id, { force: true });
  assert.equal(result.success, false);
  assert.match(result.error, /unverified local changes/);
  assert.equal(fs.readFileSync(local, 'utf8'), 'local');
  assert.deepEqual(fs.readFileSync(lock), original);
});

test('state migration collisions restore prior data and an older lock without a mode', async t => {
  const { pkg, dest, lock, state } = localStack(t);
  assert.equal((await installPackage(pkg.id)).success, true);
  const original = fs.readFileSync(lock, 'utf8').replace('checksumMode: catalog-stack-v1\n', '');
  fs.writeFileSync(lock, original);
  fs.mkdirSync(path.join(dest, 'runs'));
  fs.mkdirSync(path.join(state, 'runs'), { recursive: true });
  fs.writeFileSync(path.join(dest, 'runs/a'), 'move');
  fs.writeFileSync(path.join(dest, 'runs/b'), 'keep');
  fs.writeFileSync(path.join(state, 'runs/b'), 'conflict');
  fs.writeFileSync(path.join(dest, 'databases.json'), 'db');
  const update = await updatePackage(pkg.id);
  assert.equal(update.success, false);
  assert.match(update.error, /already exists/);
  assert.deepEqual(fs.readdirSync(path.join(state, 'runs')), ['b']);
  assert.equal(fs.readFileSync(path.join(state, 'runs/b'), 'utf8'), 'conflict');
  assert.equal(fs.readFileSync(path.join(dest, 'runs/a'), 'utf8'), 'move');
  assert.equal(fs.readFileSync(path.join(dest, 'runs/b'), 'utf8'), 'keep');
  assert.equal(fs.readFileSync(path.join(dest, 'databases.json'), 'utf8'), 'db');
  assert.equal(fs.readFileSync(lock, 'utf8'), original);
});

test('package state declarations cannot replace new code with the old tree', async t => {
  const { pkg, dest } = localStack(t);
  assert.equal((await installPackage(pkg.id)).success, true);
  localStack(t, { 'src/index.js': 'new code' }, {
    version: '2', statePaths: ['src'], preserveStatePaths: ['src'], mutableStatePaths: ['src'],
  });
  const update = await updatePackage(pkg.id, { preserveState: true });
  assert.equal(update.success, true, update.error);
  assert.equal(fs.readFileSync(path.join(dest, 'src/index.js'), 'utf8'), 'new code');
});

test('a matching digest with an unknown checksum mode does not authorize replacement', async t => {
  const { pkg, lock } = localStack(t);
  assert.equal((await installPackage(pkg.id)).success, true);
  const unrecognized = fs.readFileSync(lock, 'utf8').replace('catalog-stack-v1', 'unknown-v9');
  fs.writeFileSync(lock, unrecognized);
  const update = await updatePackage(pkg.id);
  assert.equal(update.success, false);
  assert.match(update.error, /unsupported.*checksum mode/i);
  assert.equal(fs.readFileSync(lock, 'utf8'), unrecognized);
});

test('rollback leaves unrelated state in a newly created runs directory after a partial merge', async t => {
  const { pkg, dest, state } = localStack(t);
  assert.equal((await installPackage(pkg.id)).success, true);
  const original = path.join(dest, 'runs/shared/project');
  const external = path.join(state, 'runs/shared');
  fs.mkdirSync(original, { recursive: true });
  fs.mkdirSync(external, { recursive: true });
  fs.writeFileSync(path.join(original, 'mine'), 'original');
  fs.writeFileSync(path.join(external, 'prior'), 'untouched');
  const staged = await updatePackage(pkg.id, { deferFinalize: true });
  assert.equal(staged.success, true, staged.error);
  await prepareDeferredInstall(staged.transaction);
  const copy = path.join(external, 'project');
  assert.equal(fs.readFileSync(path.join(copy, 'mine'), 'utf8'), 'original');
  fs.writeFileSync(path.join(copy, 'arrived'), 'independent');
  await rollbackDeferredInstall(staged.transaction);
  assert.deepEqual(fs.readdirSync(original), ['mine']);
  assert.equal(fs.readFileSync(path.join(original, 'mine'), 'utf8'), 'original');
  assert.deepEqual(fs.readdirSync(copy), ['arrived']);
  assert.equal(fs.readFileSync(path.join(copy, 'arrived'), 'utf8'), 'independent');
  assert.equal(fs.readFileSync(path.join(external, 'prior'), 'utf8'), 'untouched');
});

test('rollback skips missing or replaced migration copies and restores each original', async t => {
  const { pkg, dest, state, lock } = localStack(t);
  assert.equal((await installPackage(pkg.id)).success, true);
  const oldLock = fs.readFileSync(lock);
  const runs = path.join(dest, 'runs');
  const migrated = path.join(state, 'runs');
  fs.mkdirSync(path.join(runs, 'nested'), { recursive: true });
  for (const file of ['nested/data', 'deleted', 'replaced', 'changed']) {
    fs.writeFileSync(path.join(runs, file), 'original');
  }
  const staged = await updatePackage(pkg.id, { deferFinalize: true });
  assert.equal(staged.success, true, staged.error);
  await prepareDeferredInstall(staged.transaction);
  fs.unlinkSync(path.join(migrated, 'deleted'));
  fs.writeFileSync(path.join(migrated, 'changed'), 'startup');
  fs.writeFileSync(path.join(state, 'new'), 'independent');
  fs.renameSync(path.join(state, 'new'), path.join(migrated, 'replaced'));
  fs.rmSync(path.join(migrated, 'nested'), { recursive: true });
  const other = path.join(state, 'other');
  fs.mkdirSync(other);
  fs.writeFileSync(path.join(other, 'data'), 'outside');
  fs.symlinkSync(other, path.join(migrated, 'nested'), 'dir');
  await rollbackDeferredInstall(staged.transaction);

  for (const file of ['nested/data', 'deleted', 'replaced', 'changed']) {
    assert.equal(fs.readFileSync(path.join(runs, file), 'utf8'), 'original');
  }
  assert.equal(fs.existsSync(path.join(migrated, 'changed')), false);
  assert.equal(fs.existsSync(path.join(migrated, 'deleted')), false);
  assert.equal(fs.readFileSync(path.join(migrated, 'replaced'), 'utf8'), 'independent');
  assert.equal(fs.lstatSync(path.join(migrated, 'nested')).isSymbolicLink(), true);
  assert.equal(fs.readFileSync(path.join(other, 'data'), 'utf8'), 'outside');
  assert.deepEqual(fs.readFileSync(lock), oldLock);
  assert.deepEqual(fs.readdirSync(path.dirname(dest)), ['demo']);
});
