#!/usr/bin/env node
// Fails when a GitHub workflow or local action uses an action by tag or
// branch instead of a full 40-character commit SHA (artemis #164: unpinned
// actions), or a docker:// image without an @sha256 digest. Local actions
// (`./path`) are allowed. Checks .github/workflows/*.yml, every
// action.yml under .github/actions/, and the example workflows users copy
// from examples/ci/.
//
// It also fails when the root package.json or a workspace package does not say
// `"private": true`: nothing here is published, and the `@appolo` npm scope
// belongs to an unrelated project, so a publish (or a tool that installs
// `@appolo/*` from the registry) must never happen by accident.
//
// Usage: node scripts/check-pinned-actions.mjs [repo-root]   (default: cwd)
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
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
// Workspace packages: the directories the root package.json's `workspaces` name
// (`dir/*` or a plain path), each with a package.json.
function workspacePackages(rootPkg) {
  const patterns = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : (rootPkg.workspaces?.packages ?? []);
  const dirs = [];
  for (const pattern of patterns) {
    if (pattern.endsWith('/*')) {
      const parent = path.join(root, pattern.slice(0, -2));
      let entries = [];
      try { entries = readdirSync(parent); } catch { continue; }
      for (const e of entries.sort()) dirs.push(path.join(parent, e));
    } else {
      dirs.push(path.join(root, pattern));
    }
  }
  return dirs.filter((d) => existsSync(path.join(d, 'package.json')));
}

let packages = 0;
const rootManifest = path.join(root, 'package.json');
if (existsSync(rootManifest)) {
  const rootPkg = JSON.parse(readFileSync(rootManifest, 'utf8'));
  for (const dir of [root, ...workspacePackages(rootPkg)]) {
    const rel = path.relative(root, path.join(dir, 'package.json')).split(path.sep).join('/');
    const pkg = dir === root ? rootPkg : JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8'));
    packages++;
    if (pkg.private !== true) errors.push(`${rel}: set "private": true (${pkg.name ?? 'this package'} must never be published; the @appolo npm scope is not ours)`);
  }
}

if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(`actions pinned (${files.length} workflow/action files checked), ${packages} packages private`);
