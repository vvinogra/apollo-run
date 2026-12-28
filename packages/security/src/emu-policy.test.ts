import { test } from 'node:test';
import assert from 'node:assert/strict';
import { CommandNotAllowed } from './adb-policy.js';
import { assertVirtualSceneImagePath, emuConsoleArgs, isEmulatorSerial } from './emu-policy.js';

test('allows the fixed console shapes on emulators', () => {
  for (const args of [
    ['finger', 'touch', '1'], ['finger', 'touch', '10'], ['finger', 'remove'],
    ['network', 'speed', 'edge'], ['network', 'speed', 'full'], ['network', 'delay', 'umts'], ['network', 'delay', 'none'],
    ['network', 'status'],
    ['virtualscene-image', 'wall', '/tmp/qr.png'], ['virtualscene-image', 'table', '/home/ci/a_b-c.JPG'],
    ['virtualscene-image', 'wall', 'C:\\work\\qr.jpeg'],
    // No path: the default image again.
    ['virtualscene-image', 'wall'],
  ]) {
    assert.deepEqual(emuConsoleArgs('emulator-5554', args), ['emu', ...args], args.join(' '));
  }
});

test('refuses other console commands and operands', () => {
  for (const args of [
    [], ['kill'], ['avd', 'snapshot', 'save', 'x'], ['finger', 'touch', '0'], ['finger', 'touch', '11'], ['finger', 'touch', '1', '2'],
    ['finger', 'touch', '1; kill'], ['network', 'speed', '14.4'], ['network', 'speed', 'lte', 'extra'], ['network', 'delay', 'lte'],
    ['network', 'capture', 'start', '/tmp/x'], ['virtualscene-image', 'ceiling', '/tmp/qr.png'],
    ['virtualscene-image'], ['virtualscene-image', 'table'], ['virtualscene-image', 'ceiling'], ['virtualscene-image', 'wall', ''],
    ['virtualscene-image', 'wall', 'qr.png'], ['virtualscene-image', 'wall', '/tmp/my qr.png'], ['virtualscene-image', 'wall', '/tmp/qr.gif'],
    ['virtualscene-image', 'wall', '/tmp/../etc/qr.png'], ['virtualscene-image', 'wall', '/tmp/q"r.png'],
    ['virtualscene-image', 'wall', '/tmp/qr.png\nkill'],
    ['virtualscene-image', 'wall', '//evil.host/share/x.png'], ['virtualscene-image', 'wall', '\\\\evil.host\\share\\x.png'],
    ['virtualscene-image', 'wall', 'C://evil/x.png'], ['virtualscene-image', 'wall', 'C:/a:b.png'], ['virtualscene-image', 'wall', '/tmp//x.png'],
    ['virtualscene-image', 'wall', '/tmp/q\u2028r.png'], ['virtualscene-image', 'wall', '/tmp/q\u00a0r.png'],
  ]) {
    assert.throws(() => emuConsoleArgs('emulator-5554', args), CommandNotAllowed, JSON.stringify(args));
  }
});

test('console commands need an emulator serial', () => {
  assert.equal(isEmulatorSerial('emulator-5554'), true);
  for (const serial of ['R58M12345', '192.168.1.5:5555', 'emulator-', 'emulator-5554 ', 'xemulator-5554']) {
    assert.equal(isEmulatorSerial(serial), false, serial);
    assert.throws(() => emuConsoleArgs(serial, ['finger', 'touch', '1']), /need an emulator/);
  }
});

test('virtual scene image paths', () => {
  assert.equal(assertVirtualSceneImagePath('/a/b.png'), '/a/b.png');
  assert.throws(() => assertVirtualSceneImagePath('/a/b.png;rm'), CommandNotAllowed);
});
