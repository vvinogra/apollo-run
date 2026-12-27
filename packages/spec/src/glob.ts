/**
 * Minimal glob matcher for test selectors, on POSIX-style relative paths.
 * Supports `**` (any number of directories), `*`, `?`, `[abc]`/`[!abc]` and `{a,b}`.
 */
export function hasGlobMagic(pattern: string): boolean {
  return /[*?[\]{}]/.test(pattern);
}

/** Thrown for a selector glob that cannot be compiled, e.g. `[z-a]` or an unclosed `{`. */
export class GlobError extends Error {
  constructor(readonly pattern: string, reason: string) {
    super(`invalid test selector "${pattern}": ${reason}`);
    this.name = 'GlobError';
  }
}

export function globToRegExp(pattern: string): RegExp {
  const source = `^${translate(pattern)}$`;
  try {
    return new RegExp(source);
  } catch (err) {
    const detail = (err as Error).message.replace(/^Invalid regular expression: \/.*\/[a-z]*: /, '');
    throw new GlobError(pattern, `${detail} (check [...] ranges such as [a-z])`);
  }
}

export function matchesGlob(pattern: string, relativePath: string): boolean {
  return globToRegExp(pattern).test(relativePath);
}

function translate(pattern: string): string {
  let out = '';
  let i = 0;
  while (i < pattern.length) {
    const c = pattern[i]!;
    if (c === '*') {
      if (pattern[i + 1] === '*') {
        const atSegmentStart = i === 0 || pattern[i - 1] === '/';
        const next = pattern[i + 2];
        if (atSegmentStart && next === '/') {
          out += '(?:[^/]*/)*';
          i += 3;
          continue;
        }
        if (atSegmentStart && next === undefined) {
          out += '.*';
          i += 2;
          continue;
        }
      }
      out += '[^/]*';
      i += 1;
    } else if (c === '?') {
      out += '[^/]';
      i += 1;
    } else if (c === '[') {
      const end = pattern.indexOf(']', i + 2);
      if (end === -1) {
        out += '\\[';
        i += 1;
        continue;
      }
      let body = pattern.slice(i + 1, end);
      if (body.startsWith('!')) body = `^${body.slice(1)}`;
      out += `[${body.replace(/\\/g, '\\\\')}]`;
      i = end + 1;
    } else if (c === '{') {
      const group = braceGroup(pattern, i);
      if (!group) {
        out += '\\{';
        i += 1;
        continue;
      }
      out += `(?:${group.alternatives.map(translate).join('|')})`;
      i = group.end + 1;
    } else {
      out += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
      i += 1;
    }
  }
  return out;
}

/**
 * The `{a,b{c,d}}` group starting at `start`: its top-level alternatives and the index of its
 * closing brace, counting nested braces. `undefined` when the brace is never closed.
 */
export function braceGroup(pattern: string, start: number): { alternatives: string[]; end: number } | undefined {
  let depth = 0;
  let from = start + 1;
  const alternatives: string[] = [];
  for (let i = start; i < pattern.length; i++) {
    const c = pattern[i];
    if (c === '[') {
      // a character class may hold braces or commas literally
      const close = pattern.indexOf(']', i + 2);
      if (close !== -1) i = close;
    } else if (c === '{') {
      depth++;
    } else if (c === '}') {
      depth--;
      if (depth === 0) {
        alternatives.push(pattern.slice(from, i));
        return { alternatives, end: i };
      }
    } else if (c === ',' && depth === 1) {
      alternatives.push(pattern.slice(from, i));
      from = i + 1;
    }
  }
  return undefined;
}
