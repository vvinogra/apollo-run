#!/usr/bin/env node
// Keeps the Claude Code, Cursor and Codex plugin in plugins/apollo-run/ in step with the repository:
// - copies skills/<name>/ into plugins/apollo-run/skills/<name>/ (the plugin folder must hold
//   every file it ships; the marketplaces don't accept symbolic links),
// - copies LICENSE,
// - sets `version` in the plugin manifests and the marketplace files, and pins the npm package
//   the MCP entries run (`npx -y apollo-run@<version>`) to the root package.json version, because
//   Claude's plugin directory blocks an unpinned launcher.
//
// Usage: node scripts/sync-plugin.mjs           write the changes
//        node scripts/sync-plugin.mjs --check   fail (exit 1) if anything is out of step (CI)
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const pluginDir = path.join(root, 'plugins', 'apollo-run');
const check = process.argv.includes('--check');
const version = JSON.parse(readFileSync(path.join(root, 'package.json'), 'utf8')).version;
const problems = [];

/** Every file under dir, as paths relative to dir, sorted. */
function listFiles(dir) {
  if (!existsSync(dir)) return [];
  const out = [];
  const walk = (rel) => {
    for (const name of readdirSync(path.join(dir, rel)).sort()) {
      const r = path.join(rel, name);
      if (statSync(path.join(dir, r)).isDirectory()) walk(r);
      else out.push(r);
    }
  };
  walk('');
  return out;
}

/** Write (or, with --check, compare) one file. */
function put(file, content) {
  const current = existsSync(file) ? readFileSync(file, 'utf8') : undefined;
  if (current === content) return;
  const rel = path.relative(root, file);
  if (check) {
    problems.push(`${rel} is out of date`);
    return;
  }
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
  console.log(`updated ${rel}`);
}

function editJson(file, edit) {
  const json = JSON.parse(readFileSync(file, 'utf8'));
  edit(json);
  put(file, `${JSON.stringify(json, null, 2)}\n`);
}

// Skills: an exact copy of skills/.
const srcSkills = path.join(root, 'skills');
const dstSkills = path.join(pluginDir, 'skills');
const want = listFiles(srcSkills);
for (const rel of want) put(path.join(dstSkills, rel), readFileSync(path.join(srcSkills, rel), 'utf8'));
for (const rel of listFiles(dstSkills)) {
  if (want.includes(rel)) continue;
  if (check) problems.push(`${path.relative(root, path.join(dstSkills, rel))} is not in skills/`);
  else {
    rmSync(path.join(dstSkills, rel));
    console.log(`removed ${path.relative(root, path.join(dstSkills, rel))}`);
  }
}

put(path.join(pluginDir, 'LICENSE'), readFileSync(path.join(root, 'LICENSE'), 'utf8'));

// Versions and the pinned package.
const pin = (args) => args.map((a) => (/^apollo-run(@.*)?$/.test(a) ? `apollo-run@${version}` : a));
for (const manifest of ['.claude-plugin/plugin.json', '.cursor-plugin/plugin.json', '.codex-plugin/plugin.json']) {
  editJson(path.join(pluginDir, manifest), (j) => { j.version = version; });
}
for (const mcp of ['.mcp.json', 'mcp.json']) {
  editJson(path.join(pluginDir, mcp), (j) => {
    for (const server of Object.values(j.mcpServers)) server.args = pin(server.args);
  });
}
editJson(path.join(root, '.claude-plugin', 'marketplace.json'), (j) => {
  j.metadata.version = version;
  for (const p of j.plugins) p.version = version;
});
editJson(path.join(root, '.cursor-plugin', 'marketplace.json'), (j) => { j.metadata.version = version; });

if (problems.length > 0) {
  console.error(`The plugin in plugins/apollo-run is out of step with the repository:\n  ${problems.join('\n  ')}\nRun: npm run plugin:sync`);
  process.exit(1);
}
if (check) console.log(`plugin is in step (apollo-run@${version}, ${want.length} skill files)`);
