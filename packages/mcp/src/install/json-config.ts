/**
 * Adds or removes one server entry in a JSON MCP config (`mcpServers` or `servers`) by editing the
 * file's text in place: only the span of our entry (or of the keys in it the installer owns)
 * changes, and every other byte stays. So numbers JSON.parse would round (big integers, `1e400`),
 * duplicate keys elsewhere, comments and trailing commas (JSONC, which VS Code, Cursor and Gemini
 * CLI accept), line breaks and the layout of arrays are all kept. A file the scanner cannot follow
 * is an error and is never written.
 */
import { isDeepStrictEqual } from 'node:util';
import { TRANSPORT_KEYS } from './clients.js';

/** A config file the installer will not edit: not valid JSON or TOML, or not shaped as expected. */
export class ConfigFileError extends Error {
  override readonly name = 'ConfigFileError';
}

type JsonObject = Record<string, unknown>;

const isObject = (v: unknown): v is JsonObject => typeof v === 'object' && v !== null && !Array.isArray(v);

interface Span {
  start: number;
  end: number;
}

/** A value in the text. Objects and arrays deeper than the scan kept have no members or items. */
type JsonNode =
  | (Span & { kind: 'object'; members?: JsonMember[] })
  | (Span & { kind: 'array'; items?: JsonNode[] })
  | (Span & { kind: 'string'; value?: string })
  | (Span & { kind: 'number' })
  | (Span & { kind: 'literal'; value: boolean | null });

type ObjectNode = Extract<JsonNode, { kind: 'object' }>;

interface JsonMember {
  key: string;
  keyStart: number;
  value: JsonNode;
  /** Offset of the comma after the value, if there is one. */
  comma?: number;
}

const ESCAPES: ReadonlyMap<string, string> = new Map([
  ['"', '"'],
  ['\\', '\\'],
  ['/', '/'],
  ['b', '\b'],
  ['f', '\f'],
  ['n', '\n'],
  ['r', '\r'],
  ['t', '\t'],
]);
const NUMBER = /-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
const LITERALS: readonly [string, boolean | null][] = [
  ['true', true],
  ['false', false],
  ['null', null],
];

const lineOf = (text: string, at: number): number => text.slice(0, at).split('\n').length;

/**
 * A JSONC scanner: JSON plus `//` and `/* *\/` comments and trailing commas. It records where each
 * value is; members and items are kept down to `keep` levels (deeper ones are checked, not kept,
 * so a large ~/.claude.json costs little).
 */
class Scanner {
  i: number;

  constructor(
    readonly text: string,
    readonly file: string,
    start: number,
    readonly keep: number,
  ) {
    this.i = start;
  }

  fail(message: string, at = this.i): never {
    const before = this.text.slice(0, at);
    throw new ConfigFileError(`${this.file}:${lineOf(this.text, at)}:${at - before.lastIndexOf('\n')}: not valid JSON: ${message}`);
  }

  /** Whitespace and comments. */
  trivia(): void {
    const t = this.text;
    for (;;) {
      const c = t.charCodeAt(this.i);
      if (c === 32 || c === 9 || c === 10 || c === 13) {
        this.i++;
      } else if (c === 47 && t.charCodeAt(this.i + 1) === 47) {
        const e = t.indexOf('\n', this.i);
        this.i = e < 0 ? t.length : e;
      } else if (c === 47 && t.charCodeAt(this.i + 1) === 42) {
        const e = t.indexOf('*/', this.i + 2);
        if (e < 0) this.fail('unterminated comment');
        this.i = e + 2;
      } else {
        return;
      }
    }
  }

  string(decode: boolean): string | undefined {
    const t = this.text;
    const start = this.i++;
    let out = '';
    let chunk = this.i;
    for (;;) {
      if (this.i >= t.length) this.fail('unterminated string', start);
      const c = t.charCodeAt(this.i);
      if (c === 34) {
        if (decode) out += t.slice(chunk, this.i);
        this.i++;
        return decode ? out : undefined;
      }
      if (c < 0x20) this.fail('a control character in a string (write it as an escape)');
      if (c === 92) {
        if (decode) out += t.slice(chunk, this.i);
        const e = t[this.i + 1] ?? '';
        const simple = ESCAPES.get(e);
        if (simple !== undefined) {
          if (decode) out += simple;
          this.i += 2;
        } else if (e === 'u' && /^[0-9a-fA-F]{4}$/.test(t.slice(this.i + 2, this.i + 6))) {
          if (decode) out += String.fromCharCode(Number.parseInt(t.slice(this.i + 2, this.i + 6), 16));
          this.i += 6;
        } else {
          this.fail('invalid escape in a string');
        }
        chunk = this.i;
      } else {
        this.i++;
      }
    }
  }

  value(depth: number): JsonNode {
    const t = this.text;
    const start = this.i;
    const kept = depth <= this.keep;
    const c = t[start];
    if (c === '{') {
      this.i++;
      const members: JsonMember[] = [];
      this.trivia();
      while (t[this.i] !== '}') {
        if (t[this.i] !== '"') this.fail(this.i >= t.length ? 'unexpected end of the file' : 'expected a property name in double quotes');
        const keyStart = this.i;
        const key = this.string(kept) ?? '';
        this.trivia();
        if (t[this.i] !== ':') this.fail('expected ":" after the property name');
        this.i++;
        this.trivia();
        const value = this.value(depth + 1);
        this.trivia();
        let comma: number | undefined;
        if (t[this.i] === ',') {
          comma = this.i++;
          this.trivia();
        } else if (t[this.i] !== '}') {
          this.fail('expected "," or "}"');
        }
        if (kept) members.push({ key, keyStart, value, ...(comma !== undefined ? { comma } : {}) });
      }
      this.i++;
      return { kind: 'object', start, end: this.i, ...(kept ? { members } : {}) };
    }
    if (c === '[') {
      this.i++;
      const items: JsonNode[] = [];
      this.trivia();
      while (t[this.i] !== ']') {
        if (this.i >= t.length) this.fail('unexpected end of the file');
        const item = this.value(depth + 1);
        if (kept) items.push(item);
        this.trivia();
        if (t[this.i] === ',') {
          this.i++;
          this.trivia();
        } else if (t[this.i] !== ']') {
          this.fail('expected "," or "]"');
        }
      }
      this.i++;
      return { kind: 'array', start, end: this.i, ...(kept ? { items } : {}) };
    }
    if (c === '"') {
      const value = this.string(kept);
      return { kind: 'string', start, end: this.i, ...(value !== undefined ? { value } : {}) };
    }
    if (c === '-' || (c !== undefined && c >= '0' && c <= '9')) {
      NUMBER.lastIndex = start;
      const m = NUMBER.exec(t);
      if (!m) this.fail('invalid number');
      // The number's text is kept as it is: no rounding of big integers or 1e400.
      this.i += m[0].length;
      return { kind: 'number', start, end: this.i };
    }
    for (const [word, value] of LITERALS) {
      if (t.startsWith(word, start)) {
        this.i += word.length;
        return { kind: 'literal', start, end: this.i, value };
      }
    }
    return this.fail(this.i >= t.length ? 'unexpected end of the file' : `unexpected "${c}"`);
  }
}

function scan<T>(file: string, fn: () => T): T {
  try {
    return fn();
  } catch (err) {
    if (err instanceof RangeError) throw new ConfigFileError(`${file} is nested too deeply to edit`);
    throw err;
  }
}

/** The document's value (members kept down to `keep` levels), or undefined for a file with none. */
function parseDocument(text: string, file: string, keep: number): JsonNode | undefined {
  return scan(file, () => {
    const s = new Scanner(text, file, 0, keep);
    s.trivia();
    if (s.i >= text.length) return undefined;
    const node = s.value(0);
    s.trivia();
    if (s.i < text.length) s.fail('unexpected text after the JSON value');
    return node;
  });
}

/** The value at `start`, everything in it kept. */
function parseAt(text: string, file: string, start: number): JsonNode {
  return scan(file, () => new Scanner(text, file, start, Number.POSITIVE_INFINITY).value(0));
}

/** A node as a JavaScript value (numbers as JSON.parse reads them; for previews and comparisons). */
function toValue(text: string, file: string, node: JsonNode): unknown {
  switch (node.kind) {
    case 'object': {
      if (!node.members) return toValue(text, file, parseAt(text, file, node.start));
      const out: JsonObject = {};
      for (const m of node.members) {
        // defineProperty: a "__proto__" key is data, as in JSON.parse.
        Object.defineProperty(out, m.key, { value: toValue(text, file, m.value), enumerable: true, writable: true, configurable: true });
      }
      return out;
    }
    case 'array':
      if (!node.items) return toValue(text, file, parseAt(text, file, node.start));
      return node.items.map((item) => toValue(text, file, item));
    case 'string':
      return node.value ?? toValue(text, file, parseAt(text, file, node.start));
    case 'number':
      return Number(text.slice(node.start, node.end));
    case 'literal':
      return node.value;
  }
}

/** The file's object (JSONC accepted); an empty file is `{}`. */
export function parseJsonConfig(text: string, file: string): JsonObject {
  const node = parseDocument(text, file, Number.POSITIVE_INFINITY);
  if (!node) return {};
  const value = toValue(text, file, node);
  if (!isObject(value)) throw new ConfigFileError(`${file} is not a JSON object`);
  return value;
}

// ---- Layout

/** How the file is laid out, so inserted text matches it. */
interface JsonStyle {
  indent: string;
  eol: string;
}

function styleOf(text: string): JsonStyle {
  const indent = /^[ \t]+(?=")/m.exec(text)?.[0] ?? '  ';
  return { indent, eol: text.includes('\r\n') ? '\r\n' : '\n' };
}

const lineStart = (text: string, at: number): number => text.lastIndexOf('\n', at - 1) + 1;
/** The whitespace that starts the line `at` is on. */
const indentAt = (text: string, at: number): string => /^[ \t]*/.exec(text.slice(lineStart(text, at), at))?.[0] ?? '';
/** Only whitespace comes before `at` on its line. */
const firstOnLine = (text: string, at: number): boolean => /^[ \t]*$/.test(text.slice(lineStart(text, at), at));

/**
 * After `at`, past the comments that start on the same line (they belong to what is before), and
 * past the spaces after them when the line ends there.
 */
function afterLineComments(text: string, at: number): number {
  let i = at;
  let end = at;
  for (;;) {
    while (text[i] === ' ' || text[i] === '\t') i++;
    if (text.startsWith('//', i)) {
      let e = text.indexOf('\n', i);
      if (e < 0) e = text.length;
      return text[e - 1] === '\r' ? e - 1 : e;
    }
    if (!text.startsWith('/*', i)) return i >= text.length || text[i] === '\n' || text.startsWith('\r\n', i) ? i : end;
    i = text.indexOf('*/', i + 2) + 2;
    end = i;
  }
}

/** `text[from, to)`, whitespace and comments, ends inside a `//` comment (so `}` cannot follow it). */
function endsInLineComment(text: string, from: number, to: number): boolean {
  let i = from;
  while (i < to) {
    if (text.startsWith('//', i)) {
      const e = text.indexOf('\n', i);
      if (e < 0 || e >= to) return true;
      i = e;
    } else if (text.startsWith('/*', i)) {
      i = text.indexOf('*/', i + 2) + 2;
    } else {
      i++;
    }
  }
  return false;
}

/** Where the line break before the line `at` is on starts (`\r\n` or `\n`); undefined on the first line. */
function breakBefore(text: string, at: number): number | undefined {
  const start = lineStart(text, at);
  if (start === 0) return undefined;
  return text[start - 2] === '\r' ? start - 2 : start - 1;
}

const BLANK_REST = /[ \t]*(?:\r?\n|$)/y;

/** Where the line break after `at` ends, when only spaces come before it; else undefined. */
function endOfBlankRest(text: string, at: number): number | undefined {
  BLANK_REST.lastIndex = at;
  return BLANK_REST.exec(text) ? BLANK_REST.lastIndex : undefined;
}

function pretty(value: unknown, style: JsonStyle, base: string): string {
  return JSON.stringify(value, null, style.indent).split('\n').join(style.eol + base);
}

/** One line, `{"a": 1, "b": [2, 3]}`: for objects written on one line. */
function compact(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map(compact).join(', ')}]`;
  if (isObject(value)) return `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${compact(v)}`).join(', ')}}`;
  return JSON.stringify(value);
}

interface Edit {
  start: number;
  end: number;
  text: string;
}

function applyEdits(text: string, edits: readonly Edit[]): string {
  let out = text;
  for (const e of [...edits].sort((a, b) => b.start - a.start)) out = out.slice(0, e.start) + e.text + out.slice(e.end);
  return out;
}

/**
 * Appends members to an object: after its last member (and the comments on that line), indented
 * like it, or on one line when the object is written on one line. With `keepInner`, an empty
 * object keeps what its braces held (spaces, line breaks, comments) before the new members, so
 * that `deleteMember` gives back the object byte for byte.
 */
function insertMembers(text: string, obj: ObjectNode, entries: readonly [string, unknown][], style: JsonStyle, oneLineFile: boolean, keepInner = false): Edit[] {
  const members = obj.members ?? [];
  const last = members.at(-1);
  const close = obj.end - 1;
  const write = (indent: string): string => entries.map(([k, v]) => `${JSON.stringify(k)}: ${pretty(v, style, indent)}`).join(`,${style.eol}${indent}`);
  const writeCompact = (): string => entries.map(([k, v]) => `${JSON.stringify(k)}: ${compact(v)}`).join(', ');
  if (!last) {
    if (oneLineFile) return [{ start: close, end: close, text: writeCompact() }];
    const base = indentAt(text, obj.start);
    const indent = base + style.indent;
    // `{}` becomes `{<eol><indent>"name": ...<eol><base>}`; `{ }` and `{<eol>  }` keep their inside before it.
    if (keepInner) return [{ start: close, end: close, text: `${style.eol}${indent}${write(indent)}${style.eol}${base}` }];
    if (firstOnLine(text, close)) {
      const inner = indentAt(text, close) + style.indent;
      return [{ start: lineStart(text, close), end: lineStart(text, close), text: `${inner}${write(inner)}${style.eol}` }];
    }
    // `{ }` and `{ /* c */ }`: the spaces before `}` would end a line.
    let from = close;
    while (text[from - 1] === ' ' || text[from - 1] === '\t') from--;
    return [{ start: from, end: close, text: `${style.eol}${indent}${write(indent)}${style.eol}${base}` }];
  }
  const afterLast = last.comma !== undefined ? last.comma + 1 : last.value.end;
  const comma = last.comma === undefined ? ',' : '';
  // A file that ends members with a trailing comma gets one after ours too.
  const trailing = last.comma === undefined ? '' : ',';
  if (!firstOnLine(text, last.keyStart)) {
    return [{ start: afterLast, end: afterLast, text: `${comma} ${writeCompact()}${trailing}` }];
  }
  const indent = indentAt(text, last.keyStart);
  const at = afterLineComments(text, afterLast);
  const added = `${style.eol}${indent}${write(indent)}${trailing}`;
  if (at === afterLast) return [{ start: at, end: at, text: comma + added }];
  return [
    ...(comma ? [{ start: last.value.end, end: last.value.end, text: comma }] : []),
    { start: at, end: at, text: added },
  ];
}

/**
 * Deletes a member with its comma, and its line when it has one of its own. It undoes
 * `insertMembers` (with `keepInner`) byte for byte: the line break before a member that has a
 * line of its own but shares it with what follows goes with it.
 */
function deleteMember(text: string, obj: ObjectNode, index: number): Edit[] {
  const members = obj.members ?? [];
  const m = members[index];
  if (!m) return [];
  const prev = members[index - 1];
  const next = members[index + 1];
  const end = m.comma !== undefined ? m.comma + 1 : m.value.end;
  const close = obj.end - 1;
  const own = firstOnLine(text, m.keyStart);
  // The line break before the member's line, when it can go: what comes before it on its line
  // (whitespace and comments after the previous comma or `{`) does not end in a `//` comment.
  const after = prev?.comma !== undefined ? prev.comma + 1 : obj.start + 1;
  const found = own ? breakBefore(text, m.keyStart) : undefined;
  const lineBreak = found !== undefined && found >= after && !endsInLineComment(text, after, found) ? found : undefined;
  if (!prev && !next) {
    // The only member, on a line of its own, `}` first on the next line: the braces get back what
    // they held before it (`{}` when nothing).
    if (lineBreak !== undefined && /^[ \t]*\r?\n[ \t]*$/.test(text.slice(end, close))) return [{ start: lineBreak, end: close, text: '' }];
    // `{ "x": 1 }`: `{}`.
    if (!own && /^\s*$/.test(text.slice(obj.start + 1, m.keyStart)) && /^\s+$/.test(text.slice(end, close))) {
      return [{ start: obj.start + 1, end: close, text: '' }];
    }
  }
  // The previous member's comma goes when the last member (without a trailing comma) does.
  const prevComma: Edit[] = !next && m.comma === undefined && prev?.comma !== undefined ? [{ start: prev.comma, end: prev.comma + 1, text: '' }] : [];
  const lineEnd = own ? endOfBlankRest(text, afterLineComments(text, end)) : undefined;
  if (lineEnd !== undefined) return [...prevComma, { start: lineStart(text, m.keyStart), end: lineEnd, text: '' }];
  if (next && /^\s*$/.test(text.slice(end, next.keyStart))) return [{ start: m.keyStart, end: next.keyStart, text: '' }];
  // The last member on a line of its own, `}` after it on that line: from the line break before it.
  if (!next && lineBreak !== undefined) return [...prevComma, { start: lineBreak, end, text: '' }];
  if (!next && prev?.comma !== undefined && /^\s*$/.test(text.slice(prev.comma + 1, m.keyStart))) {
    // On one line: `, "x": 1` goes (or ` "x": 1,` when members end with a trailing comma).
    return [m.comma === undefined ? { start: prev.comma, end, text: '' } : { start: prev.comma + 1, end, text: '' }];
  }
  return [...prevComma, { start: m.keyStart, end, text: '' }];
}

/** The member named `key` (refusing one defined twice). */
function member(text: string, file: string, obj: ObjectNode, key: string, where: string): { member: JsonMember; index: number } | undefined {
  const members = obj.members ?? [];
  const found = members.flatMap((m, index) => (m.key === key ? [{ member: m, index }] : []));
  const second = found[1];
  if (second) throw new ConfigFileError(`${file}:${lineOf(text, second.member.keyStart)}: "${where}" is defined twice; change it by hand`);
  return found[0];
}

function rootObject(text: string, file: string): ObjectNode | undefined {
  // Root, servers and our entry: their members are kept; deeper values are only checked.
  const root = parseDocument(text, file, 2);
  if (root === undefined) return undefined;
  if (root.kind !== 'object') throw new ConfigFileError(`${file} is not a JSON object`);
  return root;
}

function asObject(node: JsonNode, file: string, where: string): ObjectNode {
  if (node.kind !== 'object') throw new ConfigFileError(`${file}: "${where}" is not an object`);
  return node;
}

export interface JsonEdit {
  /** The new file, or the old one when nothing changes. */
  content: string;
  action: 'updated' | 'unchanged' | 'removed' | 'absent';
  /** Our entry before and after (undefined: none). */
  before?: unknown;
  after?: unknown;
}

/**
 * Sets `<container>.<name>` to `entry`. In an existing entry only the transport keys change (the
 * ones in `entry` are set, the others removed); `env`, `disabled` and the rest stay as written.
 * Unchanged when the entry would stay the same.
 */
export function upsertJsonServer(text: string, file: string, container: string, name: string, entry: JsonObject): JsonEdit {
  const root = rootObject(text, file);
  const style = styleOf(text);
  if (!root) {
    const value = `${pretty({ [container]: { [name]: entry } }, style, '')}${style.eol}`;
    // A file of comments only: they stay above the new object.
    const content = text.trim() === '' ? value : `${text}${text.endsWith('\n') ? '' : style.eol}${value}`;
    return { content, action: 'updated', after: entry };
  }
  const oneLineFile = (root.members ?? []).length > 0 && !text.slice(root.start, root.end).includes('\n');
  const servers = member(text, file, root, container, container);
  if (!servers) {
    const content = applyEdits(text, insertMembers(text, root, [[container, { [name]: entry }]], style, oneLineFile));
    return { content, action: 'updated', after: entry };
  }
  const serversNode = asObject(servers.member.value, file, container);
  const existing = member(text, file, serversNode, name, `${container}.${name}`);
  if (!existing) {
    // Uninstall deletes it again; keepInner makes that give back the container as it was.
    const content = applyEdits(text, insertMembers(text, serversNode, [[name, entry]], style, oneLineFile, true));
    return { content, action: 'updated', after: entry };
  }
  const where = `${container}.${name}`;
  const start = asObject(existing.member.value, file, where).start;
  const before = toValue(text, file, existing.member.value);
  // Edits inside our entry, one at a time; the entry (small) is scanned again after each.
  let current = text;
  const entryNode = (): ObjectNode => asObject(parseAt(current, file, start), file, where);
  for (;;) {
    const node = entryNode();
    const extra = (node.members ?? []).findIndex((m) => TRANSPORT_KEYS.has(m.key) && !Object.hasOwn(entry, m.key));
    if (extra < 0) break;
    current = applyEdits(current, deleteMember(current, node, extra));
  }
  const node = entryNode();
  const missing: [string, unknown][] = [];
  const edits: Edit[] = [];
  for (const [key, value] of Object.entries(entry)) {
    const found = member(current, file, node, key, `${where}.${key}`)?.member;
    if (!found) {
      missing.push([key, value]);
    } else if (!isDeepStrictEqual(toValue(current, file, found.value), value)) {
      const multiline = current.slice(found.value.start, found.value.end).includes('\n');
      edits.push({ start: found.value.start, end: found.value.end, text: multiline ? pretty(value, style, indentAt(current, found.keyStart)) : compact(value) });
    }
  }
  current = applyEdits(current, edits);
  if (missing.length) current = applyEdits(current, insertMembers(current, entryNode(), missing, style, oneLineFile));
  if (current === text) return { content: text, action: 'unchanged', before, after: before };
  return { content: current, action: 'updated', before, after: toValue(current, file, entryNode()) };
}

/** Deletes `<container>.<name>`, leaving the container (even empty) and everything else. */
export function removeJsonServer(text: string, file: string, container: string, name: string): JsonEdit {
  const root = rootObject(text, file);
  const servers = root && member(text, file, root, container, container);
  if (!servers) return { content: text, action: 'absent' };
  const serversNode = asObject(servers.member.value, file, container);
  const existing = member(text, file, serversNode, name, `${container}.${name}`);
  if (!existing) return { content: text, action: 'absent' };
  const before = toValue(text, file, existing.member.value);
  return { content: applyEdits(text, deleteMember(text, serversNode, existing.index)), action: 'removed', before };
}

/**
 * Lines that show an entry without leaking what the user put in it: keys the installer owns are
 * shown in full, every other key's value as `(kept)`.
 */
export function describeJsonEntry(entry: unknown, owned: ReadonlySet<string>): string[] {
  if (!isObject(entry)) return [JSON.stringify(entry) ?? 'undefined'];
  const shown = Object.fromEntries(Object.entries(entry).map(([k, v]) => [k, owned.has(k) ? v : '(kept)']));
  return JSON.stringify(shown, null, 2).split('\n');
}
