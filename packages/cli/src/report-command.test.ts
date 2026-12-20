// `apollo-run report` through main(): the dir it serves, the URL it prints, Ctrl-C, and its errors.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { ReportServer, ServeReportOptions } from '@apollo-run/report-web';
import { USAGE, main, type CliDeps } from './main.js';

class Capture {
  text = '';
  write(s: string): void {
    this.text += s;
  }
}

function setup(t: { after(fn: () => void): void }) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'apollo-cli-report-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const signals = new EventEmitter();
  const stdout = new Capture();
  const stderr = new Capture();
  const served: ServeReportOptions[] = [];
  let closed = 0;
  const serveReport = async (opts: ServeReportOptions): Promise<ReportServer> => {
    served.push(opts);
    return {
      url: 'http://127.0.0.1:4321/?token=abc',
      host: '127.0.0.1',
      port: 4321,
      token: 'abc',
      close: async () => {
        closed += 1;
      },
    };
  };
  const deps = (over: Partial<CliDeps> = {}): Partial<CliDeps> => ({
    cwd: root,
    home: '',
    env: {},
    stdout,
    stderr,
    signals: signals as unknown as CliDeps['signals'],
    serveReport,
    ...over,
  });
  return { root, signals, stdout, stderr, served, closed: () => closed, deps };
}

/** Wait until `check` holds, giving main() turns of the event loop to get there. */
async function until(check: () => boolean): Promise<void> {
  for (let i = 0; i < 200 && !check(); i++) await new Promise((r) => setTimeout(r, 5));
  assert.ok(check(), 'condition never held');
}

test('report serves ./artifacts by default, prints the URL, and stops on Ctrl-C', async (t) => {
  const s = setup(t);
  mkdirSync(path.join(s.root, 'artifacts'));
  writeFileSync(path.join(s.root, 'artifacts', 'summary.json'), '{}');
  const done = main(['report'], s.deps());
  await until(() => s.stdout.text.includes('Ctrl-C'));
  assert.deepEqual(s.served, [{ dir: path.join(s.root, 'artifacts'), port: 0 }]);
  assert.match(s.stdout.text, /Open http:\/\/127\.0\.0\.1:4321\/\?token=abc/);
  assert.equal(s.closed(), 0, 'still serving');
  s.signals.emit('SIGINT', 'SIGINT');
  assert.equal(await done, 0);
  assert.equal(s.closed(), 1);
  assert.equal(s.signals.listenerCount('SIGINT'), 0, 'its signal listeners are removed');
  assert.equal(s.signals.listenerCount('SIGTERM'), 0);
});

test('report takes a dir relative to cwd and a --port', async (t) => {
  const s = setup(t);
  mkdirSync(path.join(s.root, 'out', 'run1'), { recursive: true });
  const done = main(['report', 'out/run1', '--port', '8123'], s.deps());
  await until(() => s.served.length === 1);
  assert.deepEqual(s.served, [{ dir: path.join(s.root, 'out', 'run1'), port: 8123 }]);
  s.signals.emit('SIGTERM', 'SIGTERM');
  assert.equal(await done, 0);
});

test('report without an artifacts dir says what to do and exits 2', async (t) => {
  const s = setup(t);
  assert.equal(await main(['report'], s.deps()), 2);
  assert.match(s.stderr.text, /no artifacts dir at .*artifacts\. Run "apollo-run run" first/);
  assert.equal(s.served.length, 0);
});

test('report refuses a bad --port, two dirs and unknown flags', async (t) => {
  const s = setup(t);
  mkdirSync(path.join(s.root, 'artifacts'));
  for (const args of [['--port', '0'], ['--port', '70000'], ['--port', 'x'], ['a', 'b'], ['--open']]) {
    s.stderr.text = '';
    assert.equal(await main(['report', ...args], s.deps()), 2, args.join(' '));
    assert.ok(s.stderr.text.length > 0, args.join(' '));
  }
  assert.equal(s.served.length, 0);
});

test('report --help prints its usage, and the main help lists the command', async (t) => {
  const s = setup(t);
  assert.equal(await main(['report', '--help'], s.deps()), 0);
  assert.match(s.stdout.text, /Usage: apollo-run report \[dir\] \[--port <n>\]/);
  assert.match(USAGE, /report \[dir\]/);
});

test('report says so when the viewer cannot start', async (t) => {
  const s = setup(t);
  mkdirSync(path.join(s.root, 'artifacts'));
  const code = await main(['report'], s.deps({ serveReport: async () => Promise.reject(new Error('EADDRINUSE')) }));
  assert.equal(code, 2);
  assert.match(s.stderr.text, /could not start the viewer: EADDRINUSE/);
});

test('report refuses a dir that is a file', async (t) => {
  const s = setup(t);
  writeFileSync(path.join(s.root, 'artifacts'), 'not a dir');
  assert.equal(await main(['report'], s.deps()), 2);
  assert.match(s.stderr.text, /no artifacts dir at/);
  assert.equal(s.served.length, 0);
});

test('report still exits 0 when closing the viewer fails', async (t) => {
  const s = setup(t);
  mkdirSync(path.join(s.root, 'artifacts'));
  const serveReport = async (): Promise<ReportServer> => ({
    url: 'http://127.0.0.1:1/?token=abc',
    host: '127.0.0.1',
    port: 1,
    token: 'abc',
    close: async () => Promise.reject(new Error('busy')),
  });
  const done = main(['report', '-h'], s.deps({ serveReport }));
  assert.equal(await done, 0, '-h prints the help');
  assert.match(s.stdout.text, /Usage: apollo-run report/);
  s.stdout.text = '';
  const run = main(['report'], s.deps({ serveReport }));
  await until(() => s.stdout.text.includes('Ctrl-C'));
  s.signals.emit('SIGINT', 'SIGINT');
  assert.equal(await run, 0);
  assert.match(s.stderr.text, /stopping the viewer: busy/);
});
