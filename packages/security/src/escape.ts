/**
 * Escaping for untrusted text: model output, app UI text, test names and
 * device logs end up in HTML reports and terminals (finalrun #129 XSS).
 */

const HTML_ESCAPES: Record<string, string> = {
  '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;', '`': '&#96;',
};

/** Escape text for an HTML text node or a quoted attribute value. */
export function escapeHtml(text: unknown): string {
  return String(text ?? '').replace(/[&<>"'`]/g, (c) => HTML_ESCAPES[c]!);
}

// CSI (ESC [ ... final), OSC (ESC ] ... BEL or ST), DCS/SOS/PM/APC strings, and other escapes (nF/Fp/Fe/Fs, e.g. ESC c, ESC ( B).
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const ANSI_RE = /\x1b\[[0-?]*[ -/]*[@-~]|\x1b\][^\x07\x1b]*(?:\x07|\x1b\\)?|\x1b[PX^_][^\x1b]*(?:\x1b\\)?|\x1b[ -/]*[0-~]|\x9b[0-?]*[ -/]*[@-~]/g;
// C0 controls except tab and newline, DEL, C1 controls.
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL_RE = /[\x00-\x08\x0b-\x1f\x7f-\x9f]/g;
// Bidirectional marks, overrides and isolates (Trojan Source), and invisible
// characters used to hide or split text: zero-width space/non-joiner/joiner
// (U+200B-U+200D), word joiner and invisible operators (U+2060-U+2064),
// Mongolian vowel separator (U+180E) and the BOM / zero-width no-break space (U+FEFF).
const BIDI_RE = /[\u061C\u180E\u200B-\u200F\u202A-\u202E\u2060-\u2064\u2066-\u2069\uFEFF]/g;

export interface TerminalSanitizeOptions {
  /** Keep `\n` (default true). When false, newlines become spaces. */
  keepNewlines?: boolean;
  /** Cut the result to this many characters (default: no limit). */
  maxLength?: number;
}

/**
 * Strip ANSI escape sequences, control characters (incl. `\r`, which can
 * overwrite earlier output), bidi overrides and zero-width characters from untrusted text before
 * printing it, so a screen label or model reply cannot rewrite the terminal,
 * set its title, or plant hyperlinks.
 */
export function sanitizeForTerminal(text: unknown, opts: TerminalSanitizeOptions = {}): string {
  let s = String(text ?? '').replace(/\r\n/g, '\n').replace(ANSI_RE, '').replace(CONTROL_RE, '').replace(BIDI_RE, '');
  if (opts.keepNewlines === false) s = s.replace(/\n/g, ' ');
  if (opts.maxLength !== undefined && s.length > opts.maxLength) s = `${s.slice(0, Math.max(0, opts.maxLength - 1))}…`;
  return s;
}
