#!/usr/bin/env node
// Assemble the publishable npm package `apollo-run` in .npm-package/ (or --out).
//
// The workspace packages (`@apollo-run/*`) stay private: the `@apollo-run` scope on npm
// is not owned by this project , so nothing here may ever install them from
// the registry. Instead the CLI and every workspace package it uses are bundled
// into one file, dist/bin.js. Third-party dependencies stay external and are
// pinned in the package's own dependencies to the exact versions the lockfile tested.
// Runtime assets that the code finds relative to its own file sit next to dist/:
//
//   dist/bin.js        the CLI (bin `apollo-run`), from packages/cli
//   dist/app/          the report viewer's browser modules (packages/report-web)
//   static/            the report viewer's page and CSS
//   prompts/           the agent prompts (packages/agent)
//   proto/apollo/      driver.proto (gRPC to the on-device drivers)
//   skills/            the agent skills `apollo-run mcp install --skills` copies
//   addons/            mitmdump addons (packages/network: the host capture addon, apollo_host.py)
//   schemas/           the JSON Schema of summary.json, summary.v<N>.schema.json (packages/runner/schemas;
//                      nothing in the bundle reads it: it is there for whoever reads the reports)
//   drivers/android/   the driver APKs and apollo-checksums.json, with --android-dir
//   drivers/ios/       the simulator runner app and apollo-checksums.json, with --ios-dir
//
// Run after `npm run build` (and, for a release, after the driver build and
// scripts/pin-helper-checksums.mjs, so the checksums are compiled in).
//
// Usage: node scripts/pack-npm.mjs [--version <semver>] [--android-dir <dir>] [--ios-dir <dir>] [--out <dir>]
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({
  options: { version: { type: 'string' }, 'android-dir': { type: 'string' }, 'ios-dir': { type: 'string' }, out: { type: 'string' } },
  strict: true,
});
const rootPkg = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8'));
const version = (args.version ?? rootPkg.version).replace(/^v/, '');
if (!/^\d+\.\d+\.\d+(-[0-9A-Za-z.-]+)?$/.test(version)) fail(`not a semver version: ${version}`);
const out = path.resolve(args.out ?? path.join(root, '.npm-package'));

function fail(message) {
  console.error(`pack-npm: ${message}`);
  process.exit(1);
}

const entry = path.join(root, 'packages/cli/dist/bin.js');
if (!existsSync(entry)) fail('packages/cli/dist/bin.js is missing: run `npm run build` first');

rmSync(out, { recursive: true, force: true });
mkdirSync(path.join(out, 'dist'), { recursive: true });

// 1. Bundle. `@apollo-run/*` resolve through the workspace links; every other bare import stays external.
const isWorkspace = (spec) => spec === '@apollo-run' || spec.startsWith('@apollo-run/');
const externals = new Set();
const result = await build({
  entryPoints: [entry],
  outfile: path.join(out, 'dist/bin.js'),
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  logLevel: 'warning',
  metafile: true,
  plugins: [{
    name: 'externalize-third-party',
    setup(b) {
      b.onResolve({ filter: /^[^./]/ }, (a) => {
        if (a.path.startsWith('node:') || isWorkspace(a.path)) return undefined;
        externals.add(packageName(a.path));
        return { path: a.path, external: true };
      });
    },
  }],
});
if (result.errors.length) fail('bundle failed');

function packageName(spec) {
  const parts = spec.split('/');
  return spec.startsWith('@') ? parts.slice(0, 2).join('/') : parts[0];
}

// esbuild keeps the entry's `#!/usr/bin/env node`.
const bin = path.join(out, 'dist/bin.js');
if (!readFileSync(bin, 'utf8').startsWith('#!')) fail('the bundle lost its #! line');

// A workspace package that leaked through as an import would make npm fetch `@apollo-run/*` from the registry.
const leaked = [...readFileSync(bin, 'utf8').matchAll(/(?:from\s*|import\s*\(\s*)["'](@apollo-run\/[^"']+)["']/g)].map((m) => m[1]);
if (leaked.length) fail(`the bundle still imports workspace packages: ${[...new Set(leaked)].join(', ')}`);

// 2. Dependencies: the externals the bundle imports, at the versions installed (and tested) here.
const builtins = new Set((await import('node:module')).builtinModules);
const dependencies = {};
for (const name of [...externals].filter((n) => !builtins.has(n)).sort()) {
  const manifest = path.join(root, 'node_modules', name, 'package.json');
  if (!existsSync(manifest)) fail(`dependency ${name} is not installed: run npm ci`);
  dependencies[name] = JSON.parse(readFileSync(manifest, 'utf8')).version;
}

// 3. Runtime assets, at the paths the code looks for them relative to dist/bin.js.
const copy = (from, to, filter) => {
  const src = path.join(root, from);
  if (!existsSync(src)) fail(`${from} is missing`);
  cpSync(src, path.join(out, to), { recursive: true, filter });
};
copy('packages/report-web/dist/app', 'dist/app', (f) => statSync(f).isDirectory() || (f.endsWith('.js') && !f.endsWith('.test.js')));
copy('packages/report-web/static', 'static');
copy('packages/agent/prompts', 'prompts');
copy('proto/apollo/driver.proto', 'proto/apollo/driver.proto');
copy('skills', 'skills');
copy('packages/network/addons', 'addons', (f) => statSync(f).isDirectory() || f.endsWith('.py'));
copy('packages/runner/schemas', 'schemas', (f) => statSync(f).isDirectory() || f.endsWith('.schema.json'));
for (const f of ['LICENSE', 'SECURITY.md']) copy(f, f);

if (args['android-dir']) {
  const dir = path.resolve(args['android-dir']);
  const files = ['app-debug.apk', 'app-debug-androidTest.apk', 'apollo-checksums.json'];
  for (const f of files) if (!existsSync(path.join(dir, f))) fail(`${path.join(dir, f)} is missing: run scripts/build-drivers-android.sh`);
  mkdirSync(path.join(out, 'drivers/android'), { recursive: true });
  for (const f of files) cpSync(path.join(dir, f), path.join(out, 'drivers/android', f));
}

if (args['ios-dir']) {
  const dir = path.resolve(args['ios-dir']);
  const runner = 'apollo-ios-test-Runner.app';
  for (const f of [runner, 'apollo-checksums.json']) if (!existsSync(path.join(dir, f))) fail(`${path.join(dir, f)} is missing: run scripts/build-drivers-ios.sh --universal`);
  mkdirSync(path.join(out, 'drivers/ios'), { recursive: true });
  // npm pack leaves symlinks out; so does the runner's integrity hash, so the shipped bundle still matches.
  cpSync(path.join(dir, runner), path.join(out, 'drivers/ios', runner), { recursive: true, verbatimSymlinks: true });
  cpSync(path.join(dir, 'apollo-checksums.json'), path.join(out, 'drivers/ios/apollo-checksums.json'));
}

// 4. NOTICE, plus the original headers of the ported files the bundle includes (the bundler drops comments).
const ported = [];
for (const input of Object.keys(result.metafile.inputs)) {
  const js = path.resolve(root, input);
  const ts = js.replace(`${path.sep}dist${path.sep}`, `${path.sep}src${path.sep}`).replace(/\.js$/, '.ts');
  if (!existsSync(ts)) continue;
  const lines = readFileSync(ts, 'utf8').split('\n');
  const header = [];
  for (const line of lines) {
    if (!line.startsWith('//')) break;
    header.push(line);
  }
  if (/(finalrun-agent|google\/artemis|Derived from|Ported from)/i.test(header.join('\n'))) ported.push({ file: path.relative(root, ts), header });
}
const notice = readFileSync(path.join(root, 'NOTICE'), 'utf8').trimEnd();
writeFileSync(path.join(out, 'NOTICE'), `${notice}

dist/bin.js bundles code from the files below (in the apollo-run repository,
https://github.com/vvinogra/apollo-run). Their original headers follow.
${ported.map((p) => `\n--- ${p.file}\n${p.header.join('\n')}`).join('\n')}
`);

// 5. README and package.json.
cpSync(path.join(root, 'packages/cli/NPM_README.md'), path.join(out, 'README.md'));
const pkg = {
  name: 'apollo-run',
  version,
  description: rootPkg.description,
  license: rootPkg.license,
  type: 'module',
  bin: { 'apollo-run': 'dist/bin.js' },
  engines: rootPkg.engines,
  repository: { type: 'git', url: 'git+https://github.com/vvinogra/apollo-run.git' },
  homepage: 'https://github.com/vvinogra/apollo-run#readme',
  bugs: { url: 'https://github.com/vvinogra/apollo-run/issues' },
  keywords: ['mobile', 'qa', 'testing', 'e2e', 'android', 'ios', 'llm', 'agent', 'mcp'],
  files: ['dist', 'static', 'prompts', 'proto', 'skills', 'addons', 'schemas', 'drivers', 'NOTICE', 'SECURITY.md'],
  dependencies,
  publishConfig: { access: 'public' },
};
writeFileSync(path.join(out, 'package.json'), `${JSON.stringify(pkg, null, 2)}\n`);

const listing = execFileSync('npm', ['pack', '--dry-run', '--json'], { cwd: out, encoding: 'utf8' });
// npm 10 prints a list with one entry; npm 12 an object keyed by the package name.
const listed = JSON.parse(listing);
const { entryCount, unpackedSize, files: packed } = Array.isArray(listed) ? listed[0] : Object.values(listed)[0];
// The driver checksums cover every regular file: one that npm would leave out of the tarball
// (npm skips some names) would make the installed helper fail its check on the user's machine.
const inTarball = new Set(packed.map((f) => f.path));
for (const file of walk(path.join(out, 'drivers'))) {
  const rel = path.relative(out, file).split(path.sep).join('/');
  if (!inTarball.has(rel)) fail(`npm pack would leave out ${rel}, so the shipped driver would not match its checksum`);
}

function walk(dir) {
  if (!existsSync(dir)) return [];
  return readdirSync(dir, { withFileTypes: true }).flatMap((e) => {
    const p = path.join(dir, e.name);
    if (e.isDirectory()) return walk(p);
    return e.isFile() ? [p] : [];
  });
}
console.log(`apollo-run@${version} in ${path.relative(process.cwd(), out) || '.'}: ${entryCount} files, ${(unpackedSize / 1024 / 1024).toFixed(1)} MB unpacked, ${Object.keys(dependencies).length} dependencies${args['android-dir'] ? ', Android driver' : ', no Android driver (--android-dir)'}${args['ios-dir'] ? ', iOS simulator runner' : ', no iOS runner (--ios-dir)'}`);
if (!readdirSync(path.join(out, 'skills')).length) fail('no skills copied');
if (!inTarball.has('schemas/summary.v2.schema.json')) fail('the summary.json schema (schemas/summary.v2.schema.json) is not in the package');
