/**
 * Test helpers of @apollo-run/runner (`@apollo-run/runner/testing`): a small JSON Schema validator
 * for the published schema files (packages/runner/schemas), so the tests of the runner and of the
 * CLI check a document against the file a consumer would use, not only against the zod model it
 * was generated from. No dependency: it knows the keywords those schemas use, and no others.
 */
import { readFileSync } from 'node:fs';

export type JsonSchema = Record<string, unknown>;

/** Keywords that describe and do not constrain. */
const ANNOTATIONS = new Set(['$schema', '$id', '$defs', 'title', 'description', 'examples']);
const ISO_SECONDS = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/;

const typeOf = (v: unknown): string =>
  v === null ? 'null' : Array.isArray(v) ? 'array' : typeof v === 'number' ? 'number' : typeof v;
const isType = (v: unknown, type: string): boolean =>
  type === 'integer' ? typeof v === 'number' && Number.isInteger(v) : type === 'number' ? typeof v === 'number' && Number.isFinite(v) : typeOf(v) === type;

/**
 * The reasons `value` does not match `schema` (empty: it validates). `root` resolves `$ref`. A
 * keyword this validator does not know throws, so no constraint of the schema is skipped in
 * silence. With `closed`, a property the schema does not declare is an error too: the published
 * schema is open (it accepts fields added later), and the tests use `closed` to catch a field the
 * runner writes that the schema does not describe.
 */
export function schemaViolations(value: unknown, schema: JsonSchema, root: JsonSchema = schema, options: { closed?: boolean } = {}, at = '$'): string[] {
  const out: string[] = [];
  const sub = (v: unknown, s: unknown, where: string): string[] => schemaViolations(v, s as JsonSchema, root, options, where);
  for (const [keyword, arg] of Object.entries(schema)) {
    if (ANNOTATIONS.has(keyword)) continue;
    switch (keyword) {
      case '$ref': {
        const name = /^#\/\$defs\/([A-Za-z]+)$/.exec(String(arg))?.[1];
        const target = name === undefined ? undefined : (root.$defs as Record<string, JsonSchema> | undefined)?.[name];
        if (!target) throw new Error(`${at}: cannot resolve $ref ${String(arg)}`);
        out.push(...sub(value, target, at));
        break;
      }
      case 'type': {
        const types = Array.isArray(arg) ? (arg as string[]) : [String(arg)];
        if (!types.some((t) => isType(value, t))) out.push(`${at}: expected ${types.join(' or ')}, got ${typeOf(value)}`);
        break;
      }
      case 'const':
        if (value !== arg) out.push(`${at}: expected ${JSON.stringify(arg)}, got ${JSON.stringify(value)}`);
        break;
      case 'enum':
        if (!(arg as unknown[]).includes(value)) out.push(`${at}: ${JSON.stringify(value)} is not one of ${JSON.stringify(arg)}`);
        break;
      case 'anyOf': {
        const tries = (arg as JsonSchema[]).map((s) => sub(value, s, at));
        if (!tries.some((v) => v.length === 0)) out.push(`${at}: matches none of anyOf (${tries.map((v) => v[0]).join(' | ')})`);
        break;
      }
      case 'minimum':
        if (typeof value === 'number' && value < (arg as number)) out.push(`${at}: ${value} is under ${String(arg)}`);
        break;
      case 'format':
        if (arg !== 'date-time') throw new Error(`${at}: unknown format ${String(arg)}`);
        if (typeof value === 'string' && (!ISO_SECONDS.test(value) || Number.isNaN(Date.parse(value)))) out.push(`${at}: ${JSON.stringify(value)} is not a date-time`);
        break;
      case 'required':
        if (typeOf(value) === 'object') for (const key of arg as string[]) if (!(key in (value as object))) out.push(`${at}: missing ${key}`);
        break;
      case 'properties':
        if (typeOf(value) === 'object') {
          for (const [key, s] of Object.entries(arg as Record<string, JsonSchema>)) if (key in (value as object)) out.push(...sub((value as Record<string, unknown>)[key], s, `${at}.${key}`));
          if (options.closed && schema.additionalProperties === undefined) {
            for (const key of Object.keys(value as object)) if (!(key in (arg as object))) out.push(`${at}: ${key} is not in the schema`);
          }
        }
        break;
      case 'additionalProperties':
        if (typeOf(value) === 'object') {
          const declared = (schema.properties ?? {}) as Record<string, unknown>;
          for (const [key, v] of Object.entries(value as object)) if (!(key in declared)) out.push(...sub(v, arg, `${at}.${key}`));
        }
        break;
      case 'propertyNames':
        if (typeOf(value) === 'object') for (const key of Object.keys(value as object)) out.push(...sub(key, arg, `${at} key ${key}`));
        break;
      case 'items':
        if (Array.isArray(value)) value.forEach((v, i) => out.push(...sub(v, arg, `${at}[${i}]`)));
        break;
      default:
        throw new Error(`${at}: the test's validator does not know the keyword "${keyword}"; teach it before the schema uses it`);
    }
  }
  return out;
}

/** A published schema file (packages/runner/schemas/<file>), parsed. */
export function readPublishedSchema(file: string): JsonSchema {
  return JSON.parse(readFileSync(new URL(`../../schemas/${file}`, import.meta.url), 'utf8')) as JsonSchema;
}

/**
 * The reasons `document` does not match the published schema `file` (empty: it validates), as a
 * consumer would see it (the JSON text, parsed again) and with `closed`: a field the document has
 * and the schema does not describe is a reason too.
 */
export function publishedSchemaViolations(document: unknown, file: string): string[] {
  const schema = readPublishedSchema(file);
  const doc: unknown = JSON.parse(JSON.stringify(document));
  return [...schemaViolations(doc, schema), ...schemaViolations(doc, schema, schema, { closed: true }).map((v) => `${v} (closed)`)].filter((v, i, all) => all.indexOf(v) === i);
}
