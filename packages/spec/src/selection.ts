// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Based on packages/common/src/testSelection.ts (selectors: files, directories, globs, "did you mean").
// Changes: selectors may omit the .yaml extension, `{a,b}` and `[abc]` globs work, results keep
// selector order without duplicates, and every selector stays inside the tests directory (real paths:
// a symlink is accepted only when its target is inside the workspace, the same rule listing uses).
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { globToRegExp, hasGlobMagic } from './glob.js';
import { isWithin, isYamlFile, listTestFiles, nonTestPaths, realpathOr, toPosix, type Workspace } from './workspace.js';

/** Split comma-separated selectors and drop blanks: `['a.yaml,b.yaml', ' ']` -> `['a.yaml', 'b.yaml']`. */
export function normalizeSelectors(selectors?: readonly string[]): string[] {
  return (selectors ?? []).flatMap((s) => s.split(',')).map((s) => s.trim()).filter(Boolean);
}

/**
 * Resolve selectors to absolute test file paths. A selector is a file, a directory or a glob,
 * relative to the tests directory (or prefixed with the tests directory's path from the root).
 * No selectors selects every test.
 */
export async function selectTestFiles(workspace: Workspace, selectors?: readonly string[]): Promise<string[]> {
  const all = await listTestFiles(workspace);
  const wanted = normalizeSelectors(selectors);
  if (wanted.length === 0) {
    if (all.length === 0) throw new Error(`no YAML tests found under ${workspace.testsDir}`);
    return all;
  }
  const out = new Set<string>();
  for (const selector of wanted) {
    for (const file of await expandSelector(workspace, selector, all)) out.add(file);
  }
  return [...out];
}

async function expandSelector(workspace: Workspace, selector: string, all: string[]): Promise<string[]> {
  const testsDir = workspace.testsDir;
  const relativePattern = toTestsRelative(workspace, selector);
  if (hasGlobMagic(selector)) {
    const matcher = globToRegExp(relativePattern);
    const matched = all.filter((f) => matcher.test(toPosix(path.relative(testsDir, f))));
    if (matched.length === 0) throw new Error(`no tests matched "${selector}" in ${testsDir}`);
    return matched;
  }

  const resolved = path.resolve(testsDir, relativePattern);
  const info = await stat(resolved).catch(() => undefined);
  if (info?.isDirectory()) {
    const matched = all.filter((f) => isWithin(resolved, f));
    if (matched.length === 0) throw new Error(`no YAML tests under "${selector}" in ${testsDir}`);
    return matched;
  }
  if (info?.isFile()) {
    if (!isYamlFile(resolved)) throw new Error(`test selector must be a .yaml or .yml file: ${selector}`);
    return [await checkExplicitFile(workspace, resolved, selector)];
  }
  for (const ext of ['.yaml', '.yml']) {
    if ((await stat(resolved + ext).catch(() => undefined))?.isFile()) return [await checkExplicitFile(workspace, resolved + ext, selector)];
  }
  const similar = suggest(relativePattern, all.map((f) => toPosix(path.relative(testsDir, f))));
  throw new Error(
    `test not found: ${selector}` + (similar.length ? `\nDid you mean?\n${similar.map((s) => `  - ${s}`).join('\n')}` : ''),
  );
}

/**
 * An explicitly named test file gets the same checks as listing: its real path stays inside the
 * workspace, and it is not a flow, env or suite file.
 */
async function checkExplicitFile(workspace: Workspace, file: string, selector: string): Promise<string> {
  const real = await realpathOr(file);
  if (!isWithin(await realpathOr(workspace.root), real)) {
    throw new Error(`test selector must stay inside ${workspace.root}: ${selector} is a symlink to ${real}`);
  }
  for (const other of nonTestPaths(workspace)) {
    if (isWithin(other, file) || isWithin(await realpathOr(other), real)) {
      throw new Error(`${selector} is not a test: it is under ${other}`);
    }
  }
  return file;
}

/** Make a selector relative to the tests dir, refusing anything that escapes it. */
function toTestsRelative(workspace: Workspace, selector: string): string {
  const testsDir = workspace.testsDir;
  let rel: string;
  if (path.isAbsolute(selector)) {
    rel = toPosix(path.relative(testsDir, selector));
  } else {
    const fromRoot = toPosix(path.relative(workspace.root, testsDir));
    const posix = toPosix(selector).replace(/^\.\//, '');
    rel = fromRoot && posix.startsWith(`${fromRoot}/`) ? posix.slice(fromRoot.length + 1) : posix;
  }
  if (rel === '..' || rel.startsWith('../') || path.isAbsolute(rel) || rel.split('/').includes('..')) {
    throw new Error(`test selector must stay inside ${testsDir}: ${selector}`);
  }
  return rel;
}

function suggest(target: string, candidates: string[]): string[] {
  const max = Math.ceil(target.length * 0.4);
  return candidates
    .map((c) => ({ c, d: Math.min(levenshtein(target, c), levenshtein(target, c.replace(/\.ya?ml$/i, ''))) }))
    .filter((e) => e.d > 0 && e.d <= max)
    .sort((a, b) => a.d - b.d)
    .slice(0, 3)
    .map((e) => e.c);
}

function levenshtein(a: string, b: string): number {
  let prev = Array.from({ length: b.length + 1 }, (_, j) => j);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    for (let j = 1; j <= b.length; j++) {
      cur[j] = a[i - 1] === b[j - 1] ? prev[j - 1]! : 1 + Math.min(prev[j]!, cur[j - 1]!, prev[j - 1]!);
    }
    prev = cur;
  }
  return prev[b.length]!;
}
