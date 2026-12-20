/* eslint-disable no-control-regex -- these tests look for terminal escape sequences */
// What the CLI writes besides a command's own output (openspec/specs/ci-reporting, "Progress on
// stderr" and "Transient status line"; cli-setup, "Debug flag on every command"): when debug is
// on, how a debug line looks, and that colour and the status line are for a terminal only.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { MAX_DEBUG_LINE, createDebugLog, createRunOutput, debugRequested, fitColumns, plainLine } from './output.js';

/** A stream that keeps every write, and may say it is a terminal. */
class Stream {
  chunks: string[] = [];
  isTTY?: boolean;
  columns?: number;
  constructor(tty?: { columns?: number }) {
    if (tty) {
      this.isTTY = true;
      if (tty.columns !== undefined) this.columns = tty.columns;
    }
  }
  write(text: string): void {
    this.chunks.push(text);
  }
  get text(): string {
    return this.chunks.join('');
  }
}

const ERASE = '\r\u001b[2K';

/** What a terminal shows after `chunks`: an erase-line empties the current line, a newline ends it. */
function screen(chunks: readonly string[]): { lines: string[]; current: string } {
  const lines: string[] = [];
  let current = '';
  let rest = chunks.join('');
  while (rest.length) {
    if (rest.startsWith(ERASE)) {
      current = '';
      rest = rest.slice(ERASE.length);
      continue;
    }
    const ch = rest[0]!;
    rest = rest.slice(1);
    if (ch === '\n') {
      lines.push(current);
      current = '';
    } else {
      current += ch;
    }
  }
  return { lines, current };
}

test('debug is on with --debug before a "--", or with APOLLO_DEBUG set to 1 or true', () => {
  assert.equal(debugRequested(['run'], {}), false);
  assert.equal(debugRequested(['run', '--debug'], {}), true);
  assert.equal(debugRequested(['--debug', 'doctor'], {}), true);
  assert.equal(debugRequested(['run', 'a.yaml', '--tag', 'x', '--debug', '--quiet'], {}), true);
  assert.equal(debugRequested(['run', '--', '--debug'], {}), false, 'after "--" it is a path');
  assert.equal(debugRequested(['run', '--debugger', '-debug', 'debug'], {}), false);
  for (const on of ['1', 'true']) assert.equal(debugRequested(['run'], { APOLLO_DEBUG: on }), true, on);
  for (const off of ['', '0', 'false', 'no', 'yes', 'TRUE', ' 1']) assert.equal(debugRequested(['run'], { APOLLO_DEBUG: off }), false, JSON.stringify(off));
  assert.equal(debugRequested(['run'], { APOLLO_DEBUG: undefined }), false);
});

test('a debug line: "debug:", the time since the command started, the text; one line, no control character', () => {
  const err = new Stream();
  let now = 1000;
  const debug = createDebugLog(err, () => now);
  debug('workspace: /repo');
  now += 12_345.6;
  debug('line one\nline two\u001b[31m red \r\u0007 end');
  now += 3_600_000;
  debug(`long ${'x'.repeat(2000)}`);
  const lines = err.text.split('\n');
  assert.equal(lines[0], 'debug: +0.000s workspace: /repo');
  assert.equal(lines[1], 'debug: +12.346s line one line two red end');
  assert.match(lines[2]!, /^debug: \+3612\.346s long x+…$/);
  assert.equal(lines[2]!.length, 'debug: +3612.346s '.length + MAX_DEBUG_LINE);
  assert.equal(lines.length, 4, 'each call is one line');
  assert.doesNotMatch(err.text.replaceAll('\n', ''), /[\u0000-\u001f\u007f-\u009f]/);
  // The real clock: a time that only grows.
  const real = new Stream();
  const log = createDebugLog(real);
  log('a');
  log('b');
  const times = real.text.trim().split('\n').map((l) => Number(/^debug: \+(\d+\.\d{3})s /.exec(l)![1]));
  assert.ok(times[0]! >= 0 && times[1]! >= times[0]!);
});

test('plainLine and fitColumns: one line, cut to a length or to a terminal width', () => {
  assert.equal(plainLine('  a\tb\r\nc\u2028d\u009b1A  \u001b]0;title\u0007e \u001b[1;31mf\u001b[0m'), 'a b c d e f');
  assert.equal(plainLine('abcdef', 4), 'abc…');
  assert.equal(fitColumns('short', 10), 'short');
  assert.equal(fitColumns('exactly-10', 10), 'exactly-10');
  assert.equal(fitColumns('longer than ten', 10), 'longer th…');
  // A character that may be drawn wide counts as two columns: the cut line never wraps.
  assert.equal(fitColumns('日本語のテスト名', 8), '日本語…');
  assert.equal(fitColumns('日本語', 6), '日本語');
});

test('not a terminal: progress lines are plain lines, there is no status line and the streams are the caller\'s own', () => {
  const stdout = new Stream();
  const stderr = new Stream();
  const out = createRunOutput({ stdout, stderr, env: {} });
  assert.equal(out.stdout, stdout);
  assert.equal(out.stderr, stderr);
  assert.equal(out.progress?.color, false);
  assert.equal(out.progress?.status, undefined, 'no status line off a terminal: a step costs nothing');
  out.progress!.line('[1/2] a: started on emulator-5554 (android)');
  out.stderr.write('warning: something\n');
  out.close();
  assert.equal(stderr.text, '[1/2] a: started on emulator-5554 (android)\nwarning: something\n');
  assert.equal(stdout.text, '');
  assert.doesNotMatch(stderr.text, /[\u001b\r]/);
});

test('colour is for a terminal that did not opt out: NO_COLOR (non-empty) and TERM=dumb turn it off', () => {
  const on = (env: Record<string, string | undefined>, tty = true): boolean | undefined =>
    createRunOutput({ stdout: new Stream(), stderr: new Stream(tty ? {} : undefined), env }).progress?.color;
  assert.equal(on({}), true);
  assert.equal(on({ TERM: 'xterm-256color' }), true);
  assert.equal(on({ NO_COLOR: '' }), true, 'an empty NO_COLOR is not set');
  assert.equal(on({ NO_COLOR: '1' }), false);
  assert.equal(on({ NO_COLOR: 'true' }), false);
  assert.equal(on({ TERM: 'dumb' }), false);
  assert.equal(on({}, false), false, 'a pipe never gets colour');
  assert.equal(on({ FORCE_COLOR: '1' }, false), false);
  // stdout being a terminal does not matter: the progress lines go to stderr.
  assert.equal(createRunOutput({ stdout: new Stream({}), stderr: new Stream(), env: {} }).progress?.color, false);
});

test('--quiet: no progress output at all; --debug and TERM=dumb: progress lines but no status line', () => {
  const quiet = createRunOutput({ stdout: new Stream(), stderr: new Stream({}), env: {}, quiet: true });
  assert.equal(quiet.progress, undefined);
  const debug = createRunOutput({ stdout: new Stream(), stderr: new Stream({}), env: {}, debug: true });
  assert.equal(typeof debug.progress?.line, 'function');
  assert.equal(debug.progress?.status, undefined);
  assert.equal(debug.progress?.color, true);
  const dumb = createRunOutput({ stdout: new Stream(), stderr: new Stream({}), env: { TERM: 'dumb' } });
  assert.equal(dumb.progress?.status, undefined);
  // NO_COLOR is about colour: the status line stays.
  const plain = createRunOutput({ stdout: new Stream(), stderr: new Stream({}), env: { NO_COLOR: '1' } });
  assert.equal(typeof plain.progress?.status, 'function');
});

test('the status line on a terminal: erased before any other line is written, drawn again after, gone at the end', () => {
  const stdout = new Stream();
  const stderr = new Stream({ columns: 40 });
  const out = createRunOutput({ stdout, stderr, env: {} });
  const progress = out.progress!;
  progress.line('[1/2] a: started on emulator-5554 (android)');
  progress.status!('a step 1: Open the app');
  assert.deepEqual(screen(stderr.chunks), { lines: ['[1/2] a: started on emulator-5554 (android)'], current: 'a step 1: Open the app' });
  // A warning and a progress line while the status is shown: each is whole, the status follows them.
  out.stderr.write('warning: device emulator-5556 is quarantined\n');
  progress.line('[2/2] b: started on emulator-5556 (android)');
  progress.status!('a step 2: Tap Sign in | b step 1: Open the app and wait for the home screen to load');
  let shown = screen(stderr.chunks);
  assert.deepEqual(shown.lines, [
    '[1/2] a: started on emulator-5554 (android)',
    'warning: device emulator-5556 is quarantined',
    '[2/2] b: started on emulator-5556 (android)',
  ]);
  // Cut to the terminal's width less one, so it never wraps: a wrapped line could not be erased.
  assert.equal(shown.current, 'a step 2: Tap Sign in | b step 1: Open…');
  assert.equal(shown.current.length, 39);
  // The same status again writes nothing.
  const before = stderr.chunks.length;
  progress.status!('a step 2: Tap Sign in | b step 1: Open the app and wait for the home screen to load');
  assert.equal(stderr.chunks.length, before);
  // stdout is redirected here, so a write to it does not touch the terminal.
  out.stdout.write('exit code 0\n');
  assert.equal(stderr.chunks.length, before);
  assert.equal(stdout.text, 'exit code 0\n');
  // No test running: the line is erased; and close() leaves nothing behind.
  progress.status!(undefined);
  assert.equal(screen(stderr.chunks).current, '');
  progress.status!('b step 2: Tap Pay');
  out.close();
  shown = screen(stderr.chunks);
  assert.equal(shown.current, '');
  assert.equal(shown.lines.length, 3);
  // Only a carriage return and erase-line: the cursor never moves up, and nothing else is an escape.
  assert.equal(stderr.text.replaceAll(ERASE, '').match(/[\u001b\r]/), null);
});

test('the status line when stdout is the same terminal: a line written to stdout is whole too', () => {
  const stdout = new Stream({});
  const stderr = new Stream({ columns: 80 });
  const out = createRunOutput({ stdout, stderr, env: {} });
  out.progress!.status!('a step 1: Open the app');
  out.stdout.write('run  $0.01 / $20.00\n');
  // What the terminal got, in order, from both streams.
  assert.deepEqual(stderr.chunks, [`${ERASE}a step 1: Open the app`, ERASE, `${ERASE}a step 1: Open the app`]);
  assert.deepEqual(stdout.chunks, ['run  $0.01 / $20.00\n']);
  out.close();
  assert.equal(screen(stderr.chunks).current, '');
});

test('the status line waits for a line that is not finished', () => {
  const stderr = new Stream({ columns: 80 });
  const out = createRunOutput({ stdout: new Stream(), stderr, env: {} });
  out.progress!.status!('a step 1: Open the app');
  out.stderr.write('warning: half a line');
  assert.deepEqual(screen(stderr.chunks), { lines: [], current: 'warning: half a line' }, 'the status is not drawn onto an unfinished line');
  out.progress!.status!('a step 2: Tap Next');
  assert.equal(screen(stderr.chunks).current, 'warning: half a line', 'and a new status does not erase it');
  out.stderr.write(', now ended\n');
  assert.deepEqual(screen(stderr.chunks), { lines: ['warning: half a line, now ended'], current: 'a step 2: Tap Next' });
  out.close();
});
