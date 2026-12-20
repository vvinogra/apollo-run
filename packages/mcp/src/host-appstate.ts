/**
 * `get_app_state`: read, never write, the host session app's own data, through the driver's
 * listAppData / readAppData (Android `run-as`, a debuggable build only; the iOS simulator's data
 * container). Four kinds: `files` lists a path, `prefs` reads shared preferences (Android
 * `shared_prefs/*.xml`) or the app's preferences plist (iOS `Library/Preferences/<bundle>.plist`)
 * as keys and values, `file` reads a text file (capped), `db` copies a SQLite database (and its
 * `-wal`) to a private temp file and runs one read-only query on it (opened read-only; only a
 * single SELECT, WITH or `PRAGMA table_info`, run in a child process with a timeout and a SQLite
 * heap limit: host-appstate-sqlite.ts). Every value goes through the call's scrub, then maskTokens;
 * the value of a key or column that names a secret is masked whole (for a query column: its output
 * name or the table column it comes from; an expression column, which has no table column, when
 * the query names a secret anywhere), and so is every value of a row whose key or name cell names
 * a secret (a key/value table such as AsyncStorage's `catalystLocalStorage`). A text file's XML
 * entries named by a secret (`<string name="auth_token">`, a plist's `<key>refreshToken</key>`)
 * are masked too (maskXmlSecrets).
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { AppDataError, parsePlist, type AppDataEntry, type Driver, type Platform, type PlistValue } from '@apollo-run/devices';
import { CommandNotAllowed, PathEscapeError, REDACTED } from '@apollo-run/security';
import { HostRefusal } from './host.js';
import { runSqliteQuery, type SqliteCell, type SqliteColumn } from './host-appstate-sqlite.js';
import { isSecretKey, maskTokens } from './host-logs.js';

export const APP_STATE_KINDS = ['files', 'prefs', 'file', 'db'] as const;
export type AppStateKind = (typeof APP_STATE_KINDS)[number];
export const DEFAULT_APP_STATE_BYTES = 64 * 1024;
export const MAX_APP_STATE_BYTES = 1024 * 1024;
/** The largest database (or its -wal) copied for a query. */
export const MAX_DB_BYTES = 64 * 1024 * 1024;
export const DEFAULT_DB_ROWS = 50;
export const MAX_DB_ROWS = 200;
/** The longest value or cell returned; longer ones are cut (after masking). */
export const MAX_VALUE_CHARS = 1000;
/** At most this many preference files are read when `prefs` names none (Android). */
const MAX_PREF_FILES = 20;
const MAX_PREF_FILE_BYTES = 256 * 1024;

export interface AppStateRequest {
  kind: AppStateKind;
  path?: string;
  query?: string;
  maxBytes?: number;
  maxRows?: number;
}

export interface AppStateResult {
  app: string;
  platform: Platform;
  kind: AppStateKind;
  /** The path read or listed, relative to the app's data directory. */
  path: string;
  entries: AppDataEntry[] | null;
  values: { file: string; key: string; type: string; value: string | null }[] | null;
  text: string | null;
  columns: string[] | null;
  rows: (string | number | null)[][] | null;
  truncated: boolean;
  note: string | null;
  /** For a cut result (`truncated`): which of get_app_state's own parameters gets the rest; else null. */
  more: string | null;
}

/** Runs a driver call of the tool call (HostSessions.#device). */
export type DeviceCall = <T>(run: (signal: AbortSignal) => Promise<T>) => Promise<T>;

interface Ctx {
  app: string;
  platform: Platform;
  list(p: string): Promise<AppDataEntry[]>;
  read(p: string, maxBytes: number): Promise<{ data: Uint8Array; truncated: boolean }>;
  mask(text: string): string;
  signal: AbortSignal | undefined;
  /** Whether the app has a running process: null when the driver cannot tell. */
  running(): Promise<boolean | null>;
}

/** `value` through the scrub and maskTokens, cut to MAX_VALUE_CHARS; masked whole when `key` names a secret. */
function maskValue(mask: (t: string) => string, key: string, value: string): string {
  if (isSecretKey(key) && value !== '') return REDACTED;
  const masked = maskTokens(mask(value));
  return masked.length > MAX_VALUE_CHARS ? `${masked.slice(0, MAX_VALUE_CHARS)}…` : masked;
}

/** Read the session app's data (see the top of this file). Refusals are HostRefusal. */
export async function readAppState(
  driver: Driver,
  platform: Platform,
  app: string,
  req: AppStateRequest,
  mask: (text: string) => string,
  device: DeviceCall,
  signal?: AbortSignal,
): Promise<AppStateResult> {
  const list = driver.listAppData?.bind(driver);
  const read = driver.readAppData?.bind(driver);
  if (!list || !read) {
    throw new HostRefusal(
      `get_app_state is not supported on this device (${driver.device.kind} ${platform}): it reads an Android app with run-as or an iOS simulator's app data container; a real iPhone's app data cannot be read`,
    );
  }
  const ctx: Ctx = {
    app,
    platform,
    list: (p) => device((s) => list(app, p, s)),
    read: (p, maxBytes) => device((s) => read(app, p, { maxBytes, signal: s })),
    mask,
    signal,
    running: async () => {
      const pids = driver.appProcessIds?.bind(driver);
      if (!pids) return null;
      const found = await device((s) => pids(app, s)).catch(() => null);
      return found === null ? null : found.length > 0;
    },
  };
  try {
    switch (req.kind) {
      case 'files': return await files(ctx, req.path ?? '.');
      case 'prefs': return await prefs(ctx, req.path);
      case 'file': return await textFile(ctx, req);
      case 'db': return await database(ctx, req);
    }
  } catch (err) {
    throw refusalOf(err, app);
  }
}

function refusalOf(err: unknown, app: string): unknown {
  if (err instanceof AppDataError) {
    if (err.reason === 'not_debuggable') {
      return new HostRefusal(
        `get_app_state needs a debuggable build of ${app}: Android's run-as refuses a release build. Install a debug build (install_app) and try again`,
      );
    }
    return new HostRefusal(err.message);
  }
  if (err instanceof CommandNotAllowed || err instanceof PathEscapeError) {
    return new HostRefusal(`${err.message.replace(/^command not allowed: /, '')}; paths are relative to the app's data directory`);
  }
  return err;
}

function result(ctx: Ctx, kind: AppStateKind, p: string, part: Partial<AppStateResult>): AppStateResult {
  return { app: ctx.app, platform: ctx.platform, kind, path: p, entries: null, values: null, text: null, columns: null, rows: null, truncated: false, note: null, more: null, ...part };
}

async function files(ctx: Ctx, p: string): Promise<AppStateResult> {
  const entries = (await ctx.list(p)).map((e) => ({ ...e, name: ctx.mask(e.name) }));
  return result(ctx, 'files', p, { entries, note: entries.length === 0 ? 'empty' : null });
}

/** `name`, `name.xml`, or `shared_prefs/name.xml` → `shared_prefs/name.xml` (Android); `.plist` under Library/Preferences (iOS). */
function prefsFile(platform: Platform, name: string): string {
  const dir = platform === 'android' ? 'shared_prefs' : 'Library/Preferences';
  const ext = platform === 'android' ? '.xml' : '.plist';
  let base = name.startsWith(`${dir}/`) ? name.slice(dir.length + 1) : name;
  if (base.endsWith(ext)) base = base.slice(0, -ext.length);
  return `${dir}/${base}${ext}`;
}

async function prefs(ctx: Ctx, name: string | undefined): Promise<AppStateResult> {
  const files: string[] = [];
  let entries: AppDataEntry[] | null = null;
  let truncated = false;
  const more: string[] = [];
  if (name !== undefined) files.push(prefsFile(ctx.platform, name));
  else if (ctx.platform === 'ios') files.push(prefsFile('ios', ctx.app));
  else {
    entries = await ctx.list('shared_prefs').catch((err: unknown) => {
      if (err instanceof AppDataError && err.reason === 'not_found') return [];
      throw err;
    });
    const xml = entries.filter((e) => e.type === 'file' && e.name.endsWith('.xml')).map((e) => `shared_prefs/${e.name}`);
    truncated = xml.length > MAX_PREF_FILES;
    if (truncated) more.push(`only the first ${MAX_PREF_FILES} of ${xml.length} preferences files were read: pass path to read one (entries lists them)`);
    files.push(...xml.slice(0, MAX_PREF_FILES));
  }
  const values: NonNullable<AppStateResult['values']> = [];
  const skipped: string[] = [];
  for (const file of files) {
    let read: { data: Uint8Array; truncated: boolean };
    try {
      read = await ctx.read(file, MAX_PREF_FILE_BYTES);
    } catch (err) {
      // Every file of the directory: one that cannot be read (an odd name, gone, a link) is left out, not the call.
      if (name !== undefined || !(err instanceof AppDataError || err instanceof CommandNotAllowed || err instanceof PathEscapeError)) throw err;
      skipped.push(ctx.mask(file.slice(file.lastIndexOf('/') + 1)));
      continue;
    }
    if (read.truncated) {
      if (ctx.platform === 'ios') {
        throw new HostRefusal(`${ctx.mask(file)} is larger than ${MAX_PREF_FILE_BYTES / 1024} KiB, and a cut plist cannot be parsed; kind "files" lists its size`);
      }
      truncated = true;
      more.push(`${ctx.mask(file)} is larger than ${MAX_PREF_FILE_BYTES / 1024} KiB and was cut: read it with kind "file" (maxBytes up to ${MAX_APP_STATE_BYTES})`);
    }
    const pairs = ctx.platform === 'android' ? parseSharedPrefs(Buffer.from(read.data).toString('utf8')) : plistPairsOrRefuse(Buffer.from(read.data), ctx.mask(file));
    const shown = ctx.mask(file.slice(file.lastIndexOf('/') + 1));
    for (const { key, type, value } of pairs) {
      values.push({ file: shown, key: ctx.mask(key), type, value: value === null ? null : maskValue(ctx.mask, key, value) });
    }
  }
  const p = files.length === 1 ? files[0]! : ctx.platform === 'android' ? 'shared_prefs' : 'Library/Preferences';
  const notes = [files.length === 0 ? 'no shared preferences files' : values.length === 0 ? 'no values' : null];
  if (skipped.length) notes.push(`left out ${skipped.length} file${skipped.length > 1 ? 's' : ''} that could not be read: ${skipped.slice(0, 10).join(', ')}${skipped.length > 10 ? ', …' : ''}`);
  const note = notes.filter((n) => n !== null).join('; ') || null;
  return result(ctx, 'prefs', p, { values, entries: entries?.map((e) => ({ ...e, name: ctx.mask(e.name) })) ?? null, truncated, note, more: more.join('; ') || null });
}

const XML_ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'" };

function xmlText(s: string): string {
  return s.replace(/&(#x[0-9a-fA-F]{1,6}|#\d{1,7}|amp|lt|gt|quot|apos);/g, (m, e: string) => {
    if (e.startsWith('#x')) return safeCodePoint(Number.parseInt(e.slice(2), 16), m);
    if (e.startsWith('#')) return safeCodePoint(Number.parseInt(e.slice(1), 10), m);
    return XML_ENTITIES[e] ?? m;
  });
}

function safeCodePoint(n: number, fallback: string): string {
  return Number.isInteger(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : fallback;
}

const PREF_ENTRY = /<(string|boolean|int|long|float|null|set)\s+name="([^"]*)"(?:\s+value="([^"]*)")?\s*(?:\/>|>([\s\S]*?)<\/\1>)/g;

/** Keys and values of an Android SharedPreferences XML file (`<map><string name="k">v</string>...`). */
export function parseSharedPrefs(xml: string): { key: string; type: string; value: string | null }[] {
  const out: { key: string; type: string; value: string | null }[] = [];
  for (const m of xml.matchAll(PREF_ENTRY)) {
    const [, type, rawKey, attr, body] = m;
    const key = xmlText(rawKey!);
    if (type === 'null') out.push({ key, type, value: null });
    else if (type === 'string') out.push({ key, type, value: xmlText(body ?? '') });
    else if (type === 'set') out.push({ key, type, value: JSON.stringify([...(body ?? '').matchAll(/<string>([\s\S]*?)<\/string>/g)].map((s) => xmlText(s[1]!))) });
    else out.push({ key, type: type!, value: xmlText(attr ?? '') });
  }
  return out;
}

/** Top-level keys and values of a (binary or XML) plist; nested values as JSON. */
export function plistPairs(buf: Buffer): { key: string; type: string; value: string | null }[] {
  const root = parsePlist(buf);
  if (root === null || typeof root !== 'object' || Array.isArray(root) || root instanceof Date || Buffer.isBuffer(root)) {
    return [{ key: '(root)', type: plistType(root), value: plistString(root) }];
  }
  return Object.entries(root).map(([key, v]) => ({ key, type: plistType(v), value: plistString(v) }));
}

function plistPairsOrRefuse(buf: Buffer, shown: string): { key: string; type: string; value: string | null }[] {
  try {
    return plistPairs(buf);
  } catch (err) {
    throw new HostRefusal(`${shown} could not be read as a plist: ${(err as Error).message.split('\n')[0]}`);
  }
}

function plistType(v: PlistValue): string {
  if (v === null) return 'null';
  if (Array.isArray(v)) return 'array';
  if (v instanceof Date) return 'date';
  if (Buffer.isBuffer(v)) return 'data';
  return typeof v === 'object' ? 'dict' : typeof v;
}

function plistString(v: PlistValue): string | null {
  if (v === null) return null;
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'boolean') return String(v);
  if (v instanceof Date) return v.toISOString();
  if (Buffer.isBuffer(v)) return `<${v.length} bytes>`;
  return JSON.stringify(v, (_k, x: unknown) => (Buffer.isBuffer(x) || (x && typeof x === 'object' && (x as { type?: unknown }).type === 'Buffer') ? '<data>' : x));
}

// A tag: `<name ...>`, `</name>` or `<name .../>`, whose quoted attribute values may hold `>`
// (`<string foo="q>" name="password">`); or a whole `<![CDATA[ ... ]]>` section (to its end, or the
// end of the text), which is text of the element it is in, never tags. A tag attempt stops at the
// next `<` (a quoted value holds none, as XML requires) and a CDATA section is consumed once, so a
// scan of the whole text is linear. `<!-- -->` and `<?xml ?>` are not tags (text).
const XML_TAG = /<!\[CDATA\[[\s\S]*?(?:\]\]>|$)|<(\/?)([A-Za-z_][\w:.-]{0,127})((?:[^<>"']|"[^"<]*"|'[^'<]*')*?)(\/?)>/g;
/** Text with its CDATA sections unwrapped and entities decoded outside them. */
const xmlTextOf = (s: string): string =>
  s.split(/(<!\[CDATA\[[\s\S]*?(?:\]\]>|$))/).map((part, i) => (i % 2 === 1 ? part.slice(9).replace(/\]\]>$/, '') : xmlText(part))).join('');
const XML_ATTR = /([A-Za-z_][\w:.-]{0,63})\s*=\s*(?:"([^"]*)"|'([^']*)')/g;

function xmlAttrs(attrs: string): Map<string, { value: string; start: number; end: number }> {
  const out = new Map<string, { value: string; start: number; end: number }>();
  for (const m of attrs.matchAll(XML_ATTR)) {
    const value = m[2] ?? m[3] ?? '';
    const start = m.index + m[0].length - value.length - 1;
    out.set(m[1]!, { value, start, end: start + value.length });
  }
  return out;
}

/** `t` with its non-blank part replaced by REDACTED (blank text stays). */
function redactText(t: string): string {
  const from = t.search(/\S/);
  if (from < 0) return t;
  return `${t.slice(0, from)}${REDACTED}${t.slice(t.trimEnd().length)}`;
}

/**
 * Masks the values of XML entries named by a secret, in any text: an element whose `name`
 * attribute names one (Android SharedPreferences `<string name="auth_token">v</string>`,
 * `<long name="token" value="1"/>`, a `<set>`), and the element after a plist
 * `<key>refreshToken</key>` (a `<string>`, `<data>`, or a whole `<dict>` / `<array>`). The text
 * and `value` attributes inside such an element are replaced, a CDATA section with them; an
 * element left open at the end (a file cut by maxBytes) is masked to the end. Linear in the text.
 */
export function maskXmlSecrets(text: string): string {
  if (!text.includes('<')) return text;
  let out = '';
  let last = 0;
  /** Inside a secret element: its name and nesting depth (0: outside). */
  let secretTag = '';
  let depth = 0;
  let keyStart = -1;
  let nextIsSecret = false;
  /** Copy the tag at `at` with its value attribute masked. */
  const maskValueAttr = (at: number, tag: string, attrs: string, attrsAt: number): void => {
    const v = xmlAttrs(attrs).get('value');
    if (!v || v.value === '') return;
    out += text.slice(last, at) + tag.slice(0, attrsAt + v.start) + REDACTED + tag.slice(attrsAt + v.end);
    last = at + tag.length;
  };
  for (const m of text.matchAll(XML_TAG)) {
    // A CDATA section is text: copied, or masked with the text around it inside a secret element.
    if (m[2] === undefined) continue;
    const [tag, close, name, attrs, selfClose] = m as unknown as [string, string, string, string, string];
    const at = m.index;
    const attrsAt = 1 + close.length + name.length;
    if (depth > 0) {
      out += redactText(text.slice(last, at));
      last = at;
      if (close && name === secretTag) depth--;
      else if (!close && !selfClose && name === secretTag) depth++;
      if (!close) maskValueAttr(at, tag, attrs, attrsAt);
      if (last === at) {
        out += tag;
        last = at + tag.length;
      }
      continue;
    }
    if (name === 'key' && !selfClose) {
      if (!close) keyStart = at + tag.length;
      else if (keyStart >= 0) {
        nextIsSecret = isSecretKey(xmlTextOf(text.slice(keyStart, at)));
        keyStart = -1;
      }
      continue;
    }
    if (close) continue;
    const named = xmlAttrs(attrs).get('name');
    const secret = nextIsSecret || (named !== undefined && isSecretKey(xmlText(named.value)));
    nextIsSecret = false;
    if (!secret) continue;
    maskValueAttr(at, tag, attrs, attrsAt);
    if (!selfClose) {
      out += text.slice(last, at + tag.length);
      last = at + tag.length;
      secretTag = name;
      depth = 1;
    }
  }
  if (depth > 0) {
    out += redactText(text.slice(last));
    last = text.length;
  }
  return out + text.slice(last);
}

async function textFile(ctx: Ctx, req: AppStateRequest): Promise<AppStateResult> {
  if (req.path === undefined) throw new HostRefusal('kind "file" needs path (relative to the app\'s data directory; kind "files" lists it)');
  const maxBytes = Math.min(req.maxBytes ?? DEFAULT_APP_STATE_BYTES, MAX_APP_STATE_BYTES);
  const read = await ctx.read(req.path, maxBytes);
  const buf = Buffer.from(read.data);
  if (buf.subarray(0, 8192).includes(0) || buf.subarray(0, 8).toString('latin1') === 'bplist00') {
    if (buf.subarray(0, 8).toString('latin1') === 'bplist00') {
      if (read.truncated) {
        throw new HostRefusal(`${ctx.mask(req.path)} is a binary plist larger than maxBytes (${maxBytes}), and a cut plist cannot be parsed; raise maxBytes (at most ${MAX_APP_STATE_BYTES})`);
      }
      const values = plistPairsOrRefuse(buf, ctx.mask(req.path)).map(({ key, type, value }) => ({ file: ctx.mask(path.posix.basename(req.path!)), key: ctx.mask(key), type, value: value === null ? null : maskValue(ctx.mask, key, value) }));
      return result(ctx, 'file', req.path, { values, truncated: read.truncated, note: 'a binary plist: its top-level keys are in values' });
    }
    const sqlite = buf.subarray(0, 16).toString('latin1') === 'SQLite format 3\0';
    return result(ctx, 'file', req.path, { truncated: read.truncated, note: `a binary file (${buf.length}${read.truncated ? '+' : ''} bytes)${sqlite ? ': a SQLite database, read it with kind "db"' : ''}` });
  }
  const text = maskXmlSecrets(buf.toString('utf8')).split('\n').map((line) => maskTokens(ctx.mask(line))).join('\n');
  const more = !read.truncated
    ? null
    : maxBytes < MAX_APP_STATE_BYTES
      ? `the file is longer than maxBytes (${maxBytes}): raise maxBytes (at most ${MAX_APP_STATE_BYTES})`
      : `the file is longer than the largest maxBytes (${MAX_APP_STATE_BYTES}): only its start can be read`;
  return result(ctx, 'file', req.path, { text, truncated: read.truncated, more });
}

// A guard on top of the read-only connection, which is what refuses writes.
const WRITE_WORDS = /\b(insert|update|delete|replace\s+into|create|drop|alter|attach|detach|vacuum|reindex|pragma)\b/i;
// Refuse the functions that only make big values (the query process would just run out of memory).
const ALLOC_WORDS = /\b(randomblob|zeroblob)\s*\(/i;
const TABLE_INFO = /^pragma\s+table_info\s*\(\s*(?:"[A-Za-z_][\w$]{0,127}"|'[A-Za-z_][\w$]{0,127}'|`[A-Za-z_][\w$]{0,127}`|[A-Za-z_][\w$]{0,127})\s*\)$/i;

/**
 * The query, if it is one read-only statement: a SELECT or WITH without a write keyword outside
 * string literals, or `PRAGMA table_info(<table>)`. Anything else (a second statement, a comment,
 * ATTACH, any other PRAGMA) is a HostRefusal.
 */
export function readOnlyQuery(query: string): string {
  let q = query.trim();
  if (q.endsWith(';')) q = q.slice(0, -1).trimEnd();
  const refuse = (why: string): never => {
    throw new HostRefusal(`query refused: ${why}; get_app_state runs one read-only statement: SELECT, WITH ... SELECT or PRAGMA table_info(<table>)`);
  };
  if (q.length === 0) refuse('it is empty');
  if (q.length > 4000) refuse('it is longer than 4000 characters');
  if (q.includes(';')) refuse('it holds more than one statement (or a ";")');
  if (q.includes('--') || q.includes('/*')) refuse('it holds a comment');
  if (TABLE_INFO.test(q)) return q;
  const first = /^[A-Za-z]+/.exec(q)?.[0]?.toLowerCase();
  if (first !== 'select' && first !== 'with') refuse(`it starts with ${first ? first.toUpperCase() : 'no keyword'}, not SELECT or WITH`);
  const words = q.replace(/'(?:[^']|'')*'/g, "''");
  const write = WRITE_WORDS.exec(words);
  if (write) refuse(`it holds ${write[1]!.toUpperCase()}`);
  const alloc = ALLOC_WORDS.exec(words);
  if (alloc) refuse(`it calls ${alloc[1]!.toLowerCase()}(), which only makes large values`);
  return q;
}

async function database(ctx: Ctx, req: AppStateRequest): Promise<AppStateResult> {
  if (req.path === undefined) throw new HostRefusal('kind "db" needs path: the database file (Android: a name under databases/, e.g. app.db; kind "files" lists them)');
  const dbPath = ctx.platform === 'android' && !req.path.includes('/') ? `databases/${req.path}` : req.path;
  const query = readOnlyQuery(req.query ?? "SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') ORDER BY name");
  const maxRows = Math.min(req.maxRows ?? DEFAULT_DB_ROWS, MAX_DB_ROWS);
  const tooBig = `${dbPath} is larger than ${MAX_DB_BYTES / 1024 / 1024} MiB; get_app_state copies databases up to that size`;
  // Its size first, so a large database is refused before it is copied.
  if ((await sizeOf(ctx, dbPath)) > MAX_DB_BYTES) throw new HostRefusal(tooBig);
  const main = await ctx.read(dbPath, MAX_DB_BYTES);
  if (main.truncated) throw new HostRefusal(tooBig);
  if (Buffer.from(main.data.subarray(0, 16)).toString('latin1') !== 'SQLite format 3\0') throw new HostRefusal(`${dbPath} is not a SQLite database`);
  // Recent writes may still sit in the write-ahead log.
  const walPath = `${dbPath}-wal`;
  const walSize = await sizeOf(ctx, walPath);
  const wal = walSize > MAX_DB_BYTES ? { data: new Uint8Array(0), truncated: true } : await ctx.read(walPath, MAX_DB_BYTES).catch((err: unknown) => {
    if (err instanceof AppDataError) return undefined;
    throw err;
  });
  const notes: string[] = [];
  if (wal?.truncated) notes.push(`its write-ahead log is over ${MAX_DB_BYTES / 1024 / 1024} MiB and was left out: recent writes may be missing`);
  else if (wal && wal.data.length > 0 && (await ctx.running()) !== false) {
    notes.push('the database and its write-ahead log were copied one after the other while the app may be writing: if a result looks inconsistent, stop the app and query again');
  }
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-appstate-'));
  try {
    const file = path.join(dir, 'copy.db');
    await writeFile(file, main.data, { mode: 0o600 });
    if (wal && !wal.truncated && wal.data.length > 0) await writeFile(`${file}-wal`, wal.data, { mode: 0o600 });
    const res = await runSqliteQuery(file, query, { maxRows, maxChars: MAX_VALUE_CHARS * 4, ...(ctx.signal ? { signal: ctx.signal } : {}) }).catch((err: unknown) => {
      if (err instanceof HostRefusal) throw new HostRefusal(ctx.mask(err.message));
      throw err;
    });
    const exprSecret = expressionsSecret(query, res.schemaColumns);
    if (res.rows.length > 0 && res.columns.some((c) => c.column === null) && exprSecret) {
      notes.push(
        queryNamesSecret(query)
          ? 'the query names a secret, so its expression columns (no plain table column) are masked'
          : 'the database has a column named like a secret, so the query\'s expression columns (no plain table column) are masked',
      );
    }
    return result(ctx, 'db', dbPath, {
      columns: res.columns.map((c) => ctx.mask(c.name)),
      rows: maskRows(ctx.mask, res.columns, res.rows, exprSecret),
      truncated: res.truncated,
      note: notes.length ? notes.join('; ') : null,
      more: res.truncated
        ? `more rows than limit (${maxRows}): ${maxRows < MAX_DB_ROWS ? `raise limit (at most ${MAX_DB_ROWS}), or ` : ''}page with LIMIT and OFFSET in query, or narrow it with WHERE`
        : null,
    });
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

/**
 * The size of the file `p` as its listing gives it: -1 when there is no such file (or the listing
 * does not say), so the read that follows reports what is wrong.
 */
async function sizeOf(ctx: Ctx, p: string): Promise<number> {
  const listed = await ctx.list(p).catch((err: unknown) => {
    if (err instanceof AppDataError) return [];
    throw err;
  });
  const entry = listed.length === 1 && listed[0]!.name === path.posix.basename(p) ? listed[0]! : undefined;
  return entry?.type === 'file' && entry.size !== null ? entry.size : -1;
}

/**
 * The query names a secret identifier anywhere (a column, a table, a literal): its expression
 * columns (`token || ''`, `substr(password, 1, 99) AS v`), which have no table column to mask by,
 * are masked whole. Not for `PRAGMA table_info`, whose rows are a table's column names.
 */
export function queryNamesSecret(query: string): boolean {
  return !/^\s*pragma\b/i.test(query) && isSecretKey(query);
}

/**
 * Whether a query's expression columns (no origin column) are masked whole: when the query names a
 * secret (queryNamesSecret), or when any column of the database's schema (`schemaColumns`, every
 * table's and view's, null when unreadable) names one. Why the schema and not only the query text:
 * an expression can reach a secret column without naming it, through `*` and renamed columns
 * (`WITH t(a, b) AS (SELECT * FROM users) SELECT b || '' AS v FROM t`), and SQLite reports no origin
 * for an expression. So in a database that holds any secret column, every expression column is
 * masked; a database without one keeps its expressions readable. Never for `PRAGMA table_info`,
 * whose rows are column names.
 */
export function expressionsSecret(query: string, schemaColumns: readonly string[] | null): boolean {
  if (/^\s*pragma\b/i.test(query)) return false;
  return queryNamesSecret(query) || schemaColumns === null || schemaColumns.some((c) => isSecretKey(c));
}

/** Column names of a key/value table's key: a row whose cell here names a secret has its other values masked. */
const KEY_COLUMN = /^(?:k|key|keys|name|key_?name|pref(?:erence)?_?key|setting(?:_?name)?|field|property|prop|param|attribute|attr|variable|var|identifier)$/i;

/**
 * Masked query rows: by secret column (output name or origin column), every expression column
 * when `exprSecret` (expressionsSecret), and the value cells of a key/value row whose key names a
 * secret.
 */
export function maskRows(mask: (t: string) => string, columns: readonly SqliteColumn[], rows: readonly SqliteCell[][], exprSecret = false): (string | number | null)[][] {
  const secretCol = columns.map((c) => isSecretKey(c.name) || (c.column !== null ? isSecretKey(c.column) : exprSecret));
  const keyCol = columns.map((c) => KEY_COLUMN.test(c.name) || (c.column !== null && KEY_COLUMN.test(c.column)));
  return rows.map((row) => {
    const secretRow = row.some((v, i) => keyCol[i] && typeof v === 'string' && isSecretKey(v));
    return row.map((v, i) => cellOf(mask, secretCol[i]! || (secretRow && !keyCol[i]), v));
  });
}

function cellOf(mask: (t: string) => string, secret: boolean, v: SqliteCell): string | number | null {
  if (v === null) return null;
  if (typeof v === 'object') return `<blob ${v.blob} bytes>`;
  if (secret) return typeof v === 'string' && v === '' ? '' : REDACTED;
  if (typeof v === 'number') return v;
  const masked = maskTokens(mask(v));
  return masked.length > MAX_VALUE_CHARS ? `${masked.slice(0, MAX_VALUE_CHARS)}…` : masked;
}
