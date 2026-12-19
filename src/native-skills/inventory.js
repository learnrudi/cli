import { listInstalled } from '@learnrudi/core';
import { readNativeSkillPolicy, readSkillSettings } from './lifecycle.js';
import { resolveNativeSkillRule } from './policy.js';

// Presentation only. A host alias never changes sync, update or removal ownership.
function combineAliases(packages, policy) {
  const skills = new Map(packages.filter(pkg => pkg.kind === 'skill').map(pkg => [pkg.id, pkg]));
  const hidden = new Set();
  for (const [id, rule] of Object.entries(policy.skills)) {
    if (!rule.name || !resolveNativeSkillRule(policy, id, 'claude').allowed) continue;
    const owner = skills.get(id);
    const alias = skills.get(`skill:${rule.name}`);
    if (!owner || owner.source === 'claude' || alias?.source !== 'claude') continue;
    if (owner.conflictingPaths || alias.conflictingPaths) continue;
    owner.nativeAlias = rule.name;
    hidden.add(alias);
  }
  return packages.filter(pkg => !hidden.has(pkg));
}

function validateLinks(value) {
  if (value?.schemaVersion !== 1 || !value.skills || typeof value.skills !== 'object'
    || Array.isArray(value.skills) || Object.keys(value).length !== 2) {
    throw new Error('Invalid skill-links.json: expected schemaVersion 1 and skills object');
  }
  for (const [id, stacks] of Object.entries(value.skills)) {
    if (!/^skill:[a-z0-9]+(?:-[a-z0-9]+)*$/.test(id) || !Array.isArray(stacks)
      || stacks.some(stack => typeof stack !== 'string' || !/^stack:[a-z0-9]+(?:-[a-z0-9]+)*$/.test(stack))
      || new Set(stacks).size !== stacks.length) {
      throw new Error('Invalid skill-links.json: expected skill IDs and unique stack IDs');
    }
  }
  return value.skills;
}

function addLocalLinks(packages, links) {
  const byId = new Map(packages.map(pkg => [pkg.id, pkg]));
  for (const [id, stackIds] of Object.entries(links)) {
    const skill = byId.get(id);
    if (skill?.kind !== 'skill') continue;
    for (const stackId of stackIds) {
      const stack = byId.get(stackId);
      if (stack?.kind !== 'stack') continue;
      skill.related ??= {};
      skill.related.stacks ??= [];
      if (!skill.related.stacks.includes(stackId)) skill.related.stacks.push(stackId);
      stack.related ??= {};
      stack.related.skills ??= [];
      if (stack.related.skills.includes(id)) continue;
      stack.related.skills.push(id);
      stack.related.localSkills ??= [];
      stack.related.localSkills.push(id);
    }
  }
}

export async function listInventory(kind) {
  if (kind && !['skill', 'stack'].includes(kind)) return listInstalled(kind);
  const settings = await readSkillSettings('skill-links.json');
  const links = settings === undefined ? null : validateLinks(settings);
  const packages = await listInstalled(kind);
  if (!links && kind === 'stack') return packages;
  // Both endpoints must exist. A stale association must not invent a package.
  if (links && kind) {
    const otherKind = kind === 'stack' ? 'skill' : 'stack';
    packages.push(...await listInstalled(otherKind));
  }
  const rows = combineAliases(packages, await readNativeSkillPolicy());
  if (links) addLocalLinks(rows, links);
  return kind ? rows.filter(pkg => pkg.kind === kind) : rows;
}
