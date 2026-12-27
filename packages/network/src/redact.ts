import { readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { MIN_SECRET_LENGTH, REDACTED, secretForms } from '@apollo-run/security';
import { assertHar, type Har, type HarContent, type HarCookie, type HarNameValue, type HarPostData } from './har.js';

/** A vault value (including runtime secrets such as OTP codes) and the name its placeholder shows. */
export interface SecretValue { name: string; value: string }

export interface RedactHarOptions {
  /**
   * Replaced with `${secrets.<name>}` wherever they appear (URLs, query
   * strings, headers, cookies, bodies, any other string in the HAR), in plain,
   * URL-encoded, form-encoded, JSON-escaped, HTML-escaped and base64 forms.
   * Values shorter than 3 characters are ignored.
   */
  secrets?: readonly SecretValue[];
  /** Extra scrubber applied to every string after `secrets`, e.g. `createRedactor(...)` from @apollo-run/security. */
  scrub?: (text: string) => string;
  /** Header names (any case) whose values are masked, on top of {@link DEFAULT_MASKED_HEADERS} and {@link MASKED_HEADER_PATTERN}. */
  maskHeaders?: readonly string[];
  /** JSON / form / query keys (any case) whose values are masked, on top of {@link DEFAULT_MASKED_KEYS} and {@link MASKED_KEY_PATTERN}. */
  maskJsonKeys?: readonly string[];
  /** Text bodies longer than this many UTF-8 bytes are cut, with a note in `comment` (default 65536). */
  maxBodyBytes?: number;
}

export const DEFAULT_MASKED_HEADERS: readonly string[] = [
  'authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key', 'x-amz-security-token', 'x-goog-api-key',
];
/** Any header whose name matches this is masked too (X-Auth-Token, X-CSRF-Token, X-Session-Id, ...). */
export const MASKED_HEADER_PATTERN = /(auth|token|secret|session|api-?key|csrf|xsrf)/i;
export const DEFAULT_MASKED_KEYS: readonly string[] = ['access_token', 'refresh_token', 'id_token', 'password', 'client_secret', 'otp'];
/**
 * Any JSON / form / query key whose name matches this is masked too
 * (accessToken, idToken, session_token, apiKey, api-key, passwd, ...).
 * OAuth's authorization `code` is deliberately not masked: `code` is a common
 * field name for error and status codes, and an authorization code is
 * single-use, short-lived and (with PKCE) useless without the verifier.
 */
export const MASKED_KEY_PATTERN = /(token|secret|passw(or)?d|pwd|api[-_]?key|private[-_]?key|session|otp|auth(?!ors?$)|bearer|jwt|credential|cookie)/i;
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
export { REDACTED };

/** Headers whose values are URLs: masked query keys are applied to them too. */
const URL_HEADERS = new Set(['location', 'referer', 'content-location']);

type KeyTest = (key: string) => boolean;
type Scrub = (text: string) => string;

function keyTest(extra: readonly string[]): KeyTest {
  const names = new Set([...DEFAULT_MASKED_KEYS, ...extra].map((k) => k.toLowerCase()));
  return (key) => names.has(key.toLowerCase()) || MASKED_KEY_PATTERN.test(key);
}

function headerTest(extra: readonly string[]): KeyTest {
  const names = new Set([...DEFAULT_MASKED_HEADERS, ...extra].map((h) => h.toLowerCase()));
  return (name) => names.has(name.toLowerCase()) || MASKED_HEADER_PATTERN.test(name);
}

/**
 * `(text) => text` with every form of every secret value replaced by
 * `${secrets.<name>}`. Longest forms first, so a secret containing another is
 * not left half-replaced.
 */
export function createSecretScrubber(secrets: readonly SecretValue[]): (text: string) => string {
  const byForm = new Map<string, string>();
  for (const s of secrets) {
    if (typeof s?.value !== 'string' || s.value.length < MIN_SECRET_LENGTH) continue;
    const placeholder = `\${secrets.${s.name}}`;
    for (const f of secretForms([s.value])) if (!byForm.has(f)) byForm.set(f, placeholder);
  }
  const ordered = [...byForm.entries()].sort((a, b) => b[0].length - a[0].length);
  if (ordered.length === 0) return (t) => t;
  return (text) => {
    let out = text;
    for (const [form, placeholder] of ordered) if (out.includes(form)) out = out.split(form).join(placeholder);
    return out;
  };
}

/**
 * A redacted copy of `har` (the input is not changed):
 *
 * 1. values of masked headers and of every `cookies` entry become `***`;
 * 2. values of masked keys become `***` in JSON bodies (recursively), form
 *    bodies (request and response), `postData.params`, `queryString`, query
 *    strings and fragments of the URL and of Location/Referer headers, and
 *    mitmproxy's private `_`-prefixed fields (e.g. `_webSocketMessages`);
 * 3. binary and multipart bodies are dropped;
 * 4. JSON bodies that parse have their decoded strings scrubbed and are
 *    re-serialized, so `\uXXXX`-escaped secrets are caught;
 * 5. every string left is scrubbed of secret values (`secrets`, then `scrub`);
 * 6. text bodies over `maxBodyBytes` are cut on a character boundary.
 *
 * Each dropped or cut body gets a note in its `comment`.
 */
export function redactHar(har: Har, opts: RedactHarOptions = {}): Har {
  assertHar(har);
  const copy = structuredClone(har);
  const maskHeaders = headerTest(opts.maskHeaders ?? []);
  const maskKeys = keyTest(opts.maskJsonKeys ?? []);
  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const secretScrub = createSecretScrubber(opts.secrets ?? []);
  const extra = opts.scrub;
  const scrub: Scrub = extra ? (t: string): string => extra(secretScrub(t)) : secretScrub;

  for (const entry of copy.log.entries) {
    const req = entry.request;
    const res = entry.response;
    if (req) {
      if (typeof req.url === 'string') req.url = maskUrlQuery(req.url, maskKeys);
      maskHeaderList(req.headers, maskHeaders, maskKeys);
      maskCookies(req.cookies);
      maskPairs(req.queryString, maskKeys);
      if (req.postData) redactPostData(req.postData, maskKeys, scrub);
    }
    if (res) {
      maskHeaderList(res.headers, maskHeaders, maskKeys);
      maskCookies(res.cookies);
      if (typeof res.redirectURL === 'string') res.redirectURL = maskUrlQuery(res.redirectURL, maskKeys);
      if (res.content) redactContent(res.content, maskKeys, scrub);
    }
    for (const obj of [entry, req, res, req?.postData, res?.content]) {
      if (obj && typeof obj === 'object') maskPrivateFields(obj as Record<string, unknown>, maskKeys, scrub);
    }
  }

  const scrubbed = scrubDeep(copy, scrub) as Har;
  for (const entry of scrubbed.log.entries) {
    const pd = entry.request?.postData;
    if (pd && typeof pd.text === 'string') cutBody(pd, maxBody);
    const content = entry.response?.content;
    if (content && typeof content.text === 'string') cutBody(content, maxBody);
  }
  return scrubbed;
}

/** A raw HAR to redact, and the multi-device test's role whose device it recorded. */
export interface RawHar { path: string; device?: string }

export interface WriteRedactedHarOptions extends RedactHarOptions {
  /** A device's raw HAR that could not be read, when another one could: its requests are left out. */
  onUnreadable?: (raw: RawHar) => void;
}

/**
 * Reads the raw HAR mitmdump wrote, redacts it and writes it to `outPath`
 * (mode 0600, written to a temp name and renamed). Several raw HARs (one per
 * device) become one, their entries in start order, each marked `_device` with
 * its `device`; one that cannot be read is skipped (`onUnreadable`) as long as
 * another can. The raw files are deleted whether or not redaction succeeds.
 * Returns the redacted HAR.
 */
export function writeRedactedHar(raw: string | readonly RawHar[], outPath: string, opts: WriteRedactedHarOptions = {}): Har {
  const sources: readonly RawHar[] = typeof raw === 'string' ? [{ path: raw }] : raw;
  try {
    const hars: Har[] = [];
    const unreadable: RawHar[] = [];
    let failure: unknown;
    for (const source of sources) {
      try {
        const har: unknown = JSON.parse(readFileSync(source.path, 'utf8'));
        assertHar(har);
        const out = redactHar(har, opts);
        if (source.device !== undefined) for (const entry of out.log.entries) entry._device = source.device;
        hars.push(out);
      } catch (err) {
        failure = err;
        unreadable.push(source);
      }
    }
    const redacted = hars[0];
    if (!redacted) throw failure ?? new TypeError('no raw HAR to redact');
    for (const source of unreadable) opts.onUnreadable?.(source);
    if (hars.length > 1) {
      redacted.log.entries = hars.flatMap((h) => h.log.entries).sort((a, b) => Date.parse(a.startedDateTime ?? '') - Date.parse(b.startedDateTime ?? ''));
    }
    const tmp = path.join(path.dirname(outPath), `.${path.basename(outPath)}.${process.pid}.${Date.now()}.tmp`);
    try {
      writeFileSync(tmp, `${JSON.stringify(redacted, null, 2)}\n`, { mode: 0o600, flag: 'wx' });
      chmodSync(tmp, 0o600);
      renameSync(tmp, outPath);
    } catch (e) {
      rmSync(tmp, { force: true });
      throw e;
    }
    return redacted;
  } finally {
    for (const s of sources) rmSync(s.path, { force: true });
  }
}

function maskHeaderList(headers: HarNameValue[] | undefined, maskHeaders: KeyTest, maskKeys: KeyTest): void {
  if (!Array.isArray(headers)) return;
  for (const h of headers) {
    const name = String(h.name ?? '').toLowerCase();
    if (maskHeaders(name)) h.value = REDACTED;
    else if (URL_HEADERS.has(name) && typeof h.value === 'string') h.value = maskUrlQuery(h.value, maskKeys);
  }
}

function maskCookies(cookies: HarCookie[] | undefined): void {
  if (!Array.isArray(cookies)) return;
  for (const c of cookies) c.value = REDACTED;
}

function maskPairs(pairs: Array<{ name: string; value?: string }> | undefined, maskKeys: KeyTest): void {
  if (!Array.isArray(pairs)) return;
  for (const p of pairs) if (maskKeys(String(p.name ?? '')) && p.value !== undefined) p.value = REDACTED;
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; }
}

/** `a=1&password=x` → `a=1&password=***`, keeping every other byte as it was. */
function maskQueryString(query: string, maskKeys: KeyTest): string {
  return query.split('&').map((part) => {
    const eq = part.indexOf('=');
    if (eq < 0) return part;
    const rawName = part.slice(0, eq);
    return maskKeys(safeDecode(rawName)) ? `${rawName}=${REDACTED}` : part;
  }).join('&');
}

function maskUrlQuery(url: string, maskKeys: KeyTest): string {
  const hashAt = url.indexOf('#');
  const beforeHash = hashAt < 0 ? url : url.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : maskHashFragment(url.slice(hashAt), maskKeys);
  const q = beforeHash.indexOf('?');
  if (q < 0) return beforeHash + hash;
  return `${beforeHash.slice(0, q + 1)}${maskQueryString(beforeHash.slice(q + 1), maskKeys)}${hash}`;
}

/** OAuth implicit flow puts tokens in the fragment: `#access_token=...`. */
function maskHashFragment(fragment: string, maskKeys: KeyTest): string {
  return fragment.includes('=') ? `#${maskQueryString(fragment.slice(1), maskKeys)}` : fragment;
}

const TEXT_MIME = /^text\/|json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|yaml|csv|html/i;
const FORM_MIME = /x-www-form-urlencoded/i;
/**
 * Multipart bodies mix text fields and file parts under one MIME type; they
 * are dropped rather than parsed (`postData.params`, when mitmproxy fills it,
 * is kept and masked).
 */
const MULTIPART_MIME = /^\s*multipart\//i;

function isTextMime(mime: string | undefined): boolean {
  const m = (mime ?? '').trim();
  return m === '' || TEXT_MIME.test(m);
}

function appendComment(obj: { comment?: string }, note: string): void {
  obj.comment = obj.comment ? `${obj.comment}; ${note}` : note;
}

function redactPostData(pd: HarPostData, maskKeys: KeyTest, scrub: Scrub): void {
  if (Array.isArray(pd.params)) maskPairs(pd.params, maskKeys);
  if (typeof pd.text !== 'string') return;
  const mime = pd.mimeType ?? '';
  if (MULTIPART_MIME.test(mime) || !isTextMime(mime)) {
    const bytes = Buffer.byteLength(pd.text);
    delete pd.text;
    appendComment(pd, `${MULTIPART_MIME.test(mime) ? 'multipart' : 'binary'} body (${mime}, ${bytes} bytes) dropped by apollo-run`);
    return;
  }
  pd.text = FORM_MIME.test(mime) ? maskQueryString(pd.text, maskKeys) : maskJsonText(pd.text, maskKeys, scrub);
}

function redactContent(c: HarContent, maskKeys: KeyTest, scrub: Scrub): void {
  if (typeof c.text !== 'string') return;
  const mime = c.mimeType ?? '';
  if (c.encoding === 'base64' || MULTIPART_MIME.test(mime) || !isTextMime(mime)) {
    delete c.text;
    delete c.encoding;
    appendComment(c, `${MULTIPART_MIME.test(mime) ? 'multipart' : 'binary'} body (${mime || 'unknown type'}) dropped by apollo-run`);
    return;
  }
  c.text = FORM_MIME.test(mime) ? maskQueryString(c.text, maskKeys) : maskJsonText(c.text, maskKeys, scrub);
}

/**
 * mitmproxy adds private `_`-prefixed fields (`_resourceType`,
 * `_webSocketMessages: [{ type, time, opcode, data }]`, ...). Masked keys are
 * applied inside them: objects by key, strings (such as websocket frame data)
 * as JSON text.
 */
function maskPrivateFields(obj: Record<string, unknown>, maskKeys: KeyTest, scrub: Scrub): void {
  for (const [k, v] of Object.entries(obj)) {
    if (k.startsWith('_')) obj[k] = maskAny(v, maskKeys, scrub);
  }
}

function maskAny(v: unknown, maskKeys: KeyTest, scrub: Scrub): unknown {
  if (typeof v === 'string') return maskJsonText(v, maskKeys, scrub);
  if (Array.isArray(v)) return v.map((x) => maskAny(x, maskKeys, scrub));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = maskKeys(k) ? REDACTED : maskAny(x, maskKeys, scrub);
    return out;
  }
  return v;
}

/**
 * Masks values of `maskKeys` in a JSON text and scrubs its decoded strings
 * (so `\u0073ecret` is seen as `secret`); re-serializes only when something
 * changed. Falls back to a pattern match when it does not parse (e.g. truncated).
 */
function maskJsonText(text: string, maskKeys: KeyTest, scrub: Scrub): string {
  const t = text.trimStart();
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(text);
      const state = { changed: false };
      const masked = maskJsonValue(parsed, maskKeys, scrub, state);
      return state.changed ? JSON.stringify(masked) : text;
    } catch { /* not JSON after all: fall through */ }
  }
  return maskJsonPattern(text, maskKeys);
}

function maskJsonValue(v: unknown, maskKeys: KeyTest, scrub: Scrub, state: { changed: boolean }): unknown {
  if (typeof v === 'string') {
    const s = scrub(v);
    if (s !== v) state.changed = true;
    return s;
  }
  if (Array.isArray(v)) return v.map((x) => maskJsonValue(x, maskKeys, scrub, state));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      const key = scrub(k);
      if (key !== k) state.changed = true;
      if (maskKeys(k)) { out[key] = REDACTED; state.changed = true; } else out[key] = maskJsonValue(x, maskKeys, scrub, state);
    }
    return out;
  }
  return v;
}

/** `"password": "x"` / `"otp": 123456` in text that is not valid JSON. */
function maskJsonPattern(text: string, maskKeys: KeyTest): string {
  if (!text.includes('"')) return text;
  const re = /("((?:[^"\\]|\\.)*)"\s*:\s*)("(?:[^"\\]|\\.)*"?|-?[0-9][0-9.eE+-]*|true|false|null)/g;
  return text.replace(re, (m, head: string, key: string) => (maskKeys(key) ? `${head}"${REDACTED}"` : m));
}

function scrubDeep(v: unknown, scrub: (t: string) => string): unknown {
  if (typeof v === 'string') return scrub(v);
  if (Array.isArray(v)) return v.map((x) => scrubDeep(x, scrub));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) out[k] = scrubDeep(x, scrub);
    return out;
  }
  return v;
}

function cutBody(body: { text?: string; comment?: string }, maxBytes: number): void {
  const text = body.text ?? '';
  const bytes = Buffer.byteLength(text);
  if (bytes <= maxBytes) return;
  // Cut on a byte budget, backing up to the start of a UTF-8 sequence so no
  // partial character is left (and real U+FFFD characters are kept).
  const buf = Buffer.from(text);
  let end = Math.max(0, maxBytes);
  while (end > 0 && ((buf[end] ?? 0) & 0xc0) === 0x80) end--;
  body.text = buf.subarray(0, end).toString('utf8');
  appendComment(body, `body cut from ${bytes} to ${Buffer.byteLength(body.text)} bytes by apollo-run`);
}
