import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { CommandNotAllowed, PathEscapeError } from '@apollo-run/security';
import { parseGfxinfo, parseLsLa, parseMeminfo } from '../android/app-data.js';
import { iosListAppData, iosReadAppData, isIosAppDataPath, parseLaunchctlPid, parseVmmapFootprintKb } from '../ios/app-data.js';
import { AppDataError } from '../types.js';
import { makeAndroid, makeIos, testTempDir } from './helpers.js';

const LS = `total 40
drwx------  6 u0_a190 u0_a190       4096 2024-05-01 12:00 .
drwxrwx--x 98 system  system        4096 2024-05-01 11:59 ..
drwxrws--x  2 u0_a190 u0_a190_cache 4096 2024-05-01 12:00 cache
drwxrws--x  2 u0_a190 u0_a190_cache 4096 2024-05-01 12:00 code_cache
drwxrwx--x  2 u0_a190 u0_a190       4096 2024-05-01 12:01 databases
lrwxrwxrwx  1 root    root            47 2024-05-01 12:00 lib -> /data/app/~~x==/com.example.app-1/lib/arm64
-rw-rw----  1 u0_a190 u0_a190        321 2024-05-01 12:02 my notes.txt
`;

test('parseLsLa lists entries without . and .., with types and sizes', () => {
  assert.deepEqual(parseLsLa(LS), [
    { name: 'cache', type: 'dir', size: null, modified: '2024-05-01 12:00' },
    { name: 'code_cache', type: 'dir', size: null, modified: '2024-05-01 12:00' },
    { name: 'databases', type: 'dir', size: null, modified: '2024-05-01 12:01' },
    { name: 'lib', type: 'link', size: 47, modified: '2024-05-01 12:00' },
    { name: 'my notes.txt', type: 'file', size: 321, modified: '2024-05-01 12:02' },
  ]);
  assert.deepEqual(parseLsLa('-rw-rw---- 1 u0_a190 u0_a190 812 2024-05-01 12:02 shared_prefs/auth.xml\n'), [
    { name: 'auth.xml', type: 'file', size: 812, modified: '2024-05-01 12:02' },
  ]);
});

const GFX = `Applications Graphics Acceleration Info:
Uptime: 1260930 Realtime: 1260930

** Graphics info for pid 4321 [com.example.app] **

Stats since: 1240930547196ns
Total frames rendered: 412
Janky frames: 23 (5.58%)
Janky frames (legacy): 41 (9.95%)
50th percentile: 7ms
90th percentile: 14ms
95th percentile: 19ms
99th percentile: 42ms
50th gpu percentile: 3ms
Number Missed Vsync: 4
Number High input latency: 0
`;

test('parseGfxinfo reads frames, janky share, percentiles and stats-since', () => {
  assert.deepEqual(parseGfxinfo(GFX), {
    totalFrames: 412, jankyFrames: 23, jankyPercent: 5.58, p50Ms: 7, p90Ms: 14, p95Ms: 19, p99Ms: 42, statsSince: '1240930547196',
  });
  assert.equal(parseGfxinfo('No process found for: com.example.app\n'), null);
});

const MEM = `Applications Memory Usage (in Kilobytes):
Uptime: 1261012 Realtime: 1261012

** MEMINFO in pid 4321 [com.example.app] **
                   Pss  Private  Private  SwapPss      Rss     Heap     Heap     Heap
                 Total    Dirty    Clean    Dirty    Total     Size    Alloc     Free
                ------   ------   ------   ------   ------   ------   ------   ------
  Native Heap    14823    14760        0        0    16420    22512    17110     3389
        TOTAL    98765    61230    20012        0   183456    35000    25000     5000

 App Summary
                       Pss(KB)                        Rss(KB)
                        ------                         ------
           Java Heap:     6800                          24000
           TOTAL PSS:    98765            TOTAL RSS:   183456       TOTAL SWAP PSS:        0
`;

test('parseMeminfo reads TOTAL PSS and RSS, falls back to the TOTAL row', () => {
  assert.deepEqual(parseMeminfo(MEM), { totalPssKb: 98765, rssKb: 183456 });
  assert.deepEqual(parseMeminfo('** MEMINFO in pid 1 [a.b] **\n        TOTAL    5000    1 2\n'), { totalPssKb: 5000, rssKb: null });
  assert.equal(parseMeminfo('No process found for: com.example.app\n'), null);
});

test('parseLaunchctlPid finds the UIKitApplication label', () => {
  const out = 'PID\tStatus\tLabel\n-\t0\tcom.apple.x\n81234\t0\tUIKitApplication:com.example.shop[3f2a][rb-legacy]\n9\t0\tUIKitApplication:com.example.shopper[1]\n';
  assert.equal(parseLaunchctlPid(out, 'com.example.shop'), 81234);
  assert.equal(parseLaunchctlPid(out, 'com.example.none'), null);
});

test('Android listAppData and appPerf run allowlisted run-as and dumpsys commands', async () => {
  const { driver, host } = makeAndroid();
  host.hooks.push((c) => {
    const line = c.args.join(' ');
    if (line.includes('run-as com.example.app ls -la .')) return { code: 0, stdout: LS, stderr: '' };
    if (line.includes('run-as com.release.app')) return { code: 1, stdout: '', stderr: 'run-as: package not debuggable: com.release.app\n' };
    if (line.includes('dumpsys gfxinfo com.example.app reset')) return { code: 0, stdout: GFX, stderr: '' };
    if (line.includes('dumpsys gfxinfo com.example.app')) return { code: 0, stdout: GFX.replace('412', '0').replace('23 (5.58%)', '0 (0.00%)'), stderr: '' };
    if (line.includes('dumpsys meminfo com.example.app')) return { code: 0, stdout: MEM, stderr: '' };
    return undefined;
  });
  assert.equal((await driver.listAppData('com.example.app', '.')).length, 5);
  await assert.rejects(driver.listAppData('com.release.app', '.'), (e: unknown) => e instanceof AppDataError && e.reason === 'not_debuggable');
  await assert.rejects(driver.listAppData('com.example.app', '../x'), CommandNotAllowed);
  const perf = await driver.appPerf('com.example.app', { reset: true });
  assert.equal(perf.frames?.totalFrames, 0);
  assert.deepEqual(perf.memory, { totalPssKb: 98765, rssKb: 183456 });
  assert.ok(host.adbCommands().some((c) => c.includes('dumpsys gfxinfo com.example.app reset')));
  driver.setLockedPackage('com.example.app');
  await assert.rejects(driver.appPerf('com.other.app'), CommandNotAllowed);
});

test('Android readAppData streams exec-out run-as cat after ls checks the file', async () => {
  const { driver, host } = makeAndroid();
  host.hooks.push((c) => {
    const line = c.args.join(' ');
    if (line.includes('ls -lad databases/app.db')) return { code: 0, stdout: '-rw-rw---- 1 u0_a1 u0_a1 6 2024-05-01 12:02 databases/app.db\n', stderr: '' };
    if (line.includes('ls -lad databases')) return { code: 0, stdout: 'drwxrwx--x 2 u0_a1 u0_a1 4096 2024-05-01 12:01 databases\n', stderr: '' };
    return undefined;
  });
  const read = driver.readAppData('com.example.app', 'databases/app.db', { maxBytes: 4 });
  await new Promise((r) => setTimeout(r, 10));
  const child = host.spawned.at(-1)!;
  assert.deepEqual(child.args.slice(-5), ['exec-out', 'run-as', 'com.example.app', 'cat', 'databases/app.db']);
  child.stdout.write(Buffer.from([0, 1, 2, 3, 4, 5]));
  const got = await read;
  assert.deepEqual([...got.data], [0, 1, 2, 3]);
  assert.equal(got.truncated, true);
  await assert.rejects(driver.readAppData('com.example.app', 'databases', { maxBytes: 4 }), (e: unknown) => e instanceof AppDataError && e.reason === 'not_a_file');
});

test('iOS data container reads stay inside the container', async () => {
  const root = testTempDir('apollo-ios-data-');
  const outside = testTempDir('apollo-ios-out-');
  mkdirSync(join(root, 'Library', 'Preferences'), { recursive: true });
  writeFileSync(join(root, 'Library', 'Preferences', 'com.example.shop.plist'), 'hello world');
  writeFileSync(join(outside, 'secret.txt'), 'nope');
  symlinkSync(join(outside, 'secret.txt'), join(root, 'escape.txt'));
  symlinkSync(outside, join(root, 'escapedir'));
  const listed = await iosListAppData(root, 'Library/Preferences');
  assert.deepEqual(listed.map((e) => [e.name, e.type, e.size]), [['com.example.shop.plist', 'file', 11]]);
  assert.deepEqual((await iosListAppData(root, '.')).map((e) => e.name), ['Library', 'escape.txt', 'escapedir']);
  const read = await iosReadAppData(root, 'Library/Preferences/com.example.shop.plist', 5);
  assert.equal(Buffer.from(read.data).toString(), 'hello');
  assert.equal(read.truncated, true);
  await assert.rejects(iosReadAppData(root, 'escape.txt', 100));
  await assert.rejects(iosReadAppData(root, 'escapedir/secret.txt', 100));
  await assert.rejects(iosListAppData(root, '../x'), CommandNotAllowed);
  await assert.rejects(iosReadAppData(root, 'missing.txt', 10), (e: unknown) => e instanceof AppDataError && e.reason === 'not_found');
});

test('iOS simulator appPerf: memory from the app process RSS, no frames', async () => {
  const { driver, host } = makeIos();
  host.hooks.push((c) => {
    if (c.file === 'xcrun' && c.args.includes('launchctl')) return { code: 0, stdout: '4242\t0\tUIKitApplication:com.example.app[ab][rb-legacy]\n', stderr: '' };
    if (c.file === 'ps') return { code: 0, stdout: ' 51234\n', stderr: '' };
    return undefined;
  });
  const perf = await driver.appPerf('com.example.app');
  assert.equal(perf.frames, null);
  assert.deepEqual(perf.memory, { totalPssKb: null, rssKb: 51234, footprintKb: null });
  assert.ok(perf.notes.some((n) => /overstates/.test(n)));
  assert.ok(perf.notes.some((n) => /not available on iOS/.test(n)));
  assert.ok(host.calls.some((c) => c.file === 'ps' && c.args.join(' ') === '-o rss= -p 4242'));
});

test('parseGfxinfo and parseMeminfo take the [pkg] block, not a :remote process', () => {
  const gfx = `Applications Graphics Acceleration Info:
** Graphics info for pid 4400 [com.example.app:remote] **
Stats since: 1ns
Total frames rendered: 9999
Janky frames: 999 (9.99%)
** Graphics info for pid 4321 [com.example.app] **
Stats since: 2ns
Total frames rendered: 10
Janky frames: 1 (10.00%)
50th percentile: 5ms
`;
  assert.equal(parseGfxinfo(gfx, 'com.example.app')?.totalFrames, 10);
  assert.equal(parseGfxinfo(gfx, 'com.example.app')?.statsSince, '2');
  assert.equal(parseGfxinfo(gfx, 'com.example.app:remote')?.totalFrames, 9999);
  assert.equal(parseGfxinfo(gfx, 'com.example.ap'), null);
  const mem = `** MEMINFO in pid 4321 [com.example.app] **
           TOTAL PSS:    111            TOTAL RSS:   222
** MEMINFO in pid 4400 [com.example.app:remote] **
           TOTAL PSS:    999            TOTAL RSS:   999
`;
  assert.deepEqual(parseMeminfo(mem, 'com.example.app'), { totalPssKb: 111, rssKb: 222 });
  assert.equal(parseMeminfo(mem, 'com.example.other'), null);
});

test('older Android formats: gfxinfo without a summary, meminfo TOTAL: and the TOTAL row', () => {
  // Android 5: per-frame profile data only.
  assert.equal(parseGfxinfo('** Graphics info for pid 1 [com.example.app] **\n\nProfile data in ms:\n\tDraw\tProcess\tExecute\n\t1.2\t3.4\t0.5\n', 'com.example.app'), null);
  // Android 6: summary without percentiles.
  assert.deepEqual(parseGfxinfo('** Graphics info for pid 1 [com.example.app] **\nTotal frames rendered: 50\nJanky frames: 5 (10.00%)\n', 'com.example.app'), {
    totalFrames: 50, jankyFrames: 5, jankyPercent: 10, p50Ms: null, p90Ms: null, p95Ms: null, p99Ms: null, statsSince: null,
  });
  // Android 8: App Summary TOTAL: (no TOTAL PSS / RSS).
  const m8 = `** MEMINFO in pid 7 [com.example.app] **
                   Pss  Private
                 Total    Dirty
        TOTAL    41000    30000
 App Summary
                       Pss(KB)
           Java Heap:     6800
               TOTAL:    40500       TOTAL SWAP PSS:        0
`;
  assert.deepEqual(parseMeminfo(m8, 'com.example.app'), { totalPssKb: 40500, rssKb: null });
  // Android 4: only the table's TOTAL row.
  assert.deepEqual(parseMeminfo('** MEMINFO in pid 7 [com.example.app] **\n        TOTAL     5000     4000\n', 'com.example.app'), { totalPssKb: 5000, rssKb: null });
});

const DIR_FILES = 'drwxrwx--x 2 u0_a1 u0_a1 4096 2024-05-01 12:01 files\n';

test('Android app data reads and listings do not follow a linked directory or a link out of the app data', async () => {
  const { driver, host } = makeAndroid();
  host.hooks.push((c) => {
    const line = c.args.join(' ');
    if (line.endsWith('ls -lad files')) return { code: 0, stdout: DIR_FILES, stderr: '' };
    if (line.endsWith('ls -lad files/out')) return { code: 0, stdout: 'lrwxrwxrwx 1 u0_a1 u0_a1 11 2024-05-01 12:01 files/out -> /sdcard/Download\n', stderr: '' };
    if (line.endsWith('ls -lad files/out/x.txt')) return { code: 0, stdout: '-rw-rw---- 1 u0_a1 u0_a1 5 2024-05-01 12:02 files/out/x.txt\n', stderr: '' };
    if (line.endsWith('ls -la files/out')) return { code: 0, stdout: '-rw-rw---- 1 u0_a1 u0_a1 5 2024-05-01 12:02 secret.txt\n', stderr: '' };
    return undefined;
  });
  await assert.rejects(driver.readAppData('com.example.app', 'files/out/x.txt', { maxBytes: 100 }), (e: unknown) => e instanceof AppDataError && /files\/out .*is a link/.test(e.message));
  await assert.rejects(driver.listAppData('com.example.app', 'files/out/sub'), (e: unknown) => e instanceof AppDataError && /is a link/.test(e.message));
  // The link itself lists as the link, not as its target's contents.
  assert.deepEqual((await driver.listAppData('com.example.app', 'files/out')).map((e) => [e.name, e.type]), [['out', 'link']]);
  assert.ok(!host.spawned.length, 'cat never ran');
  assert.ok(!host.adbCommands().some((c) => c.endsWith('ls -la files/out')));
});

test('Android readAppData refuses a directory holding one file (ls -lad lists the path itself)', async () => {
  const { driver, host } = makeAndroid();
  host.hooks.push((c) => {
    const line = c.args.join(' ');
    // A directory `files` holding the one file `files`: -lad shows the directory, not the child.
    if (line.includes('ls -lad files')) return { code: 0, stdout: 'drwxrwx--x 2 u0_a1 u0_a1 4096 2024-05-01 12:01 files\n', stderr: '' };
    if (line.includes('ls -lad cache/a.txt')) return { code: 0, stdout: '-rw-rw---- 1 u0_a1 u0_a1 5 2024-05-01 12:02 cache/b.txt\n', stderr: '' };
    if (line.endsWith('ls -lad cache')) return { code: 0, stdout: 'drwxrwx--x 2 u0_a1 u0_a1 4096 2024-05-01 12:01 cache\n', stderr: '' };
    return undefined;
  });
  await assert.rejects(driver.readAppData('com.example.app', 'files', { maxBytes: 100 }), (e: unknown) => e instanceof AppDataError && e.reason === 'not_a_file');
  await assert.rejects(driver.readAppData('com.example.app', 'cache/a.txt', { maxBytes: 100 }), (e: unknown) => e instanceof AppDataError && e.reason === 'not_a_file');
  assert.ok(!host.spawned.length, 'cat never ran');
  assert.ok(host.adbCommands().some((c) => c.includes('run-as com.example.app ls -lad files')));
});

test('Android readAppData takes error text on stdout (exec-out) as an error, not data', async () => {
  const { driver, host } = makeAndroid();
  host.hooks.push((c) => {
    if (c.args.join(' ').includes('ls -lad files/a.txt')) return { code: 0, stdout: '-rw-rw---- 1 u0_a1 u0_a1 4000 2024-05-01 12:02 files/a.txt\n', stderr: '' };
    if (c.args.join(' ').endsWith('ls -lad files')) return { code: 0, stdout: DIR_FILES, stderr: '' };
    return undefined;
  });
  const short = driver.readAppData('com.example.app', 'files/a.txt', { maxBytes: 4000 });
  await new Promise((r) => setTimeout(r, 10));
  const child = host.spawned.at(-1)!;
  child.stdout.write('cat: files/a.txt: Permission denied\n');
  child.exit(1);
  await assert.rejects(short, (e: unknown) => e instanceof AppDataError && /permission denied/.test(e.message));
  // Long enough to fill the read, yet error text.
  const long = driver.readAppData('com.example.app', 'files/a.txt', { maxBytes: 10 });
  await new Promise((r) => setTimeout(r, 10));
  host.spawned.at(-1)!.stdout.write('cat: files/a.txt: No such file or directory\n');
  host.spawned.at(-1)!.exit(1);
  await assert.rejects(long, (e: unknown) => e instanceof AppDataError && e.reason === 'not_found');
});

test('Android readAppData waits for stdout to drain after the process exits', async () => {
  const { driver, host } = makeAndroid();
  host.hooks.push((c) => {
    if (c.args.join(' ').includes('ls -lad files/a.txt')) return { code: 0, stdout: '-rw-rw---- 1 u0_a1 u0_a1 6 2024-05-01 12:02 files/a.txt\n', stderr: '' };
    if (c.args.join(' ').endsWith('ls -lad files')) return { code: 0, stdout: DIR_FILES, stderr: '' };
    return undefined;
  });
  const read = driver.readAppData('com.example.app', 'files/a.txt', { maxBytes: 100 });
  await new Promise((r) => setTimeout(r, 10));
  const child = host.spawned.at(-1)!;
  child.stdout.write('abc');
  // The exit is seen first; the last bytes still arrive before stdout ends.
  (child as unknown as { resolveExit(v: { code: number; signal: null }): void }).resolveExit({ code: 0, signal: null });
  await new Promise((r) => setTimeout(r, 5));
  child.stdout.end('def');
  assert.equal(Buffer.from((await read).data).toString(), 'abcdef');
});

test('iOS paths may hold spaces (Library/Application Support); . and .. segments are refused', async () => {
  assert.ok(isIosAppDataPath('Library/Application Support/Model.sqlite'));
  assert.ok(isIosAppDataPath('Documents/-leading dash.txt'));
  for (const bad of ['', '../x', 'a/../b', 'a/./b', 'a//b', '/abs', 'a\nb', 'a\u0000b']) assert.equal(isIosAppDataPath(bad), false, JSON.stringify(bad));
  const root = testTempDir('apollo-ios-space-');
  mkdirSync(join(root, 'Library', 'Application Support'), { recursive: true });
  writeFileSync(join(root, 'Library', 'Application Support', 'Model.sqlite'), 'SQLite');
  assert.deepEqual((await iosListAppData(root, 'Library/Application Support')).map((e) => e.name), ['Model.sqlite']);
  assert.equal(Buffer.from((await iosReadAppData(root, 'Library/Application Support/Model.sqlite', 100)).data).toString(), 'SQLite');
  await assert.rejects(iosListAppData(root, 'Library/../..'), CommandNotAllowed);
});

test('iOS reads refuse a FIFO without blocking', { skip: process.platform === 'win32' }, async () => {
  const root = testTempDir('apollo-ios-fifo-');
  const fifo = join(root, 'pipe');
  if (spawnSync('mkfifo', [fifo]).status !== 0) return;
  await assert.rejects(iosReadAppData(root, 'pipe', 100), (e: unknown) => e instanceof AppDataError && e.reason === 'not_a_file');
  assert.deepEqual((await iosListAppData(root, '.')).map((e) => [e.name, e.type]), [['pipe', 'other']]);
});

test('iOS files listing refuses a symlink in an intermediate directory that leaves the container', async () => {
  const root = testTempDir('apollo-ios-mid-');
  const outside = testTempDir('apollo-ios-mid-out-');
  mkdirSync(join(outside, 'deep'));
  writeFileSync(join(outside, 'deep', 'secret.txt'), 'nope');
  mkdirSync(join(root, 'Library'));
  symlinkSync(outside, join(root, 'Library', 'link'));
  await assert.rejects(iosListAppData(root, 'Library/link/deep'), PathEscapeError);
  await assert.rejects(iosReadAppData(root, 'Library/link/deep/secret.txt', 100), PathEscapeError);
  assert.deepEqual((await iosListAppData(root, 'Library')).map((e) => [e.name, e.type]), [['link', 'link']]);
});

test('parseVmmapFootprintKb reads the physical footprint with its unit', () => {
  assert.equal(parseVmmapFootprintKb('Process: X [1]\nPhysical footprint:         45.5M\nPhysical footprint (peak):  60.0M\n'), 46592);
  assert.equal(parseVmmapFootprintKb('Physical footprint:         512K\n'), 512);
  assert.equal(parseVmmapFootprintKb('Physical footprint:         1.5G\n'), 1572864);
  assert.equal(parseVmmapFootprintKb('nothing'), null);
});

test('iOS simulator appPerf prefers the vmmap footprint', async () => {
  const { driver, host } = makeIos();
  host.hooks.push((c) => {
    if (c.file === 'xcrun' && c.args.includes('launchctl')) return { code: 0, stdout: '4242\t0\tUIKitApplication:com.example.app[ab]\n', stderr: '' };
    if (c.file === 'ps') return { code: 0, stdout: ' 51234\n', stderr: '' };
    if (c.file === 'vmmap') return { code: 0, stdout: 'Physical footprint:         20M\n', stderr: '' };
    return undefined;
  });
  const perf = await driver.appPerf('com.example.app');
  assert.deepEqual(perf.memory, { totalPssKb: null, rssKb: 51234, footprintKb: 20480 });
  assert.ok(host.calls.some((c) => c.file === 'vmmap' && c.args.join(' ') === '--summary 4242'));
});
