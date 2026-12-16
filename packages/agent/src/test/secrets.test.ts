import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SecretVault } from '@apollo-run/spec';
import type { DeviceInfo, Driver, DriverAction, Observation, StableObservation } from '@apollo-run/devices';
import { runFlashStep, SecretRedactor, selectorOf, type FlashEvent, type ShortSecretInfo } from '../flash.js';
import type { Scrub } from '../observation.js';
import { scrubEvents, secretsForStep } from '../secrets.js';
import { fakeLlm, node, observation, reply } from '../testing/support.js';

const PIN = '482913';
const OTHER = 'tok-other-999';
const vault = () => new SecretVault({ pin: PIN, other: OTHER });

/** A Driver whose screens come from a list (the last one repeats) and that records every action. */
class FakeDriver implements Driver {
  readonly device: DeviceInfo = { id: 'emulator-5554', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14' };
  readonly performed: DriverAction[] = [];
  private i = 0;
  /** `fail` returns an error message for an action the driver refuses (after recording it). */
  constructor(private readonly screens: Observation[], private readonly fail?: (action: DriverAction) => string | undefined) {}
  async observe(): Promise<Observation> { return this.screens[Math.min(this.i, this.screens.length - 1)]!; }
  async waitForStable(): Promise<StableObservation> { return { ...(await this.observe()), stable: true, waitedMs: 0, polls: 1 }; }
  async perform(action: DriverAction): Promise<void> {
    this.performed.push(action);
    this.i++;
    const error = this.fail?.(action);
    if (error) throw new Error(error);
  }
  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}
}

const base = { plan: '[→ step]', think: 'thinking' };
const act = (action: unknown) => reply({ ...base, decision: { status: 'act', action } });
const done = (reason: string) => reply({ ...base, decision: { status: 'done', reason } });

const pinField = () => node({ index: 7, role: 'android.widget.EditText', hint: 'PIN', editable: true, bounds: { x: 0, y: 400, width: 1080, height: 120 } });
const login = (): Observation => observation([pinField()]);
/** The field shows the typed PIN, and the app echoes it in a label, a hint, an id and the foreground app name. */
const typed = (): Observation => ({
  ...observation([
    node({ index: 7, role: 'android.widget.EditText', text: PIN, hint: `PIN ${PIN}`, editable: true, bounds: { x: 0, y: 400, width: 1080, height: 120 } }),
    node({ index: 8, role: 'android.widget.TextView', label: `Your PIN is ${PIN}`, id: `pin_${PIN}`, text: `other ${OTHER}`, bounds: { x: 0, y: 600, width: 1080, height: 100 } }),
  ]),
  foregroundApp: `com.example.app/${PIN}`,
});

test('secretsForStep resolves only the declared secrets and scrubs every vault value', () => {
  const { resolve, scrub } = secretsForStep(vault(), ['pin']);
  assert.equal(resolve('pin=${secrets.pin}'), `pin=${PIN}`);
  assert.throws(() => resolve('${secrets.other}'), /not referenced by this test/);
  assert.equal(scrub(`a ${PIN} b ${OTHER} c \${secrets.pin}`), 'a ${secrets.pin} b ${secrets.other} c ${secrets.pin}');
  assert.throws(() => secretsForStep(vault(), ['missing']), /unknown secret "missing"/);
});

test('the redactor keeps placeholder tokens whole', () => {
  const r = new SecretRedactor();
  r.note('${secrets.pin}', 'pin');
  assert.equal(r.redact('typed ${secrets.pin}: pin'), 'typed ${secrets.pin}: ${secrets.pin}');
  r.note('a ${secrets.x} b ${secrets.y}', 'a xxx b yyy');
  assert.equal(r.redact('a xxx b yyy, xxx b yyy, ${secrets.x}'), '***, ***, ${secrets.x}');
});

test('scrubEvents deep-scrubs a copy and leaves the original event and screenshot alone', () => {
  const obs = typed();
  const event: FlashEvent = { type: 'observe', observation: obs, hash: 'h' };
  const before = structuredClone(event);
  const got: FlashEvent[] = [];
  scrubEvents((e) => got.push(e), secretsForStep(vault(), ['pin']).scrub)!(event);
  assert.deepEqual(event, before, 'the original event was changed');
  const out = got[0]!;
  assert.ok(out.type === 'observe');
  assert.equal(out.observation.screenshot, obs.screenshot, 'the screenshot is passed through');
  assert.equal(out.observation.hierarchy[0]!.text, '${secrets.pin}');
  assert.equal(out.observation.foregroundApp, 'com.example.app/${secrets.pin}');
  assert.ok(!JSON.stringify(out).includes(PIN) && !JSON.stringify(out).includes(OTHER));

  const dropped: FlashEvent[] = [];
  scrubEvents((e) => dropped.push(e), (t) => t, { dropScreenshots: true })!(event);
  assert.ok(dropped[0]!.type === 'observe' && dropped[0]!.observation.screenshot.length === 0);
  assert.equal(obs.screenshot.length > 0, true);
  assert.equal(scrubEvents(undefined, (t) => t), undefined);
});

for (const profile of ['flash', 'pro'] as const) {
  test(`${profile}: with secrets, the driver types the resolved value and no event carries a secret`, async () => {
    const { llm, calls } = fakeLlm({
      planner: [
        // No index: the grounder locates the field, so a ground event carries a raw node.
        act({ type: 'input_text', text: '${secrets.pin}', target: { description: 'the PIN field' } }),
        act({ type: 'tap', target: { description: 'the PIN label' } }),
        done(`PIN ${PIN} accepted`),
      ],
      grounder: [
        reply({ reason: 'the field', result: { status: 'index', index: 7 } }),
        reply({ reason: `shows ${PIN}`, result: { status: 'index', index: 8 } }),
      ],
      verifier: [reply({ evidence: `the field shows ${PIN}`, verdict: 'pass', reason: 'PIN entered' })],
    });
    const screens = [login(), typed(), typed(), typed()];
    const pristine = structuredClone(screens);
    const driver = new FakeDriver(screens);
    const events: FlashEvent[] = [];
    const res = await runFlashStep({
      goal: 'Enter the PIN', driver, llm, signal: new AbortController().signal, maxActions: 5, profile,
      secrets: { vault: vault(), testSecrets: ['pin'] },
      onEvent: (e) => events.push(e),
    });
    assert.equal(res.status, 'passed', res.reason);
    assert.deepEqual(driver.performed.slice(0, 2), [{ type: 'tap', target: { x: 540, y: 460 } }, { type: 'input_text', text: PIN }]);
    assert.ok(events.some((e) => e.type === 'observe' && e.observation.hierarchy.some((n) => n.text === '${secrets.pin}')), 'the typed PIN on screen was not seen');
    assert.ok(events.some((e) => e.type === 'ground'));
    if (profile === 'pro') assert.ok(events.some((e) => e.type === 'validate'));
    const kept = JSON.stringify([res, events, calls.map((c) => c.options.prompt)]);
    assert.ok(!kept.includes(PIN) && !kept.includes(OTHER), 'a secret value reached an event, the result or a prompt');
    // Placeholders are kept in events and results.
    assert.ok(events.some((e) => e.type === 'act' && e.action.type === 'input_text' && e.action.text === '${secrets.pin}'));
    assert.deepEqual(res.actions.find((a) => a.action.type === 'input_text')!.action, { type: 'input_text', text: '${secrets.pin}' });
    // The driver's observations, which the loop shares with the events, were not changed.
    assert.deepEqual(screens, pristine);
  });
}

test('with secrets, a secret the test did not declare is never typed', async () => {
  const { llm } = fakeLlm({
    planner: [act({ type: 'input_text', text: '${secrets.other}', target: null }), done('gave up')],
  });
  const driver = new FakeDriver([login()]);
  const events: FlashEvent[] = [];
  const res = await runFlashStep({
    goal: 'Enter the PIN', driver, llm, signal: new AbortController().signal, maxActions: 3,
    secrets: { vault: vault(), testSecrets: ['pin'] },
    onEvent: (e) => events.push(e),
  });
  assert.equal(driver.performed.length, 0, 'the undeclared secret reached the driver');
  const failed = events.find((e) => e.type === 'action-failed');
  assert.ok(failed && failed.type === 'action-failed');
  assert.match(failed.error, /secret "other" is not referenced by this test/);
  assert.equal(failed.cause, 'policy', 'resolving failed before the driver saw the action');
  assert.ok(!JSON.stringify([res, events]).includes(OTHER));
});

test('with secrets, a declared secret without a value rejects before the step starts', async () => {
  const { llm } = fakeLlm({});
  const driver = new FakeDriver([login()]);
  await assert.rejects(
    runFlashStep({ goal: 'x', driver, llm, signal: new AbortController().signal, maxActions: 1, secrets: { vault: vault(), testSecrets: ['nope'] } }),
    /unknown secret "nope"/,
  );
});

const run = (over: Partial<Parameters<typeof runFlashStep>[0]> & Pick<Parameters<typeof runFlashStep>[0], 'driver' | 'llm'>) =>
  runFlashStep({ goal: 'Enter the PIN', signal: new AbortController().signal, maxActions: 3, ...over });

test('with secrets, a caller scrub runs after the vault scrub instead of replacing it', async () => {
  const { llm } = fakeLlm({ planner: [act({ type: 'input_text', text: '${secrets.pin}', target: null }), done('ok')] });
  const screen = observation([node({ text: `Alice ${PIN} ${OTHER}` })]);
  const events: FlashEvent[] = [];
  const res = await run({
    driver: new FakeDriver([screen]), llm,
    secrets: { vault: vault(), testSecrets: ['pin'] },
    scrub: (t) => t.replaceAll('Alice', '<name>'),
    onEvent: (e) => events.push(e),
  });
  assert.equal(res.status, 'passed', res.reason);
  const shown = events.find((e) => e.type === 'observe');
  assert.ok(shown && shown.type === 'observe');
  assert.equal(shown.observation.hierarchy[0]!.text, '<name> ${secrets.pin} ${secrets.other}');
});

test('secrets and resolve together are a RangeError', async () => {
  const { llm } = fakeLlm({});
  await assert.rejects(
    run({ driver: new FakeDriver([login()]), llm, secrets: { vault: vault(), testSecrets: ['pin'] }, resolve: (t) => t }),
    RangeError,
  );
});

test('a caller scrub that rewrites part of a resolved value does not defeat the redactor', async () => {
  const VALUE = 'Pass1234word';
  const { llm } = fakeLlm({ planner: [act({ type: 'input_text', text: '${secrets.p}', target: null }), done(`saw ${VALUE}`)] });
  // The field echoes what was typed; the driver error echoes what it was sent.
  const driver = new FakeDriver([login(), observation([node({ text: `typed ${VALUE}` })])], (a) => (a.type === 'input_text' ? `refused ${a.text}` : undefined));
  const events: FlashEvent[] = [];
  const res = await run({
    driver, llm,
    resolve: (t) => t.replaceAll('${secrets.p}', VALUE),
    scrub: (t) => t.replace(/\d/g, '#'),
    onEvent: (e) => events.push(e),
  });
  assert.deepEqual(driver.performed, [{ type: 'input_text', text: VALUE }]);
  const failed = events.find((e) => e.type === 'action-failed');
  assert.ok(failed && failed.type === 'action-failed');
  // A value resolved from a single placeholder reads as that placeholder.
  assert.equal(failed.error, 'refused ${secrets.p}');
  assert.equal(res.reason, 'saw ${secrets.p}');
  assert.ok(!JSON.stringify(res).includes('Pass####word') && !JSON.stringify(res).includes(VALUE));
});

test('vault values become their placeholders, not ***, in text the step keeps', async () => {
  const { llm } = fakeLlm({ planner: [act({ type: 'input_text', text: 'user ${secrets.pin}', target: null }), done(`shows user ${PIN}`)] });
  const driver = new FakeDriver([login()], (a) => (a.type === 'input_text' ? `refused ${a.text}` : undefined));
  const events: FlashEvent[] = [];
  const res = await run({ driver, llm, secrets: { vault: vault(), testSecrets: ['pin'] }, onEvent: (e) => events.push(e) });
  assert.deepEqual(driver.performed, [{ type: 'input_text', text: `user ${PIN}` }]);
  const failed = events.find((e) => e.type === 'action-failed');
  assert.ok(failed && failed.type === 'action-failed');
  assert.equal(failed.error, 'refused user ${secrets.pin}');
  assert.equal(failed.cause, 'driver');
  assert.equal(res.reason, 'shows user ${secrets.pin}');

  // The redactor maps a value resolved from a single placeholder back to it, whatever the caller's scrub does.
  const r = new SecretRedactor();
  r.note('user ${secrets.pin}', `user ${PIN}`);
  assert.equal(r.redact(`user ${PIN}`), 'user ${secrets.pin}');
  r.note('${secrets.x}', 'not-in-vault');
  assert.equal(r.redact('a not-in-vault b'), 'a ${secrets.x} b');
});

test('scrubEvents keeps keys and type discriminants when a vault value is "type" or "observe"', () => {
  const v = new SecretVault({ t: 'type', o: 'observe', pin: PIN });
  const scrub = secretsForStep(v, []).scrub;
  const got: FlashEvent[] = [];
  const sink = scrubEvents((e) => got.push(e), scrub, { dropScreenshots: true })!;
  sink({ type: 'observe', observation: observation([node({ text: 'type observe' })]), hash: 'h' });
  sink({ type: 'act', action: { type: 'input_text', text: 'type' } });
  sink({ type: 'act', action: { type: 'launch_app', appId: 'com.example.app', args: { [PIN]: PIN, type: 'x' } } });
  const [obs, typedText, launch] = got;
  assert.ok(obs && obs.type === 'observe', 'the discriminant was scrubbed');
  assert.equal(obs.observation.screenshot.length, 0, 'dropScreenshots did not apply');
  assert.equal(obs.observation.hierarchy[0]!.text, '${secrets.t} ${secrets.o}');
  assert.ok('type' in typedText! && typedText.type === 'act');
  assert.deepEqual(typedText.action, { type: 'input_text', text: '${secrets.t}' });
  // Keys of the record-typed args are data, and scrubbed.
  assert.ok(launch && launch.type === 'act' && launch.action.type === 'launch_app');
  assert.deepEqual(launch.action.args, { '${secrets.pin}': '${secrets.pin}', '${secrets.t}': 'x' });
});

test('a short secret (allowShortSecrets) is typed but not redacted from events, keys or text', async () => {
  const SHORT = 'pe';
  const v = new SecretVault({ pin: SHORT }, { allowShortSecrets: true });
  const { llm } = fakeLlm({ planner: [act({ type: 'input_text', text: '${secrets.pin}', target: null }), done('typed pe')] });
  const driver = new FakeDriver([login(), observation([node({ text: 'type here' })])]);
  const events: FlashEvent[] = [];
  const res = await run({ driver, llm, secrets: { vault: v, testSecrets: ['pin'] }, onEvent: (e) => events.push(e) });
  assert.deepEqual(driver.performed, [{ type: 'input_text', text: SHORT }]);
  assert.equal(res.status, 'passed', res.reason);
  assert.equal(res.reason, 'typed pe');
  assert.ok(events.every((e) => !JSON.stringify(e).includes('***')));
  assert.ok(events.some((e) => e.type === 'observe' && e.observation.hierarchy.some((n) => n.text === 'type here')));
  // The step says once that the value is not redacted, by name, never by value.
  assert.deepEqual(events.filter((e) => e.type === 'secret-too-short'), [{ type: 'secret-too-short', secret: 'pin', length: 2 }]);

  // A record keyed by the short value keeps its key.
  const got: FlashEvent[] = [];
  scrubEvents((e) => got.push(e), secretsForStep(v, ['pin']).scrub)!({ type: 'act', action: { type: 'launch_app', appId: 'com.example.app', args: { [SHORT]: SHORT } } });
  assert.ok(got[0]!.type === 'act' && got[0]!.action.type === 'launch_app');
  assert.deepEqual(got[0]!.action.args, { [SHORT]: SHORT });

  const short: ShortSecretInfo[] = [];
  const r = new SecretRedactor({ onTooShort: (info) => short.push(info) });
  r.note('${secrets.pin}', SHORT);
  r.note('${secrets.pin}', SHORT);
  r.note('id ${secrets.a}${secrets.b}', 'id xy');
  assert.equal(r.redact('type pe'), 'type pe');
  // Once per value; a value from more than one placeholder is reported by length only.
  assert.deepEqual(short, [{ secret: 'pin', length: 2 }, { length: 2 }]);
  assert.ok(!JSON.stringify(short).includes(SHORT));
});

test('with secrets, the literal value of an undeclared secret is not typed, and actions in the result are scrubbed', async () => {
  const { llm } = fakeLlm({
    planner: [
      act({ type: 'input_text', text: `tok ${OTHER}`, target: null }),
      // The declared secret, typed literally: allowed, but the result keeps its placeholder.
      act({ type: 'input_text', text: PIN, target: null }),
      done('ok'),
    ],
  });
  const driver = new FakeDriver([login()]);
  const events: FlashEvent[] = [];
  const res = await run({ driver, llm, secrets: { vault: vault(), testSecrets: ['pin'] }, onEvent: (e) => events.push(e) });
  assert.deepEqual(driver.performed, [{ type: 'input_text', text: PIN }]);
  const failed = events.find((e) => e.type === 'action-failed');
  assert.ok(failed && failed.type === 'action-failed');
  assert.match(failed.error, /value of secret "other", which this test does not declare; not typed/);
  assert.deepEqual(res.actions.map((a) => a.action), [{ type: 'input_text', text: '${secrets.pin}' }]);
  assert.ok(!JSON.stringify([res, events]).includes(PIN) && !JSON.stringify([res, events]).includes(OTHER));
});

test('scrubEvents copies Maps, Sets, Errors, Dates and typed arrays like scrubDeep, without scrubbing bytes', () => {
  const when = new Date(0);
  const bytes = new Uint8Array(Buffer.from(PIN));
  const error = Object.assign(new Error(`bad ${PIN}`, { cause: new Error(PIN) }), { code: PIN });
  const cyclic: Record<string, unknown> = { note: PIN };
  cyclic.self = cyclic;
  const event = { type: 'stuck', reason: 'x', noChange: 0, repeats: 0, extra: { map: new Map([[PIN, PIN]]), set: new Set([PIN]), error, when, bytes, cyclic } };
  const got: unknown[] = [];
  scrubEvents((e) => got.push(e), secretsForStep(vault(), []).scrub)!(event as unknown as FlashEvent);
  const out = (got[0] as typeof event).extra;
  assert.deepEqual([...out.map], [['${secrets.pin}', '${secrets.pin}']]);
  assert.deepEqual([...out.set], ['${secrets.pin}']);
  assert.ok(out.error instanceof Error);
  assert.equal(out.error.message, 'bad ${secrets.pin}');
  assert.ok(!out.error.stack!.includes(PIN));
  assert.equal((out.error.cause as Error).message, '${secrets.pin}');
  assert.equal((out.error as Error & { code: string }).code, '${secrets.pin}');
  assert.equal(out.when, when);
  assert.equal(out.bytes, bytes, 'binary data is passed through');
  assert.equal(out.cyclic.note, '${secrets.pin}');
  assert.equal(out.cyclic.self, out.cyclic);
  assert.equal(error.message, `bad ${PIN}`, 'the original was changed');
});

test('the redactor re-sorts its values after a new note, and a value inside another is matched whole', () => {
  const r = new SecretRedactor();
  r.note('${secrets.a}', 'abc');
  assert.equal(r.redact('abcdef'), '${secrets.a}def');
  r.note('${secrets.b}', 'abcdef');
  assert.equal(r.redact('abcdef abc'), '${secrets.b} ${secrets.a}');
});

test('the redactor redacts in one pass: a later value never corrupts a token put in for an earlier one', () => {
  const r = new SecretRedactor();
  r.note('${secrets.pin}', `pin${PIN}`);
  // A value that the replacement token itself contains.
  r.note('${secrets.word}', 'secrets');
  r.note('x ${secrets.a} y ${secrets.b}', 'x one y two');
  assert.equal(r.redact(`pin${PIN} secrets x one y two`), '${secrets.pin} ${secrets.word} ***');
});

test('the redactor masks a value that an exact-match or word-boundary caller scrub misses', async () => {
  const exact: Scrub = (t) => (t === PIN ? '${secrets.pin}' : t);
  const wordBoundary: Scrub = (t) => t.replace(new RegExp(`\\b${PIN}\\b`, 'g'), '${secrets.pin}');
  for (const scrub of [exact, wordBoundary]) {
    const { llm } = fakeLlm({ planner: [act({ type: 'input_text', text: '${secrets.pin}', target: null }), done(`Your PIN is ${PIN}, id${PIN}`)] });
    const driver = new FakeDriver([login(), observation([node({ text: `Your PIN is ${PIN}` }), node({ index: 2, id: `id${PIN}` })])]);
    const events: FlashEvent[] = [];
    const res = await run({ driver, llm, resolve: (t) => t.replaceAll('${secrets.pin}', PIN), scrub, onEvent: (e) => events.push(e) });
    assert.equal(res.status, 'passed', res.reason);
    assert.equal(res.reason, 'Your PIN is ${secrets.pin}, id${secrets.pin}');
    // Redaction is direct too.
    const r = new SecretRedactor();
    r.note('${secrets.pin}', PIN);
    const step: Scrub = (t) => r.redact(scrub(r.redact(t)));
    assert.equal(step(`Your PIN is ${PIN}`), 'Your PIN is ${secrets.pin}');
    assert.equal(step(`id${PIN}`), 'id${secrets.pin}');
    assert.equal(step(`PIN:${PIN}x`), 'PIN:${secrets.pin}x');
  }
});

test('resolve refuses only a whole-token raw value of 8+ characters of an undeclared secret', () => {
  const v = new SecretVault({ adminUser: 'admin', otp: '1234', pin: PIN, apiKey: 'k3y/ABCDEFGH' });
  const s = secretsForStep(v, ['pin']);
  for (const text of ['administrator', 'call 555-1234', 'Order #12345', 'search admin panel', '${secrets.pin}', 'MTIzNA', 'xk3y/ABCDEFGH', 'k3y/ABCDEFGHI']) {
    assert.doesNotThrow(() => s.resolve(text), text);
  }
  for (const text of ['k3y/ABCDEFGH', 'key: k3y/ABCDEFGH.', '(k3y/ABCDEFGH)']) {
    assert.throws(() => s.resolve(text), /value of secret "apiKey", which this test does not declare; not typed/, text);
  }
  // Encoded forms are not refused.
  assert.doesNotThrow(() => s.resolve(encodeURIComponent('k3y/ABCDEFGH')));
  // Allowed literals are named, never shown; declared values are not.
  assert.deepEqual(s.literals('administrator'), ['adminUser']);
  assert.deepEqual(s.literals('call 555-1234'), ['otp']);
  assert.deepEqual(s.literals(`pin ${PIN}`), []);
  assert.deepEqual(s.literals('Order #12345'), ['otp']);

  // A value a declared secret also has is typed and not warned about.
  const shared = secretsForStep(new SecretVault({ a_shared: 'samepass1', b_mine: 'samepass1' }), ['b_mine']);
  assert.equal(shared.resolve('samepass1'), 'samepass1');
  assert.deepEqual(shared.literals('samepass1'), []);
});

test('with secrets, a short undeclared value in typed text is typed with a secret-literal warning that names it', async () => {
  const v = new SecretVault({ adminUser: 'admin', pin: PIN });
  const { llm } = fakeLlm({ planner: [act({ type: 'input_text', text: 'administrator', target: null }), done('ok')] });
  const driver = new FakeDriver([login()]);
  const events: FlashEvent[] = [];
  const res = await run({ driver, llm, secrets: { vault: v, testSecrets: ['pin'] }, onEvent: (e) => events.push(e) });
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(driver.performed, [{ type: 'input_text', text: 'administrator' }]);
  assert.deepEqual(events.filter((e) => e.type === 'secret-literal'), [{ type: 'secret-literal', secret: 'adminUser' }]);
});

test('result actions map only vault values to placeholders, and mark text another scrub changes as not replayable', async () => {
  const { llm } = fakeLlm({
    planner: [
      act({ type: 'input_text', text: '${secrets.pin}', target: null }),
      act({ type: 'input_text', text: `literal ${PIN}`, target: null }),
      act({ type: 'input_text', text: 'Alice', target: null }),
      done('ok'),
    ],
  });
  const res = await run({
    driver: new FakeDriver([login()]), llm, maxActions: 5,
    secrets: { vault: vault(), testSecrets: ['pin'] },
    scrub: (t) => t.replaceAll('Alice', '<name>'),
  });
  assert.equal(res.status, 'passed', res.reason);
  assert.deepEqual(res.actions.map((a) => [a.action, a.replayable]), [
    [{ type: 'input_text', text: '${secrets.pin}' }, undefined],
    [{ type: 'input_text', text: 'literal ${secrets.pin}' }, undefined],
    [{ type: 'input_text', text: '<name>' }, false],
  ]);

  // Without a vault: a placeholder is replayable; a resolved value typed literally is `***` and not.
  const { llm: llm2 } = fakeLlm({
    planner: [act({ type: 'input_text', text: '${secrets.p}', target: null }), act({ type: 'input_text', text: 'Pass1234word!', target: null }), done('ok')],
  });
  const res2 = await run({ driver: new FakeDriver([login()]), llm: llm2, resolve: (t) => t.replaceAll('${secrets.p}', 'Pass1234word') });
  assert.equal(res2.status, 'passed', res2.reason);
  assert.deepEqual(res2.actions.map((a) => [a.action, a.replayable]), [
    [{ type: 'input_text', text: '${secrets.p}' }, undefined],
    [{ type: 'input_text', text: '***' }, false],
  ]);
});

test('selectorOf drops a role that the scrub changes', () => {
  const scrub = secretsForStep(vault(), []).scrub;
  assert.deepEqual(selectorOf(node({ index: 3, role: `role-${PIN}`, text: 'Sign in' }), scrub), { text: 'Sign in', index: 3 });
  assert.deepEqual(selectorOf(node({ index: 4, role: 'android.widget.Button' }), scrub), { role: 'android.widget.Button', index: 4 });
});

test('with secrets.dropScreenshots, runFlashStep sends every observation without its screenshot', async () => {
  const { llm } = fakeLlm({ planner: [act({ type: 'input_text', text: '${secrets.pin}', target: null }), done('ok')] });
  const screens = [login(), typed()];
  const events: FlashEvent[] = [];
  const res = await run({ driver: new FakeDriver(screens), llm, secrets: { vault: vault(), testSecrets: ['pin'], dropScreenshots: true }, onEvent: (e) => events.push(e) });
  assert.equal(res.status, 'passed', res.reason);
  const observed = events.filter((e) => e.type === 'observe');
  assert.ok(observed.length >= 2);
  for (const e of observed) assert.ok(e.type === 'observe' && e.observation.screenshot.length === 0 && e.hash.length > 0);
  assert.ok(screens.every((s) => s.screenshot.length > 0), 'the driver observations were changed');
});

for (const mode of ['vault', 'resolve'] as const) {
  test(`deep_link (${mode}): the url is resolved for the driver and redacted everywhere else`, async () => {
    const template = 'app://login?pin=${secrets.pin}';
    const sentUrl = `app://login?pin=${PIN}`;
    const { llm } = fakeLlm({ planner: [act({ type: 'deep_link', url: template }), act({ type: 'deep_link', url: template }), done(`opened ${sentUrl}`)] });
    let calls = 0;
    // The first open fails with an error that echoes the url; the second succeeds.
    const driver = new FakeDriver([login()], (a) => (a.type === 'deep_link' && calls++ === 0 ? `cannot open ${a.url}` : undefined));
    const events: FlashEvent[] = [];
    const res = await run({
      driver, llm, allow: { allowDeepLinks: true },
      ...(mode === 'vault' ? { secrets: { vault: vault(), testSecrets: ['pin'] } } : { resolve: (t: string) => t.replaceAll('${secrets.pin}', PIN) }),
      onEvent: (e) => events.push(e),
    });
    assert.equal(res.status, 'passed', res.reason);
    assert.deepEqual(driver.performed, [{ type: 'deep_link', url: sentUrl }, { type: 'deep_link', url: sentUrl }]);
    const failed = events.find((e) => e.type === 'action-failed');
    assert.ok(failed && failed.type === 'action-failed');
    // The vault maps the url back to its template; without one, the redactor maps the value back to its placeholder.
    const masked = template;
    assert.equal(failed.error, `cannot open ${masked}`);
    assert.equal(res.reason, `opened ${masked}`);
    assert.deepEqual(res.actions.map((a) => a.action), [{ type: 'deep_link', url: template }]);
    assert.ok(!JSON.stringify(res).includes(PIN));
  });
}
