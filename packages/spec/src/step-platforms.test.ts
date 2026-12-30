/** `platform:` on a step, the per-test waits and limits, and role names checked at load. */
import assert from 'node:assert/strict';
import path from 'node:path';
import { test } from 'node:test';
import { compileTestFile, testWarnings, type CompiledTest, type ResolvedStep } from './compile.js';
import { loadEnvFile } from './env.js';
import { SpecError } from './errors.js';
import { listWorkspaceTests } from './list.js';
import { testForPlatforms } from './step-platforms.js';
import { makeTree, yaml } from './test-helpers.js';
import { workspaceAt } from './workspace.js';

async function compile(lines: string[], extra: Record<string, string> = {}): Promise<CompiledTest> {
  const root = await makeTree({ '.apollo/tests/t.yaml': yaml(...lines), ...extra });
  const [compiled] = await compileTestFile(path.join(root, '.apollo/tests/t.yaml'), { workspace: workspaceAt(root) });
  return compiled!;
}

async function rejected(lines: string[], extra: Record<string, string> = {}): Promise<string> {
  const err = await compile(lines, extra).then(() => undefined, (e: unknown) => e);
  assert.ok(err instanceof SpecError, `expected a SpecError for ${lines.join(' | ')}, got ${String(err)}`);
  return err.message;
}

const steps = (...list: string[]): string[] => ['name: T', 'steps:', ...list.map((s) => `  - ${s}`)];
const texts = (list: readonly ResolvedStep[]): string[] =>
  list.map((s) => (s.kind === 'action' ? s.text : s.kind === 'device' ? `device:${s.action.type}` : s.kind));

test('a step limited to a platform stays for that platform and is left out for the other', async () => {
  const t = await compile([
    'name: T',
    'setup:',
    '  - { do: Allow notifications, platform: ios }',
    'steps:',
    '  - { device: { network: offline }, platform: android }',
    '  - Pull to refresh',
    'expected_state:',
    '  - { assert: { visible: Offline }, platform: android }',
    'teardown:',
    '  - { device: { network: online }, platform: android }',
  ]);
  const ios = testForPlatforms(t, () => 'ios');
  assert.deepEqual(texts(ios.setup), ['Allow notifications']);
  assert.deepEqual(texts(ios.steps), ['Pull to refresh']);
  assert.deepEqual([ios.expected_state, ios.teardown], [[], []]);
  const android = testForPlatforms(t, () => 'android');
  assert.deepEqual(texts(android.setup), []);
  assert.deepEqual(texts(android.steps), ['device:network', 'Pull to refresh']);
  assert.equal(android.expected_state.length, 1);
  assert.equal(android.teardown.length, 1);
});

test('a test with no limited step is the same object', async () => {
  const t = await compile(steps('Tap'));
  assert.equal(testForPlatforms(t, () => 'ios'), t);
});

test('a limited step is checked for its own platform', async () => {
  assert.match(await rejected(steps('{ device: { network: offline }, platform: ios }', 'Tap')), /t\.yaml:3.*cannot change the network/s);
  await compile(steps('{ device: { network: offline }, platform: android }', 'Tap'));
  await compile(steps('{ device: { push: { title: Hi, body: Yo, android_action: com.example.OPEN } }, platform: android }', 'Tap'));
});

test('a step that can never run fails the load', async () => {
  assert.match(
    await rejected(['name: T', 'platforms: [android]', 'steps:', '  - { do: Tap, platform: ios }', '  - Tap']),
    /t\.yaml:4.*limited to ios.*android/s,
  );
  assert.match(
    await rejected(['name: T', 'devices: { a: { platform: android }, b: { platform: ios } }', 'steps:', '  - { do: Tap, on: a, platform: ios }', '  - Tap']),
    /limited to ios.*android/s,
  );
});

test('a shared flow keeps only the steps the test can run, and a flow call can be limited', async () => {
  const flows = { '.apollo/flows/login.yaml': yaml('steps:', '  - { do: Allow, platform: ios }', '  - Sign in') };
  const android = await compile(['name: T', 'platforms: [android]', 'steps:', '  - { flow: login }'], flows);
  assert.deepEqual(texts(android.steps), ['Sign in']);
  const limited = await compile(steps('{ flow: login, platform: android }', 'Done'), flows);
  assert.deepEqual(texts(testForPlatforms(limited, () => 'android').steps), ['Sign in', 'Done']);
  assert.deepEqual(texts(testForPlatforms(limited, () => 'ios').steps), ['Done']);
});

test('a test must keep a step on every platform it can run on', async () => {
  assert.match(await rejected(steps('{ do: Tap, platform: android }')), /no step left to run on ios.*platforms/s);
  await compile(['name: T', 'platforms: [android]', 'steps:', '  - { do: Tap, platform: android }']);
  await compile(steps('{ do: Tap, platform: android }', '{ do: Swipe, platform: ios }'));
});

test('a value stored on one platform only cannot be used on the other', async () => {
  assert.match(
    await rejected(steps('{ remember: { as: code, text_of: "id:code" }, platform: android }', 'Type ${memory.code}')),
    /\$\{memory\.code\} is used before any remember step stores "code" on ios/,
  );
  await compile(steps('{ remember: { as: code, text_of: "id:code" }, platform: android }', '{ do: "Type ${memory.code}", platform: android }', 'Done'));
  // Stored by one step per platform, it is there wherever the test runs.
  await compile(steps(
    '{ remember: { as: code, text_of: "id:code" }, platform: android }',
    '{ remember: { as: code, text_of: "id:code" }, platform: ios }',
    'Type ${memory.code}',
  ));
  // Memory is shared by the devices of a test: a remember with no limit serves every role.
  await compile(['name: T', 'devices: { a: { platform: android }, b: {} }', 'steps:', '  - { remember: { as: code, text_of: "id:code" }, on: a }', '  - { do: "Type ${memory.code}", on: b }']);
});

test('a test sets its assertion wait, teardown limits and per-step action cap', async () => {
  const t = await compile(['name: T', 'assert_timeout_s: 30', 'teardown_timeout_s: 90', 'teardown_max_cost_usd: 0.2', 'max_actions_per_step: 40', 'steps: [Tap]']);
  assert.deepEqual([t.assert_timeout_s, t.teardown_timeout_s, t.teardown_max_cost_usd, t.max_actions_per_step], [30, 90, 0.2, 40]);
  for (const bad of ['assert_timeout_s: 0', 'assert_timeout_s: 601', 'teardown_timeout_s: -1', 'teardown_max_cost_usd: 0', 'max_actions_per_step: 1.5']) {
    assert.match(await rejected(['name: T', bad, 'steps: [Tap]']), new RegExp(bad.split(':')[0]!), bad);
  }
});

test('a role name one typo from a known one fails the load; other names are accepted', async () => {
  for (const [written, meant] of [['checkbx', 'checkbox'], ['buton', 'button'], ['check-box', 'checkbox'], ['radio-button', 'radio_button']]) {
    const message = await rejected(steps(`{ assert: { not_visible: "role:${written}" } }`));
    assert.ok(message.includes(`did you mean role:${meant}`), `${written}: ${message}`);
  }
  assert.match(await rejected(steps('{ remember: { as: x, text_of: "role:swich" } }')), /did you mean role:switch/);
  for (const fine of ['button', 'CheckBox', 'check_box', 'text_view', 'image_button', 'story_ring_view', 'chip', 'tab', 'element_99', 'compose_view']) {
    await compile(steps(`{ assert: { visible: "role:${fine}" } }`));
  }
});

test('a flow call the test limits to a platform it cannot run on fails the load', async () => {
  const flows = { '.apollo/flows/login.yaml': yaml('steps:', '  - Sign in') };
  assert.match(
    await rejected(['name: T', 'platforms: [android]', 'setup:', '  - { flow: login, platform: ios }', 'steps: [Tap]'], flows),
    /t\.yaml:4: this flow call is limited to ios, but it can only run on android/,
  );
});

test('expected_state text may use a value only where the steps store it', async () => {
  const lines = (remember: string): string[] => [
    'name: T',
    'steps:',
    '  - Open',
    remember,
    '  - { do: Confirm, platform: android }',
    'expected_state:',
    '  - "Shows ${memory.code}"',
  ];
  // It is judged after all of the steps, so a limited step after the remember changes nothing.
  await compile(lines('  - { remember: { as: code, text_of: "id:code" } }'));
  const androidOnly = lines('  - { remember: { as: code, text_of: "id:code" }, platform: android }');
  assert.match(await rejected(androidOnly), /\$\{memory\.code\} is used in expected_state text.*"code" on ios/s);
  await compile(['name: T', 'platforms: [android]', ...androidOnly.slice(1)]);
});

test('a code saved on one platform only cannot be used on the other', async () => {
  const save = '{ device: { otp: { totp: seed, save_as: code } }, platform: android }';
  const load = async (...list: string[]): Promise<unknown> => {
    const root = await makeTree({ '.apollo/tests/t.yaml': yaml(...steps(...list)), 'dev.yaml': yaml('secrets:', '  seed: ${SEED}') });
    const env = await loadEnvFile(path.join(root, 'dev.yaml'), { processEnv: { SEED: 'JBSWY3DPEHPK3PXP' } });
    return compileTestFile(path.join(root, '.apollo/tests/t.yaml'), { workspace: workspaceAt(root), env });
  };
  await assert.rejects(load(save, '"Type ${secrets.code}"'), /\$\{secrets\.code\} is used before any otp step saves "code" on ios/);
  await load(save, '{ do: "Type ${secrets.code}", platform: android }', 'Done');
  await load(save, save.replace('android', 'ios'), '"Type ${secrets.code}"');
  // Teardown saves and uses its own codes.
  await load('Tap', save.replace(', platform: android', '') + '\nteardown:\n  - { device: { otp: { totp: seed, save_as: bye } } }\n  - "Type ${secrets.bye}"');
});

test('a push without android_action is warned about where it can reach an Android device', async () => {
  const push = '{ device: { push: { title: Hi, body: There } } }';
  const lines = async (list: string[], platform?: 'android' | 'ios'): Promise<(number | undefined)[]> =>
    testWarnings(await compile(steps(...list)), platform).map((w) => w.source.line);
  assert.deepEqual(await lines([push]), [3]);
  assert.deepEqual(await lines([push], 'android'), [3]);
  assert.deepEqual(await lines([push], 'ios'), []);
  assert.deepEqual(await lines(['{ device: { push: { title: Hi, body: There } }, platform: ios }', 'Done']), []);
  assert.deepEqual(await lines(['{ device: { push: { title: Hi, body: There, android_action: com.example.OPEN } } }']), []);
});

test('listing names a flow push step once, without making it a problem', async () => {
  const root = await makeTree({
    '.apollo/flows/notify.yaml': yaml('steps:', '  - device: { push: { title: Hi, body: There } }'),
    '.apollo/tests/a.yaml': yaml('name: A', 'steps:', '  - flow: notify'),
    '.apollo/tests/b.yaml': yaml('name: B', 'steps:', '  - flow: notify'),
  });
  const listing = await listWorkspaceTests(workspaceAt(root));
  assert.deepEqual(listing.problems, []);
  assert.deepEqual(listing.warnings.map((w) => w.file), ['.apollo/flows/notify.yaml']);
  assert.match(listing.warnings[0]!.message, /^line 2: push without android_action/);
});

test('the warning about such a push says it fails when Android refuses it', async () => {
  const message = async (push: string): Promise<string> => testWarnings(await compile(steps(`{ device: { push: ${push} } }`)))[0]!.message;
  assert.match(await message('{ title: Hi, body: There, data: { id: 7 } }'), /^push without android_action: on Android this step fails \(data needs android_action: .*\); set android_action, or limit the step with platform: ios$/);
  for (const push of ["{ title: '-5 degrees', body: There }", "{ title: Hi, body: '- one' }"]) {
    assert.match(await message(push), /on Android this step fails \(without android_action, a title or body cannot start with "-"\)/, push);
  }
  assert.match(await message('{ title: Hi, body: There, data: {} }'), /on Android the step passes, but the app never receives the push/);
});

test('with a run platform, a step that platform refuses is warned about and the test still loads', async () => {
  const test = await compile([
    'name: T',
    'steps:',
    '  - { device: { network: offline } }',
    '  - { device: { image: { file: a.png, to: camera } } }',
    '  - { device: { push: { title: Hi, body: There, android_action: com.example.OPEN } } }',
    '  - { device: { network: offline }, platform: android }',
    'teardown:',
    '  - { device: { network: online } }',
  ], { '.apollo/tests/a.png': 'png' });
  assert.deepEqual(testWarnings(test), []);
  assert.deepEqual(testWarnings(test, 'android'), []);
  const ios = testWarnings(test, 'ios');
  assert.deepEqual(ios.map((w) => w.source.line), [3, 4, 5, 8]);
  assert.equal(ios[0]!.message, 'this step fails on iOS (device network: iOS devices cannot change the network (Android only)); limit it with platform: android');
  assert.match(ios[1]!.message, /^this step fails on iOS \(device image: iOS has no camera/);
  assert.match(ios[2]!.message, /^this step fails on iOS \(device push: android_action applies to Android only\)/);
});

test('a teardown step the only platform refuses is warned about for that run platform', async () => {
  const test = await compile(['name: T', 'platforms: [ios]', 'steps:', '  - Open', 'teardown:', '  - { device: { network: offline } }']);
  assert.deepEqual(testWarnings(test, 'ios').map((w) => w.source.line), [6]);
  assert.deepEqual(testWarnings(test, 'android'), []);
});

test('a step that names its platform is not told to limit itself to the other', async () => {
  const test = await compile(steps('Open').concat('teardown:', '  - { device: { network: offline }, platform: ios }'));
  assert.deepEqual(testWarnings(test, 'ios').map((w) => w.message), ['this step fails on iOS (device network: iOS devices cannot change the network (Android only))']);
});

test('a push with data is warned about once for an Android run', async () => {
  const test = await compile(steps('{ device: { push: { title: Hi, body: There, data: { id: 7 } } } }'));
  assert.equal(testWarnings(test, 'android').length, 1);
});

test('listing for a platform names the steps it refuses, without making them problems', async () => {
  const root = await makeTree({ '.apollo/tests/a.yaml': yaml('name: A', 'steps:', '  - device: { network: offline }') });
  const listing = await listWorkspaceTests(workspaceAt(root), { platform: 'ios' });
  assert.deepEqual(listing.problems, []);
  assert.match(listing.warnings[0]!.message, /^line 3: this step fails on iOS/);
  assert.deepEqual((await listWorkspaceTests(workspaceAt(root))).warnings, []);
});

test('with each role\'s device known, a step that device refuses is warned about', async () => {
  const t = await compile([
    'name: T',
    'devices: { a: {}, b: {} }',
    'steps:',
    '  - { device: { network: offline }, on: a }',
    '  - { device: { network: offline }, on: b }',
    '  - { device: { network: offline }, on: b, platform: android }',
  ]);
  const found = testWarnings(t, (role) => (role === 'b' ? 'ios' : 'android'));
  assert.deepEqual(found.map((w) => w.source.line), [5]);
  assert.match(found[0]!.message, /^this step fails on iOS \(.*\); limit it with platform: android$/);
});
