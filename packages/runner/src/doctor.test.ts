// runDoctor with a fake Runner: every host command is answered from a table, so each check's
// status, summary and fix can be pinned on any host (linux or darwin), with no tool installed.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { createServer, type AddressInfo } from 'node:net';
import path from 'node:path';
import type { Runner } from '@apollo-run/devices';
import { MITMDUMP_INSTALL_HINT } from '@apollo-run/network';
import type { RunOptions, RunResult } from '@apollo-run/security';
import { DOCTOR_SCHEMA_VERSION, runDoctor, type DoctorCheck, type DoctorOptions, type DoctorReport } from './doctor.js';

type Answer = Partial<RunResult> | 'missing' | 'timeout' | ((args: readonly string[]) => Partial<RunResult>);

interface Host {
  run: Runner;
  calls: { file: string; args: readonly string[]; opts: RunOptions | undefined }[];
}

/** A Runner answering `<basename> <args...>` by the first key that prefixes it; unknown commands are missing. */
function host(table: Record<string, Answer>): Host {
  const calls: Host['calls'] = [];
  const run: Runner = async (file, args, opts) => {
    assert.ok(Array.isArray(args) && args.every((a) => typeof a === 'string'), 'argument arrays only');
    calls.push({ file, args, opts });
    const line = [path.basename(file), ...args].join(' ');
    const key = Object.keys(table).find((k) => line.startsWith(k));
    const answer = key === undefined ? 'missing' : table[key]!;
    if (answer === 'missing') throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
    if (answer === 'timeout') return { code: -1, stdout: '', stderr: '', timedOut: true };
    const r = typeof answer === 'function' ? answer(args) : answer;
    return { code: 0, stdout: '', stderr: '', ...r };
  };
  return { run, calls };
}

const ADB_VERSION = 'Android Debug Bridge version 1.0.41\nVersion 35.0.2-12147458\nInstalled as /opt/sdk/platform-tools/adb\n';
const MITM = 'Mitmproxy: 11.0.2\nPython: 3.12.1\n';
/** adb answers for one emulator per serial and state. */
const adb = (devices: Record<string, string>): Record<string, Answer> => ({
  'adb version': { stdout: ADB_VERSION },
  'adb devices -l': { stdout: `List of devices attached\n${Object.entries(devices).map(([s, st]) => `${s}\t${st} model:Pixel_8`).join('\n')}\n\n` },
  'adb -s': (args) => {
    const prop = args.at(-1);
    return { stdout: prop === 'sys.boot_completed' ? '1\n' : prop === 'ro.build.version.release' ? '14\n' : prop === 'ro.boot.qemu.avd_name' ? 'Pixel_8_API_34\n' : '\n' };
  },
});

function tempDir(t: { after(fn: () => void): void }): string {
  const dir = realpathSync(mkdtempSync(path.join(tmpdir(), 'apollo-doctor-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

/** Built driver APKs with pinned checksums, so the android-driver check passes. */
function builtDriver(dir: string): Record<string, string> {
  const apk = path.join(dir, 'driver.apk');
  const test = path.join(dir, 'test.apk');
  writeFileSync(apk, 'apk');
  writeFileSync(test, 'apk');
  return { APOLLO_ANDROID_DRIVER_APK: apk, APOLLO_ANDROID_TEST_APK: test, APOLLO_ANDROID_DRIVER_SHA256: 'a'.repeat(64), APOLLO_ANDROID_TEST_SHA256: 'b'.repeat(64) };
}

async function doctor(t: { after(fn: () => void): void }, table: Record<string, Answer>, opts: Partial<DoctorOptions> = {}): Promise<{ report: DoctorReport; byId: Record<string, DoctorCheck>; h: Host; dir: string }> {
  const dir = tempDir(t);
  const h = host(table);
  const report = await runDoctor({
    cwd: dir,
    home: path.join(dir, 'home'),
    hostPlatform: 'linux',
    nodeVersion: '22.14.0',
    userConfigPath: path.join(dir, 'no-config.yaml'),
    ...opts,
    env: { ...builtDriver(dir), ...opts.env },
    run: h.run,
  });
  return { report, byId: Object.fromEntries(report.checks.map((c) => [c.id, c])), h, dir };
}

test('doctor: adb missing fails and says how to install it; the device check is not run', async (t) => {
  const { report, byId } = await doctor(t, { 'mitmdump --version': { stdout: MITM }, 'scrcpy --version': { stdout: 'scrcpy 2.4' } });
  assert.equal(byId.adb!.status, 'fail');
  assert.match(byId.adb!.summary, /adb was not found/);
  assert.match(byId.adb!.fix ?? '', /platform-tools/);
  assert.match(byId.adb!.fix ?? '', /apt install adb/);
  assert.equal(byId['android-devices']!.status, 'fail');
  assert.match(byId['android-devices']!.summary, /not checked: adb is not usable/);
  assert.equal(report.ok, false);
  assert.ok(report.counts.fail >= 2);
});

test('doctor: the report carries schemaVersion 1 as its first key, as `doctor --json` prints it', async (t) => {
  const { report } = await doctor(t, adb({ 'emulator-5554': 'device' }));
  assert.equal(report.schemaVersion, 1);
  assert.equal(DOCTOR_SCHEMA_VERSION, 1);
  assert.deepEqual(Object.keys(report), ['schemaVersion', 'checks', 'ok', 'counts']);
  assert.match(JSON.stringify(report, null, 2), /^\{\n {2}"schemaVersion": 1,\n {2}"checks": \[/);
});

test('doctor: an unauthorized device fails with the prompt to accept; no device says how to start one', async (t) => {
  const unauthorized = await doctor(t, adb({ 'emulator-5554': 'unauthorized' }));
  const c = unauthorized.byId['android-devices']!;
  assert.equal(c.status, 'fail');
  assert.match(c.summary, /no device is ready: emulator-5554 is unauthorized/);
  assert.match(c.fix ?? '', /Allow USB debugging/);

  const none = await doctor(t, adb({}));
  assert.equal(none.byId['android-devices']!.status, 'fail');
  assert.equal(none.byId['android-devices']!.summary, 'no device or emulator is connected');
  assert.match(none.byId['android-devices']!.fix ?? '', /emulator -avd/);

  const mixed = await doctor(t, adb({ 'emulator-5554': 'device', 'R58M123': 'unauthorized' }));
  const m = mixed.byId['android-devices']!;
  assert.equal(m.status, 'warn', 'one ready device is enough; the other is a warning');
  assert.match(m.summary, /1 device ready: emulator-5554 \(Pixel_8_API_34, Android 14\); R58M123 is unauthorized/);
  assert.equal(mixed.byId.adb!.status, 'ok');
  assert.match(mixed.byId.adb!.summary, /adb 1\.0\.41 \(platform-tools 35\.0\.2-12147458\)/);
});

test('doctor: an installed mitmdump that does not start is a warning, not ok', async (t) => {
  let starts = 0;
  const table = { ...adb({ 'emulator-5554': 'device' }), 'mitmdump --version': { stdout: MITM } };
  const broken = await doctor(t, table, { mitmdumpStart: async () => { throw new Error('mitmdump did not report that it listens on 127.0.0.1:50123 within 15000 ms\nTraceback'); } });
  assert.equal(broken.byId.mitmdump!.status, 'warn');
  assert.equal(broken.byId.mitmdump!.summary, 'mitmdump 11.0.2 is installed but does not start: mitmdump did not report that it listens on 127.0.0.1:50123 within 15000 ms (optional: only tests that capture network traffic need it)');
  assert.match(broken.byId.mitmdump!.fix!, /^Run `mitmdump` in a terminal/);
  const works = await doctor(t, table, { mitmdumpStart: async () => { starts++; } });
  assert.equal(works.byId.mitmdump!.status, 'ok');
  assert.equal(starts, 1);
});

test('doctor: mitmdump and scrcpy missing are warnings with install hints', async (t) => {
  const { byId, report } = await doctor(t, adb({ 'emulator-5554': 'device' }));
  assert.equal(byId.mitmdump!.status, 'warn');
  assert.match(byId.mitmdump!.summary, /mitmdump` was not found.*optional/);
  assert.equal(byId.mitmdump!.fix, MITMDUMP_INSTALL_HINT);
  assert.equal(byId.scrcpy!.status, 'warn');
  assert.match(byId.scrcpy!.fix ?? '', /brew install scrcpy/);
  assert.equal(byId['android-devices']!.status, 'ok');
  assert.equal(byId['android-driver']!.status, 'ok');
  assert.equal(report.ok, true, report.checks.filter((c) => c.status === 'fail').map((c) => c.summary).join('\n'));

  const old = await doctor(t, { ...adb({ 'emulator-5554': 'device' }), 'mitmdump --version': { stdout: 'Mitmproxy: 9.0.1\n' } });
  assert.equal(old.byId.mitmdump!.status, 'warn');
  assert.match(old.byId.mitmdump!.summary, /found 9\.0\.1, need 10\.1/);
});

test('doctor: macOS-only checks are skipped on linux, and run on darwin', async (t) => {
  const linux = await doctor(t, adb({ 'emulator-5554': 'device' }));
  const ios = linux.report.checks.filter((c) => c.platform === 'ios');
  assert.deepEqual(ios.map((c) => [c.id, c.status]), [['xcode', 'skip'], ['ios-simulators', 'skip'], ['ios-devices', 'skip'], ['ios-runner', 'skip'], ['ios-device-runner', 'skip']]);
  assert.ok(!linux.h.calls.some((c) => ['xcodebuild', 'xcrun'].includes(c.file)), 'no Xcode command runs on linux');

  const askedIos = await doctor(t, {}, { platform: 'ios' });
  assert.equal(askedIos.byId.xcode!.status, 'fail');
  assert.match(askedIos.byId.xcode!.summary, /needs macOS/);
  assert.equal(askedIos.byId.adb, undefined, 'only the platform asked for');

  const dir = tempDir(t);
  const runner = path.join(dir, 'Runner.app');
  mkdirSync(runner);
  const sims = JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [
    { udid: 'AAAA-1111', name: 'iPhone 16', state: 'Booted', isAvailable: true },
    { udid: 'BBBB-2222', name: 'iPad Air', state: 'Shutdown', isAvailable: true },
  ] } });
  const mac = await doctor(t, {
    ...adb({}),
    'xcodebuild -version': { stdout: 'Xcode 16.2\nBuild version 16C5032a\n' },
    'xcrun simctl list devices --json': { stdout: sims },
    'xcrun devicectl': 'missing',
  }, { hostPlatform: 'darwin', env: { APOLLO_IOS_RUNNER_APP: runner, APOLLO_IOS_RUNNER_SHA256: 'c'.repeat(64) } });
  assert.equal(mac.byId.xcode!.status, 'ok');
  assert.equal(mac.byId.xcode!.summary, 'Xcode 16.2');
  assert.equal(mac.byId['ios-simulators']!.status, 'ok');
  assert.match(mac.byId['ios-simulators']!.summary, /1 device ready: AAAA-1111 \(iPhone 16, iOS 18\.2\)/);
  assert.equal(mac.byId['ios-devices']!.status, 'warn');
  assert.match(mac.byId['ios-devices']!.summary, /devicectl was not found/);
  assert.equal(mac.byId['ios-runner']!.status, 'ok');
  assert.equal(mac.byId['ios-device-runner']!.status, 'warn');
  assert.match(mac.byId['ios-device-runner']!.summary, /APOLLO_IOS_TEAM_ID is not set/);
  // An iOS simulator is ready, so no Android device is only a warning on a Mac.
  assert.equal(mac.byId['android-devices']!.status, 'warn');

  const cltOnly = await doctor(t, { 'xcodebuild -version': { code: 1, stderr: 'xcode-select: error: tool \'xcodebuild\' requires Xcode, but active developer directory \'/Library/Developer/CommandLineTools\' is a command line tools instance' } }, { hostPlatform: 'darwin', platform: 'ios' });
  assert.equal(cltOnly.byId.xcode!.status, 'fail');
  assert.match(cltOnly.byId.xcode!.fix ?? '', /sudo xcode-select -s \/Applications\/Xcode\.app/);
  assert.equal(cltOnly.byId['ios-simulators']!.status, 'fail');
  assert.match(cltOnly.byId['ios-simulators']!.summary, /not checked: Xcode is not usable/);
});

test('doctor: every host command has a timeout; one that times out is reported, not waited for', async (t) => {
  const { byId, h } = await doctor(t, { 'adb version': 'timeout', 'scrcpy --version': 'timeout', 'mitmdump --version': 'timeout', 'xcodebuild -version': 'timeout' }, { timeoutMs: 2_000, hostPlatform: 'darwin' });
  assert.ok(h.calls.length > 0);
  for (const c of h.calls) assert.ok(c.opts?.timeoutMs !== undefined && c.opts.timeoutMs <= 2_000, `${c.file} ${c.args.join(' ')} has a timeout`);
  assert.equal(byId.adb!.status, 'fail');
  assert.match(byId.adb!.summary, /`adb version` timed out after 2 s/);
  assert.match(byId.adb!.fix ?? '', /adb kill-server/);
  assert.match(byId.scrcpy!.summary, /timed out/);
  assert.match(byId.mitmdump!.summary, /timed out/);
  assert.match(byId.xcode!.summary, /`xcodebuild -version` timed out after 2 s/);
  assert.equal(byId.xcode!.status, 'fail', 'no device is ready anywhere: what blocks a platform fails');
});

test('doctor: an aborted signal rejects instead of reporting', async (t) => {
  const controller = new AbortController();
  controller.abort(new Error('cancelled'));
  await assert.rejects(doctor(t, adb({}), { signal: controller.signal }));
});

test('doctor: provider keys are named, never shown; no model is a warning, a missing key a failure', async (t) => {
  const dir = tempDir(t);
  const config = path.join(dir, 'config.yaml');
  const none = await doctor(t, adb({ 'emulator-5554': 'device' }));
  assert.equal(none.byId.models!.status, 'warn');
  assert.match(none.byId.models!.summary, /no model is configured.*apollo-run run needs one; the MCP server does not/);

  writeFileSync(config, 'models:\n  default: anthropic/claude-test\n');
  const missing = await doctor(t, adb({ 'emulator-5554': 'device' }), { userConfigPath: config });
  assert.equal(missing.byId.models!.status, 'fail');
  assert.match(missing.byId.models!.summary, /missing API key; set ANTHROPIC_API_KEY/);

  const key = 'sk-ant-test-0123456789abcdefghij';
  const present = await doctor(t, adb({ 'emulator-5554': 'device' }), { userConfigPath: config, env: { ANTHROPIC_API_KEY: key } });
  assert.equal(present.byId.models!.status, 'ok');
  assert.match(present.byId.models!.summary, /anthropic\/claude-test \(planner, grounder, verifier\); credentials found/);
  assert.ok(!JSON.stringify(present.report).includes(key), 'the key value never appears');

  writeFileSync(config, 'models:\n  default: [not, a, model]\n');
  const broken = await doctor(t, adb({ 'emulator-5554': 'device' }), { userConfigPath: config });
  assert.equal(broken.byId.models!.status, 'fail');
  assert.match(broken.byId.models!.summary, /the models config does not load/);
});

test('doctor: workspace config, env files with unset secrets, consent and driver builds', async (t) => {
  const dir = tempDir(t);
  const ws = path.join(dir, 'proj');
  mkdirSync(path.join(ws, '.apollo', 'env'), { recursive: true });
  writeFileSync(path.join(ws, '.apollo', 'env', 'dev.yaml'), 'secrets:\n  password: ${APP_PASSWORD}\n');
  const ok = await doctor(t, adb({ 'emulator-5554': 'device' }), { cwd: ws });
  assert.equal(ok.byId.workspace!.status, 'ok');
  assert.equal(ok.byId['env-files']!.status, 'warn');
  assert.match(ok.byId['env-files']!.summary, /dev: password \(APP_PASSWORD\)/);

  writeFileSync(path.join(ws, 'apollo.config.yaml'), 'paths: [1, 2]\n');
  const broken = await doctor(t, adb({ 'emulator-5554': 'device' }), { cwd: ws });
  assert.equal(broken.byId.workspace!.status, 'fail');
  assert.match(broken.byId.workspace!.summary, /does not parse/);

  const outside = await doctor(t, adb({ 'emulator-5554': 'device' }));
  assert.equal(outside.byId.workspace!.status, 'warn');
  assert.match(outside.byId.workspace!.summary, /No apollo workspace found/);

  // The driver installs with no opt-in: doctor has no consent check.
  assert.equal(outside.byId['helper-consent'], undefined);

  const notBuilt = await doctor(t, adb({ 'emulator-5554': 'device' }), { env: { APOLLO_ANDROID_DRIVER_APK: path.join(dir, 'nope.apk') } });
  assert.equal(notBuilt.byId['android-driver']!.status, 'fail');
  assert.match(notBuilt.byId['android-driver']!.fix ?? '', /scripts\/build-drivers-android\.sh/);

  const old = await doctor(t, adb({ 'emulator-5554': 'device' }), { nodeVersion: '20.11.1' });
  assert.equal(old.byId.node!.status, 'fail');
  assert.match(old.byId.node!.summary, /older than 22\.12/);
});

test('doctor: on a Mac, an Android device without driver APKs and no booted simulator is not ready (no platform can run)', async (t) => {
  const dir = tempDir(t);
  const runner = path.join(dir, 'Runner.app');
  mkdirSync(runner);
  const sims = JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [{ udid: 'AAAA-1111', name: 'iPhone 16', state: 'Shutdown', isAvailable: true }] } });
  const table = {
    ...adb({ 'emulator-5554': 'device' }),
    'xcodebuild -version': { stdout: 'Xcode 16.2\nBuild version 16C5032a\n' },
    'xcrun simctl list devices --json': { stdout: sims },
    'xcrun devicectl': 'missing' as const,
  };
  const ios = { APOLLO_IOS_RUNNER_APP: runner, APOLLO_IOS_RUNNER_SHA256: 'c'.repeat(64) };
  const mixed = await doctor(t, table, { hostPlatform: 'darwin', env: { ...ios, APOLLO_ANDROID_DRIVER_APK: path.join(dir, 'nope.apk') } });
  assert.equal(mixed.byId['android-devices']!.status, 'ok', 'the device itself is ready');
  assert.equal(mixed.byId['android-driver']!.status, 'fail', 'but nothing can drive it, and iOS has no booted simulator');
  assert.equal(mixed.byId['ios-simulators']!.status, 'fail');
  assert.equal(mixed.report.ok, false);

  // With the APKs built, Android can run: the simulator that is not booted is only a warning.
  const ready = await doctor(t, table, { hostPlatform: 'darwin', env: ios });
  assert.equal(ready.byId['android-driver']!.status, 'ok');
  assert.equal(ready.byId['ios-simulators']!.status, 'warn');
  assert.equal(ready.report.ok, true, ready.report.checks.filter((c) => c.status === 'fail').map((c) => c.summary).join('\n'));
});

test('doctor: a real iPhone with the signed runner built is enough for iOS: no booted simulator or simulator runner then only warns', async (t) => {
  const dir = tempDir(t);
  const xctestrun = path.join(dir, 'apollo-ios.xctestrun');
  writeFileSync(xctestrun, '<plist/>');
  const sims = JSON.stringify({ devices: { 'com.apple.CoreSimulator.SimRuntime.iOS-18-2': [{ udid: 'AAAA-1111', name: 'iPhone 16', state: 'Shutdown', isAvailable: true }] } });
  const iphone = {
    identifier: '5C3B0E2A-0000-4000-8000-000000000001',
    hardwareProperties: { udid: '00008110-001A2B3C4D5E801E', reality: 'physical', platform: 'iOS', marketingName: 'iPhone 15' },
    deviceProperties: { name: 'Ada\'s iPhone', osVersionNumber: '18.1', developerModeStatus: 'enabled' },
    connectionProperties: { pairingState: 'paired', transportType: 'wired', tunnelState: 'connected' },
  };
  const table: Record<string, Answer> = {
    'xcodebuild -version': { stdout: 'Xcode 16.2\nBuild version 16C5032a\n' },
    'xcrun simctl list devices --json': { stdout: sims },
    // devicectl writes its result to the --json-output file.
    'xcrun devicectl list devices': (args) => {
      writeFileSync(args[args.indexOf('--json-output') + 1]!, JSON.stringify({ result: { devices: [iphone] } }));
      return {};
    },
  };
  const env = { APOLLO_IOS_DEVICE_XCTESTRUN: xctestrun, APOLLO_IOS_RUNNER_APP: path.join(dir, 'no-Runner.app') };
  const asked = await doctor(t, table, { hostPlatform: 'darwin', platform: 'ios', env });
  assert.equal(asked.byId['ios-devices']!.status, 'ok');
  assert.match(asked.byId['ios-devices']!.summary, /1 device ready: 00008110-001A2B3C4D5E801E/);
  assert.equal(asked.byId['ios-device-runner']!.status, 'ok');
  assert.equal(asked.byId['ios-simulators']!.status, 'warn', 'no booted simulator does not block the real device');
  assert.equal(asked.byId['ios-runner']!.status, 'warn', 'nor does the simulator runner it does not use');
  assert.equal(asked.report.ok, true, asked.report.checks.filter((c) => c.status === 'fail').map((c) => c.summary).join('\n'));

  // Not asked for, with no Android device: iOS is usable, so nothing escalates.
  const any = await doctor(t, { ...table, ...adb({}) }, { hostPlatform: 'darwin', env });
  assert.equal(any.byId['ios-simulators']!.status, 'warn');
  assert.equal(any.byId['android-devices']!.status, 'warn');
  assert.equal(any.report.ok, true, any.report.checks.filter((c) => c.status === 'fail').map((c) => c.summary).join('\n'));

  // Without the signed runner the iPhone cannot run: the simulator blockers fail again.
  const unsigned = await doctor(t, table, { hostPlatform: 'darwin', platform: 'ios', env: { ...env, APOLLO_IOS_DEVICE_XCTESTRUN: path.join(dir, 'none.xctestrun') } });
  assert.equal(unsigned.byId['ios-device-runner']!.status, 'warn');
  assert.equal(unsigned.byId['ios-simulators']!.status, 'fail');
  assert.equal(unsigned.byId['ios-runner']!.status, 'fail');
  assert.equal(unsigned.report.ok, false);
});

test('doctor: a hung getprop gets the signal and a timeout, and the deadline returns what finished with a timed-out check', async (t) => {
  const props: { timeoutMs: number | undefined; signal: boolean }[] = [];
  const table = adb({ 'emulator-5554': 'device' });
  const base = host({ ...table, 'mitmdump --version': { stdout: MITM }, 'scrcpy --version': { stdout: 'scrcpy 2.4' } });
  // getprop never answers: only an abort of its signal ends it.
  const run: Runner = (file, args, opts) => {
    if (!args.includes('getprop')) return base.run(file, args, opts);
    props.push({ timeoutMs: opts?.timeoutMs, signal: opts?.signal !== undefined });
    return new Promise((_resolve, reject) => opts?.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true }));
  };
  const dir = tempDir(t);
  const started = Date.now();
  const report = await runDoctor({
    cwd: dir,
    home: path.join(dir, 'home'),
    hostPlatform: 'linux',
    nodeVersion: '22.14.0',
    userConfigPath: path.join(dir, 'no-config.yaml'),
    env: { ...builtDriver(dir) },
    run,
    timeoutMs: 3_000,
    deadlineMs: 200,
  });
  assert.ok(Date.now() - started < 2_000, 'the deadline, not the command timeout, ended it');
  assert.deepEqual(props, [{ timeoutMs: 3_000, signal: true }], 'getprop got the signal and the command timeout');
  const byId = Object.fromEntries(report.checks.map((c) => [c.id, c]));
  assert.equal(byId.adb!.status, 'ok', 'what finished is reported');
  assert.equal(byId['android-sdk']!.status, 'warn');
  assert.equal(byId['android-devices'], undefined, 'the device listing did not finish');
  const timedOut = byId['android-timed-out']!;
  assert.equal(timedOut.platform, 'android');
  assert.equal(timedOut.status, 'fail', 'Android is the only platform off macOS: nothing can run');
  assert.match(timedOut.summary, /timed out: the Android checks did not finish within 200 ms.*finished before: adb, android-sdk/);
  assert.match(timedOut.fix ?? '', /adb kill-server/);
  assert.equal(byId.mitmdump!.status, 'ok', 'other groups finished');
  assert.equal(report.ok, false);
});

test('doctor: the user config’s limits: and allow: are checked as a run reads them', async (t) => {
  const dir = tempDir(t);
  const config = path.join(dir, 'config.yaml');
  const check = async (text: string | undefined, opts: Partial<DoctorOptions> = {}): Promise<DoctorCheck> => {
    if (text !== undefined) writeFileSync(config, text);
    return (await doctor(t, adb({ 'emulator-5554': 'device' }), { userConfigPath: config, ...opts })).byId['user-config']!;
  };
  const none = await check(undefined);
  assert.equal(none.status, 'ok');
  assert.match(none.summary, /no limits: set.*no allow: grants/);

  const key = await check('limits:\n  max_run_cost: 5\n');
  assert.equal(key.status, 'fail');
  assert.match(key.summary, /invalid limits: section[\s\S]*max_run_cost/);
  assert.match(key.fix ?? '', /max_run_cost_usd/);

  const name = await check('allow: [clear-stat]\n');
  assert.equal(name.status, 'fail');
  assert.match(name.summary, /unknown name "clear-stat"/);
  assert.match(name.fix ?? '', /clear-state/);

  const both = await check('limits:\n  max_run_cost: 5\nallow: [clear-stat]\n');
  assert.match(both.summary, /max_run_cost[\s\S]*clear-stat/);

  const unreadable = await check('limits: [\n');
  assert.equal(unreadable.status, 'fail');
  assert.equal(unreadable.summary.match(/config\.yaml/g)?.length, 1, unreadable.summary);

  const good = await check('limits:\n  max_run_cost_usd: 5\nallow: [clear-state]\n');
  assert.equal(good.status, 'ok');
  assert.match(good.summary, /limits: from .*config\.yaml; allow: clear-state/);

  // The same file inside the checkout: a run does not honour it.
  mkdirSync(path.join(dir, '.git'));
  const ignored = await check(undefined, { cwd: dir });
  assert.equal(ignored.status, 'warn');
  assert.match(ignored.summary, /not trusted/);
  assert.match(ignored.summary, /allow: is ignored/);
});

test('doctor: a section of apollo.config.yaml that is not read is a warning', async (t) => {
  const dir = tempDir(t);
  writeFileSync(path.join(dir, 'apollo.config.yaml'), 'path:\n  tests: e2e\n');
  const { byId } = await doctor(t, adb({ 'emulator-5554': 'device' }), { cwd: dir });
  assert.equal(byId.workspace!.status, 'warn');
  assert.match(byId.workspace!.summary, /workspace at .*unknown section path: is ignored \(did you mean paths:\?\)/);
});

test('doctor: devices of an adb server on another computer are not called ready, and it says why', async (t) => {
  for (const devices of [{ 'emulator-5554': 'device' }, {}] as Record<string, string>[]) {
    const { report, byId } = await doctor(t, adb(devices), { env: { ANDROID_ADB_SERVER_ADDRESS: '192.0.2.2' } });
    const c = byId['android-devices']!;
    assert.equal(c.status, 'fail');
    assert.match(c.summary, /adb's server counts as on another computer \(192\.0\.2\.2\).*cannot drive or record (its 1 device|devices there).*`adb forward`/);
    assert.doesNotMatch(c.summary, /ready/);
    if ('emulator-5554' in devices) assert.match(c.summary, /emulator-5554/);
    assert.match(c.fix ?? '', /Run apollo-run on that computer.*name it `localhost`/);
    assert.equal(report.ok, false);
  }
});

test('doctor: devices of a tunneled adb server are not called ready', async (t) => {
  // A tunneled server lists the check's forward, yet nothing listens on its port here.
  const closed = createServer();
  await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
  const { port } = closed.address() as AddressInfo;
  await new Promise((resolve) => closed.close(resolve));
  let held = '';
  const table: Record<string, Answer> = {
    ...adb({ 'emulator-5554': 'device' }),
    'adb forward --list': () => ({ stdout: held }),
    'adb -s': (args) => {
      if (args[2] === 'forward' && args[3] === 'tcp:0') { held = `${args[1]} tcp:${port} ${args[4]}\n`; return { stdout: `${port}\n` }; }
      if (args[2] === 'forward') { held = ''; return { stdout: '' }; }
      return (adb({ 'emulator-5554': 'device' })['adb -s'] as (a: readonly string[]) => Partial<RunResult>)(args);
    },
  };
  const { report, byId } = await doctor(t, table);
  const c = byId['android-devices']!;
  assert.equal(c.status, 'fail');
  assert.match(c.summary, /adb's server seems to be reached through a tunnel.*cannot drive or record its 1 device \(emulator-5554\).*`adb forward`/);
  assert.equal(c.fix, 'Run apollo-run where the adb server runs.');
  assert.equal(report.ok, false);
  assert.equal(held, '', 'the forward is removed');
});

test('doctor: a server on this computer, however it is named, keeps its devices ready', async (t) => {
  // The last one counts as remote for paths and forwards, but names no other computer.
  for (const env of [{ ANDROID_ADB_SERVER_ADDRESS: '127.1' }, { ADB_SERVER_SOCKET: 'tcp:LOCALHOST:5037' }, { ADB_SERVER_SOCKET: 'localfilesystem:/tmp/adb.sock' }] as Record<string, string>[]) {
    const { byId } = await doctor(t, adb({ 'emulator-5554': 'device' }), { env });
    assert.equal(byId['android-devices']!.status, 'ok', JSON.stringify(env));
    assert.match(byId['android-devices']!.summary, /^1 device ready/);
  }
});

test('doctor: for an adb server on another computer that does not answer, it advises no restart there', async (t) => {
  const dead: Record<string, Answer> = { 'adb version': { stdout: ADB_VERSION }, 'adb devices -l': { code: 1, stderr: 'adb: failed to check server version: cannot connect to daemon\n' } };
  for (const env of [{ ANDROID_ADB_SERVER_ADDRESS: '192.0.2.2' }, { ADB_SERVER_SOCKET: 'tcp:10.0.0.2:5037' }, { ADB_SERVER_SOCKET: 'vsock:2:5037' }] as Record<string, string>[]) {
    for (const table of [dead, { 'adb version': 'timeout' } as Record<string, Answer>]) {
      const { byId } = await doctor(t, table, { env });
      for (const c of [byId.adb!, byId['android-devices']!]) assert.doesNotMatch(c.fix ?? '', /kill-server|start-server/, `${JSON.stringify(env)} ${c.summary}`);
      assert.match(byId['android-devices']!.fix ?? '', table === dead ? /Run apollo-run on that computer/ : /`adb version`/);
    }
    // A server that does answer: its devices are not ready, and an unauthorized one brings no restart either.
    const answered = (await doctor(t, adb({ 'emulator-5554': 'unauthorized' }), { env })).byId['android-devices']!;
    assert.equal(answered.status, 'fail');
    assert.match(answered.summary, /counts as on another computer \(.+\).*cannot drive/);
    assert.doesNotMatch(answered.fix ?? '', /kill-server/);
    const { byId } = await doctor(t, dead, { env });
    assert.match(byId['android-devices']!.summary, /listing devices failed.*cannot connect to daemon.*another computer/s);
  }
  // A server here may be restarted.
  const { byId } = await doctor(t, dead, { env: { ADB_SERVER_SOCKET: 'localfilesystem:/tmp/adb.sock' } });
  assert.match(byId['android-devices']!.fix ?? '', /adb kill-server/);
});

test('doctor: a timed-out check of a server on another computer advises no restart there', async (t) => {
  const run: Runner = async (file, args, opts) => {
    if (path.basename(file) !== 'adb') throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
    if (args[0] === 'version') return { code: 0, stdout: ADB_VERSION, stderr: '' };
    return new Promise((_resolve, reject) => opts?.signal?.addEventListener('abort', () => reject(opts.signal!.reason), { once: true }));
  };
  const dir = tempDir(t);
  const report = await runDoctor({
    cwd: dir, home: path.join(dir, 'home'), hostPlatform: 'linux', nodeVersion: '22.14.0', userConfigPath: path.join(dir, 'no-config.yaml'),
    env: { ...builtDriver(dir), ANDROID_ADB_SERVER_ADDRESS: '192.0.2.2' }, run, timeoutMs: 3_000, deadlineMs: 200,
  });
  const timedOut = report.checks.find((c) => c.id === 'android-timed-out')!;
  assert.doesNotMatch(timedOut.fix ?? '', /kill-server|start-server/);
  assert.match(timedOut.fix ?? '', /another computer.*192\.0\.2\.2|Run apollo-run on that computer/);
});

test('doctor: an adb server port that is not a number is a failed check, and the report is made', async (t) => {
  const { report, byId } = await doctor(t, adb({}), { env: { ANDROID_ADB_SERVER_PORT: 'abc' } });
  assert.equal(byId.adb!.status, 'fail');
  assert.match(byId.adb!.summary, /ANDROID_ADB_SERVER_PORT is "abc"/);
  assert.match(byId.adb!.fix ?? '', /ANDROID_ADB_SERVER_PORT/);
  assert.match(byId['android-devices']!.summary, /not checked/);
  for (const id of ['node', 'android-sdk', 'android-driver', 'scrcpy', 'mitmdump']) assert.ok(byId[id], id);
  assert.equal(report.ok, false);
});
