/**
 * A small, careful TOML editor for one table: `[mcp_servers.<name>]` in Codex's config.toml.
 *
 * It is not a TOML library. It splits the file into statements (table headers, key/value pairs,
 * blank and comment lines), checking the syntax it walks over: keys, strings and multi-line
 * strings with their escapes, arrays and inline tables across lines, scalars, and that each
 * statement ends its line. A file it cannot read that way is an error and is never written. Edits
 * touch only our table: the install replaces the transport keys of `[mcp_servers.<name>]` (or
 * appends the table), the uninstall removes it with its sub-tables. Everything else, comments
 * included, stays byte for byte. A comment at the end of a replaced `command` or `args` line is
 * kept on the new line; comments inside a replaced multi-line value, and on dropped `url` and
 * header lines, go with them (the backup has them). When the server is defined in a form a table edit cannot handle
 * safely (an inline table, dotted keys, an array of tables), the edit refuses.
 */
import { TOML_TRANSPORT_KEYS } from './clients.js';
import { ConfigFileError } from './json-config.js';

export interface TomlStatement {
  kind: 'header' | 'array-header' | 'pair' | 'other';
  /** A header's table path, or a pair's key path (relative to its table). Empty for `other`. */
  path: string[];
  /** Character offsets: the statement's whole lines, line break included. */
  start: number;
  end: number;
  /** 1-based line of the statement's start. */
  line: number;
  /** A pair's comment at the end of its (last) line, with the spaces before it: `  # note`. */
  comment?: string;
}

const BARE_KEY = /[A-Za-z0-9_-]/;
const SCALAR_CHAR = /[A-Za-z0-9_+\-.:]/;
const SCALAR = new RegExp(
  '^(?:true|false|[+-]?(?:inf|nan)' +
    '|[+-]?(?:0|[1-9](?:_?\\d)*)(?:\\.\\d(?:_?\\d)*)?(?:[eE][+-]?\\d(?:_?\\d)*)?' +
    '|0x[\\da-fA-F](?:_?[\\da-fA-F])*|0o[0-7](?:_?[0-7])*|0b[01](?:_?[01])*' +
    '|\\d{4}-\\d{2}-\\d{2}(?:[Tt ]\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?(?:[Zz]|[+-]\\d{2}:\\d{2})?)?' +
    '|\\d{2}:\\d{2}(?::\\d{2}(?:\\.\\d+)?)?)$',
);

/** Splits `text` into statements. Throws ConfigFileError (with the line) on syntax it cannot follow. */
export function scanToml(text: string, file: string): TomlStatement[] {
  let i = 0;
  let line = 1;
  const fail = (message: string): never => {
    throw new ConfigFileError(`${file}:${line}: ${message}`);
  };
  const at = (s: string): boolean => text.startsWith(s, i);
  const skipSpaces = (): void => {
    while (text[i] === ' ' || text[i] === '\t') i++;
  };
  const newline = (): boolean => {
    if (text[i] === '\n') i += 1;
    else if (text[i] === '\r' && text[i + 1] === '\n') i += 2;
    else return false;
    line++;
    return true;
  };
  const atLineEnd = (): boolean => i >= text.length || text[i] === '\n' || (text[i] === '\r' && text[i + 1] === '\n');
  const comment = (): void => {
    if (text[i] !== '#') return;
    while (!atLineEnd()) i++;
  };
  const endOfLine = (): void => {
    skipSpaces();
    comment();
    if (i < text.length && !newline()) fail(`unexpected "${text[i]}"; expected the end of the line`);
  };
  /** Spaces, line breaks and comments, as allowed inside arrays and (TOML 1.1) inline tables. */
  const skipBlank = (): void => {
    for (;;) {
      skipSpaces();
      comment();
      if (!newline()) return;
    }
  };
  const escape = (): string => {
    const c = text[i];
    i++;
    const simple: Record<string, string> = { b: '\b', t: '\t', n: '\n', f: '\f', r: '\r', e: '\x1b', '"': '"', '\\': '\\' };
    if (c !== undefined && Object.hasOwn(simple, c)) return simple[c] ?? '';
    const digits = c === 'u' ? 4 : c === 'U' ? 8 : c === 'x' ? 2 : 0;
    const hex = text.slice(i, i + digits);
    if (digits === 0 || !new RegExp(`^[0-9a-fA-F]{${digits}}$`).test(hex)) return fail('invalid escape in a string');
    i += digits;
    const code = Number.parseInt(hex, 16);
    if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) fail('invalid unicode escape');
    return String.fromCodePoint(code);
  };
  const basicString = (): string => {
    i++;
    let out = '';
    for (;;) {
      if (atLineEnd()) fail('unterminated string');
      const c = text[i];
      if (c === '"') {
        i++;
        return out;
      }
      if (c === '\\') {
        i++;
        out += escape();
      } else {
        out += c;
        i++;
      }
    }
  };
  const literalString = (): string => {
    const start = ++i;
    while (text[i] !== "'") {
      if (atLineEnd()) fail('unterminated string');
      i++;
    }
    return text.slice(start, i++);
  };
  const multiline = (quote: '"' | "'"): void => {
    i += 3;
    for (;;) {
      if (i >= text.length) fail('unterminated multi-line string');
      if (text[i] === quote) {
        let n = 0;
        while (text[i + n] === quote) n++;
        if (n >= 3) {
          // Up to two quotes right before the closing three belong to the string.
          if (n > 5) fail('too many quotes at the end of a multi-line string');
          i += n;
          return;
        }
        i += n;
      } else if (quote === '"' && text[i] === '\\') {
        i++;
        if (text[i] === ' ' || text[i] === '\t' || text[i] === '\n' || text[i] === '\r') {
          // A line-ending backslash: whitespace and line breaks up to the next text are dropped.
          skipSpaces();
          if (!newline()) fail('invalid escape in a string');
          for (;;) {
            skipSpaces();
            if (!newline()) break;
          }
        } else {
          escape();
        }
      } else if (!newline()) {
        i++;
      }
    }
  };
  const key = (): string[] => {
    const parts: string[] = [];
    for (;;) {
      skipSpaces();
      if (text[i] === '"') parts.push(basicString());
      else if (text[i] === "'") parts.push(literalString());
      else {
        const start = i;
        while (i < text.length && BARE_KEY.test(text[i] ?? '')) i++;
        if (i === start) fail('expected a key');
        parts.push(text.slice(start, i));
      }
      skipSpaces();
      if (text[i] !== '.') return parts;
      i++;
    }
  };
  const value = (): void => {
    if (at('"""')) return multiline('"');
    if (at("'''")) return multiline("'");
    const c = text[i];
    if (c === '"') {
      basicString();
    } else if (c === "'") {
      literalString();
    } else if (c === '[') {
      i++;
      for (;;) {
        skipBlank();
        if (text[i] === ']') break;
        value();
        skipBlank();
        if (text[i] === ',') i++;
        else if (text[i] !== ']') fail('expected "," or "]" in an array');
      }
      i++;
    } else if (c === '{') {
      i++;
      skipBlank();
      while (text[i] !== '}') {
        key();
        if (text[i] !== '=') fail('expected "=" in an inline table');
        i++;
        skipSpaces();
        value();
        skipBlank();
        if (text[i] === ',') {
          i++;
          skipBlank();
        } else if (text[i] !== '}') {
          fail('expected "," or "}" in an inline table');
        }
      }
      i++;
    } else {
      const start = i;
      while (i < text.length && SCALAR_CHAR.test(text[i] ?? '')) i++;
      // A date and a time may be separated by one space.
      if (text[i] === ' ' && /^\d{4}-\d{2}-\d{2}$/.test(text.slice(start, i)) && /^\d{2}:/.test(text.slice(i + 1, i + 4))) {
        i++;
        while (i < text.length && SCALAR_CHAR.test(text[i] ?? '')) i++;
      }
      const token = text.slice(start, i);
      if (!SCALAR.test(token)) fail(token === '' ? 'expected a value' : `invalid value "${token}"`);
    }
  };

  const statements: TomlStatement[] = [];
  while (i < text.length) {
    const start = i;
    const startLine = line;
    let kind: TomlStatement['kind'] = 'other';
    let keyPath: string[] = [];
    let trailing: string | undefined;
    skipSpaces();
    if (newline() || i >= text.length) {
      // blank line
    } else if (text[i] === '#') {
      endOfLine();
    } else if (text[i] === '[') {
      const array = text[i + 1] === '[';
      i += array ? 2 : 1;
      keyPath = key();
      if (!at(array ? ']]' : ']')) fail(`expected "${array ? ']]' : ']'}" to close the table header`);
      i += array ? 2 : 1;
      endOfLine();
      kind = array ? 'array-header' : 'header';
    } else {
      keyPath = key();
      if (text[i] !== '=') fail('expected "=" after the key');
      i++;
      skipSpaces();
      value();
      const afterValue = i;
      skipSpaces();
      if (text[i] === '#') {
        comment();
        trailing = text.slice(afterValue, i);
      }
      endOfLine();
      kind = 'pair';
    }
    statements.push({ kind, path: keyPath, start, end: i, line: startLine, ...(trailing !== undefined ? { comment: trailing } : {}) });
  }
  return statements;
}

const startsWith = (path: readonly string[], prefix: readonly string[]): boolean =>
  prefix.length <= path.length && prefix.every((p, k) => path[k] === p);

/** A table header and the statements up to the next header. */
interface Section {
  header?: TomlStatement;
  items: TomlStatement[];
}

/** Where the server's table is, and whatever defines it in a form a table edit cannot handle. */
interface ServerLayout {
  main?: Section;
  subs: Section[];
  conflict?: string;
}

function sectionsOf(statements: readonly TomlStatement[]): Section[] {
  const sections: Section[] = [{ items: [] }];
  for (const s of statements) {
    if (s.kind === 'header' || s.kind === 'array-header') sections.push({ header: s, items: [] });
    else sections.at(-1)?.items.push(s);
  }
  return sections;
}

function layoutOf(statements: readonly TomlStatement[], server: readonly string[], file: string): ServerLayout {
  const layout: ServerLayout = { subs: [] };
  const conflict = (s: TomlStatement, form: string): void => {
    layout.conflict ??= `${file}:${s.line} defines ${s.path.join('.')} as ${form}`;
  };
  for (const section of sectionsOf(statements)) {
    const table = section.header?.path ?? [];
    if (section.header?.kind === 'array-header') {
      if (startsWith(server, table) || startsWith(table, server)) conflict(section.header, 'an array of tables');
      continue;
    }
    if (section.header && table.length === server.length && startsWith(table, server)) {
      if (layout.main) throw new ConfigFileError(`${file}:${section.header.line}: [${table.join('.')}] is defined twice`);
      layout.main = section;
      continue;
    }
    if (section.header && startsWith(table, server)) {
      layout.subs.push(section);
      continue;
    }
    for (const pair of section.items) {
      if (pair.kind !== 'pair') continue;
      const full = [...table, ...pair.path];
      if (startsWith(server, full)) conflict({ ...pair, path: full }, 'an inline table');
      else if (startsWith(full, server)) conflict({ ...pair, path: full }, 'dotted keys');
    }
  }
  return layout;
}

/** A section's text without the blank and comment lines that end it (they belong to what follows). */
function sectionRange(section: Section): { start: number; end: number } {
  const header = section.header;
  if (!header) throw new Error('a section without a header has no range');
  const lastPair = section.items.filter((s) => s.kind === 'pair').at(-1);
  return { start: header.start, end: (lastPair ?? header).end };
}

/** A TOML basic string. */
export function tomlString(s: string): string {
  let out = '"';
  for (const ch of s) {
    const code = ch.codePointAt(0) ?? 0;
    if (ch === '"') out += '\\"';
    else if (ch === '\\') out += '\\\\';
    else if (ch === '\n') out += '\\n';
    else if (ch === '\t') out += '\\t';
    else if (ch === '\r') out += '\\r';
    else if (code < 0x20 || code === 0x7f) out += `\\u${code.toString(16).padStart(4, '0')}`;
    else out += ch;
  }
  return `${out}"`;
}

/** `key = value` lines for string and string-array values. */
export function tomlPairs(values: Record<string, string | readonly string[]>): string[] {
  return Object.entries(values).map(([k, v]) => `${k} = ${typeof v === 'string' ? tomlString(v) : `[${v.map(tomlString).join(', ')}]`}`);
}

/** A bare key when it can be one, else quoted. */
const tomlKey = (k: string): string => (/^[A-Za-z0-9_-]+$/.test(k) ? k : tomlString(k));

export interface TomlEdit {
  content: string;
  action: 'updated' | 'unchanged' | 'removed' | 'absent';
  /** Lines removed and added, for a preview; values of keys we do not own are not shown. */
  removed: string[];
  added: string[];
}

const eolOf = (text: string): string => (text.includes('\r\n') ? '\r\n' : '\n');

/**
 * Sets `[<table>.<name>]`'s transport keys (command, args, and url and its headers, which are
 * dropped) to `values`, keeping its other keys and sub-tables, or appends the table.
 */
export function upsertTomlServer(text: string, file: string, table: string, name: string, values: Record<string, string | readonly string[]>): TomlEdit {
  const statements = scanToml(text, file);
  const server = [table, name];
  const layout = layoutOf(statements, server, file);
  if (layout.conflict) throw new ConfigFileError(`${layout.conflict}; only a [${server.join('.')}] table can be edited safely, so change it by hand`);
  const eol = eolOf(text);
  const lines = tomlPairs(values);
  if (!layout.main?.header) {
    const header = `[${server.map(tomlKey).join('.')}]`;
    const block = [header, ...lines].join(eol);
    if (text === '') return { content: block + eol, action: 'updated', removed: [], added: [header, ...lines] };
    // After a blank line. A file without a final line break gets its line ended, and the table
    // gets none: removeTomlServer takes out exactly what was added.
    const final = text.endsWith('\n');
    return { content: `${text}${final ? '' : eol}${eol}${block}${final ? eol : ''}`, action: 'updated', removed: [], added: [header, ...lines] };
  }
  const { header, items } = layout.main;
  const replaced = items.filter((s) => s.kind === 'pair' && TOML_TRANSPORT_KEYS.has(s.path[0] ?? ''));
  // A comment at the end of a replaced `command` or `args` line moves to the new line.
  const comments = new Map<string, string>();
  for (const s of replaced) if (s.path.length === 1 && s.comment !== undefined && !comments.has(s.path[0] ?? '')) comments.set(s.path[0] ?? '', s.comment);
  const keys = Object.keys(values);
  const written = lines.map((l, k) => l + (comments.get(keys[k] ?? '') ?? ''));
  const head = text.slice(0, header.end);
  let content = head + (head.endsWith('\n') ? '' : eol) + written.join(eol) + eol;
  let cursor = header.end;
  for (const s of replaced) {
    content += text.slice(cursor, s.start);
    cursor = s.end;
  }
  content += text.slice(cursor);
  // The file had no final line break (our keys ended it): it gets none.
  if (!text.endsWith('\n') && content.endsWith(eol)) content = content.slice(0, -eol.length);
  if (content === text) return { content: text, action: 'unchanged', removed: [], added: [] };
  const removed = replaced.map((s) => {
    const k = s.path.join('.');
    return s.path.length === 1 && (k === 'command' || k === 'args') ? text.slice(s.start, s.end).trimEnd() : `${k} = (removed)`;
  });
  return { content, action: 'updated', removed, added: written };
}

/** Removes `[<table>.<name>]` and its sub-tables. */
export function removeTomlServer(text: string, file: string, table: string, name: string): TomlEdit {
  const statements = scanToml(text, file);
  const server = [table, name];
  const layout = layoutOf(statements, server, file);
  if (layout.conflict) throw new ConfigFileError(`${layout.conflict}; remove ${server.join('.')} from it by hand`);
  const sections = [...(layout.main ? [layout.main] : []), ...layout.subs];
  if (sections.length === 0) return { content: text, action: 'absent', removed: [], added: [] };
  const ranges = sections.map(sectionRange).sort((a, b) => b.start - a.start);
  let content = text;
  for (const { start, end } of ranges) {
    let before = content.slice(0, start);
    const after = content.slice(end);
    if (/^\s*$/.test(after)) {
      // The last table (blank lines after it go too): the blank line above it, which
      // upsertTomlServer adds, goes with it, and the line break that ended the line before it when
      // the table had none (the file had no final line break).
      if (/\r?\n\r?\n$/.test(before)) {
        before = before.replace(/\r?\n$/, '');
        if (after === '' && !content.slice(start, end).endsWith('\n')) before = before.replace(/\r?\n$/, '');
      }
      content = before;
      continue;
    }
    // Drop one blank line where the table was, so tables around it stay one blank line apart.
    const blank = /^[ \t]*\r?\n/.exec(after);
    content = before + (blank && (before === '' || /\n[ \t]*\r?\n$/.test(before)) ? after.slice(blank[0].length) : after);
  }
  const removed = sections.flatMap((s) => (s.header ? [`[${s.header.path.join('.')}] (${s.items.filter((x) => x.kind === 'pair').length} keys)`] : []));
  return { content, action: 'removed', removed, added: [] };
}
