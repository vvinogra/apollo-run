import { stat } from 'node:fs/promises';
import path from 'node:path';
import { FlowFile } from './schema.js';
import { isWithin, realpathOr } from './workspace.js';
import { YamlSource } from './yamlSource.js';

/** What a `flow:` value may be: a file name under the flows dir, without its extension. */
export const FLOW_NAME = /^[A-Za-z0-9_][A-Za-z0-9_.-]*(\/[A-Za-z0-9_][A-Za-z0-9_.-]*)*$/;

export interface LoadedFlow {
  /** The name used in `flow:`, normalised (no extension). */
  name: string;
  file: string;
  /**
   * The file's real path (symlinks resolved). Two names for one file (`Login` and `login` on a
   * case-insensitive file system, or a symlink) share it, so cycles are detected by this path.
   */
  realPath: string;
  source: YamlSource;
  flow: FlowFile;
  /** Declared params: name -> default (`undefined` = required). `undefined` when the flow declares none. */
  params?: Map<string, string | undefined>;
}

/**
 * Loads flow files from a directory (`.apollo/flows/<name>.yaml`) and caches them, so a flow used
 * by many tests is parsed once. Share one library across the tests of a run.
 */
export class FlowLibrary {
  readonly dir: string;
  readonly #cache = new Map<string, Promise<LoadedFlow>>();

  constructor(dir: string) {
    this.dir = path.resolve(dir);
  }

  /** Resolve `flow: <name>`. Throws a plain Error for a bad or unknown name, SpecError for a bad file. */
  load(name: string): Promise<LoadedFlow> {
    const normalised = name.trim().replace(/\.ya?ml$/i, '');
    let pending = this.#cache.get(normalised);
    if (!pending) {
      pending = this.#load(normalised);
      this.#cache.set(normalised, pending);
    }
    return pending;
  }

  async #load(name: string): Promise<LoadedFlow> {
    if (!FLOW_NAME.test(name)) {
      throw new Error(`invalid flow name "${name}": use letters, digits, _, -, . and / between folders`);
    }
    const candidates = ['.yaml', '.yml'].map((ext) => path.join(this.dir, `${name}${ext}`));
    let file: string | undefined;
    for (const candidate of candidates) {
      if (!isWithin(this.dir, candidate)) throw new Error(`flow "${name}" must stay inside ${this.dir}`);
      if ((await stat(candidate).catch(() => undefined))?.isFile()) {
        file = candidate;
        break;
      }
    }
    if (!file) throw new Error(`flow "${name}" not found (looked for ${candidates[0]})`);
    const realPath = await realpathOr(file);
    if (!isWithin(await realpathOr(this.dir), realPath)) {
      throw new Error(`flow "${name}" must stay inside ${this.dir} (it is a symlink to ${realPath})`);
    }
    const source = await YamlSource.read(file);
    const flow = source.validate(FlowFile);
    return { name, file, realPath, source, flow, params: declaredParams(flow, source) };
  }
}

function declaredParams(flow: FlowFile, source: YamlSource): Map<string, string | undefined> | undefined {
  if (!flow.params) return undefined;
  if (Array.isArray(flow.params)) return new Map(flow.params.map((p) => [p, undefined]));
  return new Map(
    Object.entries(flow.params).map(([k, v]) => [k, v === null ? undefined : source.scalarString(['params', k], v)]),
  );
}

/**
 * Bind a flow call's `with:` values to the flow's declared params. Returns the params for the
 * flow body, or a list of problems (unknown or missing params).
 */
export function bindFlowParams(
  flow: Pick<LoadedFlow, 'name' | 'params'>,
  given: Readonly<Record<string, string>>,
): { params: Record<string, string>; problems: string[] } {
  if (!flow.params) return { params: { ...given }, problems: [] };
  const problems: string[] = [];
  const params: Record<string, string> = {};
  const declared = [...flow.params.keys()].sort();
  for (const key of Object.keys(given)) {
    if (!flow.params.has(key)) problems.push(`flow "${flow.name}" has no param "${key}" (declared: ${declared.join(', ') || 'none'})`);
  }
  for (const [key, fallback] of flow.params) {
    const value = given[key] ?? fallback;
    if (value === undefined) problems.push(`flow "${flow.name}" needs param "${key}"; pass it in with:`);
    else params[key] = value;
  }
  return { params, problems };
}

export function cycleError(stack: readonly string[], next: string): string {
  return `flow cycle: ${[...stack.slice(stack.indexOf(next)), next].join(' -> ')}`;
}
