/**
 * Replace secret values with `***` before text reaches logs, reports or a
 * model transcript. Secrets are replaced longest first, so a secret that
 * contains another is not left half-masked, and their encoded forms are
 * replaced too: URL and form encoding (tokens show up in logged URLs and
 * bodies), JSON string escaping, HTML escaping (reports), and base64 /
 * base64url at any byte alignment (HTTP Basic auth, data blobs).
 */
import { escapeHtml } from './escape.js';

export const REDACTED = '***';

/** Secrets shorter than this are ignored: masking "a" or "1" would destroy the log. */
export const MIN_SECRET_LENGTH = 3;

/**
 * The spellings `secret` can take inside logged text: plain, URL and form
 * encoded, JSON-escaped, HTML-escaped and base64 / base64url fragments.
 */
export function secretForms(secret: string): string[] {
  return forms(secret);
}

function forms(secret: string): string[] {
  const out = new Set<string>([secret]);
  const enc = encodeURIComponent(secret);
  out.add(enc);
  out.add(enc.replace(/%20/g, '+'));
  // encodeURI leaves reserved characters alone (e.g. a secret pasted in a path).
  out.add(encodeURI(secret));
  // Lower-case percent escapes are equivalent and some clients emit them.
  out.add(enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  // application/x-www-form-urlencoded (URLSearchParams): also escapes ! ' ( ) ~ * and uses + for space.
  const form = new URLSearchParams([['', secret]]).toString().slice(1);
  out.add(form);
  out.add(form.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  // JSON string body, with and without escaped slashes.
  const json = JSON.stringify(secret).slice(1, -1);
  out.add(json);
  out.add(json.replace(/\//g, '\\/'));
  // HTML text/attribute escaping, in the spellings escapeHtml and other escapers use.
  const html = escapeHtml(secret);
  out.add(html);
  out.add(html.replace(/&#39;/g, '&#x27;').replace(/&quot;/g, '&#34;'));
  for (const b of base64Cores(secret)) out.add(b);
  return [...out].filter((f) => f.length > 0);
}

/** Below this length a base64 fragment matches random base64 too easily. */
const MIN_BASE64_SECRET_LENGTH = 6;

/**
 * The base64 and base64url characters that depend only on `secret`'s bytes,
 * for each of the three byte offsets it can sit at inside an encoded blob
 * (e.g. `user:password` in a Basic auth header).
 */
function base64Cores(secret: string): string[] {
  const bytes = Buffer.from(secret, 'utf8');
  if (bytes.length < MIN_BASE64_SECRET_LENGTH) return [];
  const cores: string[] = [];
  for (let k = 0; k < 3; k++) {
    const enc = Buffer.concat([Buffer.alloc(k), bytes]).toString('base64').replace(/=+$/, '');
    const first = Math.ceil((8 * k) / 6);
    const last = Math.floor((8 * (k + bytes.length)) / 6);
    const core = enc.slice(first, last);
    cores.push(core, core.replace(/\+/g, '-').replace(/\//g, '_'));
  }
  return cores;
}

export function redact(text: string, secrets: Iterable<string | undefined | null>): string {
  return redactForms(text, secretForms(secrets));
}

/**
 * Every form of `secrets` that `redact` masks (the values and their encodings), longest first.
 * Computing them is the costly part of redacting: compute once, then `redactForms` each text.
 */
export function secretForms(secrets: Iterable<string | undefined | null>): string[] {
  const all = new Set<string>();
  for (const s of secrets) {
    if (typeof s !== 'string' || s.length < MIN_SECRET_LENGTH) continue;
    for (const f of forms(s)) all.add(f);
  }
  return [...all].sort((a, b) => b.length - a.length);
}

/** `text` with each of `ordered` (from `secretForms`, longest first) replaced by `REDACTED`. */
export function redactForms(text: string, ordered: readonly string[]): string {
  let out = String(text);
  for (const s of ordered) out = out.split(s).join(REDACTED);
  return out;
}

/** A reusable redactor bound to a fixed set of secrets. Their encoded forms are computed once. */
export function createRedactor(secrets: Iterable<string | undefined | null>): (text: string) => string {
  const ordered = secretForms(secrets);
  return (text) => redactForms(text, ordered);
}
