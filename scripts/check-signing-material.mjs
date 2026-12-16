#!/usr/bin/env node
// Fails when signing material is in the repository: provisioning profiles,
// certificates, keychains and keys (.mobileprovision, .provisionprofile, .p12,
// .cer, .p8, private-key PEMs in any text file), or a development team id in an
// Xcode project or .xcconfig. Signing stays with the user (docs/ios-real-devices.md);
// the device build gets the team from APOLLO_IOS_TEAM_ID at build time.
//
// Checks the files git tracks or would add (tracked plus untracked, not ignored),
// so build output and local files that .gitignore covers are not reported. Outside
// a git work tree (or with APOLLO_SIGNING_CHECK_WALK=1) it walks the directory,
// skipping only .git and node_modules. Inside a work tree where git fails, it fails.
//
// Usage: node scripts/check-signing-material.mjs [repo-root]   (default: cwd)
import { spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? process.cwd());
const SIGNING_FILE = /\.(mobileprovision|provisionprofile|p12|pfx|cer|der|crt|p8|keychain|keychain-db)$/i;
const PRIVATE_KEY = /-----BEGIN ([A-Z0-9]+ )*PRIVATE KEY( BLOCK)?-----/;
// DEVELOPMENT_TEAM, DEVELOPMENT_TEAM[sdk=iphoneos*], quoted or not, in pbxproj (`= X;`) or xcconfig (`= X`).
const TEAM = /\bDEVELOPMENT_TEAM(\[[^\]\n]*\])?"?[ \t]*=[ \t]*"?([^";\s]*)/g;
// What Xcode writes to TargetAttributes when a team is picked under Signing & Capabilities.
const TEAM_ATTRIBUTE = /\bDevelopmentTeam[ \t]*=[ \t]*"?([^";\s]*)/g;
const isReference = (v) => v.startsWith('$(') || v.startsWith('${');
const MAX_TEXT = 1_000_000;

function insideGitWorkTree(dir) {
  for (let d = dir; ; d = path.dirname(d)) {
    if (existsSync(path.join(d, '.git'))) return true;
    if (path.dirname(d) === d) return false;
  }
}

function gitFiles() {
  if (process.env.APOLLO_SIGNING_CHECK_WALK === '1' || !insideGitWorkTree(root)) return undefined;
  const r = spawnSync('git', ['-C', root, 'ls-files', '-z', '--cached', '--others', '--exclude-standard'], { encoding: 'buffer', maxBuffer: 256 * 1024 * 1024 });
  if (r.status !== 0 || r.error) {
    // Walking instead would check ignored build output (a signed runner's profile) and fail
    // for the wrong reason, or hide that the check did not run: stop instead.
    console.error(`cannot list files with git in ${root}: ${r.error?.message ?? r.stderr.toString('utf8').trim()}`);
    process.exit(2);
  }
  return [...new Set(r.stdout.toString('utf8').split('\0').filter(Boolean))];
}

function walkFiles(dir, rel = '', out = []) {
  let entries;
  try { entries = readdirSync(dir); } catch { return out; }
  for (const name of entries) {
    const full = path.join(dir, name);
    const r = rel ? `${rel}/${name}` : name;
    let st;
    try { st = lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (name !== '.git' && name !== 'node_modules') walkFiles(full, r, out);
    } else if (st.isFile()) out.push(r);
  }
  return out;
}

function readText(full) {
  let st;
  try { st = lstatSync(full); } catch { return undefined; }
  if (!st.isFile() || st.size > MAX_TEXT) return undefined;
  const buf = readFileSync(full);
  return buf.includes(0) ? undefined : buf.toString('utf8');
}

const problems = [];
for (const rel of gitFiles() ?? walkFiles(root)) {
  const name = path.basename(rel);
  if (SIGNING_FILE.test(name)) { problems.push(`${rel}: signing file (certificate, key, keychain or provisioning profile)`); continue; }
  const text = readText(path.join(root, rel));
  if (text === undefined) continue;
  if (name === 'project.pbxproj' || name.endsWith('.xcconfig')) {
    for (const m of text.matchAll(TEAM)) {
      const value = m[2] ?? '';
      if (value && !isReference(value)) problems.push(`${rel}: DEVELOPMENT_TEAM${m[1] ?? ''} = ${value} (pass APOLLO_IOS_TEAM_ID at build time instead)`);
    }
    for (const m of text.matchAll(TEAM_ATTRIBUTE)) {
      const value = m[1] ?? '';
      if (value && !isReference(value)) problems.push(`${rel}: DevelopmentTeam = ${value} (a team picked in Xcode; pass APOLLO_IOS_TEAM_ID at build time instead)`);
    }
  }
  if (PRIVATE_KEY.test(text)) problems.push(`${rel}: private key`);
}

if (problems.length > 0) {
  console.error(`signing material must not be committed:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  process.exit(1);
}
console.log('no signing material');
