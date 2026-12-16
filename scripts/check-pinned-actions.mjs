#!/usr/bin/env node
// Fails when a GitHub workflow or local action uses an action by tag or
// branch instead of a full 40-character commit SHA (artemis #164: unpinned
// actions), or a docker:// image without an @sha256 digest. Local actions
// (`./path`) are allowed. Checks .github/workflows/*.yml, every
// action.yml under .github/actions/, and the example workflows users copy
// from examples/ci/.
//
// It also fails when the root package.json or a workspace package does not say
// `"private": true`: no workspace package is published (the one published
// package, `apollo-run`, is a bundle that scripts/pack-npm.mjs assembles outside
// the workspace), and the `@apollo-run` npm scope is not owned by this project ,
// so a publish (or a tool that installs
// `@apollo-run/*` from the registry) must never happen by accident. For the same
// reason every `@apollo-run/*` dependency must name a workspace package with a
// range npm satisfies from the workspace (its exact version, `*` or
// `workspace:*`), and package-lock.json must resolve every `@apollo-run/*` to a
// link to a local folder. A workspace pattern that matches no package, or one
// this script cannot expand (only `dir`, `dir/*` and `dir/**`), fails too.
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
// (`dir`, `dir/*` or `dir/**`), each with a package.json.
function hasManifest(dir) {
  return existsSync(path.join(dir, 'package.json'));
}
function subdirs(dir) {
  let entries = [];
  try { entries = readdirSync(dir, { withFileTypes: true }); } catch { return []; }
  return entries.filter((e) => e.isDirectory() && e.name !== 'node_modules' && !e.name.startsWith('.')).map((e) => path.join(dir, e.name)).sort();
}
function below(dir) {
  return subdirs(dir).flatMap((d) => [d, ...below(d)]);
}
function workspacePackages(rootPkg) {
  const patterns = Array.isArray(rootPkg.workspaces) ? rootPkg.workspaces : (rootPkg.workspaces?.packages ?? []);
  const dirs = [];
  for (const raw of patterns) {
    const pattern = String(raw).replace(/^\.\//, '').replace(/\/+$/, '');
    let found;
    if (/^[^*?[\]{}!]+\/\*$/.test(pattern)) found = subdirs(path.join(root, pattern.slice(0, -2))).filter(hasManifest);
    else if (/^[^*?[\]{}!]+\/\*\*$/.test(pattern)) found = below(path.join(root, pattern.slice(0, -3))).filter(hasManifest);
    else if (/^[^*?[\]{}!]+$/.test(pattern)) found = [path.join(root, pattern)].filter(hasManifest);
    else {
      errors.push(`package.json: workspaces pattern "${raw}" is not one this check can expand (use dir, dir/* or dir/**)`);
      continue;
    }
    if (!found.length) errors.push(`package.json: workspaces pattern "${raw}" matches no package`);
    for (const d of found) if (!dirs.includes(d)) dirs.push(d);
  }
  return dirs;
}

const DEPENDENCY_FIELDS = ['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies'];
let packages = 0;
const rootManifest = path.join(root, 'package.json');
if (existsSync(rootManifest)) {
  const rootPkg = JSON.parse(readFileSync(rootManifest, 'utf8'));
  const manifests = [root, ...workspacePackages(rootPkg)].map((dir) => ({
    rel: path.relative(root, path.join(dir, 'package.json')).split(path.sep).join('/'),
    pkg: dir === root ? rootPkg : JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')),
  }));
  const versions = new Map(manifests.filter((m) => m.rel !== 'package.json' && typeof m.pkg.name === 'string').map((m) => [m.pkg.name, m.pkg.version]));
  for (const { rel, pkg } of manifests) {
    packages++;
    if (pkg.private !== true) errors.push(`${rel}: set "private": true (${pkg.name ?? 'this package'} must never be published; the @apollo-run npm scope is not ours)`);
    // An @apollo-run/* dependency npm cannot satisfy from the workspace would be fetched from the registry.
    for (const field of DEPENDENCY_FIELDS) {
      for (const [dep, range] of Object.entries(pkg[field] ?? {})) {
        if (!dep.startsWith('@apollo-run/')) continue;
        if (!versions.has(dep)) errors.push(`${rel}: ${field} names ${dep}, which is no workspace package (npm would fetch it from the registry, where the @apollo-run scope is not ours)`);
        else if (![versions.get(dep), '*', 'workspace:*'].includes(range)) errors.push(`${rel}: ${field} asks for ${dep}@${range}; use the workspace version ${versions.get(dep)} (or "*") so npm links it instead of fetching it from the registry`);
      }
    }
  }
  // The lockfile: every @apollo-run/* is a link to a workspace folder, never a registry tarball.
  const lockFile = path.join(root, 'package-lock.json');
  if (existsSync(lockFile)) {
    const lock = JSON.parse(readFileSync(lockFile, 'utf8'));
    if (typeof lock.packages !== 'object' || lock.packages === null) errors.push('package-lock.json: no "packages" section (lockfileVersion 2 or later expected); run npm install');
    for (const [key, entry] of Object.entries(lock.packages ?? {})) {
      const name = /(?:^|\/)node_modules\/(@apollo-run\/[^/]+)$/.exec(key)?.[1];
      if (!name) continue;
      const local = entry?.link === true && typeof entry.resolved === 'string' && !/^[a-z][a-z0-9+.-]*:\/\//i.test(entry.resolved);
      if (!local) errors.push(`package-lock.json: ${key} is not a link to a workspace folder (resolved: ${entry?.resolved ?? 'none'}); ${name} must never come from the registry`);
    }
  }
}

if (errors.length) { console.error(errors.join('\n')); process.exit(1); }
console.log(`actions pinned (${files.length} workflow/action files checked), ${packages} packages private, @apollo-run/* linked from the workspace`);
