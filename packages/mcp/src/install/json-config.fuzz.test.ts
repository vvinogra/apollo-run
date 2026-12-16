// Seeded random JSONC documents through the JSON editor, checked against an independent reference
// parser: install sets our entry and changes nothing else, is idempotent, and uninstall gives back
// the file it started from byte for byte. The seed is fixed, so a failure reproduces.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { isDeepStrictEqual } from 'node:util';
import { ConfigFileError, removeJsonServer, upsertJsonServer } from './json-config.js';

const F = 'fuzz.json';
const NAME = 'apollo';
const CASES = 2000;
const TRANSPORT = new Set(['type', 'command', 'args', 'url', 'httpUrl', 'serverUrl', 'headers', 'transport']);

// ---- Reference JSONC parser: values with spans, and the comments it passed.

interface RefNode {
  start: number;
  end: number;
  value: unknown;
  members?: { key: string; keyStart: number; node: RefNode }[];
}

function refParse(text: string): { root?: RefNode; comments: string[] } {
  let i = 0;
  const comments: string[] = [];
  const ws = (): void => {
    for (;;) {
      const c = text[i];
      if (c === ' ' || c === '\t' || c === '\n' || c === '\r') {
        i++;
      } else if (c === '/' && text[i + 1] === '/') {
        const s = i;
        while (i < text.length && text[i] !== '\n') i++;
        comments.push(text.slice(s, i));
      } else if (c === '/' && text[i + 1] === '*') {
        const e = text.indexOf('*/', i + 2);
        if (e < 0) throw new Error('unterminated comment');
        comments.push(text.slice(i, e + 2));
        i = e + 2;
      } else {
        return;
      }
    }
  };
  const str = (): string => {
    const s = i++;
    for (;;) {
      if (i >= text.length) throw new Error('unterminated string');
      const c = text[i] ?? '';
      if (c === '"') break;
      if (c.charCodeAt(0) < 0x20) throw new Error('control character');
      i += c === '\\' ? 2 : 1;
    }
    i++;
    return JSON.parse(text.slice(s, i)) as string;
  };
  const val = (): RefNode => {
    const start = i;
    const c = text[i];
    if (c === '{') {
      i++;
      ws();
      const members: NonNullable<RefNode['members']> = [];
      const obj: Record<string, unknown> = {};
      while (text[i] !== '}') {
        if (text[i] !== '"') throw new Error(`a key expected at ${i}`);
        const keyStart = i;
        const key = str();
        ws();
        if (text[i++] !== ':') throw new Error('":" expected');
        ws();
        const node = val();
        Object.defineProperty(obj, key, { value: node.value, enumerable: true, writable: true, configurable: true });
        members.push({ key, keyStart, node });
        ws();
        if (text[i] === ',') {
          i++;
          ws();
        } else if (text[i] !== '}') {
          throw new Error(`"," or "}" expected at ${i}`);
        }
      }
      i++;
      return { start, end: i, value: obj, members };
    }
    if (c === '[') {
      i++;
      ws();
      const items: unknown[] = [];
      while (text[i] !== ']') {
        if (i >= text.length) throw new Error('unexpected end');
        items.push(val().value);
        ws();
        if (text[i] === ',') {
          i++;
          ws();
        } else if (text[i] !== ']') {
          throw new Error('"," or "]" expected');
        }
      }
      i++;
      return { start, end: i, value: items };
    }
    if (c === '"') {
      const value = str();
      return { start, end: i, value };
    }
    const m = /^-?(?:0|[1-9]\d*)(?:\.\d+)?(?:[eE][+-]?\d+)?/.exec(text.slice(i));
    if (m) {
      i += m[0].length;
      return { start, end: i, value: Number(m[0]) };
    }
    for (const [word, value] of [['true', true], ['false', false], ['null', null]] as const) {
      if (text.startsWith(word, i)) {
        i += word.length;
        return { start, end: i, value };
      }
    }
    throw new Error(`unexpected ${JSON.stringify(c)} at ${i}`);
  };
  ws();
  if (i >= text.length) return { comments };
  const root = val();
  ws();
  if (i < text.length) throw new Error('text after the value');
  return { root, comments };
}

// ---- Generator.

let seed = 20261214;
/** mulberry32: a small seeded PRNG, so every run sees the same documents. */
function rnd(): number {
  seed = (seed + 0x6d2b79f5) | 0;
  let t = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}
const pick = <T>(items: readonly T[]): T => items[Math.floor(rnd() * items.length)] as T;
const chance = (p: number): boolean => rnd() < p;
const upTo = (n: number): number => Math.floor(rnd() * n);

let eol = '\n';
const STRING_PARTS = ['a', 'Z', ' ', '{', '}', '[', ']', '\\"', '\\\\', '//', '/*', '*/', ',', ':', '\\u00e9', '\\uD83D\\uDE00', '\\n', '\\/', 'é', '😀', '\u2028', '#', "'", '\\t', '\\u0022', '\\u005c'];
const NUMBERS = ['0', '-0.0', '12345678901234567890123', '1e400', '9007199254740993', '1.5e-3', '-7', '3.14'];
const LINE_COMMENTS = ['// c', '// "quoted" {', '// */ odd', '//', '// mcpServers', '// , trailing'];
const BLOCK_COMMENTS = ['/* c */', '/* "q" { } */', '/**/', '/* // inner */', '/* multi\nline */', '/***/', '/* , */'];

const genString = (): string => `"${Array.from({ length: upTo(5) }, () => pick(STRING_PARTS)).join('')}"`;

/** Whitespace, line breaks and comments, as JSONC allows between tokens. */
function trivia(): string {
  let s = '';
  for (let n = upTo(3); n > 0; n--) {
    const r = rnd();
    if (r < 0.35) s += pick([' ', '  ', '\t']);
    else if (r < 0.7) s += eol + pick(['', '  ', '    ', '\t']);
    else if (r < 0.85) s += pick(BLOCK_COMMENTS).replace('\n', eol);
    else s += pick(LINE_COMMENTS) + eol + pick(['', '  ']);
  }
  return s;
}

function genValue(depth: number): string {
  const r = rnd();
  if (depth < 3 && r < 0.25) return genObject(depth + 1, []);
  if (depth < 3 && r < 0.4) return genArray(depth + 1);
  if (r < 0.65) return genString();
  if (r < 0.85) return pick(NUMBERS);
  return pick(['true', 'false', 'null']);
}

function genArray(depth: number): string {
  const items = Array.from({ length: upTo(4) }, () => genValue(depth));
  if (!items.length) return `[${trivia()}]`;
  return `[${trivia()}${items.map((item) => item + trivia()).join(`,${trivia()}`)}${chance(0.2) ? `,${trivia()}` : ''}]`;
}

function genObject(depth: number, forced: readonly [string, string][]): string {
  const members: [string, string][] = Array.from({ length: upTo(4) }, () => [genString(), genValue(depth)]);
  for (const f of forced) members.splice(upTo(members.length + 1), 0, f);
  if (!members.length) return `{${trivia()}}`;
  const body = members.map(([k, v]) => `${k}${trivia()}:${trivia()}${v}${trivia()}`).join(`,${trivia()}`);
  return `{${trivia()}${body}${chance(0.25) ? `,${trivia()}` : ''}}`;
}

/** An existing entry: some transport keys and some of the user's own (rarely not an object, or a key twice). */
function genEntry(): string {
  if (chance(0.05)) return pick(['"x"', 'null', '[]', '1']);
  const keys: [string, string][] = [];
  for (const k of ['type', 'command', 'args', 'url', 'headers', 'env', 'disabled', 'transport']) {
    if (!chance(0.4)) continue;
    const v = k === 'args' ? genArray(3) : k === 'env' || k === 'headers' ? genObject(3, []) : k === 'disabled' ? pick(['true', 'false']) : genString();
    keys.push([`"${k}"`, v]);
  }
  const first = keys[0];
  if (first && chance(0.05)) keys.push(first);
  return genObject(3, keys);
}

type Kind = 'nonobject' | 'empty' | 'nocontainer' | 'container' | 'container-nonobject' | 'entry' | 'dupentry' | 'dupcontainer';

function genDoc(container: string): { kind: Kind; text: string } {
  eol = chance(0.3) ? '\r\n' : '\n';
  const r = rnd();
  if (r < 0.04) return { kind: 'nonobject', text: trivia() + genArray(1) + trivia() };
  if (r < 0.06) return { kind: 'empty', text: trivia() };
  const forced: [string, string][] = [];
  let kind: Kind = 'nocontainer';
  if (chance(0.85)) {
    if (chance(0.05)) {
      kind = 'container-nonobject';
      forced.push([`"${container}"`, pick(['[]', 'null', '"x"', '1'])]);
    } else {
      const inner: [string, string][] = [];
      const er = rnd();
      kind = 'container';
      if (er < 0.45) {
        kind = 'entry';
        inner.push([pick([`"${NAME}"`, `"${NAME}"`, '"app\\u006flo"']), genEntry()]);
      } else if (er < 0.5) {
        kind = 'dupentry';
        inner.push([`"${NAME}"`, genEntry()], [`"${NAME}"`, genEntry()]);
      }
      forced.push([`"${container}"`, genObject(2, inner)]);
      if (chance(0.03)) {
        kind = 'dupcontainer';
        forced.push([`"${container}"`, '{}']);
      }
    }
  }
  return { kind, text: trivia() + genObject(1, forced) + trivia() };
}

const ENTRIES: Record<string, unknown>[] = [
  { type: 'stdio', command: '/usr/bin/node', args: ['/opt/apollo/bin.js', 'mcp', 'serve'] },
  { command: 'C:\\Program Files\\nodejs\\node.exe', args: ['C:\\Users\\a b\\apollo\\bin.js', 'mcp', 'serve', '--workspace', '${workspaceFolder}'] },
  { type: 'stdio', command: '/h/"q"/é😀/node', args: [] },
];

/** `small`'s characters appear in `big` in order. */
function subsequence(small: string, big: string): boolean {
  let j = 0;
  for (let k = 0; k < big.length && j < small.length; k++) if (big[k] === small[j]) j++;
  return j === small.length;
}

const record = (v: unknown): Record<string, unknown> => (typeof v === 'object' && v !== null && !Array.isArray(v) ? (v as Record<string, unknown>) : {});

/** The document's value without our entry (the container kept, even empty). */
function withoutEntry(value: unknown, container: string): unknown {
  const copy = structuredClone(record(value));
  const servers = copy[container];
  if (typeof servers === 'object' && servers !== null) delete (servers as Record<string, unknown>)[NAME];
  return copy;
}

test(`JSONC editor: ${CASES} seeded random documents keep everything but our entry, and uninstall is exact`, () => {
  const seen = new Map<Kind, number>();
  for (let n = 0; n < CASES; n++) {
    const container = chance(0.5) ? 'mcpServers' : 'servers';
    const entry = pick(ENTRIES);
    const { kind, text } = genDoc(container);
    seen.set(kind, (seen.get(kind) ?? 0) + 1);
    const why = (what: string): string => `case ${n} (${kind}): ${what}\n${JSON.stringify(text)}`;
    const original = refParse(text);
    const existing = original.root?.members?.find((m) => m.key === container)?.node.members?.find((m) => m.key === NAME)?.node;

    let installed: ReturnType<typeof upsertJsonServer>;
    try {
      installed = upsertJsonServer(text, F, container, NAME, entry);
    } catch (err) {
      assert.ok(err instanceof ConfigFileError, why(`threw ${String(err)}`));
      // Refused: a root or container that is not an object, a key we edit defined twice, or an
      // entry that is not an object (or has a key twice).
      const entryProblem = existing !== undefined && (!existing.members || new Set(existing.members.map((m) => m.key)).size !== existing.members.length);
      assert.ok(['nonobject', 'container-nonobject', 'dupentry', 'dupcontainer'].includes(kind) || entryProblem, why(`refused: ${err.message}`));
      continue;
    }
    assert.ok(!['nonobject', 'container-nonobject', 'dupentry', 'dupcontainer'].includes(kind), why('should have been refused'));

    // Our entry is set (an existing one keeps the user's own keys); everything else is as it was.
    const after = refParse(installed.content);
    const expected = kind === 'entry' ? { ...Object.fromEntries(Object.entries(record(existing?.value)).filter(([k]) => !TRANSPORT.has(k) || k in entry)), ...entry } : entry;
    assert.deepEqual(record(record(after.root?.value)[container])[NAME], expected, why('the entry after install'));
    const others = record(withoutEntry(after.root?.value, container));
    if (kind === 'nocontainer' || kind === 'empty') delete others[container];
    assert.deepEqual(others, withoutEntry(original.root?.value, container), why('other content changed on install'));
    if (kind === 'entry' && existing) {
      // Only bytes inside our entry's value changed.
      const tail = text.length - existing.end;
      assert.equal(installed.content.slice(0, existing.start), text.slice(0, existing.start), why('bytes before the entry changed'));
      assert.equal(installed.content.slice(installed.content.length - tail), text.slice(existing.end), why('bytes after the entry changed'));
    } else {
      // Only added: every byte of the original that is not whitespace is still there, in order.
      const solid = (s: string): string => s.replace(/[ \t\r\n]/g, '');
      assert.ok(subsequence(solid(text), solid(installed.content)), why('install deleted text'));
      for (const c of original.comments) assert.ok(installed.content.includes(c), why(`comment lost: ${c}`));
    }
    assert.equal(upsertJsonServer(installed.content, F, container, NAME, entry).action, 'unchanged', why('install is not idempotent'));

    // Uninstall: the entry goes; a file that had none is back byte for byte.
    const removed = removeJsonServer(installed.content, F, container, NAME);
    assert.equal(removed.action, 'removed', why('uninstall after install'));
    const left = refParse(removed.content);
    assert.equal(record(record(left.root?.value)[container])[NAME], undefined, why('entry left after uninstall'));
    if (kind === 'container') assert.equal(removed.content, text, why(`uninstall is not exact:\n${JSON.stringify(installed.content)}\n${JSON.stringify(removed.content)}`));
    if (kind === 'entry') {
      // Removing the user's own entry only deletes text, keeps the rest, and does what removing ours does.
      const direct = removeJsonServer(text, F, container, NAME);
      assert.ok(isDeepStrictEqual(refParse(direct.content).root?.value, withoutEntry(original.root?.value, container)), why('uninstall changed other content'));
      assert.ok(subsequence(direct.content, text), why('uninstall added text'));
      assert.equal(removed.content, direct.content, why('uninstall after install differs from uninstall'));
    }
  }
  // The generator reaches every kind of document.
  assert.deepEqual([...seen.keys()].sort(), ['container', 'container-nonobject', 'dupcontainer', 'dupentry', 'empty', 'entry', 'nocontainer', 'nonobject']);
});
