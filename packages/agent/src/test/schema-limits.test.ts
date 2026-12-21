import { test } from 'node:test';
import assert from 'node:assert/strict';
import { toProviderJsonSchema } from '@apollo-run/providers';
import { PlannerBatchDecision, PlannerDecision } from '../planner.js';
import { GrounderReply, grounderReplyFor } from '../grounder.js';
import { VerifierVerdict } from '../verifier.js';

// @ai-sdk/anthropic only uses native structured output (`output_config.format`) for schemas with at
// most 10 optional properties in total and no open objects; anything else silently falls back to the
// JSON-tool mode. The rule lives in its unexported `supportsNativeStructuredOutputSchema`
// (dist/index.js, MAX_OPTIONAL_PROPERTIES = 10), so the walk below mirrors it and the limit is hardcoded.
const ANTHROPIC_MAX_OPTIONAL_PROPERTIES = 10;
// Anthropic structured outputs / strict tools also allow at most 16 parameters with union types
// (`anyOf`, `oneOf` or a `type` array, e.g. a nullable field) per request, across all strict schemas
// (docs: Structured outputs, "Schema complexity limits"). Each schema here is sent alone, so each must fit.
const ANTHROPIC_MAX_UNION_PROPERTIES = 16;

type Node = Record<string, unknown>;
const isRecord = (v: unknown): v is Node => typeof v === 'object' && v !== null && !Array.isArray(v);

const deref = (node: unknown, root: Node): unknown =>
  isRecord(node) && typeof node.$ref === 'string' && node.$ref.startsWith('#')
    ? node.$ref.slice(1).split('/').filter(Boolean).reduce<unknown>((cur, key) => (isRecord(cur) ? cur[key] : undefined), root)
    : node;
const isUnion = (node: unknown): boolean => isRecord(node) && (Array.isArray(node.anyOf) || Array.isArray(node.oneOf) || Array.isArray(node.type));

function stats(node: unknown, root: Node): { optional: number; open: number; unions: number } {
  const s = { optional: 0, open: 0, unions: 0 };
  if (!isRecord(node)) return s;
  const add = (child: unknown) => {
    const c = stats(child, root);
    s.optional += c.optional;
    s.open += c.open;
    s.unions += c.unions;
  };
  if (typeof node.$ref === 'string' && node.$ref.startsWith('#')) add(deref(node, root));
  const { additionalProperties: ap, patternProperties: pp, properties, type } = node;
  const isObject = type === 'object' || (Array.isArray(type) && type.includes('object'));
  if (ap === true || isRecord(ap) || (isRecord(pp) && Object.keys(pp).length > 0) || (isObject && properties == null && ap !== false)) s.open++;
  if (isRecord(properties)) {
    const required = new Set(Array.isArray(node.required) ? node.required : []);
    s.optional += Object.keys(properties).filter((k) => !required.has(k)).length;
    s.unions += Object.values(properties).filter((p) => isUnion(p) || isUnion(deref(p, root))).length;
  }
  for (const k of ['additionalProperties', 'contains', 'else', 'if', 'items', 'not', 'then']) (Array.isArray(node[k]) ? (node[k] as unknown[]) : [node[k]]).forEach(add);
  for (const k of ['allOf', 'anyOf', 'oneOf', 'prefixItems']) if (Array.isArray(node[k])) (node[k] as unknown[]).forEach(add);
  for (const k of ['dependentSchemas', 'patternProperties', 'properties']) if (isRecord(node[k])) Object.values(node[k] as Node).forEach(add);
  return s;
}

for (const [name, schema] of [
  ['PlannerDecision', PlannerDecision],
  ['PlannerBatchDecision', PlannerBatchDecision],
  ['GrounderReply', GrounderReply],
  ['grounderReplyFor', grounderReplyFor(new Map())],
  ['VerifierVerdict', VerifierVerdict],
] as const) {
  test(`${name} JSON schema is eligible for Anthropic native structured output`, () => {
    const json = toProviderJsonSchema(schema);
    const s = stats(json, json);
    assert.ok(s.optional <= ANTHROPIC_MAX_OPTIONAL_PROPERTIES, `${s.optional} optional properties (limit ${ANTHROPIC_MAX_OPTIONAL_PROPERTIES})`);
    assert.equal(s.open, 0, 'no open objects (records, free-form objects)');
    assert.ok(s.unions <= ANTHROPIC_MAX_UNION_PROPERTIES, `${s.unions} union-typed properties (limit ${ANTHROPIC_MAX_UNION_PROPERTIES})`);
  });
}

test('the walker counts what the SDK counts: optional properties and open objects', () => {
  const sample = { type: 'object', properties: { a: { type: 'string' }, m: { type: 'object', additionalProperties: { type: 'string' } } }, required: [] };
  assert.deepEqual(stats(sample, sample), { optional: 2, open: 1, unions: 0 });
});

test('the walker counts union-typed properties: anyOf, oneOf, type arrays, through $ref and nested', () => {
  const sample = {
    type: 'object',
    properties: {
      n: { type: ['number', 'null'] },
      u: { anyOf: [{ type: 'string' }, { type: 'object', properties: { i: { oneOf: [{ type: 'number' }, { type: 'null' }] } }, required: ['i'], additionalProperties: false }] },
      r: { $ref: '#/$defs/maybe' },
      plain: { type: 'string' },
    },
    required: ['n', 'u', 'r', 'plain'],
    additionalProperties: false,
    $defs: { maybe: { anyOf: [{ type: 'boolean' }, { type: 'null' }] } },
  };
  assert.deepEqual(stats(sample, sample), { optional: 0, open: 0, unions: 4 });
});
