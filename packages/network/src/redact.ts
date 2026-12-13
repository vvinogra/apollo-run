import { readFileSync, renameSync, rmSync, writeFileSync, chmodSync } from 'node:fs';
import path from 'node:path';
import { MIN_SECRET_LENGTH, REDACTED, secretForms } from '@appolo/security';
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
  /** Extra scrubber applied to every string after `secrets`, e.g. `createRedactor(...)` from @appolo/security. */
  scrub?: (text: string) => string;
  /** Header names (any case) whose values are masked, on top of {@link DEFAULT_MASKED_HEADERS}. */
  maskHeaders?: readonly string[];
  /** JSON / form / query keys (any case) whose values are masked, on top of {@link DEFAULT_MASKED_KEYS}. */
  maskJsonKeys?: readonly string[];
  /** Text bodies longer than this many UTF-8 bytes are cut, with a note in `comment` (default 65536). */
  maxBodyBytes?: number;
}

export const DEFAULT_MASKED_HEADERS: readonly string[] = ['authorization', 'proxy-authorization', 'cookie', 'set-cookie', 'x-api-key'];
export const DEFAULT_MASKED_KEYS: readonly string[] = ['access_token', 'refresh_token', 'id_token', 'password', 'client_secret', 'otp'];
export const DEFAULT_MAX_BODY_BYTES = 64 * 1024;
export { REDACTED };

/** Headers whose values are URLs: masked query keys are applied to them too. */
const URL_HEADERS = new Set(['location', 'referer', 'content-location']);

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
    for (const f of secretForms(s.value)) if (!byForm.has(f)) byForm.set(f, placeholder);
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
 *    bodies, `postData.params`, `queryString` and query strings of the URL
 *    and of Location/Referer headers;
 * 3. binary bodies (`encoding: base64` or a non-text MIME type) are dropped;
 * 4. every string left is scrubbed of secret values (`secrets`, then `scrub`);
 * 5. text bodies over `maxBodyBytes` are cut.
 *
 * Each dropped or cut body gets a note in its `comment`.
 */
export function redactHar(har: Har, opts: RedactHarOptions = {}): Har {
  assertHar(har);
  const copy = structuredClone(har);
  const maskHeaders = new Set([...DEFAULT_MASKED_HEADERS, ...(opts.maskHeaders ?? [])].map((h) => h.toLowerCase()));
  const maskKeys = new Set([...DEFAULT_MASKED_KEYS, ...(opts.maskJsonKeys ?? [])].map((k) => k.toLowerCase()));
  const maxBody = opts.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  const secretScrub = createSecretScrubber(opts.secrets ?? []);
  const extra = opts.scrub;
  const scrub = extra ? (t: string): string => extra(secretScrub(t)) : secretScrub;

  for (const entry of copy.log.entries) {
    const req = entry.request;
    const res = entry.response;
    if (req) {
      if (typeof req.url === 'string') req.url = maskUrlQuery(req.url, maskKeys);
      maskHeaderList(req.headers, maskHeaders, maskKeys);
      maskCookies(req.cookies);
      maskPairs(req.queryString, maskKeys);
      if (req.postData) redactPostData(req.postData, maskKeys);
    }
    if (res) {
      maskHeaderList(res.headers, maskHeaders, maskKeys);
      maskCookies(res.cookies);
      if (typeof res.redirectURL === 'string') res.redirectURL = maskUrlQuery(res.redirectURL, maskKeys);
      if (res.content) redactContent(res.content, maskKeys);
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

/**
 * Reads the raw HAR mitmdump wrote, redacts it and writes it to `outPath`
 * (mode 0600, written to a temp name and renamed). The raw file is deleted
 * whether or not redaction succeeds. Returns the redacted HAR.
 */
export function writeRedactedHar(rawPath: string, outPath: string, opts: RedactHarOptions = {}): Har {
  try {
    const raw: unknown = JSON.parse(readFileSync(rawPath, 'utf8'));
    assertHar(raw);
    const redacted = redactHar(raw, opts);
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
    rmSync(rawPath, { force: true });
  }
}

function maskHeaderList(headers: HarNameValue[] | undefined, maskHeaders: Set<string>, maskKeys: Set<string>): void {
  if (!Array.isArray(headers)) return;
  for (const h of headers) {
    const name = String(h.name ?? '').toLowerCase();
    if (maskHeaders.has(name)) h.value = REDACTED;
    else if (URL_HEADERS.has(name) && typeof h.value === 'string') h.value = maskUrlQuery(h.value, maskKeys);
  }
}

function maskCookies(cookies: HarCookie[] | undefined): void {
  if (!Array.isArray(cookies)) return;
  for (const c of cookies) c.value = REDACTED;
}

function maskPairs(pairs: Array<{ name: string; value?: string }> | undefined, maskKeys: Set<string>): void {
  if (!Array.isArray(pairs)) return;
  for (const p of pairs) if (maskKeys.has(String(p.name ?? '').toLowerCase()) && p.value !== undefined) p.value = REDACTED;
}

function safeDecode(s: string): string {
  try { return decodeURIComponent(s.replace(/\+/g, ' ')); } catch { return s; }
}

/** `a=1&password=x` → `a=1&password=***`, keeping every other byte as it was. */
function maskQueryString(query: string, maskKeys: Set<string>): string {
  return query.split('&').map((part) => {
    const eq = part.indexOf('=');
    if (eq < 0) return part;
    const rawName = part.slice(0, eq);
    return maskKeys.has(safeDecode(rawName).toLowerCase()) ? `${rawName}=${REDACTED}` : part;
  }).join('&');
}

function maskUrlQuery(url: string, maskKeys: Set<string>): string {
  const hashAt = url.indexOf('#');
  const beforeHash = hashAt < 0 ? url : url.slice(0, hashAt);
  const hash = hashAt < 0 ? '' : maskHashFragment(url.slice(hashAt), maskKeys);
  const q = beforeHash.indexOf('?');
  if (q < 0) return beforeHash + hash;
  return `${beforeHash.slice(0, q + 1)}${maskQueryString(beforeHash.slice(q + 1), maskKeys)}${hash}`;
}

/** OAuth implicit flow puts tokens in the fragment: `#access_token=...`. */
function maskHashFragment(fragment: string, maskKeys: Set<string>): string {
  return fragment.includes('=') ? `#${maskQueryString(fragment.slice(1), maskKeys)}` : fragment;
}

const TEXT_MIME = /^text\/|json|xml|javascript|ecmascript|x-www-form-urlencoded|graphql|yaml|csv|html|multipart\/form-data/i;

function isTextMime(mime: string | undefined): boolean {
  const m = (mime ?? '').trim();
  return m === '' || TEXT_MIME.test(m);
}

function appendComment(obj: { comment?: string }, note: string): void {
  obj.comment = obj.comment ? `${obj.comment}; ${note}` : note;
}

function redactPostData(pd: HarPostData, maskKeys: Set<string>): void {
  if (Array.isArray(pd.params)) maskPairs(pd.params, maskKeys);
  if (typeof pd.text !== 'string') return;
  if (!isTextMime(pd.mimeType)) {
    const bytes = Buffer.byteLength(pd.text);
    delete pd.text;
    appendComment(pd, `binary body (${pd.mimeType}, ${bytes} bytes) dropped by appolo-run`);
    return;
  }
  pd.text = /x-www-form-urlencoded/i.test(pd.mimeType ?? '') ? maskQueryString(pd.text, maskKeys) : maskJsonText(pd.text, maskKeys);
}

function redactContent(c: HarContent, maskKeys: Set<string>): void {
  if (typeof c.text !== 'string') return;
  if (c.encoding === 'base64' || !isTextMime(c.mimeType)) {
    delete c.text;
    delete c.encoding;
    appendComment(c, `binary body (${c.mimeType || 'unknown type'}) dropped by appolo-run`);
    return;
  }
  c.text = maskJsonText(c.text, maskKeys);
}

/** Masks values of `maskKeys` in a JSON text; falls back to a pattern match when it does not parse (e.g. truncated). */
function maskJsonText(text: string, maskKeys: Set<string>): string {
  const t = text.trimStart();
  if (t.startsWith('{') || t.startsWith('[')) {
    try {
      const parsed: unknown = JSON.parse(text);
      const state = { changed: false };
      const masked = maskJsonValue(parsed, maskKeys, state);
      return state.changed ? JSON.stringify(masked) : text;
    } catch { /* not JSON after all: fall through */ }
  }
  return maskJsonPattern(text, maskKeys);
}

function maskJsonValue(v: unknown, maskKeys: Set<string>, state: { changed: boolean }): unknown {
  if (Array.isArray(v)) return v.map((x) => maskJsonValue(x, maskKeys, state));
  if (v && typeof v === 'object') {
    const out: Record<string, unknown> = {};
    for (const [k, x] of Object.entries(v as Record<string, unknown>)) {
      if (maskKeys.has(k.toLowerCase())) { out[k] = REDACTED; state.changed = true; } else out[k] = maskJsonValue(x, maskKeys, state);
    }
    return out;
  }
  return v;
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** `"password": "x"` / `"otp": 123456` in text that is not valid JSON. */
function maskJsonPattern(text: string, maskKeys: Set<string>): string {
  if (maskKeys.size === 0 || !text.includes('"')) return text;
  const keys = [...maskKeys].map(escapeRegExp).join('|');
  const re = new RegExp(`("(?:${keys})"\\s*:\\s*)("(?:[^"\\\\]|\\\\.)*"?|-?[0-9][0-9.eE+-]*|true|false|null)`, 'gi');
  return text.replace(re, (_m, head: string) => `${head}"${REDACTED}"`);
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
  // Cut on a byte budget, then drop a partial trailing character.
  body.text = Buffer.from(text).subarray(0, Math.max(0, maxBytes)).toString('utf8').replace(/�+$/, '');
  appendComment(body, `body cut from ${bytes} to ${Buffer.byteLength(body.text)} bytes by appolo-run`);
}
