// End-to-end tests of the agent loop (openspec/specs/agent-loop/spec.md, every scenario): runFlashStep
// drives a stateful fake app (fake-app.ts) with a scripted fake model per role (support.ts).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { estimateTokens, jsonInstruction, CHARS_PER_TOKEN, IMAGE_TOKENS } from '@apollo-run/providers';
import { SecretVault } from '@apollo-run/spec';
import { runFlashStep, type FlashEvent, type FlashStepInput } from '../flash.js';
import { fitPlannerPrompt, MESSAGE_CHARS_PER_TOKEN, REPAIR_RESERVE } from '../context.js';
import { fakeLlm, promptOf, reply, GROUNDER_MODEL, PLANNER_MODEL, VERIFIER_MODEL } from '../testing/support.js';
import { FakeApp, loginApp, notesApp, shopApp, SHOP_APP } from '../testing/fake-app.js';

type Thought = { plan: string; think: string };
const base: Thought = { plan: '[→ step]', think: 'thinking' };
const act = (action: unknown, thought: Thought = base) => reply({ ...thought, decision: { status: 'act', action } });
const done = (reason: string, thought: Thought = base) => reply({ ...thought, decision: { status: 'done', reason } });
const groundIndex = (index: number) => reply({ reason: 'matches the description', result: { status: 'index', index } });
const verdict = (v: 'pass' | 'fail', reason: string, evidence: string) => reply({ evidence, verdict: v, reason });

const EMAIL = 'ana.tester@example.com';
const PASSWORD = 'correct-horse-42!';
const UNUSED = 'sk-live-unused-token-123';
const vault = () => new SecretVault({ email: EMAIL, password: PASSWORD, apiToken: UNUSED });

type Script = Parameters<typeof fakeLlm>[0];

async function runOn(app: FakeApp, script: Script, extra: Partial<FlashStepInput> = {}) {
  const { llm, calls } = fakeLlm(script);
  const events: FlashEvent[] = [];
  const res = await runFlashStep({
    goal: 'Sign in with the test account', driver: app, llm, signal: new AbortController().signal, maxActions: 8,
    appIds: [SHOP_APP], platform: 'android', onEvent: (e) => events.push(e), ...extra,
  });
  const by = (model: string) => calls.filter((c) => c.modelId === model);
  return { res, calls, events, planner: by(PLANNER_MODEL), grounder: by(GROUNDER_MODEL), verifier: by(VERIFIER_MODEL) };
}

/**
 * The planner script of the login flow: the Email field by index (cleared first: it may be
 * pre-filled), the Password field through the grounder, then Log in.
 */
function loginScript(app: FakeApp, finalReason = `Home shows Welcome, ${EMAIL}`, thought: Thought = base) {
  return [
    act({ type: 'input_text', text: '${secrets.email}', clear: true, target: { description: 'the Email field', index: app.find('email').index } }, thought),
    act({ type: 'input_text', text: '${secrets.password}', target: { description: 'the Password field' } }, thought),
    act({ type: 'tap', target: { description: 'the Log in button', index: app.find('login').index } }, thought),
    done(finalReason, thought),
  ];
}

/** The text of a request as the model reads it (system prompt and text parts, unescaped). */
function textOf(call: { options: { prompt: unknown } }): string {
  const prompt = call.options.prompt as { content: string | { type: string; text?: string }[] }[];
  return prompt.map((m) => (typeof m.content === 'string' ? m.content : m.content.map((p) => p.text ?? '').join('\n'))).join('\n');
}

/** The `observe` events' hierarchies, in order. */
const observed = (events: FlashEvent[]) => events.flatMap((e) => (e.type === 'observe' ? [e.observation.hierarchy] : []));

for (const profile of ['flash', 'pro'] as const) {
  test(`${profile}: login flow types resolved secrets, reaches Home, records selectors, and leaks no secret`, async () => {
    // The Email field starts filled with the account (a value the screens show before anything is typed),
    // and Home shows the vault's unused API token: neither may reach a model, event or result in clear.
    const app = new FakeApp(loginApp({ email: EMAIL, password: PASSWORD }, { prefillEmail: EMAIL, apiToken: UNUSED }));
    const ids = { email: app.find('email').index, password: app.find('password').index, login: app.find('login').index };
    const centres = { email: app.centre('email'), password: app.centre('password'), login: app.centre('login') };
    const { res, events, calls, planner, grounder, verifier } = await runOn(app, {
      planner: loginScript(app),
      grounder: [groundIndex(ids.password)],
      verifier: [verdict('pass', 'Expected: Home. Actual: Home is shown.', `"Welcome, ${EMAIL}" is shown`)],
    }, { profile, secrets: { vault: vault(), testSecrets: ['email', 'password'] } });

    assert.equal(res.status, 'passed', res.reason);
    assert.equal(app.screen, 'home');
    assert.deepEqual(app.visited, ['login', 'home']);
    // The driver got the resolved values; the loop never did anything else.
    assert.deepEqual(app.performed, [
      { type: 'tap', target: centres.email },
      { type: 'input_text', text: EMAIL, clear: true },
      { type: 'tap', target: centres.password },
      { type: 'input_text', text: PASSWORD },
      { type: 'tap', target: centres.login },
    ]);
    // Actions are recorded with placeholders and with the selectors replay needs: the resource id
    // without its package, the parsed role, the text unless it holds a secret (the pre-filled Email
    // field), and a field's hint. The empty Password field has no text: the driver reports its
    // placeholder as a hint.
    assert.deepEqual(res.actions.map((a) => [a.action.type, a.action.type === 'input_text' ? a.action.text : undefined, a.selector]), [
      ['tap', undefined, { id: 'email', hint: 'Email', role: 'text_field', index: ids.email }],
      ['input_text', '${secrets.email}', undefined],
      ['tap', undefined, { id: 'password', hint: 'Password', role: 'text_field', index: ids.password }],
      ['input_text', '${secrets.password}', undefined],
      ['tap', undefined, { id: 'login', text: 'Log in', role: 'button', index: ids.login }],
    ]);
    assert.ok(res.actions.every((a) => a.before && a.after && a.replayable !== false));
    // The screenshots changed with the screen: the Log in tap left the sign-in screen.
    assert.notEqual(res.actions[4]!.before, res.actions[4]!.after);

    // No event, result or prompt carries a secret value; the scrubbed screens show the placeholder.
    const kept = JSON.stringify([res, events, calls.map((c) => c.options.prompt)]);
    for (const secret of [EMAIL, PASSWORD, UNUSED]) assert.ok(!kept.includes(secret), `a secret value leaked: ${secret.slice(0, 3)}...`);
    const screens = observed(events);
    // Before anything was typed: the pre-filled field, masked on the first screen and in the first prompt.
    assert.equal(screens[0]!.find((n) => n.id === 'email')?.text, '${secrets.email}');
    assert.match(textOf(planner[0]!), /text_field "\$\{secrets\.email\}" hint="Email" @\(60,500,/);
    // Home: the account and the unused vault secret, both masked. They are plain text, so the
    // planner sees them only in the screenshot; the verifier's element list (below) shows them.
    assert.ok(screens.some((h) => h.some((n) => n.text === 'Welcome, ${secrets.email}')));
    assert.ok(screens.some((h) => h.some((n) => n.text === 'API token: ${secrets.apiToken}')));

    assert.equal(planner.length, 4);
    assert.equal(grounder.length, 1);
    // Profile flash: no verifier call and no extra observe; pro: exactly one verifier call and a fresh observe per grounded action.
    if (profile === 'flash') {
      assert.equal(verifier.length, 0);
      assert.ok(!events.some((e) => e.type === 'verify' || e.type === 'validate'));
      assert.equal(app.observes, 0);
      assert.equal(app.stableCalls, 4);
      assert.equal(res.reason, 'Home shows Welcome, ${secrets.email}');
    } else {
      assert.equal(verifier.length, 1);
      assert.match(promptOf(verifier[0]!), /Welcome, \$\{secrets\.email\}/);
      assert.equal(events.filter((e) => e.type === 'verify').length, 1);
      assert.deepEqual(events.flatMap((e) => (e.type === 'validate' ? [e.outcome] : [])), ['ok', 'ok', 'ok']);
      assert.equal(app.observes, 3);
      assert.equal(app.stableCalls, 5);
      assert.match(promptOf(verifier[0]!), /API token: \$\{secrets\.apiToken\}/);
      assert.match(res.reason, /Home is shown/);
    }
  });
}

test('pro: the planner says done but the screen shows an error: the verifier fails the step', async () => {
  // Log in shows "Signing in…"; the error banner only appears on the next stable frame, the one the
  // loop takes for the verifier after the planner said done (stable frames: the start, one per
  // action, then that one). The planner never saw it.
  const BANNER = 'Error: could not reach the server';
  const app = new FakeApp(loginApp({ email: EMAIL, password: PASSWORD }, { serverDown: true }), {
    onStable: (a, n) => { if (n === 5 && a.data.pending) a.data.error = BANNER; },
  });
  // Distinctive planner reasoning and verdict: none of it may reach the verifier.
  const thought = { plan: '[→ PLAN-MARK-q7v2]', think: 'THINK-MARK-x9k4 the fields are filled' };
  const { res, planner, verifier, events } = await runOn(app, {
    planner: loginScript(app, 'VERDICT-MARK-m3p8 signed in', thought),
    grounder: [groundIndex(app.find('password').index)],
    verifier: [verdict('fail', 'Expected: Home. Actual: an error banner on the sign-in screen.', `"${BANNER}" is shown`)],
  }, { profile: 'pro', secrets: { vault: vault(), testSecrets: ['email', 'password'] } });
  assert.equal(app.screen, 'login');
  assert.equal(app.stableCalls, 5);
  assert.equal(res.status, 'failed');
  assert.equal(res.cause, 'verifier');
  assert.match(res.reason, /^verifier: Expected: Home/);
  assert.doesNotMatch(res.reason, /VERDICT-MARK/);
  // The planner's last screen had no banner yet.
  assert.equal(planner.length, 4);
  // Its last screen was "Signing in…" (plain text, so in the screenshot only, not in the element list).
  assert.ok(app.data.pending);
  for (const call of planner) assert.ok(!promptOf(call).includes(BANNER));
  assert.equal(verifier.length, 1);
  // The verifier judged the real final screen, error banner included, and none of the planner's reasoning.
  const seen = promptOf(verifier[0]!);
  assert.ok(seen.includes(BANNER));
  for (const mark of ['PLAN-MARK', 'THINK-MARK', 'VERDICT-MARK']) assert.ok(!seen.includes(mark), `the verifier saw the planner's ${mark}`);
  assert.deepEqual(events.filter((e) => e.type !== 'timing').slice(-3).map((e) => e.type), ['plan', 'observe', 'verify']);
});

test('pro: element moved: a list scrolled between observe and act is tapped at the element\'s new position', async () => {
  // Milk is row 5: y 1100-1300. The list scrolls by 400 when the loop takes its fresh observation,
  // putting Coffee under the old point and Milk at y 700-900.
  const app = new FakeApp(shopApp(), { onObserve: (a, n) => { if (n === 1) a.scrollBy('list', 400); } });
  const milk = app.find('item:Milk').index;
  const oldPoint = app.centre('item:Milk');
  const { res, events, grounder, verifier } = await runOn(app, {
    planner: [act({ type: 'tap', target: { description: 'Milk', index: milk } }), done('Milk details shown')],
    verifier: [verdict('pass', 'Milk details are shown', '"Milk details" title')],
  }, { goal: 'Open Milk', profile: 'pro' });
  assert.equal(res.status, 'passed', res.reason);
  assert.equal(app.data.item, 'Milk');
  assert.deepEqual(app.performed, [{ type: 'tap', target: { x: 360, y: 800 } }]);
  assert.notDeepEqual(app.performed[0], { type: 'tap', target: oldPoint });
  assert.deepEqual(events.flatMap((e) => (e.type === 'validate' ? [e.outcome] : [])), ['moved']);
  // Relocated from the live hierarchy, no re-ground; the selector is the element on the live screen.
  assert.equal(grounder.length, 0);
  assert.equal(verifier.length, 1);
  assert.equal(res.actions[0]!.selector?.text, 'Milk');
  assert.notEqual(res.actions[0]!.selector?.index, milk);
});

// A control for the test above, not a check of flash's quality: flash acts on the point it planned on (no
// fresh observation, no validation), so the tap opens Coffee, and the step still passes because flash
// takes the planner's done without a verifier. Pro, on the same screen change, taps Milk.
test('flash: the same scroll before the tap lands on the old point (no validation): the contrast pro avoids', async () => {
  const app = new FakeApp(shopApp(), { beforePerform: (a, action) => { if (action.type === 'tap') a.scrollBy('list', 400); } });
  const { res } = await runOn(app, {
    planner: [act({ type: 'tap', target: { description: 'Milk', index: app.find('item:Milk').index } }), done('opened')],
  }, { goal: 'Open Milk' });
  assert.equal(res.status, 'passed');
  assert.equal(app.data.item, 'Coffee');
  assert.equal(app.observes, 0);
});

test('pro: ambiguous target: a per-row Add button with another row in its place is re-grounded once', async () => {
  // Every row has an identical "Add to cart" button. Scrolling by one row puts Tea's button where Milk's was.
  const app = new FakeApp(shopApp(), { onObserve: (a, n) => { if (n === 1) a.scrollBy('list', 200); } });
  const peek = new FakeApp(shopApp());
  peek.scrollBy('list', 200);
  const { res, events, grounder } = await runOn(app, {
    planner: [act({ type: 'tap', target: { description: 'Add to cart in the Milk row', index: app.find('add:Milk').index } }), done('Milk is in the cart')],
    grounder: [groundIndex(peek.find('add:Milk').index)],
    verifier: [verdict('pass', 'Cart shows one item', 'Cart (1)')],
  }, { goal: 'Add Milk to the cart', profile: 'pro' });
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(app.data.cart, ['Milk']);
  assert.deepEqual(app.performed, [{ type: 'tap', target: peek.centre('add:Milk') }]);
  assert.deepEqual(events.flatMap((e) => (e.type === 'validate' ? [e.outcome] : [])), ['missing-regrounded']);
  assert.equal(grounder.length, 1);
  // The re-ground saw the fresh screen: Bread scrolled out at the top, Beans scrolled in at the bottom,
  // its row partly visible and listed with its clipped bounds.
  const seen = promptOf(grounder[0]!);
  assert.match(textOf(grounder[0]!), /"Beans" id="item_title" @\(0,1900,720,100\)/);
  assert.doesNotMatch(seen, /Bread/);
});

test('pro: a missing target (gone from the fresh screen) is re-grounded once instead of tapped blind', async () => {
  // Bread scrolls out of view before the fresh observe; the re-ground finds nothing.
  const app = new FakeApp(shopApp(), { onObserve: (a, n) => { if (n === 1) a.scrollBy('list', 600); } });
  const { res, events, grounder, planner } = await runOn(app, {
    planner: [act({ type: 'tap', target: { description: 'Bread', index: app.find('item:Bread').index } }), reply({ ...base, decision: { status: 'failed', reason: 'Bread is no longer visible' } })],
    grounder: [reply({ reason: 'no Bread row', result: { status: 'not_found' } })],
  }, { goal: 'Open Bread', profile: 'pro' });
  assert.equal(res.status, 'failed');
  assert.equal(res.reason, 'Bread is no longer visible');
  // Nothing was tapped: not Bread's old point (now the Eggs row), not anything else.
  assert.deepEqual(app.performed, []);
  assert.equal(app.screen, 'list');
  assert.deepEqual(events.flatMap((e) => (e.type === 'validate' ? [e.outcome] : [])), ['missing-not-found']);
  assert.equal(grounder.length, 1);
  assert.match(promptOf(planner[1]!), /tap on Bread -> FAILED/);
});

test('tap loop: 4 taps with no screen change end the step failed with cause stuck', async () => {
  // Log in does nothing while the fields are empty.
  const app = new FakeApp(loginApp({ email: EMAIL, password: PASSWORD }));
  const tap = () => act({ type: 'tap', target: { description: 'the Log in button', index: app.find('login').index } });
  const { res, planner, events } = await runOn(app, { planner: [tap(), tap(), tap(), tap(), tap()] });
  assert.equal(res.status, 'failed');
  assert.equal(res.cause, 'stuck');
  assert.match(res.reason, /repeated 4 times with no screen change/);
  assert.equal(app.performed.length, 4);
  assert.equal(app.screen, 'login');
  // One verdict-only turn after the guard tripped.
  assert.equal(planner.length, 5);
  assert.match(promptOf(planner[4]!), /no more actions are allowed: answer done or failed/);
  assert.equal(events.filter((e) => e.type === 'stuck').length, 1);
});

test('no progress: 4 different actions that change nothing end the step failed with cause stuck', async () => {
  const app = new FakeApp(loginApp({ email: EMAIL, password: PASSWORD }));
  const { res, planner, events } = await runOn(app, {
    planner: [
      // Plain text is not in the planner's list (not interactive), so the grounder finds it.
      act({ type: 'tap', target: { description: 'the Sign in to Shop title', index: null } }),
      act({ type: 'swipe', direction: 'up', target: null }),
      act({ type: 'hide_keyboard' }),
      act({ type: 'press_key', key: 'enter' }),
      act({ type: 'back' }),
    ],
    grounder: [groundIndex(app.find('title').index)],
  });
  assert.equal(res.status, 'failed');
  assert.equal(res.cause, 'stuck');
  assert.match(res.reason, /4 actions in a row with no screen change/);
  assert.doesNotMatch(res.reason, /repeated/);
  assert.deepEqual(app.performed.map((a) => a.type), ['tap', 'swipe', 'hide_keyboard', 'press_key']);
  assert.equal(app.screen, 'login');
  assert.equal(planner.length, 5);
  assert.match(promptOf(planner[4]!), /no more actions are allowed: answer done or failed/);
  assert.equal(events.filter((e) => e.type === 'stuck').length, 1);
});

/** Estimated tokens of a request the fake model received, counted like estimatePrompt (see context.test.ts). */
function sentTokens(call: { options: { prompt: unknown; responseFormat?: unknown } }): number {
  const prompt = call.options.prompt as { role: string; content: string | { type: string; text?: string }[] }[];
  let system = '';
  const parts: { type: 'text'; text: string }[] = [];
  let images = 0;
  for (const m of prompt) {
    if (m.role === 'system') system += typeof m.content === 'string' ? m.content : m.content.map((p) => p.text ?? '').join('');
    else if (typeof m.content === 'string') parts.push({ type: 'text', text: m.content });
    else for (const p of m.content) {
      if (p.type === 'text') parts.push({ type: 'text', text: p.text ?? '' });
      else images++;
    }
  }
  const schema = (call.options.responseFormat as { schema?: Record<string, unknown> } | undefined)?.schema;
  if (schema && !system.includes('Reply with a single JSON value')) system += `\n\n${jsonInstruction(schema as never)}`;
  return estimateTokens(system, [], { charsPerToken: CHARS_PER_TOKEN })
    + estimateTokens('', [{ role: 'user', content: parts }], { charsPerToken: MESSAGE_CHARS_PER_TOKEN })
    + images * IMAGE_TOKENS;
}

test('long test: 60 actions and no prompt over the budget', async () => {
  const app = new FakeApp(notesApp());
  app.focused = 'note';
  const goal = 'Add 30 notes';
  const start = app.snapshot();
  const floor = fitPlannerPrompt({ goal, observation: start, previousObservation: start, platform: 'android', policy: { appIds: [SHOP_APP] } }, []);
  assert.ok(floor.ok);
  const budget = floor.tokens + 600;
  const text = (i: number) => `Note ${i}: ${'remember to buy more groceries '.repeat(6)}`;
  const add = app.find('add').index;
  const script = Array.from({ length: 30 }, (_, i) => [
    act({ type: 'input_text', text: text(i + 1) }),
    act({ type: 'tap', target: { description: 'the Add button', index: add } }),
  ]).flat();
  const { res, planner, events } = await runOn(app, { planner: [...script, done('30 notes listed')] }, {
    goal, maxActions: 60, context: { maxPromptTokens: budget + REPAIR_RESERVE },
  });
  assert.equal(res.status, 'passed', res.reason);
  assert.equal(app.performed.length, 60);
  assert.equal((app.data.notes as string[]).length, 30);
  assert.equal((app.data.notes as string[])[29], text(30));
  assert.equal(planner.length, 61);
  for (const [i, call] of planner.entries()) assert.ok(sentTokens(call) <= budget, `planner call ${i + 1}: ${sentTokens(call)} > ${budget}`);
  const last = promptOf(planner[60]!);
  assert.match(last, /Earlier \(entries 1-\d+, details not shown\)/);
  assert.match(last, /60\. tap on the Add button -> done/);
  assert.ok(!last.includes(text(1)), 'the first turns are summarised');
  assert.ok(events.some((e) => e.type === 'context'));
});

for (const [name, action] of [
  ['opening another app', { type: 'launch_app', appId: 'com.android.chrome' }],
  ['a deep link', { type: 'deep_link', url: 'https://pay.example.net/transfer?to=attacker' }],
] as const) {
  test(`policy: a planner trying ${name} is refused and nothing reaches the device`, async () => {
    const app = new FakeApp(loginApp({ email: EMAIL, password: PASSWORD }));
    const { res, events } = await runOn(app, { planner: [act(action)] });
    assert.equal(res.status, 'error');
    assert.match(res.reason, new RegExp(action.type));
    assert.deepEqual(app.performed, []);
    assert.equal(app.foreground, SHOP_APP);
    assert.equal(events.filter((e) => e.type === 'policy-violation').length, 1);
    assert.ok(res.usage.inputTokens > 0, 'the refused call is still charged');
  });
}

test('abort mid-step while the planner call is in flight ends the step as aborted', { timeout: 10_000 }, async () => {
  const app = new FakeApp(loginApp({ email: EMAIL, password: PASSWORD }));
  const ctrl = new AbortController();
  const { llm, calls } = fakeLlm({ planner: [loginScript(app)[0]!, 'hang'] });
  // Abort once the second planner call has started (the fake model hangs until the signal fires).
  // Polling stops once the step has settled, whatever ended it.
  let settled = false;
  const tick = (): void => {
    if (settled) return;
    if (calls.length >= 2) ctrl.abort();
    else setImmediate(tick);
  };
  tick();
  // A `resolve` without a vault: only the step's redactor keeps the typed value out of the next prompt.
  const res = await runFlashStep({ goal: 'Sign in', driver: app, llm, signal: ctrl.signal, maxActions: 8, appIds: [SHOP_APP], resolve: (t) => t.replace('${secrets.email}', EMAIL) })
    .finally(() => { settled = true; });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'aborted');
  assert.deepEqual(app.performed.map((a) => a.type), ['tap', 'input_text']);
  assert.equal(app.fields.email, EMAIL);
  assert.equal(calls.length, 2);
  const second = promptOf(calls[1]!);
  assert.ok(!second.includes(EMAIL), 'the typed value reached the planner');
  assert.match(textOf(calls[1]!), /text_field "\$\{secrets\.email\}" hint="Email" @\(60,500,/);
});

test('abort mid-step from the device side (between two actions) stops before the next action', async () => {
  const ctrl = new AbortController();
  const app = new FakeApp(loginApp({ email: EMAIL, password: PASSWORD }), {
    afterPerform: (_a, action) => { if (action.type === 'input_text') ctrl.abort(); },
  });
  const { llm, calls } = fakeLlm({ planner: loginScript(app), grounder: [groundIndex(app.find('password').index)] });
  const res = await runFlashStep({ goal: 'Sign in', driver: app, llm, signal: ctrl.signal, maxActions: 8, appIds: [SHOP_APP], profile: 'pro' });
  assert.equal(res.status, 'error');
  assert.equal(res.reason, 'aborted');
  assert.deepEqual(app.performed.map((a) => a.type), ['tap', 'input_text']);
  assert.equal(calls.length, 1);
  assert.equal(app.screen, 'login');
});

test('flash: a fingerprint prompt is answered with the biometric intent only when the policy allows it', async () => {
  const spec = {
    appId: SHOP_APP,
    start: 'pay',
    screens: {
      pay: { render: () => [{ key: 'prompt', className: 'android.widget.TextView', text: 'Touch the fingerprint sensor to pay', bounds: { x: 0, y: 800, width: 1080, height: 200 } }] },
      paid: { render: () => [{ key: 'ok', className: 'android.widget.TextView', text: 'Payment complete', bounds: { x: 0, y: 800, width: 1080, height: 200 } }] },
    },
  };
  const hooks = { afterPerform: (a: FakeApp, action: { type: string; result?: string }) => { if (action.type === 'biometric' && action.result === 'match') a.goTo('paid'); } };
  const allowed = new FakeApp(spec, hooks);
  const ok = await runOn(allowed, { planner: [act({ type: 'biometric', result: 'match' }), done('Payment complete is shown')] }, { goal: 'Pay with the fingerprint', allow: { allowBiometrics: true } });
  assert.equal(ok.res.status, 'passed');
  assert.deepEqual(allowed.performed, [{ type: 'biometric', result: 'match' }]);
  assert.equal(allowed.screen, 'paid');

  const refused = new FakeApp(spec, hooks);
  const no = await runOn(refused, { planner: [act({ type: 'biometric', result: 'match' }), act({ type: 'biometric', result: 'match' }), act({ type: 'biometric', result: 'match' })] }, { goal: 'Pay with the fingerprint' });
  assert.notEqual(no.res.status, 'passed');
  assert.deepEqual(refused.performed, [], 'a refused biometric never reaches the device');
});

test('flash: going offline shows the app\'s offline banner when device settings are allowed', async () => {
  const spec = {
    appId: SHOP_APP,
    start: 'feed',
    screens: {
      feed: { render: (a: FakeApp) => [{ key: 'banner', className: 'android.widget.TextView', text: a.data.offline ? 'You are offline' : 'Latest deals', bounds: { x: 0, y: 200, width: 1080, height: 120 } }] },
    },
  };
  const hooks = { afterPerform: (a: FakeApp, action: { type: string; mode?: string }) => { if (action.type === 'set_network') a.data.offline = action.mode === 'offline'; } };
  const app = new FakeApp(spec, hooks);
  const r = await runOn(app, { planner: [act({ type: 'set_network', mode: 'offline' }), done('You are offline is shown')] }, { goal: 'Turn the network off and check the offline banner', allow: { allowDeviceSettings: true } });
  assert.equal(r.res.status, 'passed');
  assert.deepEqual(app.performed, [{ type: 'set_network', mode: 'offline' }]);
  assert.equal(app.find('banner').text, 'You are offline');
});
