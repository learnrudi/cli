import { formatLocalSkillsLine } from './related-skills.js';

export function printSkillDetails(pkg, indent = '    ') {
  if (!['skill', 'stack'].includes(pkg.kind)) return;
  if (pkg.category) console.log(`${indent}Category: ${pkg.category}`);
  const localSkillsLine = formatLocalSkillsLine(pkg);
  if (localSkillsLine) console.log(indent + localSkillsLine);
  if (pkg.kind === 'skill') {
    if (pkg.related?.stacks?.length) console.log(`${indent}Related stacks: ${pkg.related.stacks.join(', ')}`);
    console.log(`${indent}Role: ${pkg.skillRole || 'unknown'}`);
    if (pkg.nativeAlias) console.log(`${indent}Native alias: ${pkg.nativeAlias}`);
    if (pkg.operatorFor?.length) console.log(`${indent}Operator for: ${pkg.operatorFor.join(', ')}`);
  }
  for (const [field, label] of [['capabilities', 'Capabilities'], ['domains', 'Domains'], ['providers', 'Providers']]) {
    if (pkg.facets?.[field]?.length) console.log(`${indent}${label}: ${pkg.facets[field].join(', ')}`);
  }
  if (pkg.conflictingPaths?.length) console.log(`${indent}Source conflict: ${pkg.conflictingPaths.join(', ')}`);
}
