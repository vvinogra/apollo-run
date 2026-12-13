// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Based on packages/common/src/repoPlaceholders.ts (secret placeholders and scrubbing, finalrun #175/#178).
// Changes: one SecretVault object owns the values (private fields, no accidental JSON/inspect leaks),
// unknown placeholders fail instead of being typed literally, encoded forms of a secret are scrubbed too,
// and objects can be scrubbed deeply for artifacts.
import { inspect } from 'node:util';

const SECRET_PLACEHOLDER = /\$\{secrets\.([A-Za-z0-9_-]+)\}/g;
const PLACEHOLDER_TOKEN_ALTERNATIVE = '\\$\\{(?:variables|secrets|params)\\.[A-Za-z0-9_-]+\\}';

/**
 * Secret values shorter than this collide with ordinary text, so scrubbing them would corrupt
 * prompts and logs. They are never scrubbed; the loader warns about them instead.
 */
export const MIN_SCRUBBABLE_SECRET_LENGTH = 3;

export function secretPlaceholder(name: string): string {
  return `\${secrets.${name}}`;
}

export function containsSecretPlaceholder(text: string): boolean {
  return /\$\{secrets\.[A-Za-z0-9_-]+\}/.test(text);
}

/**
 * Holds resolved secret values. Everything the agent, logs and reports see uses placeholders
 * (`${secrets.password}`); `resolve` swaps in real values only for text typed on the device, and
 * `scrub` turns any real value that leaks back (UI hierarchy, logs, errors) into its placeholder.
 */
export class SecretVault {
  readonly #values: ReadonlyMap<string, string>;
  #pattern: RegExp | undefined;
  #byValue: Map<string, string> | undefined;

  constructor(values: Readonly<Record<string, string>> = {}) {
    this.#values = new Map(Object.entries(values));
  }

  static empty(): SecretVault {
    return new SecretVault();
  }

  /** Secret names, never values. */
  get names(): string[] {
    return [...this.#values.keys()].sort();
  }

  has(name: string): boolean {
    return this.#values.has(name);
  }

  get size(): number {
    return this.#values.size;
  }

  /** The placeholder the agent sees for a secret. Throws for an unknown name. */
  placeholderFor(name: string): string {
    if (!this.#values.has(name)) throw new Error(`unknown secret "${name}"${this.#hint()}`);
    return secretPlaceholder(name);
  }

  /** Names whose values are too short to scrub safely. */
  unscrubbableNames(): string[] {
    return [...this.#values].filter(([, v]) => v.length < MIN_SCRUBBABLE_SECRET_LENGTH).map(([k]) => k);
  }

  /**
   * Replace `${secrets.x}` placeholders with real values. Call this only on text that goes to the
   * device (typing). Throws on an unknown placeholder rather than typing it literally.
   */
  resolve(text: string): string {
    return text.replace(SECRET_PLACEHOLDER, (_m, name: string) => {
      const value = this.#values.get(name);
      if (value === undefined) throw new Error(`unknown secret "${name}"${this.#hint()}`);
      return value;
    });
  }

  /** Replace every real secret value in `text` with its placeholder. Use for prompts, logs, reports. */
  scrub(text: string): string;
  scrub(text: string | undefined): string | undefined;
  scrub(text: string | undefined): string | undefined {
    if (!text) return text;
    const { pattern, byValue } = this.#compiled();
    if (!pattern) return text;
    // Longest values first, placeholder tokens last: see finalrun #178. A longer secret that
    // contains a shorter one is matched whole, and a value that sits inside a placeholder token
    // (value "password" inside "${secrets.password}") does not corrupt the token.
    pattern.lastIndex = 0;
    return text.replace(pattern, (match) => byValue.get(match) ?? match);
  }

  /** Deep-scrub strings inside JSON-like data (artifacts, step records). Keys are scrubbed too. */
  scrubDeep<T>(value: T): T {
    return this.#scrubValue(value, new WeakMap()) as T;
  }

  #scrubValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
    if (typeof value === 'string') return this.scrub(value);
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      seen.set(value, out);
      for (const item of value) out.push(this.#scrubValue(item, seen));
      return out;
    }
    if (ArrayBuffer.isView(value) || value instanceof Date) return value;
    const out: Record<string, unknown> = {};
    seen.set(value, out);
    for (const [k, v] of Object.entries(value)) out[this.scrub(k)] = this.#scrubValue(v, seen);
    return out;
  }

  #compiled(): { pattern: RegExp | undefined; byValue: Map<string, string> } {
    if (this.#byValue) return { pattern: this.#pattern, byValue: this.#byValue };
    const byValue = new Map<string, string>();
    for (const [name, value] of this.#values) {
      if (value.length < MIN_SCRUBBABLE_SECRET_LENGTH) continue;
      for (const form of encodedForms(value)) {
        if (form.length >= MIN_SCRUBBABLE_SECRET_LENGTH && !byValue.has(form)) byValue.set(form, secretPlaceholder(name));
      }
    }
    const forms = [...byValue.keys()].sort((a, b) => b.length - a.length);
    this.#byValue = byValue;
    this.#pattern = forms.length
      ? new RegExp([...forms.map(escapeRegExp), PLACEHOLDER_TOKEN_ALTERNATIVE].join('|'), 'g')
      : undefined;
    return { pattern: this.#pattern, byValue };
  }

  #hint(): string {
    return this.#values.size ? ` (known secrets: ${this.names.join(', ')})` : ' (no secrets are defined)';
  }

  /** Never serialise values. */
  toJSON(): Record<string, string> {
    return Object.fromEntries(this.names.map((n) => [n, secretPlaceholder(n)]));
  }

  [inspect.custom](): string {
    return `SecretVault { ${this.names.map((n) => `${n}: '${secretPlaceholder(n)}'`).join(', ')} }`;
  }
}

/**
 * The raw value plus the forms it takes when it is embedded in JSON, URLs or HTML, which is how
 * secrets usually leak into logs and hierarchy dumps.
 */
function encodedForms(value: string): string[] {
  const forms = new Set<string>([value]);
  forms.add(JSON.stringify(value).slice(1, -1));
  try {
    forms.add(encodeURIComponent(value));
  } catch {
    // lone surrogates cannot be URI-encoded; the raw form still applies
  }
  forms.add(value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
  return [...forms];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
