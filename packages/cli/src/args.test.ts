// The shared argument parser: one clean line per problem, and a suggestion when a flag is close.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { UsageError, closest, editDistance, parseFlags, usageError, wantsHelp } from './args.js';

const OPTIONS = {
  platform: { type: 'string' },
  tag: { type: 'string', multiple: true },
  'record-video': { type: 'boolean' },
  'max-cost-usd': { type: 'string' },
  'max-actions': { type: 'string' },
  json: { type: 'boolean' },
  help: { type: 'boolean', short: 'h' },
} as const;

function problem(args: string[], allowPositionals = false): string {
  try {
    parseFlags({ args, options: OPTIONS, allowPositionals, strict: true });
  } catch (err) {
    assert.ok(err instanceof UsageError, String(err));
    return err.message;
  }
  return '';
}

test('editDistance: a swap of two neighbours is one edit', () => {
  assert.equal(editDistance('run', 'run'), 0);
  assert.equal(editDistance('rnu', 'run'), 1);
  assert.equal(editDistance('platfrom', 'platform'), 1);
  assert.equal(editDistance('tags', 'tag'), 1);
  assert.equal(editDistance('', 'list'), 4);
  assert.equal(editDistance('test', 'list'), 2);
});

test('closest: a likely typo or the only candidate the input starts; nothing when far', () => {
  const commands = ['init', 'doctor', 'run', 'list', 'devices', 'report', 'mcp', 'help', 'version'];
  assert.equal(closest('rnu', commands), 'run');
  assert.equal(closest('docter', commands), 'doctor');
  assert.equal(closest('devcies', commands), 'devices');
  assert.equal(closest('LIST', commands), 'list', 'case does not count');
  assert.equal(closest('dev', commands), 'devices', 'the only command it starts');
  assert.equal(closest('frobnicate', commands), undefined);
  assert.equal(closest('test', commands), undefined, 'two edits in four letters is not close');
  assert.equal(closest('x', commands), undefined);
  const flags = Object.keys(OPTIONS);
  assert.equal(closest('record', flags), 'record-video');
  assert.equal(closest('max', flags), undefined, 'starts two flags: no guess');
  assert.equal(closest('bogus', flags), undefined);
  assert.equal(closest('anything', []), undefined);
});

test('parseFlags returns what parseArgs does when the arguments are fine', () => {
  const { values, positionals } = parseFlags({ args: ['a.yaml', '--tag', 'x', '--tag=y', '--json', '--', '--not-a-flag'], options: OPTIONS, allowPositionals: true, strict: true });
  assert.deepEqual({ ...values }, { tag: ['x', 'y'], json: true });
  assert.deepEqual(positionals, ['a.yaml', '--not-a-flag']);
});

test('parseFlags: each problem is one line that names the flag as typed, never parseArgs\'s own text', () => {
  const cases: [string[], string][] = [
    [['--bogus'], 'unknown option "--bogus"'],
    [['--bogus=1'], 'unknown option "--bogus"'],
    [['-x'], 'unknown option "-x"'],
    [['--platfrom', 'ios'], 'unknown option "--platfrom". Did you mean "--platform"?'],
    [['--tags', 'a'], 'unknown option "--tags". Did you mean "--tag"?'],
    [['--record'], 'unknown option "--record". Did you mean "--record-video"?'],
    [['--JSON'], 'unknown option "--JSON". Did you mean "--json"?'],
    [['--platform'], '--platform needs a value'],
    [['--tag', 'a', '--tag'], '--tag needs a value'],
    [['--platform', '--json'], '--platform needs a value, got "--json" (for a value that starts with a dash, write --platform=--json)'],
    [['--json=yes'], '--json takes no value, got "yes"'],
    [['extra'], 'unexpected argument "extra"'],
    [['--json', 'extra', '--bogus'], 'unexpected argument "extra"'],
  ];
  for (const [args, message] of cases) {
    const got = problem(args);
    assert.equal(got, message, args.join(' '));
    assert.doesNotMatch(got, /\n|To specify|Unknown option '|Unexpected argument '/, args.join(' '));
  }
  assert.equal(problem(['--platform', '-'], true), '', 'a lone dash is a value');
  assert.equal(problem(['extra', '--bogus'], true), 'unknown option "--bogus"', 'positionals allowed: the flag is the problem');
});

test('wantsHelp: -h or --help anywhere before a --', () => {
  assert.equal(wantsHelp(['--help']), true);
  assert.equal(wantsHelp(['--bogus', 'x', '-h']), true);
  assert.equal(wantsHelp(['a.yaml', '--tag', 'x']), false);
  assert.equal(wantsHelp(['--', '--help']), false);
  assert.equal(wantsHelp(['--helpful', 'help']), false);
});

test('usageError: the command, the message, then where its help is; exit 2', () => {
  let text = '';
  const stderr = { write: (s: string) => (text += s) };
  assert.equal(usageError(stderr, 'run', 'unknown option "--bogus"'), 2);
  assert.equal(text, 'apollo-run run: unknown option "--bogus"\nRun "apollo-run run --help" for usage.\n');
  text = '';
  usageError(stderr, 'mcp install', '--client is required');
  assert.equal(text, 'apollo-run mcp install: --client is required\nRun "apollo-run mcp install --help" for usage.\n');
});
