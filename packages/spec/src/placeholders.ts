/**
 * `${variables.x}`, `${params.x}`, `${secrets.x}` and `${memory.x}` references in test text.
 * Variables and params are substituted at load time. Secrets are only validated: they stay as
 * placeholders until the moment text is typed on the device (see SecretVault). Memory references
 * stay as placeholders too, and the runner fills them in when a step starts with values that
 * `remember` steps read from the screen.
 */
export const REFERENCE_PATTERN = /\$\{(variables|secrets|params|memory)\.([A-Za-z0-9_-]+)\}/g;

/** One `${memory.x}` reference; `g` for scanning. */
export const MEMORY_PATTERN = /\$\{memory\.([A-Za-z0-9_-]+)\}/g;

/** The memory names `text` references, in order of first use. */
export function memoryNames(text: string): string[] {
  return [...new Set([...text.matchAll(MEMORY_PATTERN)].map((m) => m[1]!))];
}

export interface Bindings {
  /** Env variables. `undefined` means no environment is selected. */
  variables?: Readonly<Record<string, string>>;
  /** Params of the current row or flow call. `undefined` means params are not available here. */
  params?: Readonly<Record<string, string>>;
  /** Known secret names. `undefined` means no environment is selected. */
  secrets?: ReadonlySet<string>;
  /** Wording for errors about params, e.g. `the test has no params` or `flow "login" has no param`. */
  paramsLabel?: string;
  /**
   * Whether `${memory.x}` may appear here (kept as a placeholder): in step text, assertions,
   * `remember` selectors, flow `with:` values and params rows. Elsewhere (test name, flow names,
   * flow param defaults) nothing would fill it in, so it is an error. Default: not allowed.
   */
  memory?: boolean;
}

export interface SubstitutionResult {
  text: string;
  problems: string[];
  /** Secret names referenced by the text. */
  secrets: string[];
  /** Memory names referenced by the text (kept as placeholders). */
  memory: string[];
}

/**
 * Substitute `${params.x}` and `${variables.x}` and validate `${secrets.x}` in one pass. Inserted
 * values are never scanned for further substitution, so a value is substituted exactly once.
 * Values are expected to be final already: params rows and flow `with:` values are substituted
 * where they are written, and env variables may not hold references. An inserted value that
 * still holds a `${params.x}` or `${variables.x}` reference is an error; `${secrets.x}` inside an
 * inserted value stays a placeholder and is validated and recorded like one written directly.
 */
export function substitute(text: string, bindings: Bindings): SubstitutionResult {
  const problems: string[] = [];
  const secrets: string[] = [];
  const memory: string[] = [];
  const remembered = (match: string, key: string, via?: string): void => {
    if (bindings.memory) memory.push(key);
    else problems.push(`${match}${via ? ` (inside the value of ${via})` : ''} cannot be used here: memory values exist only while a test runs, so use them in step text, assertions, remember selectors or flow with: values`);
  };
  const secret = (match: string, key: string, via?: string): void => {
    const where = via ? ` (inside the value of ${via})` : '';
    if (!bindings.secrets) problems.push(`${match}${where} needs an environment, but none is selected (add .appolo/env/<name>.yaml or pass --env)`);
    else if (!bindings.secrets.has(key)) problems.push(`unknown secret ${match}${where}${available(bindings.secrets)}`);
    else secrets.push(key);
  };
  const inserted = (value: string, via: string): string => {
    for (const m of value.matchAll(REFERENCE_PATTERN)) {
      if (m[1] === 'secrets') secret(m[0], m[2]!, via);
      else if (m[1] === 'memory') remembered(m[0], m[2]!, via);
      else problems.push(`the value of ${via} contains ${m[0]}, which is not substituted again; references in values are resolved where the value is written`);
    }
    return value;
  };
  // Where each substituted (or kept) reference starts and ends in the output.
  const boundaries: number[] = [];
  let shift = 0;
  const out = text.replace(REFERENCE_PATTERN, (match: string, ns: string, key: string, offset: number) => {
    const value = resolve(match, ns, key);
    const start = offset + shift;
    boundaries.push(start, start + value.length);
    shift += value.length - match.length;
    return value;
  });
  // A value can join the text around it into a reference that was not in the source, e.g.
  // `${params.p}{secrets.x}` with p = "$" gives `${secrets.x}`. Never accept those.
  for (const m of out.matchAll(REFERENCE_PATTERN)) {
    const from = m.index;
    const to = from + m[0].length;
    if (boundaries.some((b) => b > from && b < to)) {
      problems.push(`${m[0]} is formed by joining a substituted value with the text next to it; it is not a reference in the source and is not allowed`);
    }
  }
  return { text: out, problems, secrets, memory };

  function resolve(match: string, ns: string, key: string): string {
    if (ns === 'secrets') {
      secret(match, key);
      return match;
    }
    if (ns === 'memory') {
      remembered(match, key);
      return match;
    }
    if (ns === 'params') {
      if (!bindings.params) {
        problems.push(`${match} is used but ${bindings.paramsLabel ?? 'no params are defined here'}`);
        return match;
      }
      const value = Object.hasOwn(bindings.params, key) ? bindings.params[key] : undefined;
      if (value === undefined) {
        problems.push(`unknown param ${match} (${bindings.paramsLabel ?? 'params'}${available(Object.keys(bindings.params), true)})`);
        return match;
      }
      return inserted(value, match);
    }
    if (!bindings.variables) {
      problems.push(`${match} needs an environment, but none is selected (add .appolo/env/<name>.yaml or pass --env)`);
      return match;
    }
    const value = Object.hasOwn(bindings.variables, key) ? bindings.variables[key] : undefined;
    if (value === undefined) {
      problems.push(`unknown variable ${match}${available(Object.keys(bindings.variables))}`);
      return match;
    }
    return inserted(value, match);
  }
}

function available(names: Iterable<string>, bare = false): string {
  const list = [...names].sort();
  if (list.length === 0) return '';
  return bare ? `; available: ${list.join(', ')}` : ` (available: ${list.join(', ')})`;
}

export function scalarToString(value: string | number | boolean): string {
  return typeof value === 'string' ? value : String(value);
}
