import { createHash } from 'node:crypto';

export function stackFixture(extra = {}, overrides = {}) {
  const manifest = {
    id: 'stack:demo', kind: 'stack', name: 'Demo', version: '1.0.0',
    delivery: 'remote', install: { source: 'catalog', path: 'catalog/stacks/demo' },
    runtime: 'node', mcp: { transport: 'stdio', command: 'node', args: ['src/index.js'] },
    related: { operatorSkill: 'skill:demo', skills: ['skill:demo'] },
    ...overrides,
  };
  const contents = {
    'manifest.json': JSON.stringify(manifest) + '\n',
    'src/index.js': 'console.log("demo")',
    ...extra,
  };
  const files = Object.keys(contents).sort().map(path => ({
    path, size: Buffer.byteLength(contents[path]),
    sha256: createHash('sha256').update(contents[path]).digest('hex'),
  }));
  const pkg = { ...manifest, inventory: { version: 1, files } };
  const skill = {
    id: 'skill:demo', kind: 'skill', name: 'Demo operator', version: '1.0.0',
    delivery: 'remote', install: { source: 'catalog', path: 'catalog/skills/demo.md' },
    requires: { stacks: ['stack:demo'] },
  };
  const index = { schemaVersion: '2', packages: { 'stack:demo': pkg, 'skill:demo': skill } };
  return { pkg, contents, index };
}
