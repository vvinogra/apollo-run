/**
 * Replace secret values with `***` before text reaches logs, reports or a
 * model transcript. Secrets are replaced longest first, so a secret that
 * contains another is not left half-masked, and their URL-encoded forms are
 * replaced too (tokens often show up in logged URLs).
 */

export const REDACTED = '***';

/** Secrets shorter than this are ignored: masking "a" or "1" would destroy the log. */
export const MIN_SECRET_LENGTH = 3;

function forms(secret: string): string[] {
  const out = new Set<string>([secret]);
  const enc = encodeURIComponent(secret);
  out.add(enc);
  out.add(enc.replace(/%20/g, '+'));
  // encodeURI leaves reserved characters alone (e.g. a secret pasted in a path).
  out.add(encodeURI(secret));
  // Lower-case percent escapes are equivalent and some clients emit them.
  out.add(enc.replace(/%[0-9A-F]{2}/g, (m) => m.toLowerCase()));
  return [...out];
}

export function redact(text: string, secrets: Iterable<string | undefined | null>): string {
  const all = new Set<string>();
  for (const s of secrets) {
    if (typeof s !== 'string' || s.length < MIN_SECRET_LENGTH) continue;
    for (const f of forms(s)) all.add(f);
  }
  const ordered = [...all].sort((a, b) => b.length - a.length);
  let out = String(text);
  for (const s of ordered) out = out.split(s).join(REDACTED);
  return out;
}

/** A reusable redactor bound to a fixed set of secrets. */
export function createRedactor(secrets: Iterable<string | undefined | null>): (text: string) => string {
  const list = [...secrets];
  return (text) => redact(text, list);
}
