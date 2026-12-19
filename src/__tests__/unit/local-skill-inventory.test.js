import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

function fixture(t) {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'rudi-inventory-'));
  t.after(() => fs.rmSync(home, { recursive: true, force: true }));
  const env = { ...process.env, HOME: home, RUDI_HOME: path.join(home, '.rudi'),
    CLAUDE_HOME: path.join(home, '.claude') };
  function write(relative, data) {
    const file = path.join(home, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, typeof data === 'string' ? data : JSON.stringify(data));
  }
  const run = (...args) => execFileSync(process.execPath, ['src/index.js', ...args], {
    env, encoding: 'utf8', stdio: 'pipe',
  });
  const list = (...args) => JSON.parse(run('list', ...args, '--json'));
  return { write, run, list };
}

test('list counts a configured Claude alias once without hiding excluded or unowned skills', t => {
  const { write, list } = fixture(t);
  write('.rudi/skills/render/SKILL.md', '# Render');
  write('.rudi/skills/records.md', '# Records');
  write('.claude/skills/render-file/SKILL.md', '# Host-specific render');
  write('.claude/skills/historical/SKILL.md', '# Private route');
  write('.claude/skills/research/SKILL.md', '# No local owner');
  write('.rudi/native-skills.json', { schemaVersion: 1, skills: {
    'skill:render': { name: 'render-file' },
    'skill:records': { name: 'historical', hosts: ['gemini'] },
    'skill:lookup': { name: 'research' },
  } });
  for (const rows of [list('skills'), list()]) {
    assert.deepEqual(rows.map(row => row.id).sort(),
      ['skill:historical', 'skill:records', 'skill:render', 'skill:research']);
    const owner = rows.find(row => row.id === 'skill:render');
    assert.equal(owner.nativeAlias, 'render-file');
    assert.equal(owner.source, 'rudi');
  }
});

test('local links appear in both inventory directions and which, without implying installation', t => {
  const { write, list, run } = fixture(t);
  write('.rudi/skills/review.md', '# Review');
  write('.claude/skills/brief/SKILL.md', '# Brief');
  write('.rudi/stacks/mail/manifest.json', {
    id: 'stack:mail', kind: 'stack', name: 'Mail', version: '1.0.0',
    related: { operatorSkill: 'skill:mail', skills: ['skill:mail'] },
  });
  write('.rudi/skill-links.json', { schemaVersion: 1, skills: {
    'skill:review': ['stack:mail', 'stack:absent'],
    'skill:brief': ['stack:mail'],
    'skill:gone': ['stack:mail'],
  } });
  const [stack] = list('stacks');
  assert.deepEqual(stack.related.skills, ['skill:mail', 'skill:review', 'skill:brief']);
  assert.equal(stack.related.operatorSkill, 'skill:mail');
  for (const item of list('skills')) {
    assert.deepEqual(item.related.stacks, ['stack:mail']);
    assert.ok(!item.requires?.stacks);
  }
  assert.deepEqual(list().find(pkg => pkg.kind === 'stack'), stack);
  const output = run('which', 'mail');
  assert.match(output, /Local skills: skill:review, skill:brief/);
  assert.doesNotMatch(output, /--with-related-skills/);
});

test('invalid private links fail without printing their contents', t => {
  const { write, list } = fixture(t);
  for (const input of [
    'invalid-private-content',
    { schemaVersion: 1, skills: { 'skill:one': ['stack:../../invalid-private-content'] } },
    { schemaVersion: 1, skills: { 'skill:one': ['stack:mail', 'stack:mail'] } },
    { schemaVersion: 1, skills: [], extra: true },
  ]) {
    write('.rudi/skill-links.json', input);
    assert.throws(() => list('skills'), error => {
      assert.match(error.stderr, /skill-links.json/);
      assert.doesNotMatch(error.stderr, /invalid-private-content/);
      return true;
    });
  }
});
