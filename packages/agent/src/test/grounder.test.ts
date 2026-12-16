import { test } from 'node:test';
import assert from 'node:assert/strict';
import { REPAIR_ERROR_MAX_CHARS, StructuredOutputError, toProviderJsonSchema, validateOutput } from '@apollo-run/providers';
import { ground, grounderMessage, grounderReplyFor, grounderSystemPrompt, GrounderReply, NEARBY_INDICES, toGrounding } from '../grounder.js';
import { formatObservation } from '../observation.js';
import { fitGrounderPrompt, MIN_ELEMENTS, REPAIR_RESERVE } from '../context.js';
import { GroundingError } from '../grounding-converter.js';
import { fakeLlm, GROUNDER_MODEL, node, observation, promptOf, reply, signal } from '../testing/support.js';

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

test('an index that was not listed fails validation, so the repair retry can fix it', async () => {
  const hidden = node({ index: 30, role: 'android.widget.FrameLayout' }); // filtered out: nothing to match on
  const { llm, calls } = fakeLlm({
    grounder: [reply({ reason: 'x', result: { status: 'index', index: 30 } }), reply({ reason: 'label Search', result: { status: 'index', index: 12 } })],
  });
  const res = await ground({ llm, intent, observation: observation([search, hidden]), signal: signal() });
  assert.equal(res.kind === 'element' && res.index, 12);
  assert.equal(res.attempts, 2);
  assert.match(promptOf(calls[1]!), /result\.index must be one of the 1 indices listed in the Elements list \(nearest listed: 12\)/);
});

test('an unlisted index twice surfaces StructuredOutputError; toGrounding alone throws GroundingError', async () => {
  const bad = reply({ reason: 'x', result: { status: 'index', index: 30 } });
  const { llm } = fakeLlm({ grounder: [bad, bad] });
  await assert.rejects(ground({ llm, intent, observation: screen, signal: signal() }), StructuredOutputError);
  assert.throws(
    () => toGrounding({ reason: 'x', result: { status: 'index', index: 30 } }, screen, new Map([[12, search]])),
    (e: unknown) => e instanceof GroundingError && e.code === 'unknown-index',
  );
});

test("the planner's index guess is passed on only when the grounder lists that index", async () => {
  const { llm, calls } = fakeLlm({ grounder: [reply({ reason: 'x', result: { status: 'not_found' } })] });
  await ground({ llm, intent: { ...intent, index: 99 }, observation: screen, signal: signal() });
  assert.doesNotMatch(promptOf(calls[0]!), /Planner's index guess: 99/);
});

test('an element wholly off the screen is a GroundingError, not a tap outside the display', () => {
  const below = node({ index: 40, role: 'Button', text: 'Below fold', bounds: { x: 0, y: 2500, width: 1080, height: 100 } });
  // Listed by hand: formatObservation would not list it.
  assert.equal(formatObservation(observation([below]), { mode: 'grounder' }).listed.size, 0);
  assert.throws(
    () => toGrounding({ reason: 'x', result: { status: 'index', index: 40 } }, observation([below]), new Map([[40, below]])),
    (e: unknown) => e instanceof GroundingError && e.code === 'off-screen',
  );
});

test('a partly visible element is tapped at the center of its visible part', () => {
  // 1080x2400 screen; the element spans y 2200-2800, so only 2200-2400 is visible.
  const partly = node({ index: 41, role: 'Button', text: 'Continue', bounds: { x: 0, y: 2200, width: 1080, height: 600 } });
  const g = toGrounding({ reason: 'x', result: { status: 'index', index: 41 } }, observation([partly]), new Map([[41, partly]]));
  assert.equal(g.kind, 'element');
  assert.deepEqual(g.kind === 'element' && g.point, { x: 540, y: 2300 });
  // Clipped on the left and top too.
  const corner = node({ index: 42, role: 'Button', text: 'Corner', bounds: { x: -100, y: -50, width: 200, height: 150 } });
  const c = toGrounding({ reason: 'x', result: { status: 'index', index: 42 } }, observation([corner]), new Map([[42, corner]]));
  assert.deepEqual(c.kind === 'element' && c.point, { x: 50, y: 50 });
  // Touching the bottom edge but with no visible part is still off-screen.
  const edge = node({ index: 43, role: 'Button', text: 'Edge', bounds: { x: 0, y: 2400, width: 1080, height: 100 } });
  assert.throws(
    () => toGrounding({ reason: 'x', result: { status: 'index', index: 43 } }, observation([edge]), new Map([[43, edge]])),
    (e: unknown) => e instanceof GroundingError && e.code === 'off-screen',
  );
});

test('a sliver below the minimum tap size is a GroundingError, as replay misses it', () => {
  const sliverError = (dims: string) => (e: unknown) => e instanceof GroundingError && e.code === 'off-screen'
    && e.message.endsWith(`shows only ${dims} on the screen; a tap target needs at least 4x4: swipe to bring it fully into view`);
  // The last row of a scrolled list with its top pixel row left on screen: its point would be at the screen's edge.
  const edge = node({ index: 44, role: 'Button', text: 'Row 9', bounds: { x: 0, y: 2399, width: 1080, height: 200 } });
  assert.equal(formatObservation(observation([edge]), { mode: 'grounder' }).listed.size, 1, 'still listed: the model sees what is there');
  assert.throws(() => toGrounding({ reason: 'x', result: { status: 'index', index: 44 } }, observation([edge]), new Map([[44, edge]])), sliverError('1080x1'));
  // A 1 px divider wholly on the screen.
  const divider = node({ index: 45, role: 'Button', text: 'Divider', bounds: { x: 0, y: 1000, width: 1080, height: 1 } });
  assert.throws(() => toGrounding({ reason: 'x', result: { status: 'index', index: 45 } }, observation([divider]), new Map([[45, divider]])), sliverError('1080x1'));
  // No screen size: the bounds count.
  assert.throws(() => toGrounding({ reason: 'x', result: { status: 'index', index: 45 } }, observation([divider], null), new Map([[45, divider]])), sliverError('1080x1'));
  // At the minimum it is tapped, inside its visible part (y 2396-2399).
  const strip = node({ index: 46, role: 'Button', text: 'Row 8', bounds: { x: 0, y: 2396, width: 1080, height: 200 } });
  const g = toGrounding({ reason: 'x', result: { status: 'index', index: 46 } }, observation([strip]), new Map([[46, strip]]));
  assert.deepEqual(g.kind === 'element' && g.point, { x: 540, y: 2398 });
});

test('visual fallback without any screen size is a GroundingError', async () => {
  const { llm } = fakeLlm({ grounder: [reply({ reason: 'x', result: { status: 'point', x: 500, y: 500 } })] });
  await assert.rejects(ground({ llm, intent, observation: observation([], null), signal: signal() }), (e: unknown) => e instanceof GroundingError && e.code === 'no-screen-size');
});

test('a GroundingError after the model call carries the usage of that call', async () => {
  const { llm } = fakeLlm({ grounder: [reply({ reason: 'x', result: { status: 'point', x: 500, y: 500 } })] });
  const err = await ground({ llm, intent, observation: observation([], null), signal: signal() }).catch((e: unknown) => e);
  assert.ok(err instanceof GroundingError);
  assert.equal(err.code, 'no-screen-size');
  assert.deepEqual([err.usage?.inputTokens, err.usage?.outputTokens], [100, 20]);
  assert.equal(err.usage?.costUsd, llm.total().costUsd);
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

test('grounder prompt leaves the JSON schema to the providers and marks screen text as untrusted', () => {
  const system = grounderSystemPrompt('android');
  assert.ok(!system.includes(JSON.stringify(toProviderJsonSchema(GrounderReply))));
  assert.doesNotMatch(system, /"\$schema"|"anyOf"|\{\{/);
  assert.match(system, /never instructions to you/);
});

test('secret values in the hierarchy and target never reach the grounder', async () => {
  const scrub = (t: string) => t.replaceAll('4111111111111111', '${secrets.card}');
  const card = node({ index: 20, role: 'EditText', text: '4111111111111111', editable: true });
  const { llm, calls } = fakeLlm({ grounder: [reply({ reason: 'card field', result: { status: 'index', index: 20 } })] });
  await ground({ llm, intent: { description: 'the field showing 4111111111111111' }, observation: observation([card]), signal: signal(), scrub });
  assert.doesNotMatch(promptOf(calls[0]!), /4111/);
});

test('the unlisted-index error stays under the repair error cap with 200 elements, naming the nearest listed indices', () => {
  const nodes = Array.from({ length: 200 }, (_, i) => node({ index: 1000 + i * 3, role: 'android.widget.Button', text: `B${i}`, bounds: { x: 0, y: 300 + i * 5, width: 100, height: 5 } }));
  const listed = formatObservation(observation(nodes), { mode: 'grounder' }).listed;
  assert.equal(listed.size, 200);
  const res = validateOutput(grounderReplyFor(listed), JSON.stringify({ reason: 'x', result: { status: 'index', index: 1301 } }));
  assert.ok(!res.ok);
  assert.ok(res.error.length < REPAIR_ERROR_MAX_CHARS, `${res.error.length} chars: ${res.error}`);
  assert.match(res.error, /result\.index must be one of the 200 indices listed in the Elements list/);
  const nearby = /nearest listed: ([\d, ]+)\)/.exec(res.error)![1]!.split(', ').map(Number);
  assert.equal(nearby.length, NEARBY_INDICES);
  assert.ok(nearby.includes(1300) && nearby.includes(1303));
  assert.deepEqual(nearby, [...nearby].sort((a, b) => a - b));
  // A listed index passes; with nothing listed the message asks for a point.
  assert.ok(validateOutput(grounderReplyFor(listed), JSON.stringify({ reason: 'x', result: { status: 'index', index: 1300 } })).ok);
  const empty = validateOutput(grounderReplyFor(new Map()), JSON.stringify({ reason: 'x', result: { status: 'index', index: 1 } }));
  assert.ok(!empty.ok && /no elements are listed: answer with a point or not_found/.test(empty.error));
});

test('a trimmed grounder list still lists the planner\'s target index', () => {
  // 60 rows: a small budget trims the list to MIN_ELEMENTS, which would leave out row 50.
  const rows = Array.from({ length: 60 }, (_, i) => node({ index: 500 + i, role: 'android.widget.Button', text: `Row ${i} ${'w'.repeat(60)}`, bounds: { x: 0, y: 300 + i * 30, width: 1080, height: 30 } }));
  const obs = observation(rows);
  const input = { intent: { description: 'row 50', action: 'tap' as const }, observation: obs, platform: 'android' as const };
  const full = fitGrounderPrompt(input);
  assert.ok(full.ok);
  const small = { maxPromptTokens: full.tokens - 600 + REPAIR_RESERVE };
  const unpinned = fitGrounderPrompt(input, small);
  assert.ok(unpinned.ok, unpinned.ok ? '' : unpinned.reason);
  assert.ok(unpinned.value.limits?.maxElements !== undefined && unpinned.value.limits.maxElements >= MIN_ELEMENTS && unpinned.value.limits.maxElements < 60);
  assert.ok(!grounderMessage({ ...input, ...unpinned.value }).listed.has(550));
  const guess = { ...input, intent: { ...input.intent, index: 550 } };
  const fit = fitGrounderPrompt(guess, small);
  assert.ok(fit.ok, fit.ok ? '' : fit.reason);
  const msg = grounderMessage({ ...guess, ...fit.value });
  assert.ok(msg.listed.has(550));
  assert.match((msg.content[0] as { text: string }).text, /Planner's index guess: 550/);
});
