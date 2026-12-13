/**
 * `${variables.x}`, `${params.x}` and `${secrets.x}` references in test text.
 * Variables and params are substituted at load time. Secrets are only validated: they stay as
 * placeholders until the moment text is typed on the device (see SecretVault).
 */
export const REFERENCE_PATTERN = /\$\{(variables|secrets|params)\.([A-Za-z0-9_-]+)\}/g;

export interface Bindings {
  /** Env variables. `undefined` means no environment is selected. */
  variables?: Readonly<Record<string, string>>;
  /** Params of the current row or flow call. `undefined` means params are not available here. */
  params?: Readonly<Record<string, string>>;
  /** Known secret names. `undefined` means no environment is selected. */
  secrets?: ReadonlySet<string>;
  /** Wording for errors about params, e.g. `the test has no params` or `flow "login" has no param`. */
  paramsLabel?: string;
}

export interface SubstitutionResult {
  text: string;
  problems: string[];
  /** Secret names referenced by the text. */
  secrets: string[];
}

/**
 * Substitute params first, then variables, and validate secret references. The two passes let a
 * params row (or a flow's `with:` value) hold `${variables.x}` or `${secrets.x}`.
 */
export function substitute(text: string, bindings: Bindings): SubstitutionResult {
  const problems: string[] = [];
  const secrets: string[] = [];
  const withParams = text.replace(REFERENCE_PATTERN, (match, ns: string, key: string) => {
    if (ns !== 'params') return match;
    if (!bindings.params) {
      problems.push(`${match} is used but ${bindings.paramsLabel ?? 'no params are defined here'}`);
      return match;
    }
    const value = bindings.params[key];
    if (value === undefined) {
      problems.push(`unknown param ${match} (${bindings.paramsLabel ?? 'params'}${available(Object.keys(bindings.params), true)})`);
      return match;
    }
    return value;
  });
  const out = withParams.replace(REFERENCE_PATTERN, (match, ns: string, key: string) => {
    if (ns === 'params') return match;
    if (ns === 'secrets') {
      if (!bindings.secrets) problems.push(`${match} needs an environment, but none is selected (add .appolo/env/<name>.yaml or pass --env)`);
      else if (!bindings.secrets.has(key)) problems.push(`unknown secret ${match}${available(bindings.secrets)}`);
      else secrets.push(key);
      return match;
    }
    if (!bindings.variables) {
      problems.push(`${match} needs an environment, but none is selected (add .appolo/env/<name>.yaml or pass --env)`);
      return match;
    }
    const value = bindings.variables[key];
    if (value === undefined) {
      problems.push(`unknown variable ${match}${available(Object.keys(bindings.variables))}`);
      return match;
    }
    return value;
  });
  return { text: out, problems, secrets };
}

function available(names: Iterable<string>, bare = false): string {
  const list = [...names].sort();
  if (list.length === 0) return '';
  return bare ? `; available: ${list.join(', ')}` : ` (available: ${list.join(', ')})`;
}

export function scalarToString(value: string | number | boolean): string {
  return typeof value === 'string' ? value : String(value);
}
