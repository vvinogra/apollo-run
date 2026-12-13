#!/usr/bin/env node
// Release step: compute the SHA-256 of the helper artifacts and compile them
// into packages/devices/src/core/pinned-checksums.ts, so the host checks them
// against hashes shipped in the package rather than (only) the
// appolo-checksums.json next to the artifacts. Run after the driver builds and
// `npm run build`, then rebuild.
//
// Usage: node scripts/pin-helper-checksums.mjs [--android-driver <apk>] [--android-test <apk>] [--ios-runner <app>]
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { sha256Artifact } from '../packages/devices/dist/core/integrity.js';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const keys = { '--android-driver': 'android-driver', '--android-test': 'android-test', '--ios-runner': 'ios-runner' };
const pinned = {};
const argv = process.argv.slice(2);
for (let i = 0; i < argv.length; i += 2) {
  const key = keys[argv[i]];
  if (!key || !argv[i + 1]) {
    console.error(`usage: ${path.basename(process.argv[1])} [--android-driver <apk>] [--android-test <apk>] [--ios-runner <app>]`);
    process.exit(2);
  }
  pinned[key] = await sha256Artifact(path.resolve(argv[i + 1]));
}
const body = Object.entries(pinned).map(([k, v]) => `  '${k}': '${v}',`).join('\n');
const out = `/**
 * SHA-256 of the helper artifacts this release ships, compiled into the
 * package so a hash next to the artifact (which an attacker who can replace
 * the artifact can also replace) is not the only check. Generated at release
 * by \`node scripts/pin-helper-checksums.mjs\` (same hashes as the build
 * scripts' \`appolo-checksums.json\`); empty in development builds. Do not edit by hand.
 */
import type { HelperArtifactKey } from './integrity.js';

export const PINNED_CHECKSUMS: Readonly<Partial<Record<HelperArtifactKey, string>>> = {${body ? `\n${body}\n` : ''}};
`;
writeFileSync(path.join(root, 'packages/devices/src/core/pinned-checksums.ts'), out);
console.log(`pinned ${Object.keys(pinned).length} helper checksum(s)`);
