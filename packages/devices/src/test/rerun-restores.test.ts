// A signal sent to the process group can end a command in the moment it starts, though the
// application handles the signal: what puts a setting back, or releases the device, is run again.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import test from 'node:test';
import { run } from '@apollo-run/security';
import { CleanupStack } from '../core/cleanup.js';
import { FakeHost, type RunCall } from '../testing/fakes.js';
import { makeAndroid, testTempDir } from './helpers.js';

const posix = { skip: process.platform === 'win32' };

/** A command that SIGHUP ends the first time it is started. */
const ENDS_ONCE = `
const fs = require('node:fs');
fs.appendFileSync(process.argv[1], '.');
if (fs.readFileSync(process.argv[1]).length === 1) { process.kill(process.pid, 'SIGHUP'); setInterval(() => {}, 1000); }
`;

function endsOnce() {
  const file = join(testTempDir('apollo-rerun-'), 'starts');
  return { start: () => run(process.execPath, ['-e', ENDS_ONCE, file]), starts: () => readFileSync(file, 'utf8').length };
}

/** From now on, the first command whose line matches is a real one that SIGHUP ends on its first start. */
function hangUpOn(host: FakeHost, match: RegExp) {
  const command = endsOnce();
  let used = false;
  host.hooks.unshift((call: RunCall) => {
    if (used || !match.test(call.args.join(' '))) return undefined;
    used = true;
    return command.start();
  });
  return command;
}

test('a cleanup entry runs a command that a stop signal ended again', posix, async () => {
  for (const how of ['runAll', 'runOne'] as const) {
    const command = endsOnce();
    const stack = new CleanupStack();
    const codes: number[] = [];
    stack.add('restore', async () => { codes.push((await command.start()).code); });
    if (how === 'runAll') assert.deepEqual(await stack.runAll(), []);
    else await stack.runOne('restore');
    assert.deepEqual([codes, command.starts()], [[0], 2], how);
  }
});

test('android: a setting is put back although SIGHUP ended the command once', posix, async () => {
  const host = new FakeHost();
  host.hooks.push((call) => (call.args.join(' ').endsWith('shell cmd uimode night') ? { code: 0, stdout: 'Night mode: no\n', stderr: '' } : undefined));
  const { driver } = makeAndroid({ host });
  await driver.start();
  await driver.perform({ type: 'set_appearance', mode: 'dark' });
  const restore = hangUpOn(host, /uimode night no$/);
  await driver.dispose();
  assert.equal(restore.starts(), 2);
});

test('android: the capture proxy is reset although SIGHUP ended the command once', posix, async () => {
  const { driver, host } = makeAndroid();
  await driver.start();
  await driver.attachProxy({ port: 8123 });
  const reset = hangUpOn(host, /settings put global http_proxy \S*:0\S*$/);
  await driver.detachProxy();
  assert.equal(reset.starts(), 2);
  await driver.dispose();
});

test('android: a failed attach resets the proxy although SIGHUP ended the command once', posix, async () => {
  const host = new FakeHost();
  host.hooks.push((call) => (/settings put global http_proxy 127\./.test(call.args.join(' ')) ? { code: 1, stdout: '', stderr: 'no' } : undefined));
  const { driver } = makeAndroid({ host });
  await driver.start();
  const reset = hangUpOn(host, /settings put global http_proxy \S*:0\S*$/);
  await assert.rejects(driver.attachProxy({ port: 8123 }));
  assert.equal(reset.starts(), 2);
  await driver.dispose();
});

test('android: the device is reset although SIGHUP ended a command once', posix, async () => {
  const { driver, host } = makeAndroid();
  await driver.start();
  const home = hangUpOn(host, /input keyevent \S*KEYCODE_HOME\S*$/);
  await driver.dispose({ reset: true });
  assert.equal(home.starts(), 2);
});
