/**
 * Finds the app ids of the project `apollo-run init` runs in: the Android application id from the
 * app module's Gradle file and the iOS bundle id from the Xcode project. Covers native projects
 * (`app/build.gradle`, `<Name>.xcodeproj` at the root) and the Flutter and React Native layouts
 * (`android/app/build.gradle(.kts)`, `ios/Runner.xcodeproj`, `ios/<Name>.xcodeproj`). Read-only and
 * best effort: a file it cannot read or parse gives no candidate, never an error.
 */
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';

export interface AppIdCandidate {
  id: string;
  /** Where it was found, relative to the project root, plus the flavor or build configuration. */
  source: string;
}

export interface DetectedAppIds {
  android: AppIdCandidate[];
  ios: AppIdCandidate[];
}

/** Directories never searched: dependencies, build output, VCS. */
const SKIP_DIRS = new Set(['node_modules', 'Pods', 'build', '.git', '.gradle', '.dart_tool', '.idea', 'DerivedData', '.apollo', 'artifacts', 'vendor', '.symlinks']);
const MAX_DEPTH = 3;
const APP_ID = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_-]+)+$/;

async function walk(root: string, visit: (dir: string, names: string[], depth: number) => void): Promise<void> {
  const go = async (dir: string, depth: number): Promise<void> => {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    visit(dir, entries.map((e) => e.name), depth);
    if (depth >= MAX_DEPTH) return;
    for (const e of entries) {
      if (!e.isDirectory() || SKIP_DIRS.has(e.name) || e.name.startsWith('.') || e.name.endsWith('.xcodeproj') || e.name.endsWith('.xcworkspace')) continue;
      await go(path.join(dir, e.name), depth + 1);
    }
  };
  await go(root, 0);
}

const readText = (file: string): Promise<string | undefined> => readFile(file, 'utf8').catch(() => undefined);

/** Strip `//` and `/* *\/` comments, keeping string contents. */
function stripComments(src: string): string {
  return src.replace(/("(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*')|\/\*[\s\S]*?\*\/|\/\/[^\n]*/g, (m, str: string | undefined) => str ?? '');
}

/** The body of the first `name { ... }` block in `src`, or undefined. */
function block(src: string, name: string): string | undefined {
  const m = new RegExp(`(^|[^A-Za-z0-9_])${name}\\s*\\{`).exec(src);
  if (!m) return undefined;
  let depth = 1;
  const start = m.index + m[0].length;
  for (let i = start; i < src.length; i++) {
    if (src[i] === '{') depth++;
    else if (src[i] === '}' && --depth === 0) return src.slice(start, i);
  }
  return undefined;
}

/** Top-level `name { ... }` and `create("name") { ... }` / `register("name")` entries of a block. */
function entries(body: string): { name: string; body: string }[] {
  const out: { name: string; body: string }[] = [];
  const re = /(?:^|[\s;])(?:(?:create|register|maybeCreate|getByName)\(\s*["']([A-Za-z0-9_]+)["']\s*\)|([A-Za-z_][A-Za-z0-9_]*))\s*\{/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(body))) {
    let depth = 1;
    const start = m.index + m[0].length;
    let i = start;
    for (; i < body.length && depth > 0; i++) {
      if (body[i] === '{') depth++;
      else if (body[i] === '}') depth--;
    }
    out.push({ name: (m[1] ?? m[2])!, body: body.slice(start, i - 1) });
    re.lastIndex = i;
  }
  return out;
}

/** `key "v"`, `key = "v"`, `key 'v'` or `key.set("v")` in Groovy or Kotlin DSL. */
function setting(body: string, key: string): string | undefined {
  const m = new RegExp(`(?:^|[^A-Za-z0-9_.])${key}(?:\\s*=\\s*|\\s+|\\.set\\(\\s*)["']([^"'$]+)["']`).exec(body);
  return m?.[1];
}

/** Candidates from one Android app module's Gradle file. */
export function androidIdsFromGradle(src: string, source: string): AppIdCandidate[] {
  const text = stripComments(src);
  if (!/com\.android\.application|id\s*\(?\s*["']com\.android\.application|android\.application|applicationId/.test(text)) return [];
  const android = block(text, 'android') ?? text;
  const defaultConfig = block(android, 'defaultConfig') ?? '';
  const base = setting(defaultConfig, 'applicationId') ?? setting(android, 'namespace');
  const baseSuffix = setting(defaultConfig, 'applicationIdSuffix') ?? '';
  const out: AppIdCandidate[] = [];
  const flavors = block(android, 'productFlavors');
  const flavorIds = flavors
    ? entries(flavors).map((f) => ({
        name: f.name,
        id: setting(f.body, 'applicationId') ?? (base ? base + baseSuffix + (setting(f.body, 'applicationIdSuffix') ?? '') : undefined),
      }))
    : [];
  if (flavorIds.length) {
    for (const f of flavorIds) if (f.id) out.push({ id: f.id, source: `${source} (flavor ${f.name})` });
  } else if (base) {
    out.push({ id: base + baseSuffix, source });
  }
  // A debug build type with its own suffix installs as another app id: offer it too.
  const buildTypes = block(android, 'buildTypes');
  if (buildTypes) {
    for (const bt of entries(buildTypes)) {
      const suffix = setting(bt.body, 'applicationIdSuffix');
      if (!suffix) continue;
      for (const c of [...out]) out.push({ id: c.id + suffix, source: `${c.source.replace(/\)$/, '')}${c.source.endsWith(')') ? ', ' : ' ('}${bt.name} build)` });
    }
  }
  return out.filter((c) => APP_ID.test(c.id));
}

/** Bundle ids of an Xcode project's app targets (`PRODUCT_BUNDLE_IDENTIFIER`), test and extension targets left out. */
export function iosIdsFromPbxproj(src: string, source: string): AppIdCandidate[] {
  const ids = new Set<string>();
  for (const m of src.matchAll(/PRODUCT_BUNDLE_IDENTIFIER\s*=\s*"?([^";\s]+)"?\s*;/g)) {
    const id = m[1]!;
    if (id.includes('$') || !APP_ID.test(id)) continue;
    if (/(UI)?Tests?$|RunnerTests$/i.test(id)) continue;
    ids.add(id);
  }
  // An extension's id extends its app's (com.x.app.widget): keep the app's only.
  const all = [...ids];
  return all.filter((id) => !all.some((other) => other !== id && id.startsWith(`${other}.`))).map((id) => ({ id, source }));
}

function unique(list: AppIdCandidate[]): AppIdCandidate[] {
  const seen = new Set<string>();
  return list.filter((c) => (seen.has(c.id) ? false : (seen.add(c.id), true)));
}

/** Search `root` (and up to three levels below it) for the app's Android and iOS ids. */
export async function detectAppIds(root: string): Promise<DetectedAppIds> {
  const gradle: string[] = [];
  const pbx: string[] = [];
  await walk(root, (dir, names) => {
    for (const n of names) {
      if (n === 'build.gradle' || n === 'build.gradle.kts') gradle.push(path.join(dir, n));
      if (n.endsWith('.xcodeproj')) pbx.push(path.join(dir, n, 'project.pbxproj'));
    }
  });
  const rel = (f: string): string => path.relative(root, f).split(path.sep).join('/');
  const android: AppIdCandidate[] = [];
  for (const f of gradle.sort()) {
    const src = await readText(f);
    if (src) android.push(...androidIdsFromGradle(src, rel(f)));
  }
  const ios: AppIdCandidate[] = [];
  for (const f of pbx.sort()) {
    // Pods.xcodeproj and the like hold library bundle ids, not the app's.
    if (/(^|\/)Pods\.xcodeproj\//.test(rel(f))) continue;
    const src = await readText(f);
    if (src) ios.push(...iosIdsFromPbxproj(src, rel(path.dirname(f))));
  }
  return { android: unique(android), ios: unique(ios) };
}
