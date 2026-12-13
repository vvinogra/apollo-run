import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toProviderJsonSchema } from '@appolo/providers';
import { PlannerDecision } from '../planner.js';
import { GrounderReply, grounderReplyFor } from '../grounder.js';

// @ai-sdk/anthropic only uses native structured output (`output_config.format`) for schemas with at
// most 10 optional properties in total and no open objects; anything else silently falls back to the
// JSON-tool mode. The rule lives in its unexported `supportsNativeStructuredOutputSchema`
// (dist/index.js, MAX_OPTIONAL_PROPERTIES = 10), so the walk below mirrors it and the limit is hardcoded.
const ANTHROPIC_MAX_OPTIONAL_PROPERTIES = 10;

type Node = Record<string, unknown>;
const isRecord = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v);

function stats(node: unknown, root: Node): { optional: number; open: number } {
  const s = { optional: 0, open: 0 };
  if (!isRecord(node)) return s;
  const add = (child: unknown) => {
    const c = stats(child, root);
    s.optional += c.optional;
    s.open += c.open;
  };
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#')) {
    add(node.$ref.slice(1).split('/').filter(Boolean).reduce<unknown>((cur, key) => (isRecord(cur) ? cur[key] : undefined), root));
  }
  const { additionalProperties: ap, patternProperties: pp, properties, type } = node;
  const isObject = type === 'object' || (Array.isArray(type) && type.includes('object'));
  if (ap === true || isRecord(ap) || (isRecord(pp) && Object.keys(pp).length > 0) || (isObject && properties == null && ap !== false)) s.open++;
  if (isRecord(properties)) {
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    s.optional += Object.keys(properties).filter((k) => !required.has(k)).length;
  }
  for (const k of ['additionalProperties', 'contains', 'else', 'if', 'items', 'not', 'then']) (Array.isArray(node[k]) ? (node[k] as unknown[]) : [node[k]]).forEach(add);
  for (const k of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) if (Array.isArray(node[k])) (node[k] as unknown[]).forEach(add);
  for (const k of ['dependentSchemas', 'patternProperties', 'properties']) if (isRecord(node[k])) Object.values(node[k] as Node).forEach(add);
  return s;
}

for (const [name, schema] of [
  ['PlannerDecision', PlannerDecision],
  ['GrounderReply', GrounderReply],
  ['grounderReplyFor', grounderReplyFor(new Map())],
] as const) {
  test(`${name} JSON schema is eligible for Anthropic native structured output`, () => {
    const json = toProviderJsonSchema(schema);
    const s = stats(json, json);
    assert.ok(s.optional <= ANTHROPIC_MAX_OPTIONAL_PROPERTIES, `${s.optional} optional properties (limit ${ANTHROPIC_MAX_OPTIONAL_PROPERTIES})`);
    assert.equal(s.open, 0, 'no open objects (records, free-form objects)');
  });
}

test('the walker counts what the SDK counts: optional properties and open objects', () => {
  const sample = { type: 'object', properties: { a: { type: 'string' }, m: { type: 'object', additionalProperties: { type: 'string' } } }, required: [] };
  assert.deepEqual(stats(sample, sample), { optional: 2, open: 1 });
});
