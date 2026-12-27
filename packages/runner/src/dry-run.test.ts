// `apollo-run run --dry-run` (openspec/specs/cli-setup, "Dry run"): the plan of a run, made by the
// run's own code up to its first device request. It leases no device, calls no model and writes
// nothing; its exit code is 0 when a run could start, else what that run would end with before
// its first test. That it reports a run's problems for every broken input is in
// run-from-options.test.ts ("a configuration error writes nothing").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync } from 'node:fs';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { DeviceInfo } from '@apollo-run/devices';
import { emptyRunPlan } from './dry-run.js';
import { ERROR_CODES } from './error-codes.js';
import type { LastFailed } from './last-failed.js';
import { EMU, OPTIONS, SIM, TEST_YAML, failed, runWorld, snapshot } from './testing/run-world.js';

const FAKE_MITMDUMP = path.join(path.dirname(fileURLToPath(import.meta.resolve('@apollo-run/network'))), 'test-support', 'fake-mitmdump.js');

const TWO = {
  '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\n',
  '.apollo/tests/smoke/login.yaml': TEST_YAML('Login', 'tags: [smoke]\nretries: 2\ntimeout_s: 120\n'),
  '.apollo/tests/smoke/cart.yaml': TEST_YAML('Cart', 'tags: [smoke]\n'),
  '.apollo/tests/slow.yaml': TEST_YAML('Slow', 'tags: [slow]\n'),
};

test('a valid selection: the plan lists the tests, the env, the models, the limits and a usable device for each; exit 0', async (t) => {
  const w = await runWorld(t, TWO);
  await writeFile(w.userConfigPath, 'models:\n  default: anthropic/claude-sonnet-5-5\n');
  const { plan, exitCode } = await w.dryRun({ tags: ['smoke'], maxCostUsd: 0.5, maxRunCostUsd: 3, shards: 2 });
  assert.equal(exitCode, 0, w.stderr.text);
  assert.deepEqual([plan.schemaVersion, plan.dryRun, plan.ready, plan.exitCode], [1, true, true, 0]);
  assert.equal(plan.message, '2 tests would run');
  assert.deepEqual(plan.problems, []);
  assert.deepEqual(plan.workspace, { root: w.root, testsDir: '.apollo/tests', config: null });
  assert.deepEqual(plan.env, { name: 'dev', file: path.join('.apollo', 'env', 'dev.yaml'), app: { android: 'com.example.shop', ios: null }, appFile: { android: null, ios: null } });
  assert.equal(plan.platform, null);
  assert.deepEqual(plan.tests.map((x) => [x.id, x.file, x.tags, x.retries, x.platforms]), [
    ['smoke/cart', '.apollo/tests/smoke/cart.yaml', ['smoke'], 0, null],
    ['smoke/login', '.apollo/tests/smoke/login.yaml', ['smoke'], 2, null],
  ]);
  // Each test's limits as a run resolves them: its own or the defaults, lowered to the caps.
  assert.deepEqual(plan.tests.map((x) => x.limits), [
    { timeoutS: 600, maxCostUsd: 0.5, maxActions: 200 },
    { timeoutS: 120, maxCostUsd: 0.5, maxActions: 200 },
  ]);
  for (const x of plan.tests) {
    assert.deepEqual(x.needs, [{ role: null, platform: null }]);
    assert.deepEqual(x.device, { usable: true, ids: ['emu-1'], reason: null });
  }
  assert.equal(plan.excludedByTags, 1);
  assert.deepEqual(plan.skipped, []);
  assert.deepEqual(plan.models.source, { kind: 'user', file: w.userConfigPath, trusted: true });
  assert.deepEqual(plan.models.roles.planner, { model: 'anthropic/claude-sonnet-5-5', provider: 'anthropic' });
  assert.deepEqual(Object.keys(plan.models.roles), ['planner', 'grounder', 'verifier', 'summarizer']);
  assert.deepEqual(plan.limits, { maxRunCostUsd: 3, maxCostUsd: 0.5, timeoutS: null, maxActions: null });
  assert.deepEqual(plan.options, { profile: 'flash', strict: false, shards: 2, cache: 'off', install: true, captureNetwork: false, recordVideo: false, allow: [], lastFailed: false });
  assert.equal(plan.artifactsDir, 'artifacts');
  assert.deepEqual(plan.devices, [{ id: 'emu-1', platform: 'android', kind: 'emulator', name: 'Pixel', state: 'ready', usable: true }]);
});

test('a dry run leases no device, calls no model and writes nothing: not the artifacts dir, not the replay cache, not a line on stdout', async (t) => {
  for (const opts of [{}, { paths: ['nope.yaml'] }, { cache: 'update' as const, recordVideo: true }]) {
    const w = await runWorld(t, TWO);
    const before = await snapshot(w.dir);
    const { exitCode } = await w.dryRun(opts);
    assert.equal(exitCode, 'paths' in opts ? 2 : 0);
    assert.deepEqual(await snapshot(w.dir), before, 'no file or directory was created, changed or removed');
    assert.deepEqual(w.poolCalls.filter((call) => call !== 'list'), [], 'the pool is only listed');
    assert.equal(w.llmCalls(), 0, 'no model client is made');
    assert.equal(w.stdout.text, '', 'the plan is the output: no informational line');
  }
});

test('no device connected: every test says so, and the dry run exits 3 with no_usable_device, as a run would end', async (t) => {
  const w = await runWorld(t, TWO, []);
  const { plan, exitCode } = await w.dryRun();
  assert.equal(exitCode, 3);
  assert.deepEqual([plan.ready, plan.exitCode], [false, 3]);
  assert.deepEqual(plan.problems.map((p) => [p.code, p.retryable, p.hint]), [['no_usable_device', false, ERROR_CODES.no_usable_device.hint]]);
  assert.equal(plan.problems[0]!.message, 'no test can run: no usable device is connected for any of the 3 selected tests (no device connected; connect or boot one)');
  assert.equal(plan.tests.length, 3, 'the tests are still listed');
  for (const x of plan.tests) assert.deepEqual(x.device, { usable: false, ids: [], reason: 'no device connected; connect or boot one' });
  assert.deepEqual(plan.devices, []);
  assert.equal(plan.message, 'a run could not start: 1 problem to fix');
  // The run of the same command also ends 3: each test is "not run: no device".
  const run = await runWorld(t, TWO, []);
  const pool = run.deps.pool();
  pool.acquire = async () => { throw new Error('no device: none connected'); };
  assert.equal((await run.run()).exitCode, 3);
});

test('a device that cannot be used is no device: the reason names it and what to do', async (t) => {
  const down: DeviceInfo = { ...SIM, state: 'shutdown' };
  const w = await runWorld(t, { '.apollo/tests/a.yaml': TEST_YAML('a') }, [down]);
  const { plan, exitCode } = await w.dryRun({ platform: 'ios' });
  assert.equal(exitCode, 3);
  assert.deepEqual(plan.tests[0]!.device, { usable: false, ids: [], reason: 'no usable ios device (sim-1 is shut down: boot it first); connect or boot one' });
  assert.deepEqual(plan.devices, [{ id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone', state: 'shutdown', usable: false }]);
  // A device that is booting is waited for by a lease: usable.
  const booting = await runWorld(t, { '.apollo/tests/a.yaml': TEST_YAML('a') }, [{ ...EMU, state: 'booting' }]);
  assert.equal((await booting.dryRun()).exitCode, 0);
});

test('some tests have a device: a test for a platform with none is skipped with the reason, as a run skips it; exit 0', async (t) => {
  const files = { '.apollo/tests/a.yaml': TEST_YAML('a'), '.apollo/tests/ios-only.yaml': TEST_YAML('ios only', 'platforms: [ios]\n') };
  const w = await runWorld(t, files);
  const { plan, exitCode } = await w.dryRun();
  assert.equal(exitCode, 0);
  assert.deepEqual(plan.tests.map((x) => [x.id, x.device.usable]), [['a', true]]);
  assert.deepEqual(plan.skipped, [{
    id: 'ios-only',
    file: '.apollo/tests/ios-only.yaml',
    reason: 'test runs on ios only; no ios device connected; connect or boot one, or pass --platform android to run only the android tests',
  }]);
  assert.equal(plan.message, '1 test would run, 1 skipped');
  // The run skips the same test for the same reason.
  const run = await runWorld(t, files);
  const result = await run.run();
  assert.deepEqual(result.plan!.skipped.map((s) => [s.test.id, s.reason]), plan.skipped.map((s) => [s.id, s.reason]));

  // Every selected test is for a platform with no device: the run's own problem, exit 3.
  const none = await runWorld(t, files);
  const only = await none.dryRun({ paths: ['ios-only.yaml'] });
  assert.equal(only.exitCode, 3);
  assert.deepEqual(only.plan.problems.map((p) => p.code), ['no_usable_device']);
  assert.match(only.plan.problems[0]!.message, /^no test ran: every selected test is for a platform with no usable device connected \(ios\)/);
  const same = await runWorld(t, files);
  assert.deepEqual((await same.run({ paths: ['ios-only.yaml'] })).problems.map((p) => [p.code, p.message]), only.plan.problems.map((p) => [p.code, p.message]));
});

test('some tests have no device now and others do: the run can start, exit 0, and each test says which it is', async (t) => {
  const files = {
    '.apollo/tests/one.yaml': TEST_YAML('one'),
    '.apollo/tests/pair.yaml': 'name: P\ndevices:\n  alice: { platform: android }\n  bob: { platform: android }\nsteps:\n  - Tap Next\n',
  };
  const w = await runWorld(t, files);
  const { plan, exitCode } = await w.dryRun();
  assert.equal(exitCode, 0);
  assert.deepEqual(plan.tests.map((x) => [x.id, x.device.usable, x.device.reason]), [
    ['one', true, null],
    ['pair', false, 'the test leases 2 devices at once and only 1 usable one fits; connect or boot more'],
  ]);
  assert.deepEqual(plan.tests[1]!.needs, [{ role: 'alice', platform: 'android' }, { role: 'bob', platform: 'android' }]);
  assert.equal(plan.message, '2 tests would run; 1 of them has no usable device now');
  // With a second device both roles get their own.
  const two = await runWorld(t, files, [EMU, { ...EMU, id: 'emu-2' }]);
  assert.deepEqual((await two.dryRun()).plan.tests[1]!.device, { usable: true, ids: ['emu-1', 'emu-2'], reason: null });
});

test('--device: only the named devices count; one that is not connected is the reason', async (t) => {
  const files = { '.apollo/tests/a.yaml': TEST_YAML('a') };
  const named = await runWorld(t, files, [EMU, { ...EMU, id: 'emu-2' }]);
  const ok = await named.dryRun({ devices: ['emu-2'] });
  assert.equal(ok.exitCode, 0);
  assert.equal(ok.plan.platform, 'android', 'the run is planned for the device\'s platform');
  assert.deepEqual(ok.plan.tests[0]!.device, { usable: true, ids: ['emu-2'], reason: null });

  const gone = await runWorld(t, files);
  const missing = await gone.dryRun({ devices: ['pixel-9'] });
  assert.equal(missing.exitCode, 3);
  assert.equal(missing.plan.tests[0]!.device.reason, 'device pixel-9 is not connected; "apollo-run devices" lists the ids');
});

test('the devices cannot be listed: device_listing_failed, exit 3', async (t) => {
  const w = await runWorld(t, { '.apollo/tests/a.yaml': TEST_YAML('a') }, async () => { throw new Error('adb: command not found'); });
  const { plan, exitCode } = await w.dryRun();
  assert.equal(exitCode, 3);
  assert.deepEqual(plan.problems.map((p) => [p.code, p.message]), [['device_listing_failed', 'the devices could not be listed: adb: command not found']]);
  assert.equal(plan.devices, null);
  assert.deepEqual(plan.tests.map((x) => x.device.usable), [false]);
});

test('--last-failed: the plan lists only the tests that did not pass, and the previous summary is not changed', async (t) => {
  const w = await runWorld(t, TWO);
  w.scripts['smoke/cart'] = [[failed()]];
  w.scripts.slow = [[failed()]];
  assert.equal((await w.run()).exitCode, 1);
  const { readLastFailed } = await import('./last-failed.js');
  const last: LastFailed = await readLastFailed(path.join(w.root, 'artifacts'));
  const before = await snapshot(w.dir);
  const { plan, exitCode } = await w.dryRun({ lastFailed: last });
  assert.equal(exitCode, 0);
  assert.deepEqual(plan.tests.map((x) => x.id), ['slow', 'smoke/cart']);
  assert.equal(plan.options.lastFailed, true);
  assert.deepEqual(await snapshot(w.dir), before);
});

test('nothing to rerun: the plan of a run that ends before it resolves anything', () => {
  const { plan, exitCode } = emptyRunPlan({ ...OPTIONS, platform: 'android', maxRunCostUsd: 5, lastFailed: { from: 'artifacts/summary.json', total: 3, unfinished: false, tests: [] } }, {
    message: 'nothing to run: no test of the previous run failed (artifacts/summary.json)',
    cwd: '/work/app',
  });
  assert.equal(exitCode, 0);
  assert.deepEqual([plan.ready, plan.exitCode, plan.tests, plan.problems], [true, 0, [], []]);
  assert.deepEqual([plan.workspace, plan.env, plan.devices, plan.models.source], [null, null, null, null]);
  assert.deepEqual(plan.limits, { maxRunCostUsd: 5, maxCostUsd: null, timeoutS: null, maxActions: null });
  assert.equal(plan.options.lastFailed, true);
  assert.equal(plan.artifactsDir, 'artifacts');
  assert.match(plan.message, /^nothing to run: /);
});

test('--capture-network: mitmdump is checked without being started; without it the dry run is the run\'s configuration error', async (t) => {
  const w = await runWorld(t, { '.apollo/tests/a.yaml': TEST_YAML('a') });
  const tmpRoot = path.join(w.dir, 'tmp');
  const capture = { ...w.deps.networkCapture, command: process.execPath, commandArgs: [FAKE_MITMDUMP] };
  const before = await snapshot(w.dir);
  const ready = await w.dryRun({ captureNetwork: true }, { networkCapture: capture });
  assert.equal(ready.exitCode, 0, JSON.stringify(ready.plan.problems));
  assert.equal(ready.plan.options.captureNetwork, true);
  assert.deepEqual(readdirSync(tmpRoot), [], 'no CA directory: mitmdump was asked for its version only');
  assert.deepEqual(await snapshot(w.dir), before);

  const missing = await w.dryRun({ captureNetwork: true });
  assert.equal(missing.exitCode, 2);
  assert.deepEqual(missing.plan.problems.map((p) => p.code), ['network_capture_unavailable']);
  assert.match(missing.plan.problems[0]!.message, /^network capture needs mitmdump: /);
});

test('a test whose own limits are invalid is still planned: its limits are null, as the run reports it as an error', async (t) => {
  const w = await runWorld(t, { '.apollo/tests/a.yaml': TEST_YAML('a'), '.apollo/tests/b.yaml': TEST_YAML('b') });
  const { plan } = await w.dryRun({ timeoutS: 30, maxActions: 5 });
  assert.deepEqual(plan.tests.map((x) => x.limits), [{ timeoutS: 30, maxCostUsd: 1, maxActions: 5 }, { timeoutS: 30, maxCostUsd: 1, maxActions: 5 }]);
  assert.deepEqual(plan.limits, { maxRunCostUsd: 20, maxCostUsd: null, timeoutS: 30, maxActions: 5 });
});

test('the user config\'s limits lower the flags\', and its allow: is merged with --allow: the plan shows what is in effect', async (t) => {
  const w = await runWorld(t, { '.apollo/tests/a.yaml': TEST_YAML('a') });
  await writeFile(w.userConfigPath, 'limits:\n  max_run_cost_usd: 2\n  timeout_s: 60\nallow: [deep-links]\n');
  const { plan } = await w.dryRun({ maxRunCostUsd: 50, timeoutS: 300, allow: ['clear-state'] });
  assert.deepEqual(plan.limits, { maxRunCostUsd: 2, maxCostUsd: null, timeoutS: 60, maxActions: null });
  assert.equal(plan.tests[0]!.limits!.timeoutS, 60);
  assert.deepEqual([...plan.options.allow].sort(), ['clear-state', 'deep-links']);
});

test('a dry run that is cancelled exits 4 with cancelled_by_signal', async (t) => {
  const w = await runWorld(t, { '.apollo/tests/a.yaml': TEST_YAML('a') });
  const controller = new AbortController();
  controller.abort(new Error('cancelled by signal'));
  const { plan, exitCode } = await w.dryRun({}, { signal: controller.signal });
  assert.equal(exitCode, 4);
  assert.deepEqual(plan.problems.map((p) => [p.code, p.retryable]), [['cancelled_by_signal', true]]);
  assert.equal(plan.ready, false);
});

test('the texts of a plan are scrubbed with the env\'s secrets', async (t) => {
  const w = await runWorld(t, {
    '.apollo/env/dev.yaml': 'secrets:\n  password: ${APP_PASSWORD}\n',
    '.apollo/tests/hunter2-secret.yaml': 'name: Login with hunter2-secret\nsteps:\n  - Type ${secrets.password} into the field\n',
  });
  await mkdir(path.join(w.root, 'artifacts'), { recursive: true });
  const { plan } = await w.dryRun({}, { env: { APP_PASSWORD: 'hunter2-secret' } });
  assert.doesNotMatch(JSON.stringify(plan), /hunter2-secret/);
  assert.equal(plan.tests[0]!.id, '${secrets.password}');
  assert.equal(plan.tests[0]!.file, '.apollo/tests/${secrets.password}.yaml');
});

// ---- What a dry run checks of the app build and the artifacts dir ----

const withBuild = (platform: 'android' | 'ios', file: string, appId = 'com.example.shop'): Record<string, string> => ({
  '.apollo/env/dev.yaml': `app:\n  ${platform}: ${appId}\napp_file:\n  ${platform}: ${file}\n`,
  '.apollo/tests/a.yaml': TEST_YAML('A'),
});
const PLIST = (bundleId: string): string => `<?xml version="1.0" encoding="UTF-8"?>\n<plist version="1.0"><dict><key>CFBundleIdentifier</key><string>${bundleId}</string></dict></plist>\n`;

test('a dry run is not ready when the app build a run would install is missing, broken or another app', async (t) => {
  const cases: { name: string; files: Record<string, string>; devices: DeviceInfo[]; problem: RegExp }[] = [
    { name: 'no such file', files: withBuild('android', 'builds/missing.apk'), devices: [EMU], problem: /app_file\.android cannot be installed: .*missing\.apk: file not found/ },
    { name: 'not an APK', files: { ...withBuild('android', 'junk.apk'), '.apollo/env/junk.apk': 'junk' }, devices: [EMU], problem: /app_file\.android cannot be installed: .*not a valid APK/ },
    { name: 'another app', files: { ...withBuild('ios', 'Other.app'), '.apollo/env/Other.app/Info.plist': PLIST('com.example.other') }, devices: [SIM], problem: /app_file\.ios cannot be installed: .*com\.example\.other.*app\.ios is com\.example\.shop/ },
  ];
  for (const c of cases) {
    const w = await runWorld(t, c.files, c.devices);
    const before = await snapshot(w.dir);
    const { plan, exitCode } = await w.dryRun();
    assert.equal(exitCode, 3, `${c.name}: ${JSON.stringify(plan.problems)}`);
    assert.equal(plan.ready, false, c.name);
    assert.deepEqual(plan.problems.map((p) => p.code), ['app_file_invalid'], c.name);
    assert.match(plan.problems[0]!.message, c.problem, c.name);
    assert.deepEqual(await snapshot(w.dir), before, c.name);
    // --no-install does not read the build.
    assert.equal((await w.dryRun({ install: false })).exitCode, 0, c.name);
  }
});

test('a dry run is ready with a readable build, and does not read one no selected test would install', async (t) => {
  const good = await runWorld(t, { ...withBuild('ios', 'Shop.app'), '.apollo/env/Shop.app/Info.plist': PLIST('com.example.shop') }, [SIM]);
  assert.deepEqual((await good.dryRun()).plan.problems, []);
  // The iOS build is missing, but only an Android device would be used.
  const other = await runWorld(t, {
    '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\napp_file:\n  ios: builds/Missing.app\n',
    '.apollo/tests/a.yaml': TEST_YAML('A'),
  }, [EMU]);
  assert.equal((await other.dryRun()).exitCode, 0);
});

test('a dry run is not ready when the artifacts dir cannot be made', async (t) => {
  const w = await runWorld(t, { '.apollo/tests/a.yaml': TEST_YAML('A'), artifacts: 'a file, not a directory' });
  for (const artifacts of ['artifacts', 'artifacts/nested']) {
    const { plan, exitCode } = await w.dryRun({ artifacts });
    assert.equal(exitCode, 3, `${artifacts}: ${JSON.stringify(plan.problems)}`);
    assert.deepEqual(plan.problems.map((p) => p.code), ['reports_write_failed']);
    assert.match(plan.problems[0]!.message, /is not a directory/);
  }
  assert.equal((await w.dryRun({ artifacts: 'not/there/yet' })).exitCode, 0);
});
