import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Where the default driver build paths (`drivers/android/...`, `drivers/ios/...`) are looked up,
 * for a module of this package at `moduleUrl`. In a checkout that is the repository root
 * (`packages/devices/dist/<dir>/` -> four levels up). In the npm package `apollo-run` (`dist/bin.js`
 * and its chunks, all in `dist/`) four levels up is outside the package, often the user's project or a global
 * prefix, so it is the package's own root instead: a build found there was shipped in the package,
 * never one that happens to sit next to it.
 */
export function driverRoot(moduleUrl: string): string {
  const here = dirname(fileURLToPath(moduleUrl));
  const checkout = resolve(here, '../../../..');
  if (existsSync(join(checkout, 'packages/devices/package.json'))) return checkout;
  return resolve(here, '..');
}
