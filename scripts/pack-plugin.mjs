#!/usr/bin/env node
// Build the plugin ZIP for OpenAI's plugin directory: plugins/apollo-run with the MCP server inside
// it, so nothing is downloaded when Codex starts it. The user's own Node runs the server.
//
//   .codex-plugin/plugin.json   as in plugins/apollo-run
//   .mcp.json                   runs ./server/dist/bin.js with node, instead of npx apollo-run
//   skills/ assets/ README.md LICENSE
//   server/                     the npm package (scripts/pack-npm.mjs) with its dependencies bundled
//                               into dist/, and their licenses in THIRD_PARTY_LICENSES
//
// Codex starts a server that sits in a plugin in the plugin's folder, not in the user's project, so
// the entry passes --choose-workspace: the agent names the project with the set_workspace tool.
//
// The Claude Code and Cursor manifests stay out. Fails when the ZIP breaks one of the directory's
// limits (https://developers.openai.com/plugins/deploy/submission-errors).
//
// Run after scripts/pack-npm.mjs, whose folder it reads. Needs the `zip` command.
//
// Usage: node scripts/pack-plugin.mjs [--package <dir>] [--out <file.zip>] [--without-drivers]
import { build } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { chmodSync, copyFileSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { values: args } = parseArgs({
  options: { package: { type: 'string' }, out: { type: 'string' }, 'without-drivers': { type: 'boolean' } },
  strict: true,
});
const npmPackage = path.resolve(args.package ?? path.join(root, '.npm-package'));
const plugin = path.join(root, 'plugins', 'apollo-run');

const LIMITS = { zipBytes: 100_000_000, entries: 5_000, unpackedBytes: 512 * 1024 * 1024, fileBytes: 100 * 1024 * 1024, segments: 20 };

function fail(message) {
  console.error(`pack-plugin: ${message}`);
  process.exit(1);
}

if (!existsSync(path.join(npmPackage, 'dist/bin.js'))) fail(`${npmPackage} holds no package: run scripts/pack-npm.mjs first`);
const pkg = JSON.parse(readFileSync(path.join(npmPackage, 'package.json'), 'utf8'));
if (!args['without-drivers']) {
  for (const driver of ['drivers/android/app-debug.apk', 'drivers/ios/apollo-checksums.json']) {
    if (!existsSync(path.join(npmPackage, driver))) fail(`${driver} is not in the package: pack it with --android-dir and --ios-dir (or pass --without-drivers for a test build)`);
  }
}
const out = path.resolve(args.out ?? path.join(root, `apollo-run-codex-plugin-${pkg.version}.zip`));

/** Regular files and folders under `dir`, as relative paths. The directory takes no symlinks; npm leaves them out too. */
function walk(dir, rel = '') {
  return readdirSync(path.join(dir, rel)).sort().flatMap((name) => {
    const at = rel ? `${rel}/${name}` : name;
    const stat = lstatSync(path.join(dir, at));
    if (stat.isDirectory()) return [`${at}/`, ...walk(dir, at)];
    return stat.isFile() ? [at] : [];
  });
}

/** Copies a file or folder, regular files only, with their modes (the iOS runner is executable). */
function copy(from, to) {
  if (!statSync(from).isDirectory()) {
    mkdirSync(path.dirname(to), { recursive: true });
    copyFileSync(from, to);
    chmodSync(to, statSync(from).mode & 0o777);
    return;
  }
  for (const rel of walk(from)) if (!rel.endsWith('/')) copy(path.join(from, rel), path.join(to, rel));
}

const stage = mkdtempSync(path.join(tmpdir(), 'apollo-plugin-'));
process.on('exit', () => rmSync(stage, { recursive: true, force: true }));
const server = path.join(stage, 'server');

// 1. The plugin's own files.
for (const f of ['skills', 'assets', 'README.md', 'LICENSE']) copy(path.join(plugin, f), path.join(stage, f));
const writeJson = (file, value) => {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, `${JSON.stringify(value, null, 2)}\n`);
};
const manifest = JSON.parse(readFileSync(path.join(plugin, '.codex-plugin/plugin.json'), 'utf8'));
writeJson(path.join(stage, '.codex-plugin/plugin.json'), { ...manifest, version: pkg.version });
// Codex resolves cwd and ./ against the plugin's folder; it does not expand ${PLUGIN_ROOT} in this file.
writeJson(path.join(stage, '.mcp.json'), {
  mcpServers: {
    apollo: { type: 'stdio', command: 'node', args: ['./server/dist/bin.js', 'mcp', 'serve', '--choose-workspace'], cwd: '.' },
  },
});

// 2. The server: the npm package, its dependencies bundled in. Its skills are the plugin's.
for (const f of ['prompts', 'static', 'proto', 'addons', 'schemas', 'drivers', 'dist/app', 'LICENSE', 'NOTICE']) {
  if (existsSync(path.join(npmPackage, f))) copy(path.join(npmPackage, f), path.join(server, f));
}
const { name, version, description, license, type, engines, repository, homepage } = pkg;
writeJson(path.join(server, 'package.json'), { name, version, private: true, description, license, type, engines, repository, homepage });

const result = await build({
  absWorkingDir: root,
  entryPoints: [path.join(npmPackage, 'dist/bin.js')],
  outdir: path.join(server, 'dist'),
  bundle: true,
  splitting: true,
  platform: 'node',
  format: 'esm',
  target: 'node22',
  logLevel: 'warning',
  metafile: true,
  // The package is assembled in this repository, or (--package) anywhere: its dependencies are this checkout's.
  nodePaths: [path.join(root, 'node_modules')],
  // CommonJS dependencies call require() for Node's own modules, which an ES module does not have.
  banner: { js: "import { createRequire as __apolloRequire } from 'node:module'; const require = __apolloRequire(import.meta.url);" },
});
const external = new Set(Object.values(result.metafile.outputs).flatMap((o) => o.imports.filter((i) => i.external).map((i) => i.path)));
const { isBuiltin } = await import('node:module');
const missing = [...external].filter((spec) => !isBuiltin(spec));
if (missing.length) fail(`the bundle still imports packages: ${missing.join(', ')}`);

// 3. The licenses of every package the bundle holds code from.
const packages = new Map();
for (const input of Object.keys(result.metafile.inputs)) {
  const at = input.lastIndexOf('node_modules/');
  if (at === -1) continue;
  const parts = input.slice(at + 'node_modules/'.length).split('/');
  const dir = path.resolve(root, input.slice(0, at), 'node_modules', ...parts.slice(0, parts[0].startsWith('@') ? 2 : 1));
  packages.set(dir, JSON.parse(readFileSync(path.join(dir, 'package.json'), 'utf8')));
}
if (packages.size === 0) fail('the bundle holds no dependency');
const licenses = [...packages].sort(([, a], [, b]) => a.name.localeCompare(b.name)).map(([dir, dep]) => {
  if (!dep.license) fail(`${dep.name}@${dep.version} names no license`);
  const files = readdirSync(dir).filter((f) => /^(licen[cs]e|notice|copying)/i.test(f) && statSync(path.join(dir, f)).isFile()).sort();
  const source = typeof dep.repository === 'string' ? dep.repository : dep.repository?.url;
  const texts = files.map((f) => readFileSync(path.join(dir, f), 'utf8').trim());
  if (!texts.length) texts.push(`(The package holds no license file. It is under ${dep.license}${source ? `; source: ${source}` : ''}.)`);
  return `${'='.repeat(80)}\n${dep.name}@${dep.version} (${dep.license})\n${'='.repeat(80)}\n\n${texts.join('\n\n')}\n`;
});
writeFileSync(
  path.join(server, 'THIRD_PARTY_LICENSES'),
  `The files in dist/ bundle code from these ${packages.size} npm packages, each under its own license.\n\n${licenses.join('\n')}`,
);

// 4. The directory's limits, then the ZIP.
const entries = walk(stage);
const files = entries.filter((e) => !e.endsWith('/'));
const sizes = files.map((f) => statSync(path.join(stage, f)).size);
const unpacked = sizes.reduce((a, b) => a + b, 0);
if (entries.length > LIMITS.entries) fail(`${entries.length} entries, over the limit of ${LIMITS.entries}`);
if (unpacked > LIMITS.unpackedBytes) fail(`${unpacked} bytes unpacked, over the limit of ${LIMITS.unpackedBytes}`);
for (const [i, size] of sizes.entries()) if (size > LIMITS.fileBytes) fail(`${files[i]} is ${size} bytes, over the limit of ${LIMITS.fileBytes}`);
for (const e of entries) if (e.split('/').filter(Boolean).length > LIMITS.segments) fail(`${e} is nested deeper than ${LIMITS.segments} folders`);
if (new Set(entries.map((e) => e.normalize('NFC').toLowerCase())).size !== entries.length) fail('two paths differ only in case');

mkdirSync(path.dirname(out), { recursive: true });
rmSync(out, { force: true });
execFileSync('zip', ['-q', '-X', '-9', '-r', out, '.'], { cwd: stage, stdio: ['ignore', 'inherit', 'inherit'] });
const zipped = statSync(out).size;
if (zipped > LIMITS.zipBytes) fail(`the ZIP is ${zipped} bytes, over the limit of ${LIMITS.zipBytes}`);
const mb = (bytes) => (bytes / 1024 / 1024).toFixed(1);
console.log(`${path.relative(process.cwd(), out)}: apollo-run@${version}, ${entries.length} entries, ${mb(zipped)} MB (${mb(unpacked)} MB unpacked), ${packages.size} bundled packages${args['without-drivers'] ? ', no drivers' : ''}`);
