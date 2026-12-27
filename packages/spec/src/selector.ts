/**
 * The selector syntax of the test DSL (`visible: "Home"`, `checked: "id:remember_me"`). It lives
 * here so a test is rejected at load for a selector that could never be matched; the matcher is in
 * `@apollo-run/assertions`, whose README documents the grammar.
 */

/** Parsed form of a selector. Every field that is set must match. */
export interface Selector {
  /** Resource id (Android) or accessibility identifier (iOS). */
  id?: string;
  /** Exact text or label (trimmed, case-sensitive). */
  text?: string;
  /** Substring of text or label (case-insensitive). */
  contains?: string;
  /** Plain text: exact match first, then a case-insensitive exact match. */
  plain?: string;
  /** Node role, case-insensitive (`button`, `checkbox`, `text`...). */
  role?: string;
}

export class SelectorSyntaxError extends Error {
  override readonly name = 'SelectorSyntaxError';
}

const PREFIX = /^(id|text|contains|role):/;

/**
 * Parse a selector string. Strings without a known prefix are plain text, so
 * `"Total: 5"` is plain text; write `text:id:x` to match the literal text `id:x`.
 */
export function parseSelector(input: string): Selector {
  const s = input.normalize('NFC').trim();
  const m = PREFIX.exec(s);
  if (!m) {
    if (!s) throw new SelectorSyntaxError('empty selector');
    return { plain: s };
  }
  const kind = m[1] as 'id' | 'text' | 'contains' | 'role';
  const rest = s.slice(m[0].length).trim();
  if (kind === 'role') {
    // role:button  or  role:button "Sign in"
    const rm = /^([^\s"]+)(?:\s+"(.*)")?$/.exec(rest);
    if (!rm) throw new SelectorSyntaxError(`bad role selector ${JSON.stringify(input)}: use role:<role> or role:<role> "<text>"`);
    const text = rm[2]?.trim();
    if (rm[2] !== undefined && !text) throw new SelectorSyntaxError(`empty text in ${JSON.stringify(input)}`);
    return text ? { role: rm[1]!, plain: text } : { role: rm[1]! };
  }
  if (!rest) throw new SelectorSyntaxError(`empty value in ${JSON.stringify(input)}`);
  if (kind === 'id') {
    // parseHierarchy keeps only the short name of `com.app:id/login`, so match on that.
    const short = rest.includes(':id/') ? rest.slice(rest.lastIndexOf(':id/') + 4).trim() : rest;
    if (!short) throw new SelectorSyntaxError(`empty value in ${JSON.stringify(input)}`);
    return { id: short };
  }
  return { [kind]: rest };
}
