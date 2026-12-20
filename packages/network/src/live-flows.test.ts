import assert from 'node:assert/strict';
import { spawn, spawnSync } from 'node:child_process';
import { appendFileSync, chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { HOST_ADDON } from './faults.js';
import { LiveFlowReader, parseLiveFlow } from './live-flows.js';
import { secureConfdir } from './run-capture.js';

const here = path.dirname(fileURLToPath(import.meta.url));
const FAKE = path.join(here, 'test-support', 'fake-mitmdump.js');
const PARENT = path.join(here, 'test-support', 'mitmdump-parent.js');

const tmp = (t: { after(fn: () => void): void }): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-live-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

const line = (o: Record<string, unknown>): string => `${JSON.stringify(o)}\n`;

test('live flows: each read returns the lines finished since the last, redacted as a HAR; partial and bad lines wait or are counted', (t) => {
  const file = path.join(tmp(t), 'flows.jsonl');
  const reader = new LiveFlowReader(file);
  assert.deepEqual(reader.read().log.entries, [], 'no file yet');
  appendFileSync(file, line({ method: 'GET', url: 'https://api.example.com/a?access_token=s3cr3t&q=1', status: 200, startedMs: 1_700_000_000_000, durationMs: 12, requestBytes: 0, responseBytes: 5, contentType: 'application/json', faulted: false }));
  appendFileSync(file, '{"method":"POST","url":"https://api.example.com/hunter2-pw"');
  const first = reader.read({ scrub: (s) => s.replaceAll('hunter2-pw', '***') });
  assert.equal(first.log.entries.length, 1);
  assert.equal(first.log.entries[0]!.request.url, 'https://api.example.com/a?access_token=***&q=1', 'masked as in a run HAR');
  assert.equal(first.log.entries[0]!.response.status, 200);
  appendFileSync(file, ',"status":0,"startedMs":1700000000100,"durationMs":3,"requestBytes":null,"responseBytes":null,"contentType":null,"faulted":true}\nnot json\n');
  const second = reader.read({ scrub: (s) => s.replaceAll('hunter2-pw', '***') });
  assert.equal(second.log.entries.length, 1);
  assert.equal(second.log.entries[0]!.request.url, 'https://api.example.com/***');
  assert.deepEqual(second.log.entries[0]!.request.headers, [{ name: 'x-apollo-fault', value: '1' }], 'a faulted flow is marked');
  assert.equal(reader.skipped, 1);
  assert.deepEqual(reader.read().log.entries, []);
  assert.equal(parseLiveFlow('{"url":1}'), undefined);
});

test('live flows: one read catches up past 4 MiB, keeping only the last `keep` lines', (t) => {
  const file = path.join(tmp(t), 'flows.jsonl');
  const pad = 'x'.repeat(300);
  const count = 20_000; // about 7 MiB
  const text = Array.from({ length: count }, (_, i) => line({ method: 'GET', url: `https://api.example.com/${i}?p=${pad}`, status: 200, startedMs: 1_700_000_000_000 + i, durationMs: 1, requestBytes: 0, responseBytes: 0, contentType: null, faulted: false })).join('');
  assert.ok(Buffer.byteLength(text) > 4 * 1024 * 1024 + 1);
  writeFileSync(file, text);
  const reader = new LiveFlowReader(file);
  const entries = reader.read({}, 2000).log.entries;
  assert.equal(entries.length, 2000);
  assert.equal(new URL(entries[0]!.request.url).pathname, `/${count - 2000}`);
  assert.equal(new URL(entries[1999]!.request.url).pathname, `/${count - 1}`);
  assert.deepEqual(reader.read({}, 2000).log.entries, [], 'caught up');
  const all = new LiveFlowReader(file).read().log.entries;
  assert.equal(all.length, count, 'without keep, every line in one read');
});

test('a kept mitmproxy directory is made private: the directory 0700 and the CA key files 0600', (t) => {
  const dir = path.join(tmp(t), 'mitmproxy');
  mkdirSync(dir);
  chmodSync(dir, 0o755);
  writeFileSync(path.join(dir, 'mitmproxy-ca.pem'), 'KEY');
  chmodSync(path.join(dir, 'mitmproxy-ca.pem'), 0o644);
  writeFileSync(path.join(dir, 'mitmproxy-ca-cert.pem'), 'CERT');
  chmodSync(path.join(dir, 'mitmproxy-ca-cert.pem'), 0o644);
  secureConfdir(dir);
  assert.equal(statSync(dir).mode & 0o777, 0o700);
  assert.equal(statSync(path.join(dir, 'mitmproxy-ca.pem')).mode & 0o777, 0o600);
  assert.equal(statSync(path.join(dir, 'mitmproxy-ca-cert.pem')).mode & 0o777, 0o644, 'the public certificate is left as it is');
  assert.throws(() => secureConfdir(path.join(dir, 'mitmproxy-ca.pem')), /not a directory/);
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Start the parent with `command`, SIGKILL it once mitmdump is ready, and say whether mitmdump exits by itself. */
async function killParent(t: { after(fn: () => void): void }, command: string, commandArgs: string[], extraArgs: string[]): Promise<{ pid: number; exited: boolean }> {
  const parent = spawn(process.execPath, [PARENT, command, JSON.stringify(commandArgs), JSON.stringify(extraArgs), tmp(t)], { stdio: ['ignore', 'pipe', 'inherit'] });
  let pid = 0;
  t.after(() => {
    if (pid && alive(pid)) process.kill(pid, 'SIGKILL');
    parent.kill('SIGKILL');
  });
  pid = await new Promise<number>((resolve, reject) => {
    let out = '';
    parent.stdout.on('data', (d: Buffer) => {
      out += d.toString();
      const m = /READY (\d+)/.exec(out);
      if (m) resolve(Number(m[1]));
    });
    parent.once('exit', (code) => reject(new Error(`the parent exited (${code}) before mitmdump was ready: ${out}`)));
  });
  assert.ok(alive(pid));
  parent.kill('SIGKILL');
  for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100));
  return { pid, exited: !alive(pid) };
}

test('mitmdump started with a stdin pipe and the stdin watch exits when its parent is SIGKILLed (fake mitmdump)', async (t) => {
  const { exited } = await killParent(t, process.execPath, [FAKE], ['--set', 'apollo_watch_stdin=true']);
  assert.ok(exited, 'mitmdump did not outlive its parent');
});

test('mitmdump with the host addon exits when its parent is SIGKILLed (real mitmdump, when installed)', async (t) => {
  const probe = spawnSync('mitmdump', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip('mitmdump is not installed');
    return;
  }
  const dir = tmp(t);
  const { exited } = await killParent(t, 'mitmdump', [], ['-s', HOST_ADDON, '--set', `apollo_flows=${path.join(dir, 'flows.jsonl')}`, '--set', 'apollo_watch_stdin=true']);
  assert.ok(exited, 'mitmdump did not outlive its parent');
});
