import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { adbShellArgs } from '@apollo-run/security';
import { AndroidDriver } from '../android/AndroidDriver.js';
import type { Driver, Observation, UiNode } from '../types.js';
import { deviceAdb, rerunAfterSystemRelaunch } from '../testing/relaunch.js';

/**
 * On-device tests against the sample app (drivers/android/sample). Skipped unless both are set:
 *   APOLLO_SMOKE_ANDROID=<serial>   the emulator
 *   APOLLO_SAMPLE_APK=<path>        the sample APK, installed on that device by this test
 * CI sets both in .github/workflows/devices.yml.
 */
const SAMPLE = 'app.apollo.sample';
const serial = process.env['APOLLO_SMOKE_ANDROID'];
const sampleApk = process.env['APOLLO_SAMPLE_APK'];
const skip = !(serial && sampleApk) && 'set APOLLO_SMOKE_ANDROID=<serial> and APOLLO_SAMPLE_APK=<path>';

const run = promisify(execFile);

/** `body`, run once more when the system relaunched the sample app under it (see relaunch.ts). */
function unrelaunched(t: TestContext, body: () => Promise<void>): Promise<void> {
  return rerunAfterSystemRelaunch(t, deviceAdb(serial!), SAMPLE, body);
}

/** A test of what the sample app shows after something is done to it. */
function appTest(name: string, body: (t: TestContext) => Promise<void>): void {
  void test(name, { skip }, (t) => unrelaunched(t, () => body(t)));
}

/** A subtest of that kind: the rerun is of the subtest, which starts the app itself. */
function appSubtest(t: TestContext, name: string, body: () => Promise<void>): Promise<void> {
  return t.test(name, (s) => unrelaunched(s, body));
}

/** The node with this resource id (the driver strips the `package:id/` prefix). */
function byId(obs: Observation, id: string): UiNode {
  const node = obs.hierarchy.find((n) => n.id === id);
  assert.ok(node, `no node with id ${id}; ids on screen: ${obs.hierarchy.map((n) => n.id).filter(Boolean).join(', ')}`);
  return node;
}

/** The text of that node, or undefined when it is not on screen. */
function textOf(obs: Observation, id: string): string | undefined {
  return obs.hierarchy.find((n) => n.id === id)?.text;
}

function centre(n: UiNode): { x: number; y: number } {
  return { x: n.bounds.x + n.bounds.width / 2, y: n.bounds.y + n.bounds.height / 2 };
}

/** Observe until `check` passes or the time runs out; returns the last observation. */
async function observeUntil(driver: Driver, check: (obs: Observation) => boolean, timeoutMs = 10_000): Promise<Observation> {
  const end = Date.now() + timeoutMs;
  let obs = await driver.observe();
  while (!check(obs) && Date.now() < end) {
    await new Promise((r) => setTimeout(r, 300));
    obs = await driver.observe();
  }
  return obs;
}

/** The driver's and the keyboard's last log lines about typing, for a field that did not get its text. */
async function typingLog(): Promise<string> {
  const { stdout } = await run('adb', ['-s', serial!, 'logcat', '-d', '-v', 'time', '-s', 'ApolloAndroid:D', 'ImeTracker:I', 'GoogleInputMethodService:I', 'InputDispatcher:W'], { maxBuffer: 32 * 1024 * 1024 });
  return stdout.split('\n').filter((l) => /EnterText|awaitTextInputReady|typed text:|Ime|InputMethod|InputDispatcher/.test(l)).slice(-80).join('\n');
}

/**
 * What the device did around a tap or a Back that had no effect: the driver's input requests, screen
 * starts, the keyboard, and which window had focus. The job's own log tail is from later tests.
 */
async function inputLog(): Promise<string> {
  const read = async (args: string[], keep: RegExp, last: number): Promise<string> => {
    try {
      const { stdout } = await run('adb', ['-s', serial!, ...args], { maxBuffer: 32 * 1024 * 1024, timeout: 30_000 });
      return stdout.split('\n').filter((l) => keep.test(l)).slice(-last).join('\n');
    } catch (e) {
      return `adb ${args.join(' ')}: ${(e as Error).message}`;
    }
  };
  return [
    // Not the polling: the screen reads that follow a lost tap would push the tap out of the lines kept.
    await read(['logcat', '-d', '-v', 'threadtime'], /Processing (LaunchApp|CheckAppInForeground|Tap|EnterText|HideKeyboard|Back)|awaitTextInputReady|ActivityTaskManager: (START|Displayed)|ImeTracker|InputDispatcher/, 60),
    // A configuration change relaunches the app, which then loses what the tap changed.
    await read(['logcat', '-d', '-b', 'events', '-v', 'threadtime'], /input_focus|configuration_changed|wm_relaunch/, 20),
    await read(['shell', 'dumpsys', 'window'], /mCurrentFocus|mFocusedApp/, 5),
    await read(['shell', 'dumpsys', 'input_method'], /mInputShown|mShowRequested/, 5),
  ].join('\n---\n');
}

appTest('sample app on Android: launch, read the screen, type and tap', async () => {
  await run('adb', ['-s', serial!, 'install', '-r', '-g', sampleApk!]);
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  try {
    // The real APK (built by Gradle/aapt2) passes the metadata checks and installs through the driver.
    const installed = await driver.installApp!(sampleApk!, { expectedAppId: SAMPLE });
    assert.equal(installed.appId, SAMPLE);
    await driver.perform({ type: 'launch_app', appId: SAMPLE, clearState: true });
    let obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'sign_in'));
    assert.equal(obs.foregroundApp, SAMPLE);
    assert.ok(obs.screenshot.length > 1000, 'real screenshot');

    const signIn = byId(obs, 'sign_in');
    assert.equal(signIn.text?.toLowerCase(), 'sign in');
    assert.equal(signIn.enabled, true);
    assert.equal(byId(obs, 'status').text, 'Signed out');
    assert.equal(byId(obs, 'remember').text, 'Remember me');

    // Empty email: the app says so.
    await driver.perform({ type: 'tap', target: centre(signIn) });
    obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'status' && n.text === 'Email is required'));
    if (textOf(obs, 'status') !== 'Email is required') console.error(await inputLog());
    assert.equal(byId(obs, 'status').text, 'Email is required');

    // Type an email and sign in.
    await driver.perform({ type: 'tap', target: centre(byId(obs, 'email')) });
    await driver.perform({ type: 'input_text', text: 'qa@example.com' });
    await driver.perform({ type: 'hide_keyboard' }).catch(() => undefined);
    obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email' && n.text === 'qa@example.com'));
    if (byId(obs, 'email').text !== 'qa@example.com') console.error(await typingLog());
    assert.equal(byId(obs, 'email').text, 'qa@example.com');
    await driver.perform({ type: 'tap', target: centre(byId(obs, 'sign_in')) });
    obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'status' && n.text?.startsWith('Welcome') === true));
    if (textOf(obs, 'status') !== 'Welcome, qa@example.com') console.error(await inputLog());
    assert.equal(byId(obs, 'status').text, 'Welcome, qa@example.com');

    // Back leaves the app.
    await driver.perform({ type: 'back' });
    obs = await observeUntil(driver, (o) => o.foregroundApp !== SAMPLE);
    if (obs.foregroundApp === SAMPLE) console.error(await inputLog());
    assert.notEqual(obs.foregroundApp, SAMPLE);
  } finally {
    await driver.dispose();
  }
});

test('sample app on Android: launch_app gives a running app a new process, which stays in front', { skip }, async () => {
  await run('adb', ['-s', serial!, 'install', '-r', sampleApk!], { timeout: 120_000 });
  const pid = async (): Promise<string> => (await run('adb', ['-s', serial!, 'shell', 'pidof', SAMPLE])).stdout.trim();
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  try {
    await driver.perform({ type: 'launch_app', appId: SAMPLE, clearState: true });
    let before = await pid();
    for (let i = 0; i < 6; i++) {
      // In front and, every other time, in the background.
      if (i % 2 === 1) await driver.perform({ type: 'home' });
      await driver.perform({ type: 'launch_app', appId: SAMPLE });
      const after = await pid();
      assert.notEqual(after, before, `launch ${i + 1} kept the process`);
      // Android's "remove task" kill comes up to 1 s late; it must not take the new process.
      await new Promise((r) => setTimeout(r, 1500));
      assert.equal(await pid(), after, `the process of launch ${i + 1} was killed`);
      assert.equal((await driver.observe()).foregroundApp, SAMPLE);
      before = after;
    }
  } finally {
    await driver.dispose();
  }
});

/** True when the on-screen keyboard is up, read from the input method service. */
async function keyboardShown(): Promise<boolean> {
  const { stdout } = await run('adb', ['-s', serial!, 'shell', 'dumpsys', 'input_method']);
  return /mInputShown=true/.test(stdout);
}

appTest('sample app on Android: input_text with clear replaces the text while the keyboard is up', async () => {
  await run('adb', ['-s', serial!, 'install', '-r', sampleApk!], { timeout: 120_000 });
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  try {
    await driver.perform({ type: 'launch_app', appId: SAMPLE, clearState: true });
    let obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email'));
    // What the agent does on a fresh screen: one tap, then input with clear at once, while the
    // keyboard is coming up (the CI end-to-end run failed here with "ACTION_SET_TEXT was refused").
    await driver.perform({ type: 'tap', target: centre(byId(obs, 'email')) });
    await driver.perform({ type: 'input_text', text: 'first@example.com', clear: true });
    obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email' && n.text === 'first@example.com'));
    assert.equal(byId(obs, 'email').text, 'first@example.com');
    // The keyboard's window sits above the app's and can hold a focused node of its own: clearing
    // must still find the app's field (it once picked the keyboard's node and was refused).
    const end = Date.now() + 5_000;
    while (!(await keyboardShown()) && Date.now() < end) await new Promise((r) => setTimeout(r, 200));
    assert.ok(await keyboardShown(), 'the keyboard is up before the clearing input');

    // Tap the field again, as the agent does before each input, then type with clear.
    await driver.perform({ type: 'tap', target: centre(byId(obs, 'email')) });
    await driver.perform({ type: 'input_text', text: 'qa@example.com', clear: true });
    obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email' && n.text === 'qa@example.com'));
    assert.equal(byId(obs, 'email').text, 'qa@example.com');
  } finally {
    await driver.dispose();
  }
});

/**
 * Starts the sample app with some of its test switches. Not `launch_app` with `args`: the Android
 * driver drops those (appolo-1vc).
 */
async function startSampleWith(...extras: string[]): Promise<void> {
  const start = adbShellArgs(['am', 'start', '-S', '-W', '-n', `${SAMPLE}/.MainActivity`, ...extras.flatMap((extra) => ['--es', extra, 'true'])]);
  await run('adb', ['-s', serial!, ...start], { timeout: 120_000 });
}

appTest('sample app on Android: a key lost in the middle of input_text is put right', async () => {
  await run('adb', ['-s', serial!, 'install', '-r', sampleApk!], { timeout: 120_000 });
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  try {
    // The app drops the second key typed, so the field reads "q@example.com" after the keys (seen on
    // a CI emulator, where the driver reported success).
    await startSampleWith('lose_a_key');
    let obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email'));
    await driver.perform({ type: 'tap', target: centre(byId(obs, 'email')) });
    await driver.perform({ type: 'input_text', text: 'qa@example.com' });
    obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email' && n.text === 'qa@example.com'));
    assert.equal(byId(obs, 'status').text, 'A key was lost', 'the app did drop a key');
    assert.equal(byId(obs, 'email').text, 'qa@example.com');
  } finally {
    await driver.dispose();
  }
});

appTest('sample app on Android: characters a field refuses are not forced into it', async () => {
  await run('adb', ['-s', serial!, 'install', '-r', sampleApk!], { timeout: 120_000 });
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  try {
    await startSampleWith('refuse_a');
    let obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email'));
    await driver.perform({ type: 'tap', target: centre(byId(obs, 'email')) });
    // No user can type an "a" here: setting the whole text would get past the field's rule.
    await driver.perform({ type: 'input_text', text: 'qa@example.com' });
    obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email' && n.text === 'q@exmple.com'));
    assert.equal(byId(obs, 'email').text, 'q@exmple.com');
  } finally {
    await driver.dispose();
  }
});

/** Starts the sample app with test switches and taps a field, as the agent does before typing. */
async function tapField(driver: Driver, id: string, ...extras: string[]): Promise<void> {
  await startSampleWith(...extras);
  const obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === id));
  await driver.perform({ type: 'tap', target: centre(byId(obs, id)) });
}

/** Waits for the node with this id to read `text`, and fails with what it reads instead. */
async function assertText(driver: Driver, id: string, text: string): Promise<void> {
  const obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === id && n.text === text));
  if (byId(obs, id).text !== text) console.error(await typingLog());
  assert.equal(byId(obs, id).text, text);
}

/** A driver on the freshly installed sample app; the caller disposes it. */
async function sampleDriver(): Promise<Driver> {
  await run('adb', ['-s', serial!, 'install', '-r', sampleApk!], { timeout: 120_000 });
  return new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
}

test('sample app on Android: input_text types over a default the field puts back, keeping its key rules', { skip }, async (t) => {
  const driver = await sampleDriver();
  try {
    await appSubtest(t, 'with clear', async () => {
      await tapField(driver, 'email', 'refill');
      await driver.perform({ type: 'input_text', text: 'qa@example.com', clear: true });
      await assertText(driver, 'email', 'qa@example.com');
    });
    await appSubtest(t, 'with clear, into a field that refuses a character', async () => {
      await tapField(driver, 'email', 'refill', 'refuse_a');
      await driver.perform({ type: 'input_text', text: 'qa@example.com', clear: true });
      await assertText(driver, 'email', 'q@exmple.com');
    });
    await appSubtest(t, 'when the default appears as the field is emptied to type again', async () => {
      await tapField(driver, 'email', 'refill', 'refuse_a');
      await driver.perform({ type: 'input_text', text: 'qa@example.com' });
      await assertText(driver, 'email', 'q@exmple.com');
    });
    await appSubtest(t, 'with clear, a prefix that comes back over the first key', async () => {
      await tapField(driver, 'email', 'prefix');
      await driver.perform({ type: 'input_text', text: '5551234', clear: true });
      await assertText(driver, 'email', '+1 5551234');
    });
    await appSubtest(t, 'after a lost key', async () => {
      await tapField(driver, 'email', 'lose_a_key', 'refill');
      await driver.perform({ type: 'input_text', text: 'qa@example.com' });
      await assertText(driver, 'email', 'qa@example.com');
      await assertText(driver, 'status', 'A key was lost');
    });
  } finally {
    await driver.dispose();
  }
});

test('sample app on Android: input_text is not a success when no key arrived', { skip }, async (t) => {
  const driver = await sampleDriver();
  try {
    await appSubtest(t, 'the keys of the first try are lost', async () => {
      await tapField(driver, 'email', 'lose_first_try');
      await driver.perform({ type: 'input_text', text: 'qa@example.com' });
      await assertText(driver, 'email', 'qa@example.com');
      await assertText(driver, 'status', 'A key was lost');
    });
    await appSubtest(t, 'a field no key reaches fails', async () => {
      await tapField(driver, 'email', 'deaf');
      await assert.rejects(driver.perform({ type: 'input_text', text: 'qa@example.com' }), /none of the 14 characters typed reached the field/);
    });
    await appSubtest(t, 'a field that submits and empties itself is typed into once', async () => {
      await tapField(driver, 'code', 'auto_submit');
      await driver.perform({ type: 'input_text', text: '123456' });
      await assertText(driver, 'status', 'Submitted 1');
    });
  } finally {
    await driver.dispose();
  }
});

test('sample app on Android: a lost key is put right in a field that holds text, and in a password field', { skip }, async (t) => {
  const driver = await sampleDriver();
  try {
    await appSubtest(t, 'a field with text', async () => {
      await tapField(driver, 'email', 'prefilled', 'lose_a_key');
      await driver.perform({ type: 'input_text', text: 'example.com' });
      await assertText(driver, 'email', 'me@example.com');
      await assertText(driver, 'status', 'A key was lost');
    });
    await appSubtest(t, 'a field with text keeps its key rules', async () => {
      await tapField(driver, 'email', 'prefilled', 'refuse_a');
      await driver.perform({ type: 'input_text', text: 'qa' });
      await assertText(driver, 'email', 'me@q');
    });
    await appSubtest(t, 'a password field', async () => {
      await tapField(driver, 'email', 'password', 'lose_a_key');
      await driver.perform({ type: 'input_text', text: 's3cretpw' });
      const obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'sign_in'));
      await driver.perform({ type: 'tap', target: centre(byId(obs, 'sign_in')) });
      await assertText(driver, 'status', 'Welcome, s3cretpw');
    });
    await appSubtest(t, 'a password field whose first try arrives with the second', async () => {
      await tapField(driver, 'email', 'password', 'late_first_try');
      await assert.rejects(driver.perform({ type: 'input_text', text: 's3cretpw' }), /16 characters arrived for the 8 typed: they were typed twice/);
    });
  } finally {
    await driver.dispose();
  }
});

test('sample app on Android: input_text with clear keeps the first key over a prefix or a default put back', { skip }, async (t) => {
  const driver = await sampleDriver();
  const cleared = async (text: string, shown: string, ...extras: string[]): Promise<void> => {
    await tapField(driver, 'email', ...extras);
    await driver.perform({ type: 'input_text', text, clear: true });
    await assertText(driver, 'email', shown);
  };
  try {
    await appSubtest(t, 'a prefix whose field formats what follows', () => cleared('5551234567', '+1 (555) 123-4567', 'prefix', 'mask'));
    await appSubtest(t, 'a text that starts with the prefix', () => cleared('+1 5551234', '+1 5551234', 'prefix'));
    await appSubtest(t, 'a default that rejects the first key is typed over, not after', () => cleared('25', '105', 'minimum'));
    await appSubtest(t, 'a default that cannot be selected, in a field that upper-cases', async () => {
      await tapField(driver, 'email', 'refill', 'no_select', 'all_caps');
      await assert.rejects(driver.perform({ type: 'input_text', text: 'abc', clear: true }), /the text was typed next to it/);
    });
  } finally {
    await driver.dispose();
  }
});

test('sample app on Android: input_text does not send a message or make a tag twice', { skip }, async (t) => {
  const driver = await sampleDriver();
  try {
    await appSubtest(t, 'a field that sends at a line break', async () => {
      await tapField(driver, 'email', 'composer');
      await driver.perform({ type: 'input_text', text: 'hello\nworld' });
      await assertText(driver, 'email', 'world');
      await assertText(driver, 'status', 'Sent 1');
    });
    await appSubtest(t, 'a field that makes a tag at a comma', async () => {
      await tapField(driver, 'email', 'tags');
      await driver.perform({ type: 'input_text', text: 'red,green' });
      await assertText(driver, 'email', 'green');
      await assertText(driver, 'status', 'Tags: 1');
    });
  } finally {
    await driver.dispose();
  }
});

appTest('sample app on Android: a field that strips spaces keeps its text after a lost key', async () => {
  const driver = await sampleDriver();
  try {
    await tapField(driver, 'email', 'no_spaces', 'lose_a_key');
    await driver.perform({ type: 'input_text', text: '4111 1111 1111' });
    await assertText(driver, 'email', '411111111111');
    await assertText(driver, 'status', 'A key was lost');
  } finally {
    await driver.dispose();
  }
});

// The first key gives the first field focus, and that field then loses the next one.
appTest('sample app on Android: input_text with no field focused is checked in the field that takes focus', async () => {
  const driver = await sampleDriver();
  try {
    // A touch puts the device in touch mode, where a screen that opens gives no field focus by itself.
    await tapField(driver, 'status', 'lose_a_key');
    await startSampleWith('lose_a_key');
    const obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email'));
    assert.ok(!byId(obs, 'email').focused, 'no field has focus before typing');
    await assert.rejects(driver.perform({ type: 'input_text', text: 'qa@example.com' }), /in a field that took focus while they were typed/);
  } finally {
    await driver.dispose();
  }
});

// Nothing on the screen can take the keys, and the field's own text is not what was typed.
appTest('sample app on Android: input_text with no field focused fails when nothing takes it, or a field with text loses a key', async () => {
  const driver = await sampleDriver();
  try {
    await tapField(driver, 'status', 'no_focus');
    await startSampleWith('no_focus');
    await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email'));
    await assert.rejects(driver.perform({ type: 'input_text', text: 'qa@example.com' }), /reached a field, and the screen did not change/);

    // A screen that takes the keys itself, as a game does: no field shows the text, and the action says so.
    await startSampleWith('draws_keys');
    await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email'));
    assert.deepEqual(
      await driver.perform({ type: 'input_text', text: '123' }),
      { note: 'no field was seen to hold the text as typed: check that the input had an effect' },
    );
    await assertText(driver, 'status', 'Keys: 3');

    // The keys above left touch mode: a touch brings it back, or the next screen gives a field focus by itself.
    await tapField(driver, 'status', 'prefilled');
    await startSampleWith('prefilled', 'lose_a_key');
    const obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email'));
    assert.ok(!byId(obs, 'email').focused, 'no field has focus before typing');
    await assert.rejects(driver.perform({ type: 'input_text', text: 'qa@example.com' }), /13 of the 14 characters arrived in a field that took focus/);
  } finally {
    await driver.dispose();
  }
});

test('sample app on Android: input_text judges line breaks, separators and filtered characters', { skip }, async (t) => {
  const driver = await sampleDriver();
  try {
    await appSubtest(t, 'a field that drops characters of a text with a line break', async () => {
      await tapField(driver, 'email', 'digits');
      await driver.perform({ type: 'input_text', text: '1,000\n' });
      await assertText(driver, 'email', '1000');
    });
    await appSubtest(t, 'a lost space at the start', async () => {
      await tapField(driver, 'email', 'lose_a_space');
      await driver.perform({ type: 'input_text', text: 'hello' });
      await driver.perform({ type: 'input_text', text: ' world' });
      await assertText(driver, 'status', 'A key was lost');
      await assertText(driver, 'email', 'hello world');
    });
    await appSubtest(t, 'a tag field that loses a key after the comma', async () => {
      await tapField(driver, 'email', 'tags', 'lose_a_b');
      await assert.rejects(driver.perform({ type: 'input_text', text: 'apple,banana' }), /may have made a tag at a comma/);
      await assertText(driver, 'email', 'anana');
      await assertText(driver, 'status', 'A key was lost');
    });
    await appSubtest(t, 'a filtering field that takes focus while the text is typed', async () => {
      await tapField(driver, 'status', 'no_spaces');
      await startSampleWith('no_spaces');
      const before = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email'));
      assert.ok(!byId(before, 'email').focused, 'no field has focus before typing');
      await driver.perform({ type: 'input_text', text: '4111 1111 1111 1111' });
      await assertText(driver, 'email', '4111111111111111');
    });
  } finally {
    await driver.dispose();
  }
});

appTest('sample app on Android: input_text fails when a field that lost a key cannot be cleared', async () => {
  await run('adb', ['-s', serial!, 'install', '-r', sampleApk!], { timeout: 120_000 });
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  try {
    await startSampleWith('lose_a_key', 'refuse_set');
    const obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email'));
    await driver.perform({ type: 'tap', target: centre(byId(obs, 'email')) });
    await assert.rejects(driver.perform({ type: 'input_text', text: 'qa@example.com' }), /refused to be cleared/);
  } finally {
    await driver.dispose();
  }
});

appTest('sample app on Android: long text arrives whole; a field that keeps less is reported', async () => {
  await run('adb', ['-s', serial!, 'install', '-r', sampleApk!], { timeout: 120_000 });
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  try {
    await driver.perform({ type: 'launch_app', appId: SAMPLE, clearState: true });
    let obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email'));
    // Over 40 characters: set in one go instead of typed key by key (AndroidWorld lost the end of
    // a recipe's text that way).
    const long = 'Mix the flour and sugar, add two eggs, stir well, then bake at 180 degrees for 25 minutes until golden brown.';
    await driver.perform({ type: 'tap', target: centre(byId(obs, 'email')) });
    await driver.perform({ type: 'input_text', text: long, clear: true });
    obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email' && n.text === long));
    assert.equal(byId(obs, 'email').text, long);
    await driver.perform({ type: 'hide_keyboard' }).catch(() => undefined);

    // The code field keeps 6 characters: typing 10 is an error that says so, and the field keeps 6.
    obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'code'));
    await driver.perform({ type: 'tap', target: centre(byId(obs, 'code')) });
    await assert.rejects(driver.perform({ type: 'input_text', text: 'ABCDEFGHIJ', clear: true }), /kept only the first 6 of the 10 characters typed \(it allows 6\)/);
    obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'code' && n.text === 'ABCDEF'));
    assert.equal(byId(obs, 'code').text, 'ABCDEF');
  } finally {
    await driver.dispose();
  }
});

appTest('sample app on Android: checked state only on checkable nodes, editable and hint (appolo-gmd.1)', async () => {
  await run('adb', ['-s', serial!, 'install', '-r', sampleApk!], { timeout: 120_000 });
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  try {
    await driver.perform({ type: 'launch_app', appId: SAMPLE, clearState: true });
    const obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'remember'));
    const email = byId(obs, 'email');
    assert.equal(email.editable, true);
    assert.equal(email.role, 'text_field');
    assert.equal(email.hint, 'Email');
    assert.equal(email.text, undefined, 'the hint is not reported as typed text');
    assert.equal(email.checked, undefined);
    assert.equal(byId(obs, 'remember').checked, false);
    assert.equal(byId(obs, 'notifications').checked, true);
    for (const id of ['status', 'help', 'sign_in']) {
      assert.equal(byId(obs, id).checked, undefined, `${id} is not checkable`);
      assert.notEqual(byId(obs, id).editable, true, `${id} is not editable`);
    }
    // Ticking the checkbox is seen on the next read.
    const remember = byId(obs, 'remember');
    await driver.perform({ type: 'tap', target: centre(remember) });
    const after = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'remember' && n.checked === true));
    assert.equal(byId(after, 'remember').checked, true);
  } finally {
    await driver.dispose();
  }
});

appTest('sample app on Android: clickable flag on buttons, toggles and a clickable text, not on plain text (appolo-xcf.9)', async () => {
  await run('adb', ['-s', serial!, 'install', '-r', sampleApk!], { timeout: 120_000 });
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  try {
    await driver.perform({ type: 'launch_app', appId: SAMPLE, clearState: true });
    const obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'help'));
    for (const id of ['sign_in', 'remember', 'notifications', 'help']) assert.equal(byId(obs, id).clickable, true, `${id} is clickable`);
    assert.equal(byId(obs, 'status').clickable, undefined, 'plain text is not clickable');
    // The clickable plain text works.
    await driver.perform({ type: 'tap', target: centre(byId(obs, 'help')) });
    const after = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'status' && n.text === 'Help opened'));
    assert.equal(byId(after, 'status').text, 'Help opened');
  } finally {
    await driver.dispose();
  }
});

/** `dumpsys package` runtime state of one permission: granted and its flags. */
async function permissionState(perm: string): Promise<{ granted: boolean; flags: string }> {
  const { stdout } = await run('adb', ['-s', serial!, 'shell', 'dumpsys', 'package', SAMPLE]);
  const runtime = stdout.slice(stdout.indexOf('runtime permissions:'));
  const line = runtime.split('\n').find((l) => l.trim().startsWith(`${perm}:`));
  assert.ok(line, `${perm} not in the runtime permissions of ${SAMPLE}`);
  return { granted: /granted=true/.test(line), flags: /flags=\[([^\]]*)\]/.exec(line)?.[1]?.trim() ?? '' };
}

test('sample app on Android: set_permissions grant, deny and unset (appolo-9al.9)', { skip }, async () => {
  await run('adb', ['-s', serial!, 'install', '-r', sampleApk!], { timeout: 120_000 });
  const camera = 'android.permission.CAMERA';
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  try {
    await driver.perform({ type: 'set_permissions', appId: SAMPLE, permissions: { camera: 'grant' } });
    assert.equal((await permissionState(camera)).granted, true);

    await driver.perform({ type: 'set_permissions', appId: SAMPLE, permissions: { camera: 'deny' } });
    assert.equal((await permissionState(camera)).granted, false);

    // As if the user had denied it twice ("don't ask again"): unset must clear that.
    await run('adb', ['-s', serial!, 'shell', 'pm', 'set-permission-flags', SAMPLE, camera, 'user-set', 'user-fixed']);
    assert.match((await permissionState(camera)).flags, /USER_FIXED/);
    await driver.perform({ type: 'set_permissions', appId: SAMPLE, permissions: { camera: 'unset' } });
    const after = await permissionState(camera);
    assert.equal(after.granted, false);
    assert.doesNotMatch(after.flags, /USER_SET|USER_FIXED/);

    // A permission the app never declared is skipped, not an error.
    await driver.perform({ type: 'set_permissions', appId: SAMPLE, permissions: { microphone: 'grant' } });
    // A full permission name the system does not define is an error (a typo must not pass silently).
    await assert.rejects(
      driver.perform({ type: 'set_permissions', appId: SAMPLE, permissions: { 'android.permission.APOLLO_NOT_DEFINED': 'grant' } }),
      /APOLLO_NOT_DEFINED/,
    );
  } finally {
    await driver.dispose();
  }
});

test('sample app on Android: dispose({ reset: true }) stops the launched app and goes home (appolo-gmd.2)', { skip }, async () => {
  await run('adb', ['-s', serial!, 'install', '-r', '-g', sampleApk!], { timeout: 120_000 });
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  let disposed = false;
  try {
    await driver.perform({ type: 'launch_app', appId: SAMPLE, clearState: true });
    const obs = await observeUntil(driver, (o) => o.foregroundApp === SAMPLE);
    assert.equal(obs.foregroundApp, SAMPLE);
    disposed = true;
    await driver.dispose({ reset: true });
  } finally {
    if (!disposed) await driver.dispose();
  }
  // `pidof` exits 1 when no process has that name.
  const pid = await run('adb', ['-s', serial!, 'shell', 'pidof', SAMPLE]).then(
    (r) => r.stdout.trim(),
    (e: { code?: unknown }) => { if (e.code === 1) return ''; throw e; },
  );
  assert.equal(pid, '', 'the sample app is still running after reset');
  const top = (await run('adb', ['-s', serial!, 'shell', 'dumpsys', 'activity', 'activities'])).stdout;
  const resumed = /(?:mResumedActivity|topResumedActivity)[^\n]*/.exec(top)?.[0] ?? '';
  assert.doesNotMatch(resumed, new RegExp(SAMPLE.replace(/\./g, '\\.')), 'the sample app is still in front');
});

test('Android: a swipe right after Home is not refused', { skip }, async () => {
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  try {
    const screen = (await driver.observe()).screen ?? { width: 1080, height: 2400 };
    const x = Math.round(screen.width / 2);
    // Android can drop a touch that lands 500 ms after the Home key, so the swipe must not be going on then.
    for (let i = 0; i < 15; i++) {
      await driver.perform({ type: 'home' });
      await driver.perform({ type: 'swipe', from: { x, y: Math.round(screen.height * 0.75) }, to: { x, y: Math.round(screen.height * 0.3) }, durationMs: 600 });
    }
    await driver.perform({ type: 'home' });
  } finally {
    await driver.dispose();
  }
});

// The screen is busy by itself: Home pressed while a finger dragged another app left the launcher not
// responding, and its dialog over everything that ran next.
appTest('sample app on Android: Home on a screen that is never idle does not wait 10 s for it', async (t) => {
  const driver = await sampleDriver();
  try {
    await startSampleWith('ticking');
    await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'email'));
    const started = Date.now();
    await driver.perform({ type: 'home' });
    const ms = Date.now() - started;
    t.diagnostic(`home ${ms} ms`);
    // It waits 5 s for a quiet screen before the key: a faster one means the screen was idle.
    assert.ok(ms >= 4_000, `the screen was idle: Home took ${ms} ms`);
    assert.ok(ms <= 9_000, `Home took ${ms} ms`);
  } finally {
    await driver.dispose();
  }
});

appTest('sample app on Android: a screenshot taken right after a screen opens or closes shows the screen its elements are from', async (t) => {
  await run('adb', ['-s', serial!, 'install', '-r', sampleApk!], { timeout: 120_000 });
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  const inTree = (o: Observation) => o.hierarchy.some((n) => n.id === 'details_title');
  const onMain = (o: Observation) => o.hierarchy.some((n) => n.id === 'details');
  try {
    await driver.perform({ type: 'launch_app', appId: SAMPLE, clearState: true });
    let obs = await observeUntil(driver, onMain);
    const details = centre(byId(obs, 'details'));
    await driver.perform({ type: 'hide_keyboard' }).catch(() => undefined);

    // The details screen is noise, so its screenshot is much larger: the size tells which screen it shows.
    await new Promise((r) => setTimeout(r, 1_000));
    const mainSize = (await driver.observe()).screenshot.length;
    await driver.perform({ type: 'tap', target: details });
    await observeUntil(driver, inTree);
    await new Promise((r) => setTimeout(r, 1_000));
    const detailsSize = (await driver.observe()).screenshot.length;
    assert.ok(detailsSize > mainSize * 2, `sizes tell the screens apart: main ${mainSize}, details ${detailsSize}`);
    const inPicture = (o: Observation) => o.screenshot.length > (mainSize + detailsSize) / 2;

    const mixed: string[] = [];
    const times: number[] = [];
    for (let i = 0; i < 15; i++) {
      for (const action of ['back', 'tap'] as const) {
        await driver.perform(action === 'back' ? { type: 'back' } : { type: 'tap', target: details });
        const settled = await driver.waitForStable();
        times.push(settled.totalMs ?? 0);
        if (inPicture(settled) !== inTree(settled)) {
          mixed.push(`${action} ${i}: picture ${inPicture(settled) ? 'details' : 'main'}, elements ${inTree(settled) ? 'details' : 'main'}`);
        }
        obs = await observeUntil(driver, action === 'back' ? onMain : inTree);
        await new Promise((r) => setTimeout(r, 500));
      }
    }
    times.sort((a, b) => a - b);
    t.diagnostic(`${mixed.length} of ${times.length} mixed; settle and read: median ${times[times.length >> 1]} ms, longest ${times[times.length - 1]} ms`);
    assert.deepEqual(mixed, []);
  } finally {
    // Back to the home screen: the smoke test starts there.
    await driver.dispose({ reset: true });
  }
});

test('sample app on Android: launch_app args arrive as intent extras', { skip }, async () => {
  await run('adb', ['-s', serial!, 'install', '-r', sampleApk!], { timeout: 120_000 });
  const driver = await new AndroidDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  }).start();
  try {
    // Text that would not survive a shell command line: nothing on the way may split or retype it.
    const args = { a_user: 'qa+1@example.com', b_words: "two words, a 'quote' and ünïcode", c_number: '42', d_flag: 'true', e_dash: '-x' };
    await driver.perform({ type: 'launch_app', appId: SAMPLE, args });
    const obs = await observeUntil(driver, (o) => o.hierarchy.some((n) => n.id === 'launched'));
    assert.equal(byId(obs, 'launched').text, Object.entries(args).map(([k, v]) => `${k}:String=${v}`).join('\n'));
  } finally {
    await driver.dispose();
  }
});

/** Sends an argument type no `launch_app` action can express, which only the raw request can. */
class OddArgumentDriver extends AndroidDriver {
  async launchWithType(type: string): Promise<void> {
    await this.write('launchApp', {
      appUpload: { packageName: SAMPLE }, allowAllPermissions: false,
      arguments: { user: { type, value: 's3cret' } }, permissions: {}, shouldUninstallBeforeLaunch: false,
    });
  }
}

test('sample app on Android: a launch argument of an unknown type fails the launch', { skip }, async () => {
  const driver = new OddArgumentDriver({
    device: { id: serial!, platform: 'android', kind: 'emulator', name: serial!, osVersion: '' },
    helperInstall: {},
  });
  await driver.start();
  try {
    await assert.rejects(driver.launchWithType('Float'), (e: Error) =>
      /launch argument "user" has the unsupported type "Float"/.test(e.message) && !e.message.includes('s3cret'));
  } finally {
    await driver.dispose();
  }
});
