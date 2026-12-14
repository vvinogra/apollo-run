/** A `${memory.x}` that cannot be filled in: the step fails with this message. */
export class MemoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryError';
  }
}

/** Remembered values shorter than this are not masked: they would garble ordinary text. */
export const MIN_MASKED_LENGTH = 3;

const escapeRegExp = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const MEMORY = /\$\{memory\.([A-Za-z0-9_-]+)\}/g;
/** Any reference the compiler knows, to find one formed by joining a value with the text next to it. */
const REFERENCE = /\$\{(variables|secrets|params|memory)\.([A-Za-z0-9_-]+)\}/g;

/**
 * The shared memory of one test attempt: values `remember` steps read on any device, filled into
 * later steps' `${memory.x}` placeholders when they start.
 */
export class TestMemory {
  readonly #values = new Map<string, string>();
  /** Every value ever stored, with its name: a replaced value stays masked. Longest first, built lazily. */
  readonly #masked = new Map<string, string>();
  #pattern: RegExp | undefined;

  set(name: string, value: string): void {
    this.#values.set(name, value);
    // A value shorter than MIN_MASKED_LENGTH collides with ordinary text (the vault's rule for secrets).
    for (const form of new Set([value, value.normalize('NFC'), value.normalize('NFD')])) {
      if (form.length >= MIN_MASKED_LENGTH && !this.#masked.has(form)) {
        this.#masked.set(form, name);
        this.#pattern = undefined;
      }
    }
  }

  /**
   * `text` with every value this memory has stored (3 or more characters, in its NFC and NFD forms
   * too) replaced by its `${memory.<name>}` placeholder, longest value first, so reports never show
   * what was read off a screen. Placeholder tokens already in the text are kept whole.
   */
  redact(text: string): string;
  redact(text: string | undefined): string | undefined;
  redact(text: string | undefined): string | undefined {
    if (!text || this.#masked.size === 0) return text;
    if (this.#pattern === undefined) {
      // A value ending in `$` must not take the `$` of a placeholder token right after it (`US$` before
      // `{memory.b}`): it is matched only where no `{` follows.
      const values = [...this.#masked.keys()].sort((a, b) => b.length - a.length)
        .map((v) => (v.endsWith('$') ? `${escapeRegExp(v)}(?!\\{)` : escapeRegExp(v)));
      // A placeholder token is matched whole and kept, so a value inside one (`code` in
      // `${memory.code}`) never garbles it; values cannot hold `${`, so no value starts a token.
      this.#pattern = new RegExp(`\\$\\{[A-Za-z]+\\.[A-Za-z0-9_-]+\\}|${values.join('|')}`, 'g');
    }
    const pattern = this.#pattern;
    pattern.lastIndex = 0;
    return text.replace(pattern, (m) => {
      const name = this.#masked.get(m);
      return name === undefined ? m : `\${memory.${name}}`;
    });
  }

  get size(): number {
    return this.#values.size;
  }

  /** The names of the values stored, sorted: what a sink records as masked (`memoryMasked`), never the values. */
  names(): string[] {
    return [...this.#values.keys()].sort();
  }

  /**
   * A memory that masks every value any of `memories` masks, each under its own name: the values
   * every attempt of a test remembered, so that runSuite can mask each attempt's saved files with
   * them all (a value one attempt read can be on screen in another that never read it).
   */
  static union(memories: readonly TestMemory[]): TestMemory {
    const out = new TestMemory();
    for (const m of memories) {
      for (const [name, value] of m.#values) out.#values.set(name, value);
      for (const [form, name] of m.#masked) if (!out.#masked.has(form)) out.#masked.set(form, name);
    }
    return out;
  }

  /** Whether `redact` already masks every value `other` masks (so masking again with `other` changes nothing). */
  masksAll(other: TestMemory): boolean {
    for (const form of other.#masked.keys()) if (!this.#masked.has(form)) return false;
    return true;
  }

  /**
   * `text` with every `${memory.x}` replaced by its value, inserted as is (never scanned again).
   * Throws MemoryError for a name not set yet (its `remember` step did not run) and when a value
   * joins the text next to it into a `${...}` reference that was not in the text (a value `$`
   * before `{secrets.x}`), so such text never reaches the agent or the vault.
   */
  fill(text: string): string {
    if (!text.includes('${memory.')) return text;
    const boundaries: number[] = [];
    let shift = 0;
    const out = text.replace(MEMORY, (match: string, name: string, offset: number) => {
      const value = this.#values.get(name);
      if (value === undefined) throw new MemoryError(`memory "${name}" was not set (the step that remembers it did not run)`);
      const start = offset + shift;
      boundaries.push(start, start + value.length);
      shift += value.length - match.length;
      return value;
    });
    for (const m of out.matchAll(REFERENCE)) {
      const from = m.index;
      const to = from + m[0].length;
      if (boundaries.some((b) => b > from && b < to)) {
        throw new MemoryError(`a remembered value joins the text next to it into ${m[0].slice(0, 2)}${m[1]}.…}, which is not allowed`);
      }
      // A reference wholly inside a value cannot happen (values never contain "${"); one wholly in
      // the text was there already and is handled as before (secrets typed by the vault).
    }
    return out;
  }
}

/**
 * Fields whose values are names, ids, hashes or fixed words rather than text from the screen, the
 * model or the typed actions: `redactDeep` leaves them alone, so a short remembered value (`123`)
 * never garbles a screenshot hash, a model id or a discriminant.
 */
const KEEP_FIELDS = new Set([
  'type', 'kind', 'status', 'cause', 'verdict', 'outcome', 'hash', 'before', 'after',
  'modelId', 'role', 'foregroundApp', 'appId', 'secret', 'source', 'device', 'testId', 'phase', 'budgetScope',
  // What an artifact sink writes in place of binary data: a file name, why it was left out; the
  // network capture's HAR file name.
  'file', 'omitted', 'har',
]);

/**
 * `value` with `redact` applied to every string in it, through arrays and plain objects, except the
 * fields in KEEP_FIELDS. Binary data and other objects pass through unchanged.
 */
export function redactDeep<T>(value: T, redact: (text: string) => string): T {
  if (typeof value === 'string') return redact(value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => redactDeep(v, redact)) as T;
  if (value && typeof value === 'object' && !ArrayBuffer.isView(value)) {
    const proto = Object.getPrototypeOf(value);
    if (proto !== Object.prototype && proto !== null) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, KEEP_FIELDS.has(k) ? v : redactDeep(v as unknown, redact)])) as T;
  }
  return value;
}
