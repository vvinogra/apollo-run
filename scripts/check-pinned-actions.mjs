#!/usr/bin/env node
// Fails when a GitHub workflow or local action uses an action by tag or
// branch instead of a full 40-character commit SHA (artemis #164: unpinned
// actions), or a docker:// image without an @sha256 digest. Local actions
// (`./path`) are allowed. Checks .github/workflows/*.yml, every
// action.yml under .github/actions/, and the example workflows users copy
// from examples/ci/.
//
// Usage: node scripts/check-pinned-actions.mjs [repo-root]   (default: cwd)
import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? process.cwd());

function listYaml(dir, recursive) {
  let entries = [];
  try { entries = readdirSync(dir); } catch { return []; }
  const out = [];
  for (const e of entries) {
    const full = path.join(dir, e);
    let st;
    try { st = statSync(full); } catch { continue; }
    if (st.isDirectory()) { if (recursive) out.push(...listYaml(full, true)); }
    else if (/\.ya?ml$/.test(e)) out.push(full);
  }
  return out;
}

const files = [
  ...listYaml(path.join(root, '.github', 'workflows'), false),
  ...listYaml(path.join(root, '.github', 'actions'), true),
  ...listYaml(path.join(root, 'examples', 'ci'), true),
];
const errors = [];
for (const file of files) {
  const rel = path.relative(root, file).split(path.sep).join('/');
  readFileSync(file, 'utf8').split('\n').forEach((line, i) => {
    const m = /^\s*-?\s*uses:\s*['"]?([^\s'"#]+)/.exec(line);
    if (!m) return;
    const ref = m[1];
    if (ref.startsWith('./')) return;
    if (ref.startsWith('docker://')) {
      if (!/@sha256:[0-9a-f]{64}$/.test(ref)) errors.push(`${rel}:${i + 1}: pin ${ref} to an image digest (@sha256:...)`);
      return;
    }
    if (!/@[0-9a-f]{40}$/.test(ref)) errors.push(`${rel}:${i + 1}: pin ${ref} to a commit SHA`);
  });
}
if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(`actions pinned (${files.length} workflow/action files checked)`);
