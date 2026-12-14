#!/usr/bin/env node
// Fails when signing material is in the repository: provisioning profiles,
// certificates and keys (.mobileprovision, .provisionprofile, .p12, .cer,
// .p8, .pem keys), or a development team id in an Xcode project. Signing
// stays with the user (docs/ios-real-devices.md); the device build gets the
// team from APPOLO_IOS_TEAM_ID at build time.
//
// Usage: node scripts/check-signing-material.mjs [repo-root]   (default: cwd)
import { lstatSync, readdirSync, readFileSync } from 'node:fs';
import path from 'node:path';

const root = path.resolve(process.argv[2] ?? process.cwd());
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', '.derived-data', '.derived-data-device', 'build', '.beads']);
const SIGNING_FILE = /\.(mobileprovision|provisionprofile|p12|pfx|cer|p8)$/i;
const PRIVATE_KEY = /-----BEGIN (RSA |EC |ENCRYPTED )?PRIVATE KEY-----/;
const TEAM = /\bDEVELOPMENT_TEAM\s*=\s*"?([^";\s]+)"?\s*;/g;

const problems = [];

function walk(dir) {
  let entries;
  try { entries = readdirSync(dir); } catch { return; }
  for (const name of entries) {
    const full = path.join(dir, name);
    const rel = path.relative(root, full);
    let st;
    try { st = lstatSync(full); } catch { continue; }
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) {
      if (!SKIP_DIRS.has(name)) walk(full);
      continue;
    }
    if (SIGNING_FILE.test(name)) { problems.push(`${rel}: signing file (certificate, key or provisioning profile)`); continue; }
    if (name === 'project.pbxproj') {
      const text = readFileSync(full, 'utf8');
      for (const m of text.matchAll(TEAM)) {
        if (m[1] && !m[1].startsWith('$(')) problems.push(`${rel}: DEVELOPMENT_TEAM = ${m[1]} (pass APPOLO_IOS_TEAM_ID at build time instead)`);
      }
      continue;
    }
    if (/\.(pem|key)$/i.test(name) && st.size < 1_000_000 && PRIVATE_KEY.test(readFileSync(full, 'utf8'))) {
      problems.push(`${rel}: private key`);
    }
  }
}

walk(root);
if (problems.length > 0) {
  console.error(`signing material must not be committed:\n${problems.map((p) => `  ${p}`).join('\n')}`);
  process.exit(1);
}
console.log('no signing material');
