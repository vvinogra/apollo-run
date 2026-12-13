import { test } from 'node:test';
import assert from 'node:assert/strict';
import { z } from 'zod';
import { extractJson, toProviderJsonSchema, validateOutput } from './schema.js';

test('z.record emits no propertyNames (Anthropic rejects it, finalrun #100/#146)', () => {
  const schema = z.object({
    labels: z.record(z.string(), z.number()),
    nested: z.object({ m: z.record(z.enum(['a', 'b']), z.string()) }),
    list: z.array(z.record(z.string(), z.boolean())),
  });
  // Sanity: zod itself does emit it.
  assert.match(JSON.stringify(z.toJSONSchema(schema)), /propertyNames/);
  const json = JSON.stringify(toProviderJsonSchema(schema));
  assert.doesNotMatch(json, /propertyNames/);
  assert.doesNotMatch(json, /\$schema/);
  assert.match(json, /"additionalProperties":\{"type":"number"\}/);
});

test('a property literally named propertyNames survives', () => {
  const json = toProviderJsonSchema(z.object({ propertyNames: z.string() })) as { properties: Record<string, unknown>; required: string[] };
  assert.ok('propertyNames' in json.properties);
  assert.deepEqual(json.required, ['propertyNames']);
});

test('extractJson accepts bare JSON, fenced JSON and JSON inside prose', () => {
  assert.deepEqual(extractJson('{"a":1}'), { a: 1 });
  assert.deepEqual(extractJson('```json\n{"a":2}\n```'), { a: 2 });
  assert.deepEqual(extractJson('Sure! {"a":3} hope that helps'), { a: 3 });
  assert.throws(() => extractJson('{"a":'), SyntaxError);
  assert.throws(() => extractJson('   '), SyntaxError);
});

test('validateOutput returns the zod error text for the repair prompt', () => {
  const s = z.object({ n: z.number() });
  assert.deepEqual(validateOutput(s, '{"n":1}'), { ok: true, value: { n: 1 } });
  const bad = validateOutput(s, '{"n":"x"}');
  assert.equal(bad.ok, false);
  assert.match(!bad.ok ? bad.error : '', /n/);
  const trunc = validateOutput(s, '{"n":');
  assert.match(!trunc.ok ? trunc.error : '', /not valid JSON/);
});
