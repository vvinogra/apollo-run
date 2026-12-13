import { test } from 'node:test';
import assert from 'node:assert/strict';
import { StructuredOutputError, toProviderJsonSchema } from '@appolo/providers';
import { ground, grounderSystemPrompt, GrounderReply } from '../grounder.js';
import { GroundingError } from '../grounding-converter.js';
import { fakeLlm, GROUNDER_MODEL, node, observation, promptOf, reply, signal } from './support.js';

const search = node({ index: 12, role: 'android.widget.ImageButton', label: 'Search', bounds: { x: 900, y: 100, width: 120, height: 80 } });
const title = node({ index: 13, role: 'android.widget.TextView', text: 'Inbox', bounds: { x: 0, y: 100, width: 600, height: 80 } });
const screen = observation([search, title]);
const intent = { description: 'the Search icon in the top-right corner of the toolbar', action: 'tap' as const };

test('grounder index hit: returns the element and its center, using the grounder role', async () => {
  const { llm, calls } = fakeLlm({ grounder: [reply({ reason: 'label Search, top-right', result: { status: 'index', index: 12 } })] });
  const res = await ground({ llm, intent: { ...intent, index: 12 }, observation: screen, signal: signal(), platform: 'android' });
  assert.equal(res.kind, 'element');
  assert.deepEqual(res.kind === 'element' && { index: res.index, point: res.point, node: res.node }, { index: 12, point: { x: 960, y: 140 }, node: search });
  assert.equal(res.modelId, GROUNDER_MODEL);
  assert.equal(calls[0]!.modelId, GROUNDER_MODEL);
  const sent = promptOf(calls[0]!);
  assert.match(sent, /Target: the Search icon/);
  assert.match(sent, /For action: tap/);
  assert.match(sent, /Planner's index guess: 12/);
  assert.match(sent, /\[12\] ImageButton label=\\"Search\\"/);
});

test('grounder visual fallback: normalised 0-1000 point converted with the screen size', async () => {
  const { llm } = fakeLlm({ grounder: [reply({ reason: 'unlabelled avatar, top-left', result: { status: 'point', x: 100, y: 25 } })] });
  const res = await ground({ llm, intent, observation: screen, signal: signal() });
  assert.equal(res.kind, 'point');
  assert.deepEqual(res.kind === 'point' && [res.point, res.normalized], [{ x: 108, y: 60 }, { x: 100, y: 25 }]);
});

test('grounder not_found is a result, not an error', async () => {
  const { llm } = fakeLlm({ grounder: [reply({ reason: 'no search icon on screen', result: { status: 'not_found' } })] });
  const res = await ground({ llm, intent, observation: screen, signal: signal() });
  assert.deepEqual({ kind: res.kind, reason: res.reason }, { kind: 'not_found', reason: 'no search icon on screen' });
});

test('an index that was not listed to the model is a GroundingError', async () => {
  const hidden = node({ index: 30, role: 'android.widget.FrameLayout' }); // filtered out: nothing to match on
  const { llm } = fakeLlm({ grounder: [reply({ reason: 'x', result: { status: 'index', index: 30 } })] });
  await assert.rejects(
    ground({ llm, intent, observation: observation([search, hidden]), signal: signal() }),
    (e: unknown) => e instanceof GroundingError && e.code === 'unknown-index',
  );
});

test('visual fallback without any screen size is a GroundingError', async () => {
  const { llm } = fakeLlm({ grounder: [reply({ reason: 'x', result: { status: 'point', x: 500, y: 500 } })] });
  await assert.rejects(ground({ llm, intent, observation: observation([], null), signal: signal() }), (e: unknown) => e instanceof GroundingError && e.code === 'no-screen-size');
});

test('out-of-range coordinates fail validation, get one repair retry, then surface StructuredOutputError', async () => {
  const { llm, calls } = fakeLlm({
    grounder: [reply({ reason: 'x', result: { status: 'point', x: 1500, y: 20 } }), reply({ reason: 'x', result: { status: 'point', x: 50, y: -3 } })],
  });
  await assert.rejects(ground({ llm, intent, observation: screen, signal: signal() }), (e: unknown) => e instanceof StructuredOutputError && /x must be between 0 and 1000/.test(e.validationErrors[0]!));
  assert.equal(calls.length, 2);
});

test('repair retry recovers a valid answer', async () => {
  const { llm } = fakeLlm({ grounder: [{ text: '{"reason":"cut off' }, reply({ reason: 'ok', result: { status: 'index', index: 13 } })] });
  const res = await ground({ llm, intent: { description: 'the Inbox title' }, observation: screen, signal: signal() });
  assert.equal(res.attempts, 2);
  assert.equal(res.kind === 'element' && res.index, 13);
});

test('grounder prompt embeds the JSON schema generated from its Zod validator', () => {
  const system = grounderSystemPrompt('android');
  assert.ok(system.includes(JSON.stringify(toProviderJsonSchema(GrounderReply))));
  assert.doesNotMatch(system, /\{\{/);
});

test('secret values in the hierarchy and target never reach the grounder', async () => {
  const scrub = (t: string) => t.replaceAll('4111111111111111', '${secrets.card}');
  const card = node({ index: 20, role: 'EditText', text: '4111111111111111', editable: true });
  const { llm, calls } = fakeLlm({ grounder: [reply({ reason: 'card field', result: { status: 'index', index: 20 } })] });
  await ground({ llm, intent: { description: 'the field showing 4111111111111111' }, observation: observation([card]), signal: signal(), scrub });
  assert.doesNotMatch(promptOf(calls[0]!), /4111/);
});
