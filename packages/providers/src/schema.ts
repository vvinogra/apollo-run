import { z } from 'zod';

type Json = null | boolean | number | string | Json[] | { [k: string]: Json };
type JsonObject = { [k: string]: Json };

/** Keywords some providers reject; dropped from emitted schemas. Validation still uses the full Zod schema. */
const UNSAFE_KEYWORDS = new Set([
  '$schema',
  // z.record emits `propertyNames`, which Anthropic rejects with HTTP 400 (finalrun #100/#146).
  'propertyNames',
  // Not supported by OpenAI strict mode, Gemini or Anthropic structured outputs.
  'patternProperties',
  'unevaluatedProperties',
  'dependentRequired',
  'dependentSchemas',
  'if',
  'then',
  'else',
  'contentEncoding',
  'contentMediaType',
]);

function sanitize(node: Json): Json {
  if (Array.isArray(node)) return node.map(sanitize);
  if (node === null || typeof node !== 'object') return node;
  const out: JsonObject = {};
  for (const [key, value] of Object.entries(node)) {
    if (UNSAFE_KEYWORDS.has(key)) continue;
    // `properties`, `$defs` and `definitions` map names to schemas: keep every name, sanitize each schema.
    if ((key === 'properties' || key === '$defs' || key === 'definitions') && value && typeof value === 'object' && !Array.isArray(value)) {
      out[key] = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, sanitize(v)]));
      continue;
    }
    out[key] = sanitize(value);
  }
  return out;
}

/**
 * JSON Schema for a Zod schema that every provider accepts.
 * Validation of the reply always runs against the original Zod schema.
 */
export function toProviderJsonSchema(schema: z.ZodType): JsonObject {
  const raw = z.toJSONSchema(schema, { target: 'draft-07', unrepresentable: 'any', io: 'output' }) as Json;
  return sanitize(raw) as JsonObject;
}

/**
 * Pull a JSON value out of model text: accepts bare JSON, a ```json fenced block,
 * or JSON surrounded by prose. Throws SyntaxError with the parser's message when
 * nothing parses (e.g. truncated output).
 */
export function extractJson(text: string): unknown {
  const trimmed = text.trim();
  if (!trimmed) throw new SyntaxError('empty response');
  try {
    return JSON.parse(trimmed);
  } catch (first) {
    const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(trimmed);
    if (fence?.[1]) {
      try {
        return JSON.parse(fence[1].trim());
      } catch { /* fall through */ }
    }
    const start = trimmed.search(/[[{]/);
    const end = Math.max(trimmed.lastIndexOf('}'), trimmed.lastIndexOf(']'));
    if (start >= 0 && end > start) {
      try {
        return JSON.parse(trimmed.slice(start, end + 1));
      } catch { /* fall through */ }
    }
    throw first instanceof SyntaxError ? first : new SyntaxError(String(first));
  }
}

export type ValidationResult<T> = { ok: true; value: T } | { ok: false; error: string };

/** Parse and validate; the error text is what we send back to the model in the repair retry. */
export function validateOutput<T>(schema: z.ZodType<T>, text: string): ValidationResult<T> {
  let value: unknown;
  try {
    value = extractJson(text);
  } catch (e) {
    return { ok: false, error: `Response is not valid JSON (${(e as Error).message}).` };
  }
  const parsed = schema.safeParse(value);
  if (parsed.success) return { ok: true, value: parsed.data };
  return { ok: false, error: `Response JSON does not match the schema:\n${z.prettifyError(parsed.error)}` };
}

/** Instruction appended to the system prompt for providers without native schema enforcement. */
export function jsonInstruction(jsonSchema: JsonObject): string {
  return [
    'Reply with a single JSON value only: no prose, no markdown fences.',
    'It must validate against this JSON Schema:',
    JSON.stringify(jsonSchema),
  ].join('\n');
}
