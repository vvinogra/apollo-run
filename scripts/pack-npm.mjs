#!/usr/bin/env node
// Assemble the publishable npm package `apollo-run` in .npm-package/ (or --out).
//
// The workspace packages (`@apollo-run/*`) stay private: the `@apollo-run` scope on npm
// is not owned by this project , so nothing here may ever install them from
// the registry. Instead the CLI and every workspace package it uses are bundled
// into dist/: bin.js and the chunks it loads. Third-party dependencies stay
// external and are pinned in the package's own dependencies to the exact versions
// the lockfile tested.
//
// The bundle is split at every dynamic import(), so a command loads only its own
// chunks and the dependencies they import. What dist/bin.js loads before it runs
// must be Node's own modules: `--version`, `--help` and a usage error load no
// third-party package (packing fails otherwise, see scripts/bundle-graph.mjs).
// Every chunk sits in dist/ itself, next to bin.js, never in a folder below it:
// the code finds its runtime assets relative to its own file, and those sit next
// to dist/:
//
//   dist/bin.js        the CLI's entry (bin `apollo-run`), from packages/cli
//   dist/<name>-<hash>.js  the rest of the code, named after what a chunk holds: the module a
//                      dynamic import() loads (run-command, mcp), its one module (help, args)
//                      or the workspace package most of its code comes from (runner, devices)
//   dist/app/          the report viewer's browser modules (packages/report-web)
//   static/            the report viewer's page and CSS
//   prompts/           the agent prompts (packages/agent)
//   proto/apollo/      driver.proto (gRPC to the on-device drivers)
//   skills/            the agent skills `apollo-run mcp install --skills` copies
//   addons/            mitmdump addons (packages/network: the host capture addon, apollo_host.py)
//   schemas/           the JSON Schemas of what a program reads (packages/runner/schemas): summary.json
//                      (summary.v<N>.schema.json) and what `--json` prints: the result of a run, the plan
//                      of a dry run and the error document (run-result, run-plan, cli-error). Nothing in
//                      the bundle reads them: they are there for whoever reads the output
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
import { describeEager, eagerExternals } from './bundle-graph.mjs';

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

const dist = path.join(out, 'dist');
rmSync(out, { recursive: true, force: true });
mkdirSync(dist, { recursive: true });

// 1. Bundle. `@apollo-run/*` resolve through the workspace links; every other bare import stays external.
// Splitting makes a chunk of each module a dynamic import() loads and of the code two of them share.
const isWorkspace = (spec) => spec === '@apollo-run' || spec.startsWith('@apollo-run/');
const externals = new Set();
const result = await build({
  absWorkingDir: root,
  entryPoints: [entry],
  outdir: dist,
  bundle: true,
  splitting: true,
  write: false,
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

// esbuild calls a chunk `chunk-<hash>.js`, or `<name>-<hash>.js` after the file an import() loads
// (`dist-<hash>.js` for a package's dist/index.js). Name each after what it holds instead, so a stack
// trace reads `dist/devices-<hash>.js`. The hash is esbuild's, of the chunk's content: the same code, the same name.
const entryModule = path.relative(root, entry).split(path.sep).join('/');
const names = new Map();
for (const [key, output] of Object.entries(result.metafile.outputs)) {
  const given = path.basename(key);
  if (output.entryPoint === entryModule) {
    names.set(given, 'bin.js');
    continue;
  }
  const hash = /-([0-9A-Z]{8})\.js$/.exec(given)?.[1];
  if (!hash) fail(`esbuild named a chunk ${given}: expected <name>-<hash>.js`);
  names.set(given, `${chunkLabel(output)}-${hash}.js`);
}
if (new Set(names.values()).size !== names.size || [...names.values()].filter((n) => n === 'bin.js').length !== 1) fail('the chunk names are not unique');

/** `packages/spec/dist/index.js` is spec, `packages/cli/dist/run-command.js` run-command, `packages/devices/dist/grpc/client.js` devices-client. */
function moduleLabel(file) {
  const m = /^packages\/([^/]+)\/dist\/(.+)\.js$/.exec(file);
  if (!m) return 'chunk';
  const stem = m[2].split('/').filter((part) => part !== 'index').pop();
  return [m[1] === 'cli' && stem ? '' : m[1], stem].filter(Boolean).join('-').replace(/[^0-9A-Za-z_-]/g, '-');
}

/** What a chunk is named after: the module an import() loads, its one module, or the workspace package most of its code is from. */
function chunkLabel(output) {
  if (output.entryPoint) return moduleLabel(output.entryPoint);
  const sources = Object.entries(output.inputs).filter(([, input]) => input.bytesInOutput > 0);
  if (sources.length === 1) return moduleLabel(sources[0][0]);
  const bytes = new Map();
  for (const [file, input] of sources) {
    const pkg = /^packages\/([^/]+)\//.exec(file)?.[1] ?? 'chunk';
    bytes.set(pkg, (bytes.get(pkg) ?? 0) + input.bytesInOutput);
  }
  return [...bytes].sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))[0]?.[0] ?? 'chunk';
}

// The chunks under those names, with the imports between them renamed too. All are files of one
// folder, dist/ (see the top of this file).
if (new Set(Object.keys(result.metafile.outputs).map((key) => path.dirname(key))).size !== 1) fail('esbuild put a chunk outside dist/');
const renamed = [...names.keys()].filter((name) => names.get(name) !== name);
const specifier = new RegExp(`(["'])\\./(${renamed.map((name) => name.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|')})\\1`, 'g');
const chunks = new Map();
for (const file of result.outputFiles) {
  const name = names.get(path.basename(file.path));
  if (!name || chunks.has(name)) fail(`unexpected bundle output: ${file.path}`);
  const text = renamed.length ? file.text.replace(specifier, (_, quote, old) => `${quote}./${names.get(old)}${quote}`) : file.text;
  // A whole file name only: a new name may end with the old one (`error-codes-<hash>.js` became
  // `runner-error-codes-<hash>.js`).
  const stale = renamed.find((old) => new RegExp(`(?<![0-9A-Za-z_-])${old.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`).test(text));
  if (stale) fail(`${name} still names the chunk ${stale}`);
  chunks.set(name, text);
}
if (chunks.size !== names.size) fail('esbuild wrote fewer files than its metafile lists');

// esbuild keeps the entry's `#!/usr/bin/env node`.
if (!chunks.get('bin.js')?.startsWith('#!')) fail('the bundle lost its #! line');

// A workspace package that leaked through as an import would make npm fetch `@apollo-run/*` from the registry.
const leaked = [...chunks.values()].flatMap((text) => [...text.matchAll(/(?:from\s*|import\s*\(\s*)["'](@apollo-run\/[^"']+)["']/g)].map((m) => m[1]));
if (leaked.length) fail(`the bundle still imports workspace packages: ${[...new Set(leaked)].join(', ')}`);

// The start-up rule: what dist/bin.js loads before it runs (its static imports, and theirs) is Node's
// own modules only. The metafile, with the chunks under the names they ship with:
const shipped = (key) => `dist/${names.get(path.basename(key))}`;
const metafile = {
  inputs: result.metafile.inputs,
  outputs: Object.fromEntries(Object.entries(result.metafile.outputs).map(([key, output]) => [
    shipped(key),
    { ...output, imports: output.imports.map((imp) => (imp.external ? imp : { ...imp, path: shipped(imp.path) })) },
  ])),
};
const eager = eagerExternals(metafile, 'dist/bin.js');
if (eager.length) {
  fail(`dist/bin.js would load third-party packages before it runs, on every start (--version, --help, a mistyped flag):
${eager.map(describeEager).join('\n')}
Load each with import() in the command that needs it, as packages/cli/src/main.ts does.`);
}
for (const [name, text] of chunks) writeFileSync(path.join(dist, name), text, { mode: name === 'bin.js' ? 0o755 : 0o644 });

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

The files in dist/ bundle code from the files below (in the apollo-run repository,
https://github.com/vvinogra/apollo-run). Their original headers follow.
${ported.map((p) => `\n--- ${p.file}\n${p.header.join('\n')}`).join('\n')}
`);

// 5. README and package.json.
cpSync(path.join(root, 'packages/cli/NPM_README.md'), path.join(out, 'README.md'));
// The official MCP registry (server.json, published by release.yml) accepts the package only when
// its package.json names the server: `mcpName` must equal server.json's `name`.
const server = JSON.parse(readFileSync(path.join(root, 'server.json'), 'utf8'));
if (!/^io\.github\.vvinogra\/[A-Za-z0-9._-]+$/.test(server.name ?? '')) fail(`server.json name is not io.github.vvinogra/<name>: ${server.name}`);
if (server.packages?.[0]?.identifier !== 'apollo-run') fail('server.json packages[0].identifier must be apollo-run');
const pkg = {
  name: 'apollo-run',
  version,
  mcpName: server.name,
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
for (const name of chunks.keys()) if (!inTarball.has(`dist/${name}`)) fail(`npm pack would leave out dist/${name}, a part of the bundle`);
console.log(`apollo-run@${version} in ${path.relative(process.cwd(), out) || '.'}: ${entryCount} files (dist/bin.js and ${chunks.size - 1} chunks), ${(unpackedSize / 1024 / 1024).toFixed(1)} MB unpacked, ${Object.keys(dependencies).length} dependencies${args['android-dir'] ? ', Android driver' : ', no Android driver (--android-dir)'}${args['ios-dir'] ? ', iOS simulator runner' : ', no iOS runner (--ios-dir)'}`);
if (!readdirSync(path.join(out, 'skills')).length) fail('no skills copied');
for (const [file, what] of [
  ['summary.v2.schema.json', 'the summary.json schema'],
  ['run-result.v1.schema.json', 'the schema of what `run --json` prints'],
  ['run-plan.v1.schema.json', 'the schema of what `run --dry-run --json` prints'],
  ['cli-error.v1.schema.json', 'the schema of the error document'],
]) {
  if (!inTarball.has(`schemas/${file}`)) fail(`${what} (schemas/${file}) is not in the package`);
}
