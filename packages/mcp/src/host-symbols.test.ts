// Host crash symbolication (host-symbols.ts): Android retrace from mapping.txt, iOS atos argument
// building and frame parsing, symbol discovery, install_app symbols, and logs' crashes.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { SHOP_APP } from '@apollo-run/agent/testing';
import { emptyEnv, type LoadedEnv } from '@apollo-run/spec';
import type { Platform } from '@apollo-run/devices';
import {
  atosArgs,
  clearMappingCache,
  crashClassNames,
  findSymbols,
  iosArch,
  loadMapping,
  parseIosFrames,
  parseMapping,
  rememberInstall,
  resolveGivenSymbols,
  retraceFrame,
  retraceText,
  symbolCandidates,
  symbolicateCrashes,
  symbolicateIos,
  MAX_ATOS_ADDRESSES,
  MAX_INSTALLS,
  type Spawner,
} from './host-symbols.js';
import { APP_ENV, APP_PID, acquire, call, fakeLogs, logLine, refused, world } from './test-support/host-world.js';

const MAPPING = [
  '# compiler: R8',
  '# pg_map_id: 1234',
  'com.example.shop.Checkout -> a.b.c:',
  '# {"id":"sourceFile","fileName":"Checkout.kt"}',
  '    int total -> a',
  '    1:1:void <init>():10:10 -> <init>',
  '    1:3:void pay(int):20:22 -> a',
  '    4:4:void com.example.shop.Util.check(int):5:5 -> a',
  '    4:4:void pay(int):23:23 -> a',
  '    5:9:void refund():40 -> a',
  '    void cancel() -> b',
  '    void open() -> c',
  '    void close() -> c',
  'com.example.shop.Util -> a.b.d:',
  '# {"id":"sourceFile","fileName":"Util.kt"}',
  '    1:1:void check(int):5:5 -> a',
  'com.example.shop.CheckoutError -> a.b.e:',
  'com.example.shop.Plain$Inner -> a.b.f:',
  '    3:3:void run():7 -> a',
  '',
].join('\n');

const P = '12-15 21:00:00.123  4242  4242 E AndroidRuntime: ';
const CRASH = [
  `${P}FATAL EXCEPTION: main`,
  `${P}Process: com.example.shop, PID: 4242`,
  `${P}a.b.e: card declined`,
  `${P}\tat a.b.c.a(SourceFile:2)`,
  `${P}\tat a.b.c.a(SourceFile:4)`,
  `${P}\tat a.b.c.a(SourceFile:7)`,
  `${P}\tat a.b.c.b(Unknown Source)`,
  `${P}\tat a.b.f.a(SourceFile:3)`,
  `${P}\tat android.os.Handler.dispatchMessage(Handler.java:106)`,
  `${P}Caused by: a.b.e: inner`,
].join('\n');

test('retraceText maps classes, methods, files and lines, expands inline frames and leaves unknown frames', () => {
  const mapping = parseMapping(MAPPING);
  const r = retraceText(CRASH, mapping);
  assert.equal(r.changed, true);
  const lines = r.text.split('\n');
  assert.equal(lines[2], `${P}com.example.shop.CheckoutError: card declined`);
  assert.equal(lines[3], `${P}\tat com.example.shop.Checkout.pay(Checkout.kt:21)`);
  // Line 4 is an inline chain: Util.check inlined into pay, innermost first, on its own line with the same prefix.
  assert.equal(lines[4], `${P}\tat com.example.shop.Util.check(Util.kt:5)`);
  assert.equal(lines[5], `${P}\tat com.example.shop.Checkout.pay(Checkout.kt:23)`);
  // A range mapped to one original line.
  assert.equal(lines[6], `${P}\tat com.example.shop.Checkout.refund(Checkout.kt:40)`);
  assert.equal(lines[7], `${P}\tat com.example.shop.Checkout.cancel(Checkout.kt)`);
  // No sourceFile metadata: ReTrace's guess from the outer class.
  assert.equal(lines[8], `${P}\tat com.example.shop.Plain$Inner.run(Plain.java:7)`);
  assert.equal(lines[9], `${P}\tat android.os.Handler.dispatchMessage(Handler.java:106)`);
  assert.equal(lines[10], `${P}Caused by: com.example.shop.CheckoutError: inner`);
  assert.equal(lines[1], `${P}Process: com.example.shop, PID: 4242`);
});

test('retraceFrame: ambiguous methods name every candidate; unknown classes are not mapped', () => {
  const mapping = parseMapping(MAPPING);
  assert.deepEqual(retraceFrame(mapping, 'a.b.c', 'c', undefined, 'SourceFile'), [{ className: 'com.example.shop.Checkout', method: 'open|close', file: 'Checkout.kt', line: undefined }]);
  assert.equal(retraceFrame(mapping, 'x.y.z', 'a', 1, 'SourceFile'), undefined);
  assert.equal(retraceText('\tat x.y.z.a(SourceFile:1)', mapping).changed, false);
});

test('loadMapping streams a file and refuses one over the size cap', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-sym-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mapping.txt');
  await writeFile(file, MAPPING.replace(/\n/g, '\r\n'));
  const m = await loadMapping(file);
  assert.equal(m.classes.get('a.b.c')?.original, 'com.example.shop.Checkout');
  assert.equal(m.classes.get('a.b.c')?.methods.get('a')?.length, 4);
  await assert.rejects(loadMapping(file, undefined, 100), /over the 0 MB/);
});

const IOS_CRASH = [
  '*** First throw call stack:',
  '(',
  '\t0   CoreFoundation                      0x00000001804a1234 __exceptionPreprocess + 160',
  '\t3   Shop                                0x0000000102f4a1b0 Shop + 41392',
  '\t4   Shop                                0x0000000102f4b000 0x102f40000 + 45056',
  '\t5   Shop                                0x0000000102f4c000 $s4Shop3fooyyF + 12',
  ')',
].join('\n');

test('parseIosFrames finds the app binary\'s frames and their load addresses; atosArgs builds an argument array', () => {
  const frames = parseIosFrames(IOS_CRASH, 'Shop');
  // Frame 5 names a function, not the binary: it takes the load address the binary's other frames agree on.
  assert.deepEqual(frames.map((f) => [f.line, f.address, f.loadAddress]), [
    [3, 0x102f4a1b0n, 0x102f40000n],
    [4, 0x102f4b000n, 0x102f40000n],
    [5, 0x102f4c000n, 0x102f40000n],
  ]);
  assert.equal(IOS_CRASH.split('\n')[3]!.slice(frames[0]!.symbolStart), 'Shop + 41392');
  assert.deepEqual(atosArgs('/x/Shop.app.dSYM/Contents/Resources/DWARF/Shop', 'arm64', 0x102f40000n, [0x102f4a1b0n]), [
    'atos', '-o', '/x/Shop.app.dSYM/Contents/Resources/DWARF/Shop', '-arch', 'arm64', '-l', '0x102f40000', '0x102f4a1b0',
  ]);
  // The crash's Code Type wins; else the dSYM's architectures; a fat simulator dSYM goes by the host's real CPU.
  assert.equal(iosArch('Code Type:       X86-64 (Native)\n', ['arm64', 'x86_64'], 'simulator', true), 'x86_64');
  assert.equal(iosArch('Code Type:       ARM-64 (Native)\n', ['arm64e']), 'arm64e');
  assert.equal(iosArch('', ['x86_64']), 'x86_64');
  assert.equal(iosArch('', ['arm64', 'x86_64'], 'simulator', false), 'x86_64');
  assert.equal(iosArch('', ['arm64', 'x86_64'], 'simulator', true), 'arm64');
  assert.equal(iosArch('', ['arm64', 'x86_64'], 'physical', false), 'arm64');
  assert.equal(iosArch('', undefined), 'arm64');
});

async function dsym(dir: string): Promise<string> {
  const d = path.join(dir, 'Shop.app.dSYM');
  await mkdir(path.join(d, 'Contents', 'Resources', 'DWARF'), { recursive: true });
  await writeFile(path.join(d, 'Contents', 'Resources', 'DWARF', 'Shop'), 'dwarf');
  return d;
}

test('symbolicateIos calls xcrun atos once per load address on macOS only, and keeps frames atos does not know', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-sym-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const d = await dsym(dir);
  const calls: { file: string; args: readonly string[] }[] = [];
  const spawn: Spawner = async (file, args) => {
    calls.push({ file, args });
    return { code: 0, stdout: 'CheckoutView.pay() (in Shop) (CheckoutView.swift:42)\n0x102f4b000\nfoo() (in Shop) (Foo.swift:3)\n', stderr: '' };
  };
  const signal = new AbortController().signal;
  const r = await symbolicateIos(IOS_CRASH, { dsym: d, arch: 'arm64', signal, spawn, hostPlatform: 'darwin' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0]!.file, 'xcrun');
  assert.deepEqual(calls[0]!.args, atosArgs(path.join(d, 'Contents/Resources/DWARF/Shop'), 'arm64', 0x102f40000n, [0x102f4a1b0n, 0x102f4b000n, 0x102f4c000n]));
  assert.equal(r.changed, true);
  const lines = r.text.split('\n');
  assert.match(lines[3]!, /0x0000000102f4a1b0 CheckoutView\.pay\(\) \(in Shop\) \(CheckoutView\.swift:42\)$/);
  assert.equal(lines[4], IOS_CRASH.split('\n')[4]);
  assert.match(lines[5]!, /0x0000000102f4c000 foo\(\) \(in Shop\) \(Foo\.swift:3\)$/);
  const linux = await symbolicateIos(IOS_CRASH, { dsym: d, arch: 'arm64', signal, spawn, hostPlatform: 'linux' });
  assert.deepEqual([linux.text, linux.changed, calls.length], [IOS_CRASH, false, 1]);
  assert.match(linux.note!, /needs macOS/);
});

const fakeSession = (platform: Platform, env: LoadedEnv | undefined, kind = 'emulator') => ({ env, device: { platform, kind } });

test('discovery: env symbols, then mapping.txt next to app_file or Gradle\'s mapping dir, dSYM next to the .app', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-sym-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const apk = path.join(root, 'app', 'build', 'outputs', 'apk', 'free', 'release', 'app-free-release.apk');
  assert.deepEqual(symbolCandidates('android', apk), [
    path.join(path.dirname(apk), 'mapping.txt'),
    path.join(root, 'app', 'build', 'outputs', 'mapping', 'freeRelease', 'mapping.txt'),
    path.join(root, 'app', 'build', 'outputs', 'mapping', 'free', 'release', 'mapping.txt'),
  ]);
  assert.deepEqual(symbolCandidates('ios', path.join(root, 'b', 'Shop.ipa')), [path.join(root, 'b', 'Shop.app.dSYM')]);

  const gradle = path.join(root, 'app', 'build', 'outputs', 'mapping', 'freeRelease', 'mapping.txt');
  await mkdir(path.dirname(gradle), { recursive: true });
  await writeFile(gradle, MAPPING);
  const env = { ...emptyEnv(), name: 'dev', appFile: { android: apk, ios: path.join(root, 'b', 'Shop.app') } };
  assert.deepEqual(await findSymbols(fakeSession('android', env), root), { file: gradle, shown: path.relative(root, gradle) });
  const noDsym = await findSymbols(fakeSession('ios', env), root);
  assert.ok('note' in noDsym && /symbols\.ios/.test(noDsym.note));
  await dsym(path.join(root, 'b'));
  assert.equal((await findSymbols(fakeSession('ios', env), root) as { file: string }).file, path.join(root, 'b', 'Shop.app.dSYM'));

  const explicit = path.join(root, 'm.txt');
  await writeFile(explicit, MAPPING);
  const withSymbols = { ...env, symbols: { android: explicit } };
  assert.equal((await findSymbols(fakeSession('android', withSymbols), root) as { file: string }).file, explicit);
  const missing = await findSymbols(fakeSession('android', { ...env, symbols: { android: path.join(root, 'gone.txt') } }), root);
  assert.ok('note' in missing && /symbols\.android \(gone\.txt\) does not exist/.test(missing.note));

  // install_app's symbols win; an install of the env's own build without them keeps the env's symbols.
  const s = fakeSession('android', withSymbols);
  rememberInstall(s, apk, { file: gradle, shown: 'given' });
  assert.equal((await findSymbols(s, root) as { shown: string }).shown, 'given');
  rememberInstall(s, apk, undefined);
  assert.equal((await findSymbols(s, root) as { file: string }).file, explicit);
});

test('install_app of another build than the env\'s app_file: the env\'s symbols are not used, symbols next to it are', async (t) => {
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-sym-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const envMap = path.join(root, 'a', 'mapping.txt');
  await mkdir(path.dirname(envMap), { recursive: true });
  await writeFile(envMap, MAPPING);
  const env = { ...emptyEnv(), name: 'dev', appFile: { android: path.join(root, 'a', 'app.apk') }, symbols: { android: envMap } };
  const s = fakeSession('android', env);
  const buildB = path.join(root, 'b', 'app.apk');
  await mkdir(path.dirname(buildB), { recursive: true });
  rememberInstall(s, buildB, undefined);
  const none = await findSymbols(s, root);
  assert.ok('note' in none);
  assert.match(none.note, /install_app installed b\/app\.apk, not the env's app_file\.android.*symbols\.android belong to its app_file/);
  // Build A's mapping would map build B's frames wrongly: the crash is as captured.
  const [c] = await symbolicateCrashes(s, [{ text: CRASH }], { signal: new AbortController().signal, scrub: (x) => x, root });
  assert.deepEqual([c!.text, c!.symbolicated], [CRASH, false]);
  assert.match(c!.note!, /pass install_app symbols/);
  // A mapping next to build B is used.
  await writeFile(path.join(root, 'b', 'mapping.txt'), MAPPING);
  assert.deepEqual(await findSymbols(s, root), { file: path.join(root, 'b', 'mapping.txt'), shown: path.join('b', 'mapping.txt') });
});

test('resolveGivenSymbols keeps install_app symbols inside the workspace (symlinks too)', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-sym-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  await mkdir(root);
  await writeFile(path.join(root, 'mapping.txt'), MAPPING);
  await writeFile(path.join(dir, 'outside.txt'), MAPPING);
  await symlink(path.join(dir, 'outside.txt'), path.join(root, 'link.txt'));
  assert.deepEqual(await resolveGivenSymbols(root, 'mapping.txt'), { file: path.join(root, 'mapping.txt'), shown: 'mapping.txt' });
  await assert.rejects(resolveGivenSymbols(root, '../outside.txt'), /must stay inside/);
  await assert.rejects(resolveGivenSymbols(root, 'link.txt'), /must stay inside/);
  await assert.rejects(resolveGivenSymbols(root, 'none.txt'), /does not exist/);
});

test('symbolicateCrashes: no symbols gives the crash as captured with a note; unreadable symbols too', async () => {
  const signal = new AbortController().signal;
  const crashes = [{ text: CRASH }];
  const [none] = await symbolicateCrashes(fakeSession('android', { ...emptyEnv(), name: 'dev' }), crashes, { signal, scrub: (x) => x });
  assert.deepEqual([none!.text, none!.symbolicated], [CRASH, false]);
  assert.match(none!.note!, /symbols\.android/);
  const [bad] = await symbolicateCrashes(fakeSession('android', { ...emptyEnv(), name: 'dev', symbols: { android: tmpdir() } }), crashes, { signal, scrub: (x) => x });
  assert.match(bad!.note!, /not read: it is not a file/);
  assert.deepEqual(await symbolicateCrashes(fakeSession('android', undefined), [], { signal, scrub: (x) => x }), []);
});

// ---- through the MCP server ----

const crashLog = (): string =>
  [
    logLine(APP_PID, 'I', 'ActivityManager', `Start proc ${APP_PID}:${SHOP_APP}/u0a1 for activity`),
    logLine(APP_PID, 'E', 'AndroidRuntime', 'FATAL EXCEPTION: main'),
    logLine(APP_PID, 'E', 'AndroidRuntime', `Process: ${SHOP_APP}, PID: ${APP_PID}`),
    logLine(APP_PID, 'E', 'AndroidRuntime', 'a.b.e: card declined'),
    logLine(APP_PID, 'E', 'AndroidRuntime', '\tat a.b.c.a(SourceFile:4)'),
  ].join('');

type Logs = { crashes: { text: string; symbolicated: boolean; note: string | null }[] };

test('get_app_logs: an obfuscated Android crash is retraced with the env\'s symbols', async (t) => {
  const logs = fakeLogs(crashLog());
  const w = await world(t, { '.apollo/env/dev.yaml': `${APP_ENV}symbols:\n  android: ../../build/mapping.txt\n`, 'build/mapping.txt': MAPPING }, { driver: logs.decorate });
  const session = await acquire(w);
  const { out } = await call<Logs>(w, 'get_app_logs', { session, since: 'session' });
  assert.equal(out.crashes.length, 1);
  assert.equal(out.crashes[0]!.symbolicated, true);
  assert.equal(out.crashes[0]!.note, null);
  assert.match(out.crashes[0]!.text, /com\.example\.shop\.CheckoutError: card declined/);
  assert.match(out.crashes[0]!.text, /at com\.example\.shop\.Util\.check\(Util\.kt:5\)\n.*at com\.example\.shop\.Checkout\.pay\(Checkout\.kt:23\)/);
  await call(w, 'release_device', { session });
});

test('get_app_logs: without symbols the crash is as captured, with a note naming the env symbols: key', async (t) => {
  const logs = fakeLogs(crashLog());
  const w = await world(t, {}, { driver: logs.decorate });
  const session = await acquire(w);
  const { out } = await call<Logs>(w, 'get_app_logs', { session, since: 'session' });
  assert.equal(out.crashes[0]!.symbolicated, false);
  assert.match(out.crashes[0]!.text, /at a\.b\.c\.a\(SourceFile:4\)/);
  assert.match(out.crashes[0]!.note!, /symbols\.android .*env file \(dev\)/);
  await call(w, 'release_device', { session });
});

test('install_app symbols: later crashes are retraced with them; a path outside the workspace is refused', async (t) => {
  const logs = fakeLogs();
  const installs: string[] = [];
  const w = await world(t, { 'build/app.apk': 'apk', 'build/r8/map.txt': MAPPING, '../outside.txt': MAPPING }, {
    driver: (app) => {
      logs.decorate(app);
      Object.assign(app, {
        installApp: async (file: string, o: { expectedAppId?: string }) => {
          installs.push(file);
          return { appId: o.expectedAppId! };
        },
      });
    },
  });
  const session = await acquire(w);
  await refused(w, 'install_app', { session, file: 'build/app.apk', symbols: '../outside.txt' }, /must stay inside/);
  await refused(w, 'install_app', { session, file: 'build/app.apk', symbols: 'build/none.txt' }, /does not exist/);
  assert.equal(installs.length, 0, 'refused before anything is installed');
  const { out } = await call<{ symbols: string | null }>(w, 'install_app', { session, file: 'build/app.apk', symbols: 'build/r8/map.txt', launch: false });
  assert.equal(out.symbols, path.join('build', 'r8', 'map.txt'));
  await logs.append(crashLog());
  const { out: after } = await call<Logs>(w, 'get_app_logs', { session, since: 'session' });
  assert.equal(after.crashes[0]!.symbolicated, true);
  assert.match(after.crashes[0]!.text, /Checkout\.pay\(Checkout\.kt:23\)/);
  await call(w, 'release_device', { session });
});

// ---- review follow-ups: R8 metadata, overloads, ProGuard maps, partial reads, atos failures, notes ----

test('R8 synthesized lambdas and -$$Lambda$ / $$ExternalSynthetic frames: compiler-made frames are dropped, the lambda body is mapped', () => {
  const mapping = parseMapping([
    'com.example.shop.Checkout -> a.b.c:',
    '# {"id":"sourceFile","fileName":"Checkout.kt"}',
    '    1:1:void lambda$pay$0(android.view.View):30:30 -> d',
    '    1:1:void access$pay(com.example.shop.Checkout):0:0 -> e',
    '    # {"id":"com.android.tools.r8.synthesized"}',
    'com.example.shop.Checkout$$ExternalSyntheticLambda0 -> a.b.g:',
    '# {"id":"com.android.tools.r8.synthesized"}',
    '    void onClick(android.view.View) -> onClick',
    'com.example.shop.-$$Lambda$Checkout$x1 -> a.b.-$$Lambda$h:',
    '    1:1:void run():12:12 -> run',
    '',
  ].join('\n'));
  const text = [
    `${P}java.lang.IllegalStateException: boom`,
    `${P}\tat a.b.c.d(SourceFile:1)`,
    `${P}\tat a.b.c.e(SourceFile:1)`,
    `${P}\tat a.b.g.onClick(R8$$SyntheticClass:0)`,
    `${P}\tat a.b.-$$Lambda$h.run(SourceFile:1)`,
    `${P}\tat android.view.View.performClick(View.java:7448)`,
  ].join('\n');
  // The synthesized accessor and the synthetic lambda class are dropped; the hyphenated class is mapped.
  assert.deepEqual(retraceText(text, mapping).text.split('\n'), [
    `${P}java.lang.IllegalStateException: boom`,
    `${P}\tat com.example.shop.Checkout.lambda$pay$0(Checkout.kt:30)`,
    `${P}\tat com.example.shop.-$$Lambda$Checkout$x1.run(Checkout.java:12)`,
    `${P}\tat android.view.View.performClick(View.java:7448)`,
  ]);
});

test('overloads that share a residual range are one ambiguous frame, not an inline chain', () => {
  const mapping = parseMapping([
    'com.example.shop.Cart -> a.c:',
    '    1:2:void add(int):10:11 -> a',
    '    1:2:void add(java.lang.String):20:21 -> a',
    '    3:3:void com.example.shop.Util.check(int):5:5 -> a',
    '    3:3:void add(int):12:12 -> a',
    '    4:4:void remove():30:30 -> b',
    '    4:4:void remove():31:31 -> b',
    '    8:8:void clear():40:40 -> b',
    '',
  ].join('\n'));
  assert.deepEqual(retraceFrame(mapping, 'a.c', 'a', 1, 'SourceFile'), [{ className: 'com.example.shop.Cart', method: 'add', file: 'Cart.java', line: undefined }]);
  // A real inline chain right after (consecutive lines, different names) is still a chain.
  assert.deepEqual(retraceFrame(mapping, 'a.c', 'a', 3, 'SourceFile')!.map((f) => `${f.method}:${f.line}`), ['check:5', 'add:12']);
  // Same method and arguments twice: an inline chain of a recursive call.
  assert.deepEqual(retraceFrame(mapping, 'a.c', 'b', 4, 'SourceFile')!.map((f) => `${f.method}:${f.line}`), ['remove:30', 'remove:31']);
});

test('inline chains need consecutive member lines: a later line with the same range is not part of the chain', () => {
  const mapping = parseMapping([
    'com.example.shop.Cart -> a.c:',
    '    1:1:void a():10:10 -> a',
    '    2:2:void b():20:20 -> a',
    '    1:1:void c():30:30 -> a',
    '',
  ].join('\n'));
  assert.deepEqual(retraceFrame(mapping, 'a.c', 'a', 1, 'SourceFile')!.map((f) => f.method), ['a']);
});

test('a ProGuard map with no line ranges maps classes and methods and keeps the line', () => {
  const mapping = parseMapping([
    'com.example.shop.Checkout -> a.a:',
    '    java.lang.String total -> a',
    '    void pay(int) -> a',
    '    void pay(java.lang.String) -> a',
    '    void cancel() -> b',
    'com.example.shop.CheckoutError -> a.b:',
    '',
  ].join('\n'));
  const text = ['a.b: card declined', '\tat a.a.a(SourceFile:12)', '\tat a.a.b(Unknown Source)'].join('\n');
  assert.deepEqual(retraceText(text, mapping).text.split('\n'), [
    'com.example.shop.CheckoutError: card declined',
    '\tat com.example.shop.Checkout.pay(Checkout.java:12)',
    '\tat com.example.shop.Checkout.cancel(Checkout.java)',
  ]);
});

test('bare class names (-repackageclasses \'\') in frames and Caused by:, and methods named in NullPointerException messages', () => {
  const mapping = parseMapping([
    'com.example.shop.Checkout -> a:',
    '    1:1:void pay(com.example.shop.Card):20:20 -> b',
    'com.example.shop.Card -> c:',
    'com.example.shop.CheckoutError -> d:',
    '',
  ].join('\n'));
  const text = [
    "java.lang.NullPointerException: Attempt to invoke virtual method 'void a.b(c)' on a null object reference",
    '\tat a.b(SourceFile:1)',
    'Caused by: d: inner',
    'a: not a class here',
  ].join('\n');
  assert.deepEqual(retraceText(text, mapping).text.split('\n'), [
    "java.lang.NullPointerException: Attempt to invoke virtual method 'void com.example.shop.Checkout.pay(com.example.shop.Card)' on a null object reference",
    '\tat com.example.shop.Checkout.pay(Checkout.java:20)',
    'Caused by: com.example.shop.CheckoutError: inner',
    'a: not a class here',
  ]);
});

test('R8 outlines and rewriteFrame: the outline frame is dropped and its callsite line comes from positions; inner frames are removed on the named throw', () => {
  const mapping = parseMapping([
    'com.android.tools.r8.GeneratedOutlineSupport -> x:',
    '# {"id":"com.android.tools.r8.synthesized"}',
    '    1:2:int outline():0:0 -> a',
    '    # {"id":"com.android.tools.r8.outline"}',
    'com.example.shop.Checkout -> a.b.c:',
    '    4:4:int total(int):23 -> s',
    '    5:5:int total(int):24 -> s',
    '    27:27:int total(int):0:0 -> s',
    '    # {"id":"com.android.tools.r8.outlineCallsite","positions":{"1":4,"2":5},"outline":"Lx;a()I"}',
    '    9:9:void java.util.Objects.requireNonNull(java.lang.Object):0:0 -> t',
    '    9:9:void check(java.lang.Object):50 -> t',
    '    # {"id":"com.android.tools.r8.rewriteFrame","conditions":["throws(Ljava/lang/NullPointerException;)"],"actions":["removeInnerFrames(1)"]}',
    '',
  ].join('\n'));
  const outline = retraceText(['java.lang.ArithmeticException: / by zero', '\tat x.a(SourceFile:2)', '\tat a.b.c.s(SourceFile:27)'].join('\n'), mapping);
  assert.deepEqual(outline.text.split('\n'), ['java.lang.ArithmeticException: / by zero', '\tat com.example.shop.Checkout.total(Checkout.java:24)']);
  // Without the outline frame above, the callsite has no line rather than a wrong one.
  assert.deepEqual(retraceFrame(mapping, 'a.b.c', 's', 27, 'SourceFile'), [{ className: 'com.example.shop.Checkout', method: 'total', file: 'Checkout.java', line: undefined }]);
  const npe = retraceText(['java.lang.NullPointerException', '\tat a.b.c.t(SourceFile:9)'].join('\n'), mapping).text.split('\n');
  assert.deepEqual(npe, ['java.lang.NullPointerException', '\tat com.example.shop.Checkout.check(Checkout.java:50)']);
  const other = retraceText(['java.lang.IllegalStateException', '\tat a.b.c.t(SourceFile:9)'].join('\n'), mapping).text.split('\n');
  assert.equal(other.length, 3, 'another exception keeps the inner frame');
});

test('a partial read keeps only the crash\'s classes and the source files of classes inlined into them', async (t) => {
  const wanted = crashClassNames([CRASH]);
  assert.ok(wanted.has('a.b.c') && wanted.has('a.b.e') && wanted.has('a'));
  const only = parseMapping(MAPPING, new Set(['a.b.c']));
  assert.deepEqual([...only.classes.keys()], ['a.b.c']);
  assert.deepEqual([...only.sourceFiles.entries()].sort(), [['com.example.shop.Checkout', 'Checkout.kt'], ['com.example.shop.Util', 'Util.kt']]);
  assert.equal(retraceText(`${P}\tat a.b.c.a(SourceFile:4)`, only).text, `${P}\tat com.example.shop.Util.check(Util.kt:5)\n${P}\tat com.example.shop.Checkout.pay(Checkout.kt:23)`);
  // Through symbolicateCrashes: a second crash naming another class reads the file again for it.
  clearMappingCache();
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-sym-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mapping.txt');
  await writeFile(file, MAPPING);
  const s = fakeSession('android', { ...emptyEnv(), name: 'dev', symbols: { android: file } });
  const signal = new AbortController().signal;
  const [one] = await symbolicateCrashes(s, [{ text: `${P}\tat a.b.c.a(SourceFile:2)` }], { signal, scrub: (x) => x });
  assert.equal(one!.symbolicated, true);
  const [two] = await symbolicateCrashes(s, [{ text: `${P}\tat a.b.f.a(SourceFile:3)` }], { signal, scrub: (x) => x });
  assert.match(two!.text, /Plain\$Inner\.run/);
});

const IOS_REPORT = [
  'Code Type:       ARM-64 (Native)',
  'Thread 0 Crashed:',
  '0   Shop                          0x0000000102f4a1b0 0x102f40000 + 41392',
  '1   Shop                          0x0000000103f4a1b0 0x103f40000 + 41392',
  '',
  'Binary Images:',
  '       0x102f40000 -        0x102f7ffff Shop arm64  <abc> /private/var/containers/Bundle/Application/X/Shop.app/Shop',
].join('\n');

test('symbolicateIos: a failing atos call (non-zero exit or timeout) leaves its frames as captured and keeps the others', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-sym-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const d = await dsym(dir);
  const signal = new AbortController().signal;
  const answer = (r: Partial<Awaited<ReturnType<Spawner>>>): Awaited<ReturnType<Spawner>> => ({ code: 0, stdout: '', stderr: '', ...r });
  const by = (second: Awaited<ReturnType<Spawner>>): Spawner => async (_f, args) => (args.includes('0x102f40000') ? answer({ stdout: 'main (in Shop) (main.swift:3)\n' }) : second);
  const partial = await symbolicateIos(IOS_REPORT, { dsym: d, signal, spawn: by(answer({ code: 1, stderr: 'atos: cannot load slice' })), hostPlatform: 'darwin' });
  assert.equal(partial.changed, true);
  assert.match(partial.text.split('\n')[2]!, /main \(in Shop\) \(main\.swift:3\)$/);
  assert.equal(partial.text.split('\n')[3], IOS_REPORT.split('\n')[3]);
  assert.match(partial.note!, /atos failed \(exit 1\): atos: cannot load slice; 1 frame\(s\) are as captured/);
  const timeout = await symbolicateIos(IOS_REPORT, { dsym: d, signal, spawn: by(answer({ code: 143, timedOut: true })), hostPlatform: 'darwin' });
  assert.match(timeout.note!, /atos timed out after 30 s/);
  const fail: Spawner = async () => answer({ code: 1, stderr: '' });
  const failed = await symbolicateIos(IOS_REPORT, { dsym: d, signal, spawn: fail, hostPlatform: 'darwin' });
  assert.deepEqual([failed.text, failed.changed], [IOS_REPORT, false]);
  assert.match(failed.note!, /exit 1\): no message/);
});

test('symbolicateIos: -arch from Code Type, else lipo on the DWARF file; frames over the cap are noted; .ips JSON is noted', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-sym-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const d = await dsym(dir);
  const dwarf = path.join(d, 'Contents', 'Resources', 'DWARF', 'Shop');
  const signal = new AbortController().signal;
  const calls: (readonly string[])[] = [];
  const spawn: Spawner = async (file, args) => {
    calls.push([file, ...args]);
    if (args[0] === 'lipo') return { code: 0, stdout: 'x86_64 arm64\n', stderr: '' };
    if (file === 'sysctl') return { code: 1, stdout: '', stderr: 'unknown oid' };
    return { code: 0, stdout: '', stderr: '' };
  };
  await symbolicateIos(IOS_REPORT, { dsym: d, signal, spawn, hostPlatform: 'darwin' });
  assert.ok(calls.every((c) => c[0] === 'xcrun' && c[1] === 'atos' && c[c.indexOf('-arch') + 1] === 'arm64'), 'Code Type: no lipo');
  calls.length = 0;
  const backtrace = IOS_CRASH;
  await symbolicateIos(backtrace, { dsym: d, kind: 'simulator', signal, spawn, hostPlatform: 'darwin' });
  assert.deepEqual(calls[0], ['xcrun', 'lipo', '-archs', dwarf]);
  assert.deepEqual(calls[1], ['sysctl', '-n', 'hw.optional.arm64']);
  assert.equal(calls[2]![calls[2]!.indexOf('-arch') + 1], 'x86_64', 'a fat simulator dSYM on an Intel Mac');
  // Over the per-call cap.
  const many = Array.from({ length: MAX_ATOS_ADDRESSES + 3 }, (_, i) => `${i % 1000}   Shop   0x${(0x102f40000 + 16 * (i + 1)).toString(16)} 0x102f40000 + ${16 * (i + 1)}`).join('\n');
  const capped = await symbolicateIos(many, { dsym: d, arch: 'arm64', signal, spawn, hostPlatform: 'darwin' });
  assert.match(capped.note!, /3 frame\(s\) over the 200 symbolicated per image/);
  const ips = await symbolicateIos('{"app_name":"Shop","bug_type":"309"}\n{"threads":[]}', { dsym: d, arch: 'arm64', signal, spawn, hostPlatform: 'darwin' });
  assert.match(ips.note!, /\.ips JSON reports and "Last Exception Backtrace: \(0x\.\.\.\)" address lists are not parsed/);
});

test('notes never show the host path of the symbols and are masked like the text', async (t) => {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-sym-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const d = await dsym(dir);
  const dwarf = path.join(d, 'Contents', 'Resources', 'DWARF', 'Shop');
  const spawn: Spawner = async (_f, args) =>
    args[0] === 'lipo' ? { code: 0, stdout: 'arm64\n', stderr: '' } : { code: 1, stdout: '', stderr: `atos: cannot open ${dwarf} (token SECRET123)` };
  const s = fakeSession('ios', { ...emptyEnv(), name: 'dev', symbols: { ios: d } }, 'physical');
  const scrub = (x: string): string => x.split('SECRET123').join('[secret]');
  const [c] = await symbolicateCrashes(s, [{ text: IOS_REPORT }], { signal: new AbortController().signal, scrub, spawn, hostPlatform: 'darwin' });
  assert.equal(c!.symbolicated, false);
  assert.ok(!c!.note!.includes(dir), c!.note!);
  assert.ok(!c!.note!.includes('SECRET123'), c!.note!);
  assert.match(c!.note!, /cannot open symbols\.ios of env dev\/Contents\/Resources\/DWARF\/Shop \(token \[secret\]\)/);
  // Inside the workspace the note names the workspace-relative path.
  const [inRoot] = await symbolicateCrashes(s, [{ text: IOS_REPORT }], { signal: new AbortController().signal, scrub, spawn, hostPlatform: 'darwin', root: dir });
  assert.ok(!inRoot!.note!.includes(dir), inRoot!.note!);
  assert.match(inRoot!.note!, /cannot open Shop\.app\.dSYM\/Contents/);
});

test('each crash is mapped with the symbols of the build installed when it was logged; an earlier build without symbols gets a note', async (t) => {
  clearMappingCache();
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-sym-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...emptyEnv(), name: 'dev', appFile: { android: path.join(root, 'a', 'app.apk') } };
  const buildB = path.join(root, 'b', 'app.apk');
  const buildC = path.join(root, 'c', 'app.apk');
  await mkdir(path.dirname(buildB), { recursive: true });
  await mkdir(path.dirname(buildC), { recursive: true });
  // Build C's mapping names other originals for the same obfuscated class.
  await writeFile(path.join(root, 'c', 'mapping.txt'), MAPPING.replaceAll('com.example.shop.Checkout', 'com.example.shop.NewCheckout'));
  const s = fakeSession('android', env);
  rememberInstall(s, buildB, undefined, 100);
  rememberInstall(s, buildC, undefined, 500);
  const signal = new AbortController().signal;
  const [fromB, fromC, unknown] = await symbolicateCrashes(s, [{ text: CRASH, offset: 200 }, { text: CRASH, offset: 600 }, { text: CRASH }], { signal, scrub: (x) => x, root });
  // Build B has no symbols: not mapped with build C's.
  assert.deepEqual([fromB!.text, fromB!.symbolicated], [CRASH, false]);
  assert.match(fromB!.note!, /logged before the latest install_app, by an earlier build: install_app installed b\/app\.apk/);
  assert.equal(fromC!.symbolicated, true);
  assert.match(fromC!.text, /NewCheckout\.pay/);
  // A crash without an offset is the latest build's.
  assert.equal(unknown!.symbolicated, true);
  assert.equal('offset' in fromC!, false);
  // Build B's symbols, once given, map its crash.
  const s2 = fakeSession('android', env);
  await writeFile(path.join(root, 'b', 'm.txt'), MAPPING);
  rememberInstall(s2, buildB, { file: path.join(root, 'b', 'm.txt'), shown: 'b/m.txt' }, 100);
  rememberInstall(s2, buildC, undefined, 500);
  const [b2, c2] = await symbolicateCrashes(s2, [{ text: CRASH, offset: 200 }, { text: CRASH, offset: 900 }], { signal, scrub: (x) => x, root });
  assert.match(b2!.text, /com\.example\.shop\.Checkout\.pay/);
  assert.doesNotMatch(b2!.text, /NewCheckout/);
  assert.match(c2!.text, /NewCheckout\.pay/);
});

test('a crash whose symbols a later build overwrote at the same path gets a note, not the new mapping', async (t) => {
  clearMappingCache();
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-sym-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  // Gradle's layout: every rebuild writes the same apk and mapping.txt paths.
  const apk = path.join(root, 'app', 'build', 'outputs', 'apk', 'release', 'app-release.apk');
  const mapping = path.join(root, 'app', 'build', 'outputs', 'mapping', 'release', 'mapping.txt');
  await mkdir(path.dirname(apk), { recursive: true });
  await mkdir(path.dirname(mapping), { recursive: true });
  await writeFile(apk, 'apk-1');
  await writeFile(mapping, MAPPING);
  const env = { ...emptyEnv(), name: 'dev', appFile: { android: path.join(root, 'other.apk') } };
  const s = fakeSession('android', env);
  await rememberInstall(s, apk, undefined, 100);
  const signal = new AbortController().signal;
  const [before] = await symbolicateCrashes(s, [{ text: CRASH, offset: 200 }], { signal, scrub: (x) => x, root });
  assert.equal(before!.symbolicated, true);
  // A rebuild (not installed) overwrites the mapping: the installed build's crash is no longer mapped.
  await writeFile(mapping, MAPPING.replaceAll('com.example.shop.Checkout', 'com.example.shop.NewCheckout'));
  const [after] = await symbolicateCrashes(s, [{ text: CRASH, offset: 200 }], { signal, scrub: (x) => x, root });
  assert.deepEqual([after!.text, after!.symbolicated], [CRASH, false]);
  assert.match(after!.note!, /its symbols were overwritten by a later build \(app\/build\/outputs\/mapping\/release\/mapping\.txt changed after this build was installed\)/);
  // Installing the rebuild records the new mapping: its crashes are mapped, the earlier build's are not.
  await rememberInstall(s, apk, undefined, 300);
  const [old, fresh] = await symbolicateCrashes(s, [{ text: CRASH, offset: 200 }, { text: CRASH, offset: 400 }], { signal, scrub: (x) => x, root });
  assert.equal(old!.symbolicated, false);
  assert.match(old!.note!, /logged before the latest install_app, by an earlier build: its symbols were overwritten/);
  assert.match(fresh!.text, /NewCheckout\.pay/);
});

test(`after more than ${MAX_INSTALLS} installs, a crash before the oldest one kept gets a note, not the env's symbols`, async (t) => {
  clearMappingCache();
  const root = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-sym-')));
  t.after(() => rm(root, { recursive: true, force: true }));
  const envMapping = path.join(root, 'env-mapping.txt');
  await writeFile(envMapping, MAPPING);
  const build = path.join(root, 'b', 'app.apk');
  await mkdir(path.dirname(build), { recursive: true });
  await writeFile(path.join(root, 'b', 'mapping.txt'), MAPPING);
  const s = fakeSession('android', { ...emptyEnv(), name: 'dev', symbols: { android: envMapping } });
  const signal = new AbortController().signal;
  await rememberInstall(s, build, undefined, 100);
  const [kept] = await symbolicateCrashes(s, [{ text: CRASH, offset: 50 }], { signal, scrub: (x) => x, root });
  assert.equal(kept!.symbolicated, true, 'before any install was dropped, a crash before the first install is the env build\'s');
  for (let i = 1; i <= MAX_INSTALLS; i++) await rememberInstall(s, build, undefined, 100 + i * 100);
  const [lost, known] = await symbolicateCrashes(s, [{ text: CRASH, offset: 150 }, { text: CRASH, offset: 100 + MAX_INSTALLS * 100 + 1 }], { signal, scrub: (x) => x, root });
  assert.deepEqual([lost!.text, lost!.symbolicated], [CRASH, false]);
  assert.match(lost!.note!, new RegExp(`before the oldest install_app this session still tracks \\(only the last ${MAX_INSTALLS} are kept\\)`));
  assert.equal(known!.symbolicated, true);
});

test('a mapping read shared by two calls: one call aborted does not fail the other', async (t) => {
  clearMappingCache();
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-sym-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'mapping.txt');
  await writeFile(file, MAPPING + 'x.y -> z.z:\n'.repeat(50_000));
  const s = fakeSession('android', { ...emptyEnv(), name: 'dev', symbols: { android: file } });
  const first = new AbortController();
  const a = symbolicateCrashes(s, [{ text: CRASH }], { signal: first.signal, scrub: (x) => x });
  const b = symbolicateCrashes(s, [{ text: CRASH }], { signal: new AbortController().signal, scrub: (x) => x });
  await new Promise((r) => setImmediate(r));
  first.abort(new Error('first call aborted'));
  await assert.rejects(a, /first call aborted/);
  const [c] = await b;
  assert.equal(c!.symbolicated, true);
});
