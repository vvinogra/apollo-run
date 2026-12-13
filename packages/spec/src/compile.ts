import path from 'node:path';
import { SpecError, formatIssue, type FieldPath, type SpecIssue } from './errors.js';
import { FlowLibrary, bindFlowParams, cycleError } from './flows.js';
import type { LoadedEnv } from './env.js';
import { scalarToString, substitute, type Bindings } from './placeholders.js';
import { TestCase, type Assertion, type Expectation, type Platform, type Step } from './schema.js';
import { sanitizeId, toPosix, type Workspace } from './workspace.js';
import { YamlSource } from './yamlSource.js';

/** Where a compiled step came from. `flows` is the chain of flow names it was inlined through. */
export interface SourceRef {
  file: string;
  line?: number;
  flows: string[];
}

export type ResolvedStep =
  | { kind: 'action'; text: string; source: SourceRef }
  | { kind: 'assert'; assert: Assertion; source: SourceRef };

/**
 * A runnable test case: variables and params substituted, flows inlined. Secrets are still
 * `${secrets.x}` placeholders; resolve them with the env's SecretVault only when typing.
 */
export interface CompiledTest {
  /** Stable id: from the file path, plus `[row]` for data-driven cases. */
  id: string;
  name: string;
  file: string;
  /** Path relative to the tests directory, POSIX separators. */
  relativePath: string;
  description?: string;
  tags: string[];
  platforms?: Platform[];
  timeout_s?: number;
  max_cost_usd?: number;
  retries: number;
  /** The params row this case runs with, and its index in the file. */
  params?: Record<string, string>;
  paramsRow?: number;
  setup: ResolvedStep[];
  steps: ResolvedStep[];
  expected_state: ResolvedStep[];
  teardown: ResolvedStep[];
  /** Names of the secrets this case references. */
  secrets: string[];
}

export interface CompileOptions {
  /** Provides the tests dir (for ids) and flows dir. */
  workspace?: Workspace;
  /** Overrides workspace.flowsDir; or pass a shared FlowLibrary. */
  flows?: FlowLibrary | string;
  /** Base for `relativePath` and ids. Defaults to workspace.testsDir, then the file's directory. */
  testsDir?: string;
  /** Without an env, any `${variables.x}` or `${secrets.x}` reference is an error. */
  env?: LoadedEnv;
}

/** A guard against flows that call each other in a fan-out (a -> b twice -> c twice ...). */
export const MAX_EXPANDED_STEPS = 5000;

export async function compileTestFile(file: string, options: CompileOptions = {}): Promise<CompiledTest[]> {
  return compileTestSource(await YamlSource.read(path.resolve(file)), options);
}

export async function compileTestSource(source: YamlSource, options: CompileOptions = {}): Promise<CompiledTest[]> {
  const test = source.validate(TestCase);
  const flows = resolveFlowLibrary(options);
  const testsDir = options.testsDir ?? options.workspace?.testsDir ?? path.dirname(source.file);
  const relativePath = toPosix(path.relative(testsDir, source.file));
  const baseId = sanitizeId(relativePath);
  const env = options.env;

  const issues = new Map<string, SpecIssue>();
  const report = (issue: SpecIssue): void => {
    issues.set(formatIssue(issue), issue);
  };

  const rows = normaliseRows(test, source, report);
  const usesParamsInName = /\$\{params\./.test(test.name);
  const out: CompiledTest[] = [];
  const names = new Map<string, number>();

  for (const [index, row] of rows.entries()) {
    const bindings: Bindings = {
      variables: env?.variables,
      secrets: env ? new Set(env.vault.names) : undefined,
      params: row,
      paramsLabel: row ? `row ${index + 1} of params` : 'the test has no params',
    };
    const ctx = new Expander(source, flows, report);
    const text = (value: string, at: FieldPath): string => ctx.text(value, at, bindings);

    let name = text(test.name, ['name']);
    if (row && !usesParamsInName) name = `${name} [${Object.entries(row).map(([k, v]) => `${k}=${v}`).join(', ')}]`;
    const seen = names.get(name) ?? 0;
    names.set(name, seen + 1);
    if (seen > 0) name = `${name} #${seen + 1}`;

    const compiled: CompiledTest = {
      id: row ? `${baseId}[${index}]` : baseId,
      name,
      file: source.file,
      relativePath,
      description: test.description === undefined ? undefined : text(test.description, ['description']),
      tags: [...test.tags],
      platforms: test.platforms ? [...test.platforms] : undefined,
      timeout_s: test.timeout_s,
      max_cost_usd: test.max_cost_usd,
      retries: test.retries,
      params: row,
      paramsRow: row ? index : undefined,
      setup: await ctx.steps(test.setup, ['setup'], bindings),
      steps: await ctx.steps(test.steps, ['steps'], bindings),
      expected_state: await ctx.steps(test.expected_state as Expectation[], ['expected_state'], bindings),
      teardown: await ctx.steps(test.teardown, ['teardown'], bindings),
      secrets: [],
    };
    compiled.secrets = [...ctx.secrets].sort();
    out.push(compiled);
  }

  if (issues.size) throw new SpecError([...issues.values()]);
  return out;
}

function resolveFlowLibrary(options: CompileOptions): FlowLibrary | undefined {
  if (options.flows instanceof FlowLibrary) return options.flows;
  if (typeof options.flows === 'string') return new FlowLibrary(options.flows);
  return options.workspace ? new FlowLibrary(options.workspace.flowsDir) : undefined;
}

/** Turn params rows into string maps; every row must name the same params. */
function normaliseRows(
  test: TestCase,
  source: YamlSource,
  report: (i: SpecIssue) => void,
): (Record<string, string> | undefined)[] {
  if (!test.params) return [undefined];
  const rows = test.params.map((row) => Object.fromEntries(Object.entries(row).map(([k, v]) => [k, scalarToString(v)])));
  const keys = Object.keys(rows[0]!).sort();
  rows.forEach((row, i) => {
    const own = Object.keys(row).sort();
    const missing = keys.filter((k) => !own.includes(k));
    const extra = own.filter((k) => !keys.includes(k));
    if (missing.length || extra.length) {
      const parts = [missing.length ? `missing ${missing.join(', ')}` : '', extra.length ? `extra ${extra.join(', ')}` : ''];
      report(source.issue(['params', i], `every params row must have the same keys as row 1 (${parts.filter(Boolean).join('; ')})`));
    }
  });
  return rows;
}

/** Substitutes text and inlines flows for one test case. */
class Expander {
  readonly secrets = new Set<string>();
  #count = 0;

  constructor(
    readonly source: YamlSource,
    readonly flows: FlowLibrary | undefined,
    readonly report: (i: SpecIssue) => void,
  ) {}

  text(value: string, at: FieldPath, bindings: Bindings, source: YamlSource = this.source): string {
    const result = substitute(value, bindings);
    for (const problem of result.problems) this.report(source.issue(at, problem));
    for (const name of result.secrets) this.secrets.add(name);
    return result.text;
  }

  async steps(
    items: readonly (Step | Expectation)[],
    base: FieldPath,
    bindings: Bindings,
    source: YamlSource = this.source,
    stack: readonly string[] = [],
  ): Promise<ResolvedStep[]> {
    const out: ResolvedStep[] = [];
    for (const [i, item] of items.entries()) {
      const at = [...base, i];
      const ref = (): SourceRef => ({ file: source.file, line: source.locate(at)?.line, flows: [...stack] });
      if (++this.#count > MAX_EXPANDED_STEPS) {
        this.report(source.issue(at, `test expands to more than ${MAX_EXPANDED_STEPS} steps; check for flows calling each other repeatedly`));
        return out;
      }
      if (typeof item === 'string') {
        out.push({ kind: 'action', text: this.text(item, at, bindings, source), source: ref() });
      } else if ('assert' in item) {
        out.push({ kind: 'assert', assert: this.#assertion(item.assert, [...at, 'assert'], bindings, source), source: ref() });
      } else {
        out.push(...(await this.#flow(item, at, bindings, source, stack)));
      }
    }
    return out;
  }

  #assertion(assertion: Assertion, at: FieldPath, bindings: Bindings, source: YamlSource): Assertion {
    const walk = (value: unknown, p: FieldPath): unknown => {
      if (typeof value === 'string') return this.text(value, p, bindings, source);
      if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, [...p, k])]));
      }
      return value;
    };
    return walk(assertion, at) as Assertion;
  }

  async #flow(
    call: { flow: string; with?: Record<string, string | number | boolean> },
    at: FieldPath,
    bindings: Bindings,
    source: YamlSource,
    stack: readonly string[],
  ): Promise<ResolvedStep[]> {
    if (!this.flows) {
      this.report(source.issue([...at, 'flow'], 'flows need a workspace (.appolo/flows/) or a flows directory'));
      return [];
    }
    const name = this.text(call.flow, [...at, 'flow'], bindings, source).trim().replace(/\.ya?ml$/i, '');
    if (stack.includes(name)) {
      this.report(source.issue([...at, 'flow'], cycleError(stack, name)));
      return [];
    }
    const given: Record<string, string> = {};
    for (const [k, v] of Object.entries(call.with ?? {})) {
      given[k] = this.text(scalarToString(v), [...at, 'with', k], bindings, source);
    }
    let flow;
    try {
      flow = await this.flows.load(name);
    } catch (err) {
      if (err instanceof SpecError) err.issues.forEach(this.report);
      else this.report(source.issue([...at, 'flow'], (err as Error).message));
      return [];
    }
    const bound = bindFlowParams(flow, given);
    for (const problem of bound.problems) this.report(source.issue(at, problem));
    if (bound.problems.length) return [];
    const flowBindings: Bindings = {
      variables: bindings.variables,
      secrets: bindings.secrets,
      params: bound.params,
      paramsLabel: `flow "${flow.name}" params`,
    };
    return this.steps(flow.flow.steps, ['steps'], flowBindings, flow.source, [...stack, flow.name]);
  }
}
