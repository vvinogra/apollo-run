/**
 * What the iOS driver makes of a field after typing into it (drivers/ios/apollo-ios-test/TypedText.swift).
 * The rule is kept free of UIKit and XCTest, so the host's Swift compiler builds it here; the driver
 * around it needs a simulator.
 */
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { testTempDir } from './helpers.js';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const rule = join(root, 'drivers/ios/apollo-ios-test/TypedText.swift');
const front = join(root, 'drivers/ios/unit-tests/typed-text/main.swift');

/** [what happened, the field before, the typed text, the field after, "<outcome> <arrived> <cutOff> <rest>"] */
type Case = readonly [string, string, string, string, string];

const CASES: readonly Case[] = [
  ['the text arrived in an empty field', '', 'qa@example.com', 'qa@example.com', 'whole 0 false '],
  ['appended to old text', 'hello', ' world', 'hello world', 'whole 0 false '],
  ['typed in the middle of old text', 'hed', 'llo wor', 'hello word', 'whole 0 false '],
  ['typed over a selection', 'old value', 'new', 'new', 'whole 0 false '],
  ['typed over part of the text', 'say hello now', 'bye', 'say bye now', 'whole 0 false '],
  ['the keyboard capitalised the first letter', '', 'hello', 'Hello', 'whole 0 false '],
  ['a key was lost', '', 'qa@example.com', 'q@example.com', 'missing 13 false '],
  ['the first keys were lost within a word', '', 'hello', 'llo', 'missing 3 false '],
  ['a composer sent the first line on return', '', 'see you\nat noon', 'at noon', 'changed 0 false '],
  ['a composer with a draft sent it too', 'hey ', 'see you\nat noon', 'at noon', 'changed 0 false '],
  ['a tag field took the first tag at the comma', '', 'red, green', ' green', 'changed 0 false '],
  ['a tag field took the first tag at the space', '', 'swift ios', 'ios', 'changed 0 false '],
  ['a space-tag field lost a key in the last tag', '', 'red green blue', 'blu', 'missing+taken 3 false '],
  ['a comma-tag field lost a key in the last tag', '', 'red, green, blue', ' ble', 'missing+taken 4 false '],
  ['a comma at the end does not hide the last tag', '', 'red, blue,', 'blu', 'missing+taken 3 false '],
  ['a length limit kept words that also end the text', '', 'New York, New York', 'New York', 'missing+taken 8 true '],
  ['a comma-tag field kept the space after the last tag', '', 'urgent, ', ' ', 'changed 0 false '],
  ['and after the last of two tags', '', 'red, blue, ', ' ', 'changed 0 false '],
  ['a comma-tag field lost the whole last tag', '', 'red, blue', ' ', 'missing+taken 1 false '],
  ['a composer holds a second line that starts like the first', '', 'see you soon\nsee you', 'see you', 'changed 0 false '],
  ['a composer holds a second line like the first', '', 'on my way\non my way', 'on my way', 'changed 0 false '],
  ['a tag field holds a last tag like the first', '', 'new york, boston, new york', 'new york', 'missing+taken 8 true '],
  ['a CR LF was kept as a line feed', '', 'see you\r\nat noon', 'see you\nat noon', 'whole 0 false '],
  ['a composer sent the first line on CR LF', '', 'see you\r\nat noon', 'at noon', 'changed 0 false '],
  ['a key was lost in a text with CR LF', '', 'milk\r\neggs', 'milk\negs', 'missing 8 false '],
  ['a key was lost in a text with line breaks', '', 'milk\neggs\n', 'milk\negs\n', 'missing 9 false '],
  ['return means done: only the line break is gone', '', 'query\n', 'query', 'missing+breaks 5 false '],
  ['blank lines were dropped', '', 'a\n\nb', 'a\nb', 'missing+breaks 3 false '],
  ['a key was lost after old text', 'hello', ' world', 'hello wrld', 'missing 5 false hello'],
  ['a key was lost in the middle of old text', 'ab-yz', 'mnop', 'ab-moyz', 'missing 2 false ab-yz'],
  ['a key was lost, capitalised', '', 'hello', 'Hllo', 'missing 4 false '],
  ['only the start arrived', '', 'ABCDEFGHIJ', 'ABCDEF', 'missing 6 true '],
  ['only the start arrived after old text', 'abc', 'defghij', 'abcdef', 'missing 3 true abc'],
  ['only trailing spaces are gone: a field that trims', '', 'john  ', 'john', 'missing 4 false '],
  ['two keys arrived in the wrong order', '', 'abcdef', 'acbdef', 'reordered 6 false '],
  ['the wrong order after old text', 'x', 'abc', 'xacb', 'reordered 3 false x'],
  ['a mask formatted the digits', '', '1234567890', '(123) 456-7890', 'changed 0 false '],
  ['autocorrect changed a word', '', 'dont', "don't", 'changed 0 false '],
  ['nothing arrived, which is said', 'abc', 'xyz', 'abc', 'changed+same 0 false '],
  ['the field emptied itself', 'abc', 'xyz', '', 'changed 0 false '],
  ['the app put something else there', '', 'query', 'Results for you', 'changed 0 false '],
  ['the app cut old text', 'hello', 'x', 'hel', 'changed 0 false '],
];

/** [what happened, length before, typed length, length after, result] */
const SECURE: readonly (readonly [string, number, number, number, string])[] = [
  ['the password arrived', 0, 8, 8, 'whole 0 false '],
  ['a key was lost', 0, 8, 7, 'missing 7 false '],
  ['appended to what was there', 3, 8, 11, 'whole 0 false '],
  ['the field dropped its old text when typing started', 3, 8, 8, 'whole 0 false '],
  ['fewer characters than were typed', 3, 8, 6, 'missing 6 false '],
  ['nothing arrived, which is said', 3, 8, 3, 'changed+same 0 false '],
  ['nothing arrived in a field that held as much', 8, 8, 8, 'changed+same 0 false '],
  ['nothing arrived in a field that held more', 10, 4, 10, 'changed+same 0 false '],
  ['the field emptied itself, which reads the same', 0, 8, 0, 'changed+same 0 false '],
];

/** The built front end, or why it cannot be built on this machine. */
function build(t: TestContext): string | undefined {
  const version = spawnSync('swiftc', ['--version'], { encoding: 'utf8', timeout: 60_000 });
  if (version.error || version.status !== 0) {
    t.skip('no usable swiftc on this machine');
    return undefined;
  }
  const dir = testTempDir('apollo-swift-typed-');
  const binary = join(dir, 'typed-text');
  const built = spawnSync('swiftc', [rule, front, '-module-cache-path', join(dir, 'module-cache'), '-o', binary], { encoding: 'utf8', timeout: 300_000, cwd: dir });
  assert.equal(built.status, 0, `swiftc failed: ${built.error?.message ?? built.stderr}`);
  return binary;
}

const run = (binary: string, args: string[]): string[] => {
  const r = spawnSync(binary, args, { encoding: 'utf8', timeout: 60_000 });
  assert.equal(r.status, 0, r.stderr);
  return r.stdout.split('\n').slice(0, -1);
};

test('iOS typed text: what counts as lost or reordered keys, and what is the app\'s doing', (t) => {
  const binary = build(t);
  if (!binary) return;
  const got = run(binary, CASES.flatMap(([, before, typed, after]) => [before, typed, after]));
  CASES.forEach(([what, , , , want], i) => assert.equal(got[i], want, what));
  const secure = run(binary, ['--secure', ...SECURE.flatMap(([, before, typed, after]) => [String(before), String(typed), String(after)])]);
  SECURE.forEach(([what, , , , want], i) => assert.equal(secure[i], want, what));
});

/** [what is left after deleting everything, the kind of field, the text left, is it empty] */
const CLEARED: readonly (readonly [string, 'one-line' | 'multiline', string, boolean])[] = [
  ['nothing', 'one-line', '', true],
  ['the empty line of a web editor', 'multiline', '\n', true],
  ['a character', 'multiline', 'a', false],
  ['two line breaks', 'multiline', '\n\n', false],
  ['a line break in a one-line field', 'one-line', '\n', false],
];

test('iOS typed text: what counts as an emptied field', (t) => {
  const binary = build(t);
  if (!binary) return;
  const got = run(binary, ['--cleared', ...CLEARED.flatMap(([, kind, left]) => [kind, left])]);
  CLEARED.forEach(([what, , , want], i) => assert.equal(got[i], String(want), what));
});

/** [what ends a stretch, the kind of field, the text, how many characters are checked before it] */
const CHECKED: readonly (readonly [string, 'one-line' | 'multiline', string, number])[] = [
  ['nothing does', 'one-line', 'user@example.com', 16],
  ['a tab', 'one-line', 'user\tpassword', 4],
  ['a tab in a multiline field too', 'multiline', 'a\tb', 1],
  ['a line break submits a one-line field', 'one-line', 'user\npassword', 4],
  ['and is text in a multiline one', 'multiline', 'see you\nat noon', 15],
  ['a delete', 'one-line', 'abc\bde', 3],
  ['a forward delete', 'multiline', 'abc\u007f', 3],
  ['a key at the start', 'one-line', '\tpassword', 0],
];

test('iOS typed text: how far a text can be checked in one field', (t) => {
  const binary = build(t);
  if (!binary) return;
  const got = run(binary, ['--checked', ...CHECKED.flatMap(([, kind, text]) => [kind, text])]);
  CHECKED.forEach(([what, , , want], i) => assert.equal(got[i], String(want), what));
});
