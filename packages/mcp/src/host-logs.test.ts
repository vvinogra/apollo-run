import { test } from 'node:test';
import assert from 'node:assert/strict';
import { findCrashes, isAppLine, learnPids, maskTokens, mentionsApp, parseLogLine, selectLogLines } from './host-logs.js';

test('parseLogLine reads logcat threadtime, iOS compact and idevicesyslog lines', () => {
  assert.deepEqual(parseLogLine('12-15 21:00:00.123  1234  1250 E AndroidRuntime: boom'), { raw: '12-15 21:00:00.123  1234  1250 E AndroidRuntime: boom', head: '12-15 21:00:00.123  1234  1250 E AndroidRuntime: boom', pid: 1234, level: 'error', tag: 'AndroidRuntime' });
  const ios = parseLogLine('2026-12-15 21:00:00.123 Df Shop[812:1a2b] [com.example.shop:net] hello');
  assert.equal(ios.pid, 812);
  assert.equal(ios.process, 'Shop');
  assert.equal(ios.level, 'info');
  const sys = parseLogLine('Dec 15 21:00:00 iPhone Shop(CFNetwork)[812] <Error>: failed');
  assert.equal(sys.pid, 812);
  assert.equal(sys.process, 'Shop');
  assert.equal(sys.level, 'error');
  assert.deepEqual(parseLogLine('\tat x.y(Z.kt:1)'), { raw: '\tat x.y(Z.kt:1)', head: '\tat x.y(Z.kt:1)' });
});

test('mentionsApp matches the app id as a whole token only', () => {
  assert.equal(mentionsApp('Start proc 1:com.example.shop/u0a1', 'com.example.shop'), true);
  assert.equal(mentionsApp('ANR in com.example.shop.', 'com.example.shop'), true);
  assert.equal(mentionsApp('com.example.shopping started', 'com.example.shop'), false);
  assert.equal(mentionsApp('com.example.shop.debug started', 'com.example.shop'), false);
  assert.equal(mentionsApp('xcom.example.shop', 'com.example.shop'), false);
});

test('learnPids finds Android Start proc, crash Process and iOS RunningBoard ids', () => {
  const lines = [
    'I ActivityManager: Start proc 77:com.example.shop/u0a1 for activity',
    'E AndroidRuntime: Process: com.example.shop, PID: 78',
    'Df runningboardd[1:2] [app<application.com.example.shop.12345.67890(501)>:79] state',
    'Start proc 80:com.example.shopping/u0a2',
  ].map(parseLogLine);
  assert.deepEqual([...learnPids(lines, 'com.example.shop')].sort(), [77, 78, 79]);
});

test('findCrashes collects a report across interleaved lines and stops at the next report', () => {
  const lines = [
    '12-15 21:00:00.1  5  5 E AndroidRuntime: FATAL EXCEPTION: main',
    '12-15 21:00:00.1  6  6 I Other: noise',
    '12-15 21:00:00.1  5  5 E AndroidRuntime: java.lang.NullPointerException',
    '12-15 21:00:00.1  7  7 E ActivityManager: ANR in com.x',
    '12-15 21:00:00.1  7  7 E ActivityManager: Reason: input dispatching timed out',
  ].map(parseLogLine);
  const reports = findCrashes(lines, () => true);
  assert.equal(reports.length, 2);
  assert.deepEqual(reports[0]!.map((l) => l.raw.replace(/^.*: /, '')), ['main', 'java.lang.NullPointerException']);
  assert.equal(reports[1]!.length, 2);
  assert.equal(findCrashes(lines, (r) => r.some((l) => isAppLine(l, { appId: 'com.x', pids: new Set(), processes: new Set() }))).length, 1);
});

test('maskTokens masks auth values, JWTs and secret-named keys, and leaves ordinary text', () => {
  assert.equal(maskTokens('Authorization: Bearer abcdefgh12345'), 'Authorization: *** ***');
  assert.equal(maskTokens('{"access_token":"s3cr3t-value","user":"ada"}'), '{"access_token":"***","user":"ada"}');
  assert.equal(maskTokens('login password=hunter2 ok'), 'login password=*** ok');
  assert.equal(maskTokens('jwt eyJhbGciOiJIUzI1.eyJzdWIiOiIx.abc_def'), 'jwt ***');
  assert.equal(maskTokens('Start proc 123:com.example.shop/u0a12 for activity'), 'Start proc 123:com.example.shop/u0a12 for activity');
  assert.equal(maskTokens('Process: com.example.shop, PID: 4242'), 'Process: com.example.shop, PID: 4242');
});

test('selectLogLines keeps continuation lines with their line, applies maxLines from the end, and cuts long lines', () => {
  const raw = [
    '12-15 21:00:00.1  5  5 I Shop: a',
    '\tcontinued a',
    '12-15 21:00:00.1  6  6 I Other: b',
    '\tcontinued b',
    '12-15 21:00:00.1  5  5 I Shop: ' + 'x'.repeat(2000),
  ];
  const filter = { appId: 'com.example.shop', pids: new Set([5]), processes: new Set<string>() };
  const r = selectLogLines(raw, { since: 'session', scope: 'app', maxLines: 2 }, filter, (t) => t, false);
  assert.equal(r.matched, 3);
  assert.equal(r.truncated, true);
  assert.deepEqual(r.warnings, ['1 earlier matching line not returned: raise limit (this call: 2, at most 2000), or narrow with match or minLevel']);
  assert.deepEqual(selectLogLines(raw, { since: 'session', scope: 'app', maxLines: 3 }, filter, (t) => t, false).warnings, [], 'nothing left out, nothing to say');
  assert.match(selectLogLines(raw, { since: 'session', scope: 'app', maxLines: 3 }, filter, (t) => t, true).warnings.join('; '), /^the log before the last 4 MiB of this window was not read: read a shorter window/);
  assert.equal(r.lines[0], '\tcontinued a');
  assert.ok(r.lines[1]!.length <= 1001);
});

test('maskTokens masks a quoted value whole and stays fast on hostile lines', () => {
  assert.equal(maskTokens('{"password": "correct horse battery", "user": "ada"}'), '{"password": "***", "user": "ada"}');
  assert.equal(maskTokens('user=password=hunter2 ok'), 'user=password=*** ok');
  assert.equal(maskTokens('{"password":"a\\"b c","x":1}'), '{"password":"***","x":1}');
  assert.equal(maskTokens('footprint=12 otp=123456'), 'footprint=12 otp=***');
  for (const line of ['cart.total.token.'.repeat(480), 'token'.repeat(1600), 'a'.repeat(8192), `password=${'x'.repeat(8000)}`, '-eyJ'.repeat(2048), 'eyJ'.repeat(2730)]) {
    const t0 = performance.now();
    maskTokens(line);
    parseLogLine(`12-15 21:00:00.123  1  1 I ${' '.repeat(8000)}`);
    assert.ok(performance.now() - t0 < 200, `masking ${line.slice(0, 20)}... took ${performance.now() - t0} ms`);
  }
});

test('selectLogLines on a 4 MiB window of hostile lines returns in well under a second per MiB', () => {
  const lines = Array.from({ length: 512 }, (_, i) => `12-15 21:00:00.1  5  5 I Shop: ${(i % 3 === 2 ? 'token="\\' : i % 2 ? '-eyJ' : 'a.token.').repeat(2000)}`);
  const filter = { appId: 'com.example.shop', pids: new Set([5]), processes: new Set<string>() };
  const t0 = performance.now();
  selectLogLines(lines, { since: 'session', scope: 'app', maxLines: 200 }, filter, (t) => t, false);
  assert.ok(performance.now() - t0 < 3000, `took ${performance.now() - t0} ms`);
});

test('the redactor sees the whole line before it is cut', () => {
  const secret = 'hunter2SuperSecretValue';
  const line = `12-15 21:00:00.1  5  5 I Shop: ${'x'.repeat(8180)}${secret}`;
  const filter = { appId: 'com.example.shop', pids: new Set([5]), processes: new Set<string>() };
  const r = selectLogLines([line], { since: 'session', scope: 'app', maxLines: 1 }, filter, (t) => t.split(secret).join('***'), false);
  assert.doesNotMatch(r.lines[0]!, /hunter/);
});

test('HostLogCapture.readRange leaves out a line the offset falls inside and one still being written; learn scans in chunks', async () => {
  const { HostLogCapture } = await import('./host-logs.js');
  const { appendFile } = await import('node:fs/promises');
  let file = '';
  const driver = {
    device: { id: 'emulator-5554', platform: 'android' },
    startLogCapture: async (p: string) => {
      file = p;
      await appendFile(p, '12-15 21:00:00.1  1  1 I ActivityManager: Start proc 77:com.example.shop/u0a1\n');
    },
    stopLogCapture: async () => {},
  } as unknown as import('@apollo-run/devices').Driver;
  const capture = await HostLogCapture.start(driver, new AbortController().signal);
  assert.equal(capture.unavailable, undefined);
  await appendFile(file, 'second line\nthird li');
  const mid = 85; // inside "second line"
  const r = await capture.readRange(mid, await capture.size());
  assert.deepEqual(r.lines, []);
  const all = await capture.readRange(0, await capture.size());
  assert.equal(all.lines.length, 2);
  assert.deepEqual(all.offsets, [0, 78]);
  await capture.learn('com.example.shop');
  assert.deepEqual([...capture.learned.pids], [77]);
  await capture.stop(driver);
  await assert.rejects(import('node:fs/promises').then((fs) => fs.stat(file)));
});

test('HostLogCapture.start never rejects when the driver throws at once', async () => {
  const { HostLogCapture } = await import('./host-logs.js');
  const driver = {
    device: { id: 'x', platform: 'android' },
    startLogCapture: () => {
      throw new Error('boom');
    },
  } as unknown as import('@apollo-run/devices').Driver;
  const capture = await HostLogCapture.start(driver, new AbortController().signal);
  assert.match(capture.unavailable ?? '', /boom/);
  await capture.stop(driver);
});

test('learning stays linear on long lines, forgets a reused pid, and skips a line longer than a chunk', async () => {
  const { HostLogCapture, learnApp, MAX_LOG_READ_BYTES } = await import('./host-logs.js');
  const hostile = '<application.com.example.shop.'.repeat(40_000); // ~1.2 MB, no '>'
  const t0 = performance.now();
  learnApp([parseLogLine(hostile)], 'com.example.shop', new Set(), new Set());
  assert.ok(performance.now() - t0 < 500, `took ${performance.now() - t0} ms`);

  const pids = new Set([77]);
  learnApp(['Start proc 77:com.other.app/u0a9 for service'].map(parseLogLine), 'com.example.shop', pids, new Set());
  assert.deepEqual([...pids], []);

  const { appendFile } = await import('node:fs/promises');
  let file = '';
  const driver = {
    device: { id: 'emulator-5554', platform: 'android' },
    startLogCapture: async (p: string) => {
      file = p;
      await appendFile(p, 'x'.repeat(MAX_LOG_READ_BYTES + 1000) + '\nStart proc 7:com.example.shop/u0a1\n');
    },
    stopLogCapture: async () => {},
  } as unknown as import('@apollo-run/devices').Driver;
  const capture = await HostLogCapture.start(driver, new AbortController().signal);
  await capture.learn('com.example.shop');
  assert.deepEqual([...capture.learned.pids], [7]);
  assert.equal(capture.learned.scanned, await capture.size());
  await capture.stop(driver);
  assert.ok(file);
});

test('maskTokens masks a long quoted secret to its closing quote, and an unclosed one to the end of the line', () => {
  const long = 'q'.repeat(2000);
  assert.equal(maskTokens(`{"refresh_token":"${long}","user":"ada"}`), '{"refresh_token":"***","user":"ada"}');
  assert.equal(maskTokens(`{"refresh_token":"${long}`), '{"refresh_token":"***');
  assert.equal(maskTokens(`token='${long}\nnext line`), "token='***\nnext line");
  assert.equal(maskTokens(`password=${'x'.repeat(3000)} done`), 'password=*** done');
  assert.equal(maskTokens('{"password":"***"}'), '{"password":"***"}');
  const t0 = performance.now();
  maskTokens(`${'token="\\'.repeat(1000)}${'"a'.repeat(2000)}`);
  maskTokens(`token="${'\\'.repeat(8000)}`);
  assert.ok(performance.now() - t0 < 200, `took ${performance.now() - t0} ms`);
});

test('selectLogLines gives each crash the log offset of its first line', () => {
  const P = '12-15 21:00:00.123  4242  4242 E AndroidRuntime: ';
  const lines = ['12-15 21:00:00.1  5  5 I Shop: hello', `${P}FATAL EXCEPTION: main`, `${P}Process: com.example.shop, PID: 4242`];
  const r = selectLogLines(lines, { since: 'session', scope: 'all', maxLines: 10 }, undefined, (t) => t, false, [0, 40, 90]);
  assert.equal(r.crashes[0]!.offset, 40);
  assert.equal(selectLogLines(lines, { since: 'session', scope: 'all', maxLines: 10 }, undefined, (t) => t, false).crashes[0]!.offset, undefined);
});
