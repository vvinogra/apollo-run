// Licensed under Apache-2.0. Modified by apollo-run.
// Selectors: files, directories, globs, "did you mean".
// Changes: selectors may omit the .yaml extension, `{a,b}` and `[abc]` globs work, results keep
// selector order without duplicates, and every selector stays inside the tests directory (real paths:
// a symlink is accepted only when its target is inside the workspace, the same rule listing uses).
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { braceGroup, globToRegExp, hasGlobMagic } from './glob.js';
import { isWithin, isYamlFile, listTestFiles, nonTestPaths, realpathOr, toPosix, type Workspace } from './workspace.js';
import { YamlSource } from './yamlSource.js';

/** Split at commas, except those inside a `{a,b}` group or a `[...]` class of a glob. */
function splitSelectors(text: string): string[] {
  const out: string[] = [];
  let from = 0;
  for (let i = 0; i < text.length; i++) {
    const c = text[i];
    if (c === '{') {
      i = braceGroup(text, i)?.end ?? i;
    } else if (c === '[') {
      const close = text.indexOf(']', i + 2);
      if (close !== -1) i = close;
    } else if (c === ',') {
      out.push(text.slice(from, i));
      from = i + 1;
    }
  }
  out.push(text.slice(from));
  return out;
}

/** Split comma-separated selectors and drop blanks: `['a.yaml,b.yaml', ' ']` -> `['a.yaml', 'b.yaml']`. */
export function normalizeSelectors(selectors?: readonly string[]): string[] {
  return (selectors ?? []).flatMap(splitSelectors).map((s) => s.trim()).filter(Boolean);
}

export interface TestSelection {
  /** Absolute test file paths, in selector order. */
  files: string[];
  /** Whether the case of `file` with params row `row` (undefined: no params) was selected. */
  keeps(file: string, row: number | undefined): boolean;
}

/**
 * Resolve selectors to tests. A selector is a file, a directory or a glob, relative to the tests
 * directory (or prefixed with the tests directory's path from the root), or a test's id with a
 * params row (`auth/login[1]`, as `list` prints it). No selectors selects every test.
 */
export async function selectTests(workspace: Workspace, selectors?: readonly string[]): Promise<TestSelection> {
  const all = await listTestFiles(workspace);
  const wanted = normalizeSelectors(selectors);
  if (wanted.length === 0) {
    if (all.length === 0) throw new Error(`no YAML tests found under ${workspace.testsDir}`);
    return { files: all, keeps: () => true };
  }
  /** Per selected file: the rows named, or `all`. */
  const picked = new Map<string, Set<number> | 'all'>();
  for (const selector of wanted) {
    const row = await rowSelector(workspace, selector);
    if (row) {
      const rows = picked.get(row.file) ?? new Set<number>();
      if (rows !== 'all') picked.set(row.file, rows.add(row.row));
      continue;
    }
    for (const file of await expandSelector(workspace, selector, all)) picked.set(file, 'all');
  }
  return {
    files: [...picked.keys()],
    keeps: (file, row) => {
      const rows = picked.get(file);
      return rows === 'all' || (rows !== undefined && row !== undefined && rows.has(row));
    },
  };
}

/** The files `selectTests` selects. */
export async function selectTestFiles(workspace: Workspace, selectors?: readonly string[]): Promise<string[]> {
  return (await selectTests(workspace, selectors)).files;
}

const TEST_EXTENSIONS = ['', '.yaml', '.yml'];

async function existingFile(base: string): Promise<string | undefined> {
  for (const ext of TEST_EXTENSIONS) {
    if ((await stat(base + ext).catch(() => undefined))?.isFile()) return base + ext;
  }
  return undefined;
}

/**
 * `<test>[n]`: the file and params row it names, or undefined when `selector` is not of that form.
 * No glob ending in digits in brackets can match a `.yaml` path, so nothing else is read this way.
 */
async function rowSelector(workspace: Workspace, selector: string): Promise<{ file: string; row: number } | undefined> {
  const m = /^(.*)\[(\d+)\]$/.exec(selector);
  if (!m || hasGlobMagic(m[1]!)) return undefined;
  const testsDir = workspace.testsDir;
  // A file named with the brackets wins over a row of another.
  if (await existingFile(path.resolve(testsDir, toTestsRelative(workspace, selector)))) return undefined;
  const found = await existingFile(path.resolve(testsDir, toTestsRelative(workspace, m[1]!)));
  if (!found || !isYamlFile(found)) return undefined;
  const file = await checkExplicitFile(workspace, found, selector);
  const row = Number(m[2]);
  // A file that does not load is left for compiling to report.
  const data = (await YamlSource.read(file).then((s) => s.data, () => undefined)) as { params?: unknown } | null | undefined;
  const named = `no tests matched "${selector}": ${toPosix(path.relative(testsDir, file))}`;
  if (data && data.params === undefined) throw new Error(`${named} has no params, so it has no rows`);
  if (Array.isArray(data?.params) && row >= data.params.length) {
    throw new Error(`${named} has ${data.params.length === 1 ? 'row [0] only' : `rows [0] to [${data.params.length - 1}]`}`);
  }
  return { file, row };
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
