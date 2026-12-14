/** A `${memory.x}` that cannot be filled in: the step fails with this message. */
export class MemoryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MemoryError';
  }
}

const MEMORY = /\$\{memory\.([A-Za-z0-9_-]+)\}/g;
/** Any reference the compiler knows, to find one formed by joining a value with the text next to it. */
const REFERENCE = /\$\{(variables|secrets|params|memory)\.([A-Za-z0-9_-]+)\}/g;

/**
 * The shared memory of one test attempt: values `remember` steps read on any device, filled into
 * later steps' `${memory.x}` placeholders when they start.
 */
export class TestMemory {
  readonly #values = new Map<string, string>();

  set(name: string, value: string): void {
    this.#values.set(name, value);
  }

  get size(): number {
    return this.#values.size;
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
