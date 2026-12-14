// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0. Modified by appolo-run.
// Based on packages/common/src/repoPlaceholders.ts (secret placeholders and scrubbing, finalrun #175/#178).
// Changes: one SecretVault object owns the values (private fields, no accidental JSON/inspect leaks),
// unknown placeholders fail instead of being typed literally, encoded forms of a secret (and of its NFC and NFD forms) are scrubbed too,
// objects (including buffers, errors, maps and sets) can be scrubbed deeply for artifacts, typing is
// scoped to the secrets a test references (`forTest`), and secrets too short to scrub are refused
// unless explicitly allowed.
import { inspect } from 'node:util';

const SECRET_PLACEHOLDER = /\$\{secrets\.([A-Za-z0-9_-]+)\}/g;
const PLACEHOLDER_TOKEN_ALTERNATIVE = '\\$\\{(?:variables|secrets|params)\\.[A-Za-z0-9_-]+\\}';

/**
 * Secret values shorter than this collide with ordinary text, so scrubbing them would corrupt
 * prompts and logs. A vault refuses them unless `allowShortSecrets` is set; then they are typed
 * but never scrubbed, and the env loader warns about them.
 */
export const MIN_SCRUBBABLE_SECRET_LENGTH = 3;

export interface SecretVaultOptions {
  /**
   * Accept values shorter than MIN_SCRUBBABLE_SECRET_LENGTH. Such values cannot be scrubbed from
   * logs and reports, so this is an explicit opt-out of the "secrets never appear" guarantee.
   */
  allowShortSecrets?: boolean;
  /**
   * Declared secrets that have no value (their environment variable is not set), with the reason.
   * They are an error only when a test that references them is scoped with `forTest`.
   */
  unavailable?: Readonly<Record<string, string>>;
}

/** Thrown when a secret value is too short to scrub and short secrets were not allowed. */
export class ShortSecretError extends Error {
  readonly secretNames: readonly string[];

  constructor(secretNames: readonly string[]) {
    const many = secretNames.length > 1;
    super(
      `secret${many ? 's' : ''} ${secretNames.map((n) => `"${n}"`).join(', ')} ${many ? 'are' : 'is'} shorter than ` +
        `${MIN_SCRUBBABLE_SECRET_LENGTH} characters and could not be scrubbed from logs and reports; ` +
        'use a longer value or opt out with allowShortSecrets',
    );
    this.name = 'ShortSecretError';
    this.secretNames = secretNames;
  }
}

export function secretPlaceholder(name: string): string {
  return `\${secrets.${name}}`;
}

export function containsSecretPlaceholder(text: string): boolean {
  return /\$\{secrets\.[A-Za-z0-9_-]+\}/.test(text);
}

interface Patterns {
  pattern: RegExp | undefined;
  byValue: Map<string, string>;
  /** The same forms as UTF-8 bytes read as latin1, to scrub binary data byte for byte. */
  bytePattern: RegExp | undefined;
  byBytes: Map<string, string>;
}

/**
 * Runtime secrets of one scoped vault (`forTest(names, { runtime })`): values a step produces
 * mid-test, such as a one-time code saved with `save_as`. Owned by that scoped vault alone, never
 * by the shared state, so two tests (or shards) never see each other's values; it is dropped with
 * the scoped vault.
 */
interface RuntimeOverlay {
  names: ReadonlySet<string>;
  values: Map<string, string>;
  /** Values replaced by a later `setRuntime` of the same name: still scrubbed. */
  retired: Array<[string, string]>;
  /** Base values plus overlay values; cleared by `setRuntime`. */
  patterns?: Patterns;
}

export interface ForTestOptions {
  /**
   * Names of runtime secrets (a compiled test's `runtimeSecrets`): accepted without a value and
   * set later with `setRuntime`. They may also appear in `names`.
   */
  runtime?: Iterable<string>;
}

const SECRET_NAME = /^[A-Za-z0-9_-]+$/;

/** Shared by a vault and the scoped vaults made from it. */
interface VaultState {
  values: ReadonlyMap<string, string>;
  unavailable: ReadonlyMap<string, string>;
  patterns?: Patterns;
}

const SCOPE = Symbol('scope');

/**
 * Holds resolved secret values. Everything the agent, logs and reports see uses placeholders
 * (`${secrets.password}`); real values are swapped in only for text typed on the device, and
 * `scrub` turns any real value that leaks back (UI hierarchy, logs, errors) into its placeholder.
 *
 * To type a test's text, scope the vault to that test first:
 * `env.vault.forTest(test.secrets).resolve(text)`. The scoped vault refuses every secret the test
 * does not reference, so a prompt-injected `${secrets.other}` cannot make the agent type an
 * unrelated secret. Scrubbing always covers every secret.
 */
export class SecretVault {
  readonly #state: VaultState;
  /** Names `resolve` may type. `undefined` on the unscoped env vault. */
  readonly #allowed: ReadonlySet<string> | undefined;
  /** Runtime secrets of this scoped vault, if it declared any. */
  readonly #runtime: RuntimeOverlay | undefined;

  constructor(values: Readonly<Record<string, string>> = {}, options: SecretVaultOptions = {}) {
    const map = new Map(Object.entries(values));
    const scoped = (options as { [SCOPE]?: { state: VaultState; allowed: ReadonlySet<string>; runtime?: RuntimeOverlay } })[SCOPE];
    if (scoped) {
      this.#state = scoped.state;
      this.#allowed = scoped.allowed;
      this.#runtime = scoped.runtime;
      return;
    }
    this.#state = {
      values: map,
      unavailable: new Map(Object.entries(options.unavailable ?? {}).filter(([k]) => !map.has(k))),
    };
    this.#allowed = undefined;
    this.#runtime = undefined;
    const short = this.unscrubbableNames();
    if (short.length && !options.allowShortSecrets) throw new ShortSecretError(short);
  }

  static empty(): SecretVault {
    return new SecretVault();
  }

  /**
   * The vault to type a test's text with: it resolves only `names` (a compiled test's `secrets`)
   * and throws on any other placeholder. Throws now if a named secret is unknown or has no value.
   *
   * `runtime` names (a compiled test's `runtimeSecrets`) need no value yet: the test sets them with
   * `setRuntime` on the returned vault. Each call gets its own empty overlay, so runtime values
   * never reach the shared vault or another scoped vault. A runtime name may not shadow a secret
   * that has a value. Called on a scoped vault, the new vault copies the parent's value of each
   * runtime name it redeclares and still scrubs every runtime value the parent holds.
   */
  forTest(names: Iterable<string>, options: ForTestOptions = {}): SecretVault {
    const runtime = new Set(options.runtime ?? []);
    const allowed = new Set([...names, ...runtime]);
    const problems: string[] = [];
    for (const name of [...allowed].sort()) {
      if (this.#allowed && !this.#allowed.has(name)) problems.push(`secret "${name}" is outside this vault's scope`);
      else if (runtime.has(name)) {
        if (!SECRET_NAME.test(name)) problems.push(`runtime secret name "${name}" may only use letters, digits, _ and -`);
        else if (this.#state.values.has(name)) problems.push(`runtime secret "${name}" has the same name as a secret that already has a value`);
      } else if (!this.#state.values.has(name)) problems.push(this.#missing(name));
    }
    if (problems.length) throw new Error(problems.join('; '));
    const parent = this.#runtime;
    let overlay: RuntimeOverlay | undefined;
    if (runtime.size) {
      // A nested scope copies the values its parent already holds for the names it redeclares;
      // later setRuntime calls on either vault do not reach the other.
      const values = new Map<string, string>();
      for (const name of runtime) {
        const v = parent?.values.get(name);
        if (v !== undefined) values.set(name, v);
      }
      overlay = { names: runtime, values, retired: [] };
    }
    if (parent && (parent.values.size || parent.retired.length)) {
      // Every value the parent holds stays scrubbed in the child, in scope or not.
      overlay ??= { names: runtime, values: new Map(), retired: [] };
      for (const [name, v] of [...parent.values, ...parent.retired]) if (overlay.values.get(name) !== v) overlay.retired.push([name, v]);
    }
    return new SecretVault({}, { [SCOPE]: { state: this.#state, allowed, runtime: overlay } } as SecretVaultOptions);
  }

  /**
   * Store the value of a runtime secret declared with `forTest(names, { runtime })`, e.g. a
   * one-time code. Only this scoped vault sees it: `resolve` types it from now on, and `scrub`,
   * `scrubBytes` and `scrubDeep` on this vault redact it from now on (its pattern cache is
   * rebuilt). A replaced value stays scrubbed.
   *
   * The value must be at least MIN_SCRUBBABLE_SECRET_LENGTH (3) characters, because a shorter one
   * cannot be scrubbed; there is no opt-out here. One-time codes are 4 or more characters (the
   * default inbox pattern needs 4-8 digits, TOTP gives 6-8), so they always qualify.
   */
  setRuntime(name: string, value: string): void {
    const overlay = this.#runtime;
    if (!overlay || !overlay.names.has(name)) {
      const declared = overlay ? [...overlay.names].sort().join(', ') : '';
      throw new Error(`"${name}" is not a runtime secret of this vault (runtime secrets: ${declared || 'none'})`);
    }
    if (typeof value !== 'string') throw new TypeError(`runtime secret "${name}" must be a string`);
    if (value.length < MIN_SCRUBBABLE_SECRET_LENGTH) throw new ShortSecretError([name]);
    const previous = overlay.values.get(name);
    if (previous !== undefined && previous !== value) overlay.retired.push([name, previous]);
    overlay.values.set(name, value);
    overlay.patterns = undefined;
  }

  /** Runtime secret names this scoped vault declared (set or not), never values. */
  get runtimeNames(): string[] {
    return this.#runtime ? [...this.#runtime.names].sort() : [];
  }

  /** Whether a declared runtime secret has been set. */
  hasRuntime(name: string): boolean {
    return this.#runtime?.values.has(name) ?? false;
  }

  /** Names `resolve` may type, or `undefined` when the vault is not scoped to a test. */
  get scope(): string[] | undefined {
    return this.#allowed ? [...this.#allowed].sort() : undefined;
  }

  /** Secret names that have values, never the values. */
  get names(): string[] {
    return [...this.#state.values.keys()].sort();
  }

  /** Declared secrets without a value (environment variable not set). */
  get unavailableNames(): string[] {
    return [...this.#state.unavailable.keys()].sort();
  }

  has(name: string): boolean {
    return this.#state.values.has(name);
  }

  get size(): number {
    return this.#state.values.size;
  }

  /** The placeholder the agent sees for a secret. Throws for an unknown name. */
  placeholderFor(name: string): string {
    if (!this.#state.values.has(name) && !this.#state.unavailable.has(name) && !this.#runtime?.names.has(name)) {
      throw new Error(`unknown secret "${name}"${this.#hint()}`);
    }
    return secretPlaceholder(name);
  }

  /** Names whose values are too short to scrub safely (only possible with allowShortSecrets). */
  unscrubbableNames(): string[] {
    return [...this.#state.values].filter(([, v]) => v.length < MIN_SCRUBBABLE_SECRET_LENGTH).map(([k]) => k);
  }

  /**
   * Replace `${secrets.x}` placeholders with real values. Call this only on text that goes to the
   * device (typing), and on a vault from `forTest`: a scoped vault throws for any secret outside
   * its test. Throws on an unknown placeholder rather than typing it literally.
   */
  resolve(text: string): string {
    return text.replace(SECRET_PLACEHOLDER, (_m, name: string) => {
      if (this.#allowed && !this.#allowed.has(name)) {
        throw new Error(`secret "${name}" is not referenced by this test and cannot be typed (allowed: ${this.scope!.join(', ') || 'none'})`);
      }
      if (this.#runtime?.names.has(name)) {
        const runtimeValue = this.#runtime.values.get(name);
        if (runtimeValue === undefined) {
          throw new Error(`runtime secret "${name}" has no value yet: the step that saves it (save_as: ${name}) has not run`);
        }
        return runtimeValue;
      }
      const value = this.#state.values.get(name);
      if (value === undefined) throw new Error(this.#missing(name));
      return value;
    });
  }

  /** Replace every real secret value in `text` with its placeholder. Use for prompts, logs, reports. */
  scrub(text: string): string;
  scrub(text: string | undefined): string | undefined;
  scrub(text: string | undefined): string | undefined {
    if (!text) return text;
    const { pattern, byValue } = this.#patterns();
    if (!pattern) return text;
    // Longest values first, placeholder tokens last: see finalrun #178. A longer secret that
    // contains a shorter one is matched whole, and a value that sits inside a placeholder token
    // (value "password" inside "${secrets.password}") does not corrupt the token.
    pattern.lastIndex = 0;
    return text.replace(pattern, (match) => byValue.get(match) ?? match);
  }

  /**
   * Replace secret values inside binary data byte for byte (UTF-8 encoded forms), so a log file
   * or hierarchy dump held in a Buffer is scrubbed without corrupting the bytes around it.
   * Returns the input when nothing matched.
   */
  scrubBytes<T extends Uint8Array>(bytes: T): T | Buffer {
    const { bytePattern, byBytes } = this.#patterns();
    if (!bytePattern || bytes.byteLength === 0) return bytes;
    const binary = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength).toString('latin1');
    bytePattern.lastIndex = 0;
    const out = binary.replace(bytePattern, (match) => byBytes.get(match) ?? match);
    return out === binary ? bytes : Buffer.from(out, 'latin1');
  }

  /**
   * Deep-scrub data for artifacts and step records: strings, keys, arrays, plain objects, Maps,
   * Sets, Errors (message, stack, cause and own fields) and binary data (Buffers, typed arrays,
   * ArrayBuffers, scrubbed byte for byte). Returns copies; the input is not changed.
   */
  scrubDeep<T>(value: T): T {
    return this.#scrubValue(value, new WeakMap()) as T;
  }

  #scrubValue(value: unknown, seen: WeakMap<object, unknown>): unknown {
    if (typeof value === 'string') return this.scrub(value);
    if (value === null || typeof value !== 'object') return value;
    if (seen.has(value)) return seen.get(value);
    if (value instanceof Date) return value;
    if (value instanceof ArrayBuffer) {
      const out = this.scrubBytes(new Uint8Array(value));
      return out instanceof Buffer ? out.buffer.slice(out.byteOffset, out.byteOffset + out.byteLength) : value;
    }
    if (ArrayBuffer.isView(value)) {
      const bytes = new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
      const out = this.scrubBytes(bytes);
      if (out === bytes) return value;
      // A Buffer stays a Buffer; any other view becomes a Uint8Array, as its length may change.
      return Buffer.isBuffer(value) ? out : new Uint8Array(out);
    }
    if (Array.isArray(value)) {
      const out: unknown[] = [];
      seen.set(value, out);
      for (const item of value) out.push(this.#scrubValue(item, seen));
      return out;
    }
    if (value instanceof Map) {
      const out = new Map<unknown, unknown>();
      seen.set(value, out);
      for (const [k, v] of value) out.set(this.#scrubValue(k, seen), this.#scrubValue(v, seen));
      return out;
    }
    if (value instanceof Set) {
      const out = new Set<unknown>();
      seen.set(value, out);
      for (const item of value) out.add(this.#scrubValue(item, seen));
      return out;
    }
    if (value instanceof Error) {
      const out = Object.create(Object.getPrototypeOf(value) as object) as Error;
      seen.set(value, out);
      const hidden = (key: string, v: unknown): void => {
        Object.defineProperty(out, key, { value: v, writable: true, configurable: true, enumerable: false });
      };
      hidden('message', this.scrub(value.message));
      if (value.stack !== undefined) hidden('stack', this.scrub(value.stack));
      if ('cause' in value) hidden('cause', this.#scrubValue(value.cause, seen));
      for (const [k, v] of Object.entries(value)) (out as unknown as Record<string, unknown>)[this.scrub(k)] = this.#scrubValue(v, seen);
      return out;
    }
    const out: Record<string, unknown> = {};
    seen.set(value, out);
    for (const [k, v] of Object.entries(value)) out[this.scrub(k)] = this.#scrubValue(v, seen);
    return out;
  }

  #patterns(): Patterns {
    const overlay = this.#runtime;
    if (overlay && (overlay.values.size || overlay.retired.length)) {
      // Base values first: on an identical form the declared secret's placeholder wins.
      overlay.patterns ??= buildPatterns([...this.#state.values, ...overlay.values, ...overlay.retired]);
      return overlay.patterns;
    }
    this.#state.patterns ??= buildPatterns(this.#state.values);
    return this.#state.patterns;
  }

  #missing(name: string): string {
    const reason = this.#state.unavailable.get(name);
    return reason ? `secret "${name}" has no value: ${reason}` : `unknown secret "${name}"${this.#hint()}`;
  }

  #hint(): string {
    const names = [...new Set([...this.names, ...this.unavailableNames, ...this.runtimeNames])].sort();
    return names.length ? ` (known secrets: ${names.join(', ')})` : ' (no secrets are defined)';
  }

  /** Never serialise values. */
  toJSON(): Record<string, string> {
    return Object.fromEntries([...new Set([...this.names, ...this.runtimeNames])].sort().map((n) => [n, secretPlaceholder(n)]));
  }

  [inspect.custom](): string {
    return `SecretVault { ${[...new Set([...this.names, ...this.runtimeNames])].sort().map((n) => `${n}: '${secretPlaceholder(n)}'`).join(', ')} }`;
  }
}

/** Scrub patterns for (name, value) pairs; values too short to scrub are skipped. */
function buildPatterns(entries: Iterable<[string, string]>): Patterns {
  const byValue = new Map<string, string>();
  for (const [name, value] of entries) {
    if (value.length < MIN_SCRUBBABLE_SECRET_LENGTH) continue;
    for (const form of encodedForms(value)) {
      if (form.length >= MIN_SCRUBBABLE_SECRET_LENGTH && !byValue.has(form)) byValue.set(form, secretPlaceholder(name));
    }
  }
  const byBytes = new Map<string, string>();
  for (const [form, placeholder] of byValue) {
    const binary = Buffer.from(form, 'utf8').toString('latin1');
    if (!byBytes.has(binary)) byBytes.set(binary, placeholder);
  }
  const build = (forms: Iterable<string>): RegExp | undefined => {
    const sorted = [...forms].sort((a, b) => b.length - a.length);
    return sorted.length ? new RegExp([...sorted.map(escapeRegExp), PLACEHOLDER_TOKEN_ALTERNATIVE].join('|'), 'g') : undefined;
  };
  return { pattern: build(byValue.keys()), byValue, bytePattern: build(byBytes.keys()), byBytes };
}

/**
 * The raw value plus the forms it takes when it is embedded in JSON, URLs, HTML or base64, which
 * is how secrets usually leak into logs, hierarchy dumps and auth headers. Each encoding is
 * applied to the value as given and to its NFC and NFD forms, since a device or log may report
 * the text in a different Unicode normalization than the env file holds (and assertion messages
 * NFC-normalize screen text).
 */
function encodedForms(value: string): string[] {
  const forms = new Set<string>();
  for (const v of new Set([value, value.normalize('NFC'), value.normalize('NFD')])) {
    for (const form of encodedFormsOf(v)) forms.add(form);
  }
  return [...forms];
}

function encodedFormsOf(value: string): string[] {
  const forms = new Set<string>([value]);
  forms.add(JSON.stringify(value).slice(1, -1));
  // JSON written with ASCII-only escaping (\uXXXX for every non-ASCII character).
  forms.add(JSON.stringify(value).slice(1, -1).replace(/[\u007f-￿]/g, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`));
  try {
    forms.add(encodeURIComponent(value));
  } catch {
    // lone surrogates cannot be URI-encoded; the raw form still applies
  }
  forms.add(value.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;'));
  const bytes = Buffer.from(value, 'utf8');
  const base64 = bytes.toString('base64');
  forms.add(base64);
  forms.add(base64.replace(/=+$/, ''));
  forms.add(bytes.toString('base64url'));
  return [...forms];
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
