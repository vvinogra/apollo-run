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
  /** Free text that is never typed or matched (`description`): near misses of a reference are not reported. */
  prose?: boolean;
  /**
   * The result is a value that other text inserts (a params row, a `with:` value, a flow default):
   * its escapes are checked here, kept, and removed where it is inserted.
   */
  value?: boolean;
}

export interface SubstitutionResult {
  text: string;
  problems: string[];
  /** Secret names referenced by the text. */
  secrets: string[];
  /** Memory names referenced by the text (kept as placeholders). */
  memory: string[];
}

type Namespace = 'variables' | 'secrets' | 'params' | 'memory';
const NAMESPACES: readonly Namespace[] = ['variables', 'secrets', 'params', 'memory'];
/** Other words authors write for a namespace. */
const ALIASES: Readonly<Record<string, Namespace>> = {
  var: 'variables', vars: 'variables', env: 'variables',
  secret: 'secrets',
  param: 'params', parameter: 'params', parameters: 'params',
  mem: 'memory', memo: 'memory', memories: 'memory',
};

/** One letter added, dropped or changed, or two neighbours swapped. */
function oneTypoApart(a: string, b: string): boolean {
  if (a === b || Math.abs(a.length - b.length) > 1) return false;
  let i = 0;
  while (i < a.length && a[i] === b[i]) i++;
  if (a.length !== b.length) {
    const [short, long] = a.length < b.length ? [a, b] : [b, a];
    return short.slice(i) === long.slice(i + 1);
  }
  return a.slice(i + 1) === b.slice(i + 1) || (a[i] === b[i + 1] && a[i + 1] === b[i] && a.slice(i + 2) === b.slice(i + 2));
}

/** The namespace `word` names or nearly names; `exact` when only its case can differ. */
function namespaceLike(word: string): { ns: Namespace; exact: boolean } | undefined {
  const lower = word.toLowerCase();
  const same = NAMESPACES.find((n) => n === lower);
  if (same) return { ns: same, exact: true };
  const ns = (Object.hasOwn(ALIASES, lower) ? ALIASES[lower] : undefined) ?? NAMESPACES.find((n) => oneTypoApart(lower, n));
  return ns && { ns, exact: false };
}

/**
 * `text` from a workspace file, safe to print: a pull request controls it, and a line break or an
 * escape sequence in it would reach the terminal or a CI log.
 */
export function printable(text: string): string {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return text.replace(/[\x00-\x1f\x7f-\x9f\u2028\u2029]/g, '?');
}

/** Where a word starts: at the start of the text, or after a space, a quote or backtick, an opening bracket or `=`. */
const AT_WORD_START = '(?<![^\\s"\'`\u2018\u201c\u201e\u00ab([{<=])';
const ESCAPE_AT_END = new RegExp(String.raw`${AT_WORD_START}\\$`);

/** Whether the reference at `at` in `text` has a backslash that keeps it as written. */
export function isEscaped(text: string, at: number): boolean {
  return ESCAPE_AT_END.test(text.slice(0, at));
}

/**
 * Reference-like text after a backslash, which keeps it as written: `\${env.HOME}`, `\{secrets.x}`,
 * `\$vars.user`. Not `$$`, which is a dollar before a value. Before a real reference a backslash is
 * one only where a word starts: in `DOMAIN\${variables.user}` or `C:\logs\${params.file}` it is a
 * plain backslash and the reference is filled in.
 */
const ESCAPED = String.raw`(?:${AT_WORD_START}|(?!\\\$\{(?:variables|secrets|params|memory)\.[A-Za-z0-9_-]+\}))\\(\$\{[^{}\n$\\]*\}?|\{\s*[A-Za-z]+\s*\.\s*[A-Za-z0-9_-]+\s*\}?|\$[A-Za-z]+\.[A-Za-z0-9_-]+)`;
const ESCAPED_PATTERN = new RegExp(ESCAPED, 'g');
const ESCAPED_OR_REFERENCE = new RegExp(`${ESCAPED}|${REFERENCE_PATTERN.source}`, 'g');

/**
 * Whether loading would substitute or refuse `token` without its backslash; only then is the
 * backslash an escape. `followed` says more text comes after it, which an unclosed `{` needs to know.
 */
function needsEscape(token: string, followed: boolean): boolean {
  return token.search(REFERENCE_PATTERN) !== -1 || misspelledReferences(followed ? `${token} x` : token).length > 0;
}

/** `text` with each escape replaced by `keep` of the text it protects. */
function replaceEscapes(text: string, keep: (token: string) => string): string {
  return text.replace(ESCAPED_PATTERN, (match, token: string, at: number) => (needsEscape(token, at + match.length < text.length) ? keep(token) : match));
}

/** `text` without the backslashes that keep reference-like text as written. */
export function unescapeLiterals(text: string): string {
  return replaceEscapes(text, (token) => token);
}

/** Longest text quoted in a problem. */
const MAX_QUOTED_REFERENCE = 60;

/** Whether the brace `text` opens with closes after a blanked reference inside it. */
function builtAround(text: string): boolean {
  return /^\$?\{[^{}\n\0]*(?:\0[^{}\n\0]*)+\}/.test(text);
}

/**
 * Problems for text that looks like a reference but is not one, such as `${secret.x}`,
 * `{secrets.x}` or `$params.x`, which would otherwise be typed or matched as written. Other
 * `${...}` text (`${user.name}`, `${HOME}`, `${memory_size}`) is left alone.
 */
export function misspelledReferences(text: string): string[] {
  // Escaped text and real references are blanked, so what is left cannot be taken for one.
  const rest = replaceEscapes(text, () => '\0').replace(REFERENCE_PATTERN, '\0');
  const found = new Set<string>();
  // A name with a reference inside it is only part of a name, so none is suggested.
  const flag = (written: string, ns: Namespace, name: string | undefined, around = false): void => {
    const shown = printable(written.length > MAX_QUOTED_REFERENCE ? `${written.slice(0, MAX_QUOTED_REFERENCE)}...` : written);
    const fix = around
      ? 'a reference cannot be built around another'
      : `${name ? `did you mean \${${ns}.${name}}?` : `a reference is written \${${ns}.<name>}, with letters, digits, _ and - in the name`} (to keep it as written, put a backslash before it)`;
    found.add(`"${shown}" is not a reference, so it would be used as written; ${fix}`);
  };
  /** Whether a brace starts right at `at`, so that a name which ends there goes on. */
  const braceAt = (at: number): boolean => /^\$?\{/.test(rest.slice(at));
  /**
   * Whether a blanked reference at `at` stands for the rest of `name`: there is no name, or it
   * stops at a joiner.
   */
  const referenceAt = (at: number, name: string): boolean => rest[at] === '\0' && (!name || /[_-]$/.test(name));
  // `${secret.x}`, `${ Secrets.x }`, `${secrets:x}`, `${secrets}`, `${secrets.x`. The `$` of a `${`
  // inside is left to that one, so that it is looked at too.
  for (const m of rest.matchAll(/\$\{\s*([A-Za-z]+)((?:(?!\$\{)[^{}\n\0])*)\}?/g)) {
    const like = namespaceLike(m[1]!);
    const tail = m[2]!;
    if (!like) continue;
    // A word that only resembles a namespace needs the `.name` that makes it a reference.
    const bare = tail || (!m[0].endsWith('}') && rest.startsWith('${', m.index + m[0].length) ? '$' : '');
    if (!/^\s*\./.test(tail) && !(like.exact && /^($|[\s:[/])/.test(bare))) continue;
    if (m[0].endsWith('}')) {
      flag(m[0], like.ns, /^\s*[.:/[]?\s*['"]?([A-Za-z0-9_-]+)['"]?\]?\s*$/.exec(tail)?.[1]);
    } else {
      // Never closed: the rest of the line is not part of it.
      const lead = /^\s*\.\s*([A-Za-z0-9_-]+)/.exec(tail);
      const written = lead ? m[0].slice(0, m[0].length - tail.length + lead[0].length) : m[0];
      const end = m.index + written.length;
      const part = lead !== null && (braceAt(end) || referenceAt(end, lead[1]!));
      flag(written, like.ns, lead?.[1], part || builtAround(rest.slice(m.index)));
    }
  }
  // `{secrets.x}`: the `$` is missing. A word that only resembles a namespace also needs the `}`,
  // or to end the text: `{env.prod && x)` is code.
  for (const m of rest.matchAll(/(?<!\$)\{\s*([A-Za-z]+)\s*\.\s*([A-Za-z0-9_-]*)\s*\}?/g)) {
    const like = namespaceLike(m[1]!);
    if (!like) continue;
    const name = m[2]!;
    const end = m.index + m[0].length;
    const around = builtAround(rest.slice(m.index));
    const held = !m[0].endsWith('}') && referenceAt(end, name) && (!name || m[0].endsWith(name));
    // With no name there is nothing to report, unless a reference stands in its place.
    if (!name && !held && !around) continue;
    if (!(like.exact || held || m[0].endsWith('}') || end === rest.length)) continue;
    flag(m[0], like.ns, name, around || held || (m[0].endsWith(name) && braceAt(end)));
  }
  // `$secrets.x`: the braces are missing.
  for (const m of rest.matchAll(/\$([A-Za-z]+)\.([A-Za-z0-9_-]*)/g)) {
    const like = namespaceLike(m[1]!);
    const name = m[2]!;
    const end = m.index + m[0].length;
    // Without braces, only a name that is missing or stops at a joiner shows a reference is in it.
    const held = referenceAt(end, name);
    if (like && (name || held)) flag(m[0], like.ns, name, held || braceAt(end));
  }
  return [...found];
}

/**
 * Substitute `${params.x}` and `${variables.x}` and validate `${secrets.x}` in one pass. Inserted
 * values are never scanned for further substitution, so a value is substituted exactly once.
 * Values are expected to be final already: params rows and flow `with:` values are substituted
 * where they are written, and env variables may not hold references. An inserted value that
 * still holds a `${params.x}` or `${variables.x}` reference is an error; `${secrets.x}` inside an
 * inserted value stays a placeholder and is validated and recorded like one written directly.
 * A backslash before reference-like text is removed and the text kept (not in a `prose` field, and
 * in a `value` only where that value is inserted).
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
    if (!bindings.secrets) problems.push(`${match}${where} needs an environment, but none is selected (add .apollo/env/<name>.yaml or pass --env)`);
    else if (!bindings.secrets.has(key)) problems.push(`unknown secret ${match}${where}${available(bindings.secrets)}`);
    else secrets.push(key);
  };
  const inserted = (value: string, via: string): string => {
    // Real references only: what a backslash protects is literal.
    for (const m of replaceEscapes(value, () => '\0').matchAll(REFERENCE_PATTERN)) {
      if (m[1] === 'secrets') secret(m[0], m[2]!, via);
      else if (m[1] === 'memory') remembered(m[0], m[2]!, via);
      else problems.push(`the value of ${via} contains ${m[0]}, which is not substituted again; references in values are resolved where the value is written`);
    }
    return value;
  };
  // Where each substituted (or kept) reference starts and ends in the output.
  const boundaries: number[] = [];
  let shift = 0;
  /** What each match of `escapes` stands for in a `value`, its backslashes kept. */
  const kept: string[] = [];
  const out = text.replace(ESCAPED_OR_REFERENCE, (match: string, ...groups: unknown[]) => {
    const offset = groups[groups.length - 2] as number;
    const [token, ns, key] = groups as [string | undefined, string, string];
    // A `prose` field is shown, not typed: it stays as written, backslash and all.
    if (token !== undefined && (bindings.prose || !needsEscape(token, offset + match.length < text.length))) {
      kept.push(match);
      return match;
    }
    if (token !== undefined && /^\$\{(secrets|memory)\.[A-Za-z0-9_-]+\}$/.test(token)) {
      problems.push(`"\\${token}" cannot be written literally: the run fills in ${token} wherever it appears`);
    }
    // Escaped text is inserted like a value: nothing next to it may join it into a reference.
    const written = token === undefined ? resolve(match, ns, key) : match;
    kept.push(written);
    const value = token ?? unescapeLiterals(written);
    const start = offset + shift;
    boundaries.push(start, start + value.length);
    shift += value.length - match.length;
    return value;
  });
  // A value can join the text around it into a reference that was not in the source, e.g.
  // `${params.p}{secrets.x}` with p = "$" gives `${secrets.x}`. Never accept those.
  let joined = false;
  for (const m of out.matchAll(REFERENCE_PATTERN)) {
    const from = m.index;
    const to = from + m[0].length;
    if (boundaries.some((b) => b > from && b < to)) {
      joined = true;
      problems.push(`${m[0]} is formed by joining a substituted value or escaped text with the text next to it; it is not a reference in the source and is not allowed`);
    }
  }
  // A joined reference already says what is wrong with the text around a value.
  if (!bindings.prose && !joined) problems.push(...misspelledReferences(text));
  let next = 0;
  return { text: bindings.value ? text.replace(ESCAPED_OR_REFERENCE, () => kept[next++]!) : out, problems, secrets, memory };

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
      problems.push(`${match} needs an environment, but none is selected (add .apollo/env/<name>.yaml or pass --env)`);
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
