/**
 * Per-session copies of the `.xctestrun` file that `xcodebuild build-for-testing`
 * writes for the device runner. See openspec/changes/archive/2026-12-14-add-ios-real-devices/design.md.
 *
 * The copy lives in the driver's private temp dir, so:
 * - `__TESTROOT__` (which xcodebuild resolves to the directory of the
 *   `.xctestrun` file) becomes the absolute build-products directory, and other
 *   relative paths are resolved against it. `__TESTHOST__`-relative paths stay:
 *   xcodebuild resolves them from the test host.
 * - The session's port, token and device id go into each test target's
 *   `EnvironmentVariables` and `TestingEnvironmentVariables`, so they never
 *   appear on a command line.
 * FormatVersion 1 (one dict per test target at the top level) and 2
 * (`TestConfigurations[].TestTargets[]`) are both handled.
 */
import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import { parsePlist, PlistError, serializeXmlPlist, type PlistValue } from '../core/plist.js';

export class XctestrunError extends Error {
  override readonly name = 'XctestrunError';
}

type Dict = Record<string, PlistValue>;

const PATH_KEYS = ['TestHostPath', 'TestBundlePath', 'UITargetAppPath'];
const PATH_LIST_KEYS = ['DependentProductPaths'];

function isDict(v: PlistValue | undefined): v is Dict {
  return !!v && typeof v === 'object' && !Array.isArray(v) && !(v instanceof Date) && !Buffer.isBuffer(v);
}

/** xcodebuild placeholders other than __TESTROOT__ (`__TESTHOST__`, `__PLATFORMS__`, ...) are resolved by xcodebuild. */
const PLACEHOLDER = /^__[A-Z]+__(\/|$)/;

function fixPath(p: string, productsDir: string): string {
  const replaced = p.split('__TESTROOT__').join(productsDir);
  if (PLACEHOLDER.test(replaced) || isAbsolute(replaced)) return replaced;
  return resolve(productsDir, replaced);
}

/** Test target dicts of a parsed `.xctestrun`, by format version. */
export function testTargets(doc: Dict): Dict[] {
  const meta = doc['__xctestrun_metadata__'];
  const version = isDict(meta) && typeof meta['FormatVersion'] === 'number' ? meta['FormatVersion'] : 1;
  if (version === 1) {
    return Object.entries(doc).filter(([k, v]) => k !== '__xctestrun_metadata__' && isDict(v)).map(([, v]) => v as Dict);
  }
  if (version === 2) {
    const configs = doc['TestConfigurations'];
    if (!Array.isArray(configs)) throw new XctestrunError('FormatVersion 2 file has no TestConfigurations');
    return configs.filter(isDict).flatMap((c) => (Array.isArray(c['TestTargets']) ? c['TestTargets'].filter(isDict) : []));
  }
  throw new XctestrunError(`unsupported .xctestrun FormatVersion ${String(version)}`);
}

/** Rewrite a parsed `.xctestrun` in place for one session. Returns the number of test targets changed. */
export function rewriteXctestrun(doc: Dict, productsDir: string, env: Record<string, string>): number {
  productsDir = resolve(productsDir);
  const targets = testTargets(doc);
  if (targets.length === 0) throw new XctestrunError('the .xctestrun file has no test targets');
  for (const t of targets) {
    for (const k of PATH_KEYS) if (typeof t[k] === 'string') t[k] = fixPath(t[k], productsDir);
    for (const k of PATH_LIST_KEYS) {
      const list = t[k];
      if (Array.isArray(list)) t[k] = list.map((p) => (typeof p === 'string' ? fixPath(p, productsDir) : p));
    }
    for (const key of ['EnvironmentVariables', 'TestingEnvironmentVariables']) {
      const cur = isDict(t[key]) ? t[key] : {};
      t[key] = { ...cur, ...env };
    }
  }
  // Any other value that names the test root (DYLD paths in the environment, metadata).
  replaceTestRoot(doc, productsDir);
  return targets.length;
}

function replaceTestRoot(v: Dict | PlistValue[], productsDir: string): void {
  const fix = (x: PlistValue): PlistValue => {
    if (typeof x === 'string') return x.split('__TESTROOT__').join(productsDir);
    if (Array.isArray(x) || isDict(x)) replaceTestRoot(x, productsDir);
    return x;
  };
  if (Array.isArray(v)) for (let i = 0; i < v.length; i++) v[i] = fix(v[i]!);
  else for (const k of Object.keys(v)) v[k] = fix(v[k]!);
}

/**
 * Read `source`, rewrite it for this session and write it to `dest` (mode
 * 0600). `productsDir` is where the build products are; by default the
 * directory of `source`, which is what `__TESTROOT__` means to xcodebuild.
 */
export function writeSessionXctestrun(source: string, dest: string, env: Record<string, string>, productsDir = resolve(source, '..')): void {
  let doc: PlistValue;
  try {
    doc = parsePlist(readFileSync(source));
  } catch (e) {
    if (e instanceof PlistError || (e as NodeJS.ErrnoException).code !== undefined || e instanceof RangeError) {
      throw new XctestrunError(`cannot read ${source}: ${(e as Error).message}`);
    }
    throw e;
  }
  if (!isDict(doc)) throw new XctestrunError(`${source} is not a dictionary`);
  rewriteXctestrun(doc, resolve(productsDir), env);
  const text = serializeXmlPlist(doc);
  try {
    writeFileSync(dest, text, { mode: 0o600, flag: 'wx' });
  } catch (e) {
    // A partial file would hold the token: remove it unless it was someone else's file.
    if ((e as NodeJS.ErrnoException).code !== 'EEXIST') rmSync(dest, { force: true });
    throw e;
  }
}
