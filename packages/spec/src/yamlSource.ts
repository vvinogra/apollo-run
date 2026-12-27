import { readFile } from 'node:fs/promises';
import { isMap, isPair, isScalar, isSeq, LineCounter, parseDocument, type Document, type Node } from 'yaml';
import type { z } from 'zod';
import { SpecError, formatField, type FieldPath, type SpecIssue } from './errors.js';

export interface Position {
  line: number;
  column: number;
}

/** A parsed YAML file that can map field paths back to line numbers. */
export class YamlSource {
  readonly file: string;
  readonly data: unknown;
  readonly #doc: Document;
  readonly #lines: LineCounter;

  private constructor(file: string, doc: Document, lines: LineCounter) {
    this.file = file;
    this.#doc = doc;
    this.#lines = lines;
    this.data = doc.toJS({ maxAliasCount: 100 });
  }

  static parse(text: string, file: string): YamlSource {
    const lines = new LineCounter();
    const doc = parseDocument(text, { lineCounter: lines, prettyErrors: true, uniqueKeys: true });
    if (doc.errors.length > 0) {
      throw new SpecError(
        doc.errors.map((e) => ({
          file,
          line: e.linePos?.[0]?.line,
          column: e.linePos?.[0]?.col,
          message: e.code === 'MULTIPLE_DOCS'
            ? 'a file holds one YAML document, and this one has more (a "---" line starts a new one); keep one per file'
            : `invalid YAML: ${e.message.split('\n')[0]}`,
        })),
      );
    }
    return new YamlSource(file, doc, lines);
  }

  static async read(file: string): Promise<YamlSource> {
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code;
      throw new SpecError([{ file, message: code === 'ENOENT' ? 'file not found' : `cannot read file (${code ?? String(err)})` }]);
    }
    return YamlSource.parse(text, file);
  }

  /**
   * Position of the node at `path`. When the path does not exist (a missing field), returns the
   * position of the deepest existing ancestor. With `key`, points at the mapping key instead of
   * its value (used for unknown keys).
   */
  locate(path: FieldPath, key?: string): Position | undefined {
    // An empty document has no nodes: point at its first line.
    if (this.#doc.contents === null || rangeStart(this.#doc.contents) === undefined) return { line: 1, column: 1 };
    let node: unknown = this.#doc.contents;
    let offset = rangeStart(node);
    const segments = key === undefined ? [...path] : [...path, key];
    for (let i = 0; i < segments.length; i++) {
      const seg = segments[i]!;
      const pointAtKey = key !== undefined && i === segments.length - 1;
      if (isMap(node)) {
        const pair = node.items.find((p) => isPair(p) && isScalar(p.key) && String(p.key.value) === String(seg));
        if (!pair) break;
        const keyStart = rangeStart(pair.key);
        if (pointAtKey) {
          offset = keyStart ?? offset;
          break;
        }
        node = pair.value;
        offset = rangeStart(node) ?? keyStart ?? offset;
      } else if (isSeq(node) && typeof seg === 'number') {
        const item = node.items[seg];
        if (item === undefined) break;
        node = item;
        offset = rangeStart(node) ?? offset;
      } else {
        break;
      }
    }
    if (offset === undefined) return undefined;
    const pos = this.#lines.linePos(offset);
    return { line: pos.line, column: pos.col };
  }

  /**
   * The text of the scalar at `path` as written in the file. YAML turns `zip: 01234` into the
   * number 1234 and rounds long integers; params and variables are strings, so they keep the
   * author's text. Returns `undefined` when there is no scalar there (or it comes from an alias).
   */
  scalarText(path: FieldPath): string | undefined {
    let node: unknown = this.#doc.contents;
    for (const seg of path) {
      if (isMap(node)) {
        const pair = node.items.find((p) => isPair(p) && isScalar(p.key) && String(p.key.value) === String(seg));
        if (!pair) return undefined;
        node = pair.value;
      } else if (isSeq(node) && typeof seg === 'number') {
        node = node.items[seg];
      } else {
        return undefined;
      }
    }
    if (!isScalar(node)) return undefined;
    if (typeof node.value === 'string') return node.value;
    if (node.type === 'PLAIN' && typeof node.source === 'string') return node.source;
    return node.value === null || node.value === undefined ? undefined : String(node.value as string | number | boolean);
  }

  /** `value` as a string, using the source text for unquoted numbers and booleans (see scalarText). */
  scalarString(path: FieldPath, value: string | number | boolean): string {
    if (typeof value === 'string') return value;
    return this.scalarText(path) ?? String(value);
  }

  /** Build an issue for `path`, with its line and column. */
  issue(path: FieldPath, message: string, key?: string): SpecIssue {
    const pos = this.locate(path, key);
    const fieldPath = key === undefined ? path : [...path, key];
    return {
      file: this.file,
      line: pos?.line,
      column: pos?.column,
      field: fieldPath.length ? formatField(fieldPath) : undefined,
      message,
    };
  }

  error(path: FieldPath, message: string, key?: string): SpecError {
    return new SpecError([this.issue(path, message, key)]);
  }

  /** Validate `data` (or a sub-tree at `base`) against a Zod schema; issues name file, line and field. */
  validate<S extends z.ZodType>(schema: S, base: FieldPath = []): z.output<S> {
    const value = base.reduce<unknown>((v, k) => (v as Record<string | number, unknown> | undefined)?.[k], this.data);
    const result = schema.safeParse(value);
    if (result.success) return result.data;
    const lookup = (p: readonly PropertyKey[]): unknown =>
      p.reduce<unknown>((v, k) => (v as Record<PropertyKey, unknown> | undefined)?.[k], value);
    const issues = flattenIssues(result.error.issues, lookup).map((i) => {
      const path = [...base, ...(i.path as (string | number)[])];
      if (i.code === 'unrecognized_keys') {
        return i.keys.map((k) => this.issue(path, 'unknown field', k));
      }
      return [this.issue(path, i.message)];
    });
    throw new SpecError(issues.flat());
  }
}

function rangeStart(node: unknown): number | undefined {
  return (node as Node | undefined)?.range?.[0];
}

type ZodIssue = z.core.$ZodIssue;
type Lookup = (path: readonly PropertyKey[]) => unknown;

/**
 * Zod reports a failed union as one `invalid_union` issue holding each branch's issues. Pick the
 * branch that got furthest (longest path), so `steps[0].assert.visble` says "unknown field
 * visble" instead of "Invalid input".
 */
function flattenIssues(issues: readonly ZodIssue[], lookup: Lookup, prefix: PropertyKey[] = []): ZodIssue[] {
  const out: ZodIssue[] = [];
  for (const issue of issues) {
    const path = [...prefix, ...issue.path];
    if (issue.code === 'invalid_union' && issue.errors.length > 0) {
      const best = pickBranch(issue.errors, path, lookup);
      if (best) {
        out.push(...flattenIssues(best, lookup, path));
        continue;
      }
    }
    out.push({ ...issue, path } as ZodIssue);
  }
  return out;
}

function pickBranch(branches: ZodIssue[][], base: PropertyKey[], lookup: Lookup): ZodIssue[] | undefined {
  let best: ZodIssue[] | undefined;
  let bestScore = 0;
  for (const branch of branches) {
    const score = Math.max(0, ...branch.map((i) => branchScore(i, lookup([...base, ...i.path]) === undefined)));
    if (score > bestScore) {
      best = branch;
      bestScore = score;
    }
  }
  return best;
}

/**
 * How far a union branch got before failing. Unknown keys, missing fields and a wrong type at the
 * branch root all mean "this branch is the wrong shape" and score 0; a deeper failure means the
 * branch matched the shape and the author made a mistake inside it.
 */
function branchScore(issue: ZodIssue, missing: boolean): number {
  if (issue.code === 'unrecognized_keys' || missing) return 0;
  if (issue.code === 'invalid_type' && issue.path.length === 0) return 0;
  return issue.path.length + 1;
}
