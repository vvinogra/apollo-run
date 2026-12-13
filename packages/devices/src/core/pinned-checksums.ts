/**
 * SHA-256 of the helper artifacts this release ships, compiled into the
 * package so a hash next to the artifact (which an attacker who can replace
 * the artifact can also replace) is not the only check. Generated at release
 * by `node scripts/pin-helper-checksums.mjs` (same hashes as the build
 * scripts' `appolo-checksums.json`); empty in development builds. Do not edit by hand.
 */
import type { HelperArtifactKey } from './integrity.js';

export const PINNED_CHECKSUMS: Readonly<Partial<Record<HelperArtifactKey, string>>> = {};
