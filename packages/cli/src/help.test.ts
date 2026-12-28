// The CLI's help pages, its usage errors and what the entry loads: `apollo-run --help` is short,
// every command has its own page, a mistyped command or flag is one clean line with a suggestion,
// and none of that loads the runner, the device drivers or the MCP server.
import { test, type TestContext } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { promisify } from 'node:util';
import { CLIENT_IDS } from '@apollo-run/mcp';
import { ALLOW_NAMES, MAX_SHARDS } from '@apollo-run/runner';
import { MAX_RETRIES } from '@apollo-run/spec';
import { ALLOW_FLAG_NAMES } from './allow.js';
import {
  ALLOW_NAMES_HELP,
  HOST_ONLY_ALLOW_NAMES,
  COMMANDS,
  DEVICES_USAGE,
  DOCS_URL,
  DOCTOR_USAGE,
  ENVIRONMENT_HELP,
  ENVIRONMENT_SUMMARY,
  HELP_TOPICS,
  HELP_TOPIC_NAMES,
  INIT_USAGE,
  ISSUES_URL,
  LIST_USAGE,
  MCP_CLIENTS_HELP,
  MCP_INSTALL_USAGE,
  MCP_SERVE_USAGE,
  MCP_UNINSTALL_USAGE,
  MCP_USAGE,
  REPORT_USAGE,
  RUN_USAGE,
  USAGE,
} from './help.js';
import { cliVersion, main, unexpectedError, type CliDeps } from './main.js';
import { RUN_FLAGS } from './run-flags.js';

const run = promisify(execFile);
const DIST = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(DIST, '../../..');

class Capture {
  text = '';
  write(s: string): void { this.text += s; }
}

/** `main(args)` with captured output and nothing else: these paths must not need a device pool or a workspace. */
async function cli(args: string[], over: Partial<CliDeps> = {}): Promise<{ code: number; out: string; err: string }> {
  const stdout = new Capture();
  const stderr = new Capture();
  const code = await main(args, {
    cwd: tmpdir(),
    home: '',
    env: {},
    stdout,
    stderr,
    createPool: () => { throw new Error('no device pool expected'); },
    serveMcp: () => Promise.reject(new Error('no MCP server expected')),
    runDoctor: () => Promise.reject(new Error('no doctor run expected')),
    serveReport: () => Promise.reject(new Error('no report server expected')),
    ...over,
  });
  return { code, out: stdout.text, err: stderr.text };
}

const PAGES: [args: string[], page: string][] = [
  [['run'], RUN_USAGE],
  [['init'], INIT_USAGE],
  [['doctor'], DOCTOR_USAGE],
  [['list'], LIST_USAGE],
  [['devices'], DEVICES_USAGE],
  [['report'], REPORT_USAGE],
  [['mcp'], MCP_USAGE],
  [['mcp', 'serve'], MCP_SERVE_USAGE],
  [['mcp', 'install'], MCP_INSTALL_USAGE],
  [['mcp', 'uninstall'], MCP_UNINSTALL_USAGE],
];

/** The lines of a page's `Examples:` section. */
function examples(page: string): string[] {
  const lines = page.split('\n');
  const start = lines.indexOf('Examples:');
  assert.notEqual(start, -1, `no Examples section in:\n${page.slice(0, 80)}`);
  const end = lines.findIndex((l, i) => i > start && l === '');
  return lines.slice(start + 1, end === -1 ? undefined : end);
}

// ---- 1. Unknown command ----

test('an unknown command is one line with the closest command, then where the commands are', async () => {
  const typo = await cli(['rnu']);
  assert.deepEqual(typo, { code: 2, out: '', err: 'apollo-run: unknown command "rnu". Did you mean "run"?\nRun "apollo-run --help" for the commands.\n' });
  const far = await cli(['frobnicate', '--tag', 'x']);
  assert.deepEqual(far, { code: 2, out: '', err: 'apollo-run: unknown command "frobnicate"\nRun "apollo-run --help" for the commands.\n' });
  for (const [typed, meant] of [['docter', 'doctor'], ['devcies', 'devices'], ['lst', 'list'], ['repor', 'report'], ['inti', 'init'], ['dev', 'devices']]) {
    assert.match((await cli([typed!])).err, new RegExp(`^apollo-run: unknown command "${typed}"\\. Did you mean "${meant}"\\?\n`), typed);
  }
  const flag = await cli(['--verison']);
  assert.deepEqual(flag, { code: 2, out: '', err: 'apollo-run: unknown option "--verison". Did you mean "--version"?\nRun "apollo-run --help" for the commands.\n' });
  assert.equal((await cli(['--bogus'])).err, 'apollo-run: unknown option "--bogus"\nRun "apollo-run --help" for the commands.\n');
});

// ---- 2. Unknown or malformed flag, for every command ----

test('an unknown or malformed flag is one clean line for every command, with its --help', async () => {
  const cases: [args: string[], command: string, message: string][] = [
    [['run', '--bogus'], 'run', 'unknown option "--bogus"'],
    [['run', '--platfrom', 'ios'], 'run', 'unknown option "--platfrom". Did you mean "--platform"?'],
    [['run', '--tags', 'smoke'], 'run', 'unknown option "--tags". Did you mean "--tag"?'],
    [['run', '--record'], 'run', 'unknown option "--record". Did you mean "--record-video"?'],
    [['run', '--no-cache'], 'run', 'unknown option "--no-cache"'],
    [['run', '-x'], 'run', 'unknown option "-x"'],
    [['run', '--env'], 'run', '--env needs a value'],
    [['run', '--env', '--strict'], 'run', '--env needs a value, got "--strict" (for a value that starts with a dash, write --env=--strict)'],
    [['run', '--strict=yes'], 'run', '--strict takes no value, got "yes"'],
    [['init', '--andriod', 'com.acme.shop'], 'init', 'unknown option "--andriod". Did you mean "--android"?'],
    [['init', 'extra'], 'init', 'unexpected argument "extra"'],
    [['init', '--model'], 'init', '--model needs a value'],
    [['doctor', '--jsno'], 'doctor', 'unknown option "--jsno". Did you mean "--json"?'],
    [['doctor', 'extra'], 'doctor', 'unexpected argument "extra"'],
    [['doctor', '--platform'], 'doctor', '--platform needs a value'],
    [['list', '--platfrm', 'ios'], 'list', 'unknown option "--platfrm". Did you mean "--platform"?'],
    [['list', '--json=1'], 'list', '--json takes no value, got "1"'],
    [['devices', '--bogus'], 'devices', 'unknown option "--bogus"'],
    [['devices', 'emulator-5554'], 'devices', 'unexpected argument "emulator-5554"'],
    [['report', '--prot', '8080'], 'report', 'unknown option "--prot". Did you mean "--port"?'],
    [['report', '--port'], 'report', '--port needs a value'],
    [['mcp', 'serve', '--port', '1'], 'mcp serve', 'unknown option "--port"'],
    [['mcp', 'serve', '--workspce', '.'], 'mcp serve', 'unknown option "--workspce". Did you mean "--workspace"?'],
    [['mcp', 'install', '--cleint', 'codex'], 'mcp install', 'unknown option "--cleint". Did you mean "--client"?'],
    [['mcp', 'install', '--client'], 'mcp install', '--client needs a value'],
    [['mcp', 'uninstall', '--dry-run=1', '--client', 'codex'], 'mcp uninstall', '--dry-run takes no value, got "1"'],
    [['mcp', 'instal'], 'mcp', 'unknown subcommand "instal". Did you mean "install"?'],
    [['mcp', '--bogus'], 'mcp', 'unknown option "--bogus"'],
  ];
  for (const [args, command, message] of cases) {
    const r = await cli(args);
    assert.deepEqual(r, { code: 2, out: '', err: `apollo-run ${command}: ${message}\nRun "apollo-run ${command} --help" for usage.\n` }, args.join(' '));
  }
});

test('a bad value is the same two lines', async () => {
  const cases: [args: string[], command: string, message: RegExp][] = [
    [['run', '--profile', 'max'], 'run', /^--profile must be one of flash, pro, got "max"$/],
    [['run', '--retries', '99'], 'run', /^--retries must be an integer from 0 to 10, got "99"$/],
    [['run', '--allow', 'everything'], 'run', /^--allow: unknown name "everything"; valid names: clear-state, /],
    [['doctor', '--platform', 'windows'], 'doctor', /^--platform must be android or ios, got "windows"$/],
    [['list', '--platform', 'web'], 'list', /^--platform must be android or ios, got "web"$/],
    [['devices', '--platform', 'web'], 'devices', /^--platform must be android or ios, got "web"$/],
    [['report', '--port', '0'], 'report', /^--port must be a port number from 1 to 65535, got "0"$/],
    [['report', 'a', 'b'], 'report', /^give one artifacts dir, got 2$/],
    [['init', '--android', 'nope'], 'init', /^--android must be an app id like com\.example\.app, got "nope"$/],
    [['init', '--model', 'sonnet'], 'init', /^--model must be provider\/model, like anthropic\/claude-sonnet-5-5, got "sonnet"$/],
    [['mcp', 'install'], 'mcp install', /^--client is required \(claude-code, codex, cursor, vscode, windsurf, gemini\)$/],
    [['mcp', 'install', '--client', 'emacs'], 'mcp install', /^--client must be one of claude-code, .*, got "emacs"$/],
  ];
  for (const [args, command, message] of cases) {
    const r = await cli(args);
    assert.equal(r.code, 2, args.join(' '));
    assert.equal(r.out, '', args.join(' '));
    const [first, second, ...more] = r.err.trimEnd().split('\n');
    assert.ok(first!.startsWith(`apollo-run ${command}: `), r.err);
    assert.match(first!.slice(`apollo-run ${command}: `.length), message, args.join(' '));
    assert.equal(second, `Run "apollo-run ${command} --help" for usage.`, args.join(' '));
    assert.deepEqual(more, [], args.join(' '));
  }
});

// ---- 3. One prefix ----

test('every message starts with apollo-run: no "apollo:" prefix and no "apollo <command>" is left', () => {
  const offenders: string[] = [];
  for (const file of readdirSync(DIST).filter((f) => f.endsWith('.js') && !f.endsWith('.test.js'))) {
    readFileSync(path.join(DIST, file), 'utf8').split('\n').forEach((line, i) => {
      if (/^\s*(\/\/|\*|\/\*)/.test(line)) return;
      if (/(^|[^\w.-])apollo: /.test(line) || /(^|[^\w.$/-])apollo (run|init|doctor|list|devices|report|mcp|help)\b/.test(line)) offenders.push(`${file}:${i + 1}: ${line.trim()}`);
    });
  }
  assert.deepEqual(offenders, []);
  for (const page of [USAGE, ...PAGES.map(([, p]) => p), ...HELP_TOPIC_NAMES.map((t) => HELP_TOPICS[t].text)]) {
    assert.doesNotMatch(page, /(^|[^\w.$/-])apollo (run|init|doctor|list|devices|report|mcp|help)\b/m);
  }
});

test('an unexpected error is reported under the same prefix: its message, how to get the stack trace and where to report it', () => {
  const stderr = new Capture();
  assert.equal(unexpectedError(new Error('boom'), stderr), 2);
  assert.equal(
    stderr.text,
    `apollo-run: unexpected error: boom\nRun it again with --debug (or APOLLO_DEBUG=1) for the stack trace, and please report it: ${ISSUES_URL}\n`,
  );
  assert.doesNotMatch(stderr.text, /\n\s+at /, 'no stack frame without --debug');
  // An error of another kind keeps its name; a value that is not an error is printed as it is.
  const typed = new Capture();
  unexpectedError(new TypeError('x is not a function'), typed);
  assert.match(typed.text, /^apollo-run: unexpected error: TypeError: x is not a function\n/);
  const text = new Capture();
  unexpectedError('just a string', text);
  assert.match(text.text, /^apollo-run: unexpected error: just a string\nRun it again with --debug /);
});

test('with --debug or APOLLO_DEBUG an unexpected error prints its stack trace and its causes', () => {
  const stderr = new Capture();
  const cause = new RangeError('the root cause');
  assert.equal(unexpectedError(new Error('boom', { cause }), stderr, { debug: true }), 2);
  assert.match(stderr.text, /^apollo-run: unexpected error: Error: boom\n\s+at /);
  assert.match(stderr.text, /\nCaused by: RangeError: the root cause\n\s+at /);
  assert.ok(stderr.text.endsWith(`\nPlease report it: ${ISSUES_URL}\n`));
  assert.doesNotMatch(stderr.text, /Run it again with --debug/);
  const text = new Capture();
  unexpectedError('just a string', text, { debug: true });
  assert.equal(text.text, `apollo-run: unexpected error: just a string\nPlease report it: ${ISSUES_URL}\n`);
  // debug: false is the default.
  const plain = new Capture();
  unexpectedError(new Error('boom'), plain, { debug: false });
  assert.doesNotMatch(plain.text, /\n\s+at /);
});

// ---- 4. Help structure ----

test('apollo-run --help is short: what it is, the commands, examples, where the rest of the help is', async () => {
  for (const flag of ['--help', '-h', 'help']) {
    assert.deepEqual(await cli([flag]), { code: 0, out: USAGE, err: '' }, flag);
  }
  const lines = USAGE.split('\n');
  assert.match(lines[0]!, /^apollo-run tests Android and iOS apps/, 'a one-line description first');
  assert.equal(lines[1], '');
  assert.equal(lines[2], 'Usage: apollo-run <command> [options]');
  for (const command of ['init', 'doctor', 'run [paths...]', 'list [paths...]', 'devices', 'report [dir]', 'mcp serve', 'mcp install', 'help [name]']) {
    assert.ok(USAGE.includes(`\n  ${command} `), command);
  }
  const shown = examples(USAGE);
  assert.ok(shown.length >= 2 && shown.length <= 3, `2 or 3 examples, got ${shown.length}`);
  for (const line of shown) assert.match(line, /^ {2}apollo-run \w/);
  assert.match(USAGE, /apollo-run <command> --help/);
  assert.match(USAGE, /apollo-run help <command>/);
  assert.match(USAGE, /-V, --version/);
  assert.ok(USAGE.includes(`Docs:   ${DOCS_URL}\n`));
  assert.ok(USAGE.includes(`Issues: ${ISSUES_URL}\n`));
  assert.equal(DOCS_URL, 'https://github.com/vvinogra/apollo-run/blob/main/docs/how-it-works.md');
  for (const topic of HELP_TOPIC_NAMES) assert.ok(USAGE.includes(topic), `names the topic ${topic}`);
  // Short: the run flags and the long explanations are on their own pages.
  assert.ok(USAGE.length < 2600 && lines.length <= 45, `${USAGE.length} bytes, ${lines.length} lines`);
  assert.doesNotMatch(USAGE, /--max-cost-usd|--record-video|quarantined|sha256/);
  assert.ok(lines.every((l) => l.length <= 102), 'fits a 100-column terminal');
});

test('apollo-run with no arguments prints the same help to stderr and exits 2', async () => {
  assert.deepEqual(await cli([]), { code: 2, out: '', err: USAGE });
});

test('apollo-run run --help is a page for run only: usage, flags, examples, environment, exit codes', async () => {
  assert.deepEqual(await cli(['run', '--help']), { code: 0, out: RUN_USAGE, err: '' });
  assert.match(RUN_USAGE, /^Usage: apollo-run run \[paths\.\.\.\] \[options\]\n/);
  assert.doesNotMatch(RUN_USAGE, /^Commands:$/m);
  assert.doesNotMatch(RUN_USAGE, /apollo-run (init|doctor|mcp) /, 'no other command\'s usage');
  for (const flag of Object.keys(RUN_FLAGS)) assert.match(RUN_USAGE, new RegExp(`^ {2}(-[a-z], )?--${flag}[ |]`, 'm'), `--${flag} is documented`);
  for (const [, flag] of RUN_USAGE.matchAll(/^ {2}(?:-[a-z], )?--([a-z-]+)/gm)) assert.ok(Object.hasOwn(RUN_FLAGS, flag!), `--${flag} exists`);
  // A short form in the help is the flag's own.
  for (const [, short, flag] of RUN_USAGE.matchAll(/^ {2}-([a-z]), --([a-z-]+)/gm)) {
    assert.equal((RUN_FLAGS as Record<string, { short?: string }>)[flag!]?.short, short, `-${short} is --${flag}`);
  }
  assert.match(RUN_USAGE, /^ {2}-q, --quiet /m);
  // --last-failed: what it reruns, that the rerun replaces the reports, and an example.
  assert.match(RUN_USAGE, /^ {2}--last-failed +Only the tests that did not pass in the previous run, read from summary\.json/m);
  assert.match(RUN_USAGE, /so the next --last-failed reruns\s+what still does not pass/);
  assert.ok(examples(RUN_USAGE).some((l) => l.startsWith('  apollo-run run --last-failed')), 'an example uses --last-failed');
  assert.match(RUN_USAGE, /^While the tests run, stderr gets one line when a test starts, is retried and finishes$/m);
  const shown = examples(RUN_USAGE).filter((l) => l.startsWith('  apollo-run run'));
  assert.ok(shown.length >= 4 && shown.length <= 8, `4 to 8 examples, got ${shown.length}`);
  // --json and --dry-run: what each prints, and an example of each.
  assert.match(RUN_USAGE, /^ {2}--json +Print one JSON document on stdout when the run ends, and nothing else$/m);
  assert.match(RUN_USAGE, /^ {2}--dry-run +Print what the run would do, and do none of it/m);
  for (const flag of ['--json', '--dry-run']) assert.ok(shown.some((l) => l.split(/\s{2,}/)[1]!.split(' ').includes(flag)), `an example uses ${flag}`);
  assert.doesNotMatch(RUN_USAGE, /the exit code stay/, 'the exit code is no longer a line of the output');
  assert.ok(RUN_USAGE.includes(ENVIRONMENT_HELP), 'the Environment section');
  // The opt-in names end as a sentence, so the host-only names after them do not read as a repeat.
  assert.match(RUN_USAGE, /ios-network-capture\.\n +In a run, leave-app, /);
  assert.match(RUN_USAGE, /^Exit codes:\n {2}0 .*\n {2}1 .*\n {2}2 .*\n {2}3 .*\n {2}4 .*\n {2}130 /m);
  assert.ok(RUN_USAGE.includes(`1 to ${MAX_SHARDS} `), 'the --shards limit');
  assert.ok(RUN_USAGE.includes(`at most ${MAX_RETRIES} `), 'the --retries limit');
});

test('the examples in run --help parse', async () => {
  const { parseRunArgs } = await import('./run-command.js');
  for (const line of examples(RUN_USAGE).filter((l) => l.startsWith('  apollo-run run'))) {
    const args = line.trim().split(/\s{2,}/)[0]!.split(' ').slice(2);
    assert.doesNotThrow(() => parseRunArgs(args), line);
  }
});

test('every command has its own help page with examples: <command> --help, -h anywhere, and help <command>', async () => {
  for (const [command, page] of PAGES) {
    const name = command.join(' ');
    assert.match(page, new RegExp(`^Usage: apollo-run ${name}\\b`), name);
    assert.ok(examples(page).length >= 2, `${name}: at least two examples`);
    for (const line of examples(page)) assert.match(line, new RegExp(`^ {2}(apollo-run ${name}\\b| {10,}\\S)`), `${name}: ${line}`);
    assert.deepEqual(await cli([...command, '--help']), { code: 0, out: page, err: '' }, `${name} --help`);
    assert.deepEqual(await cli([...command, '-h']), { code: 0, out: page, err: '' }, `${name} -h`);
    assert.deepEqual(await cli(['help', ...command]), { code: 0, out: page, err: '' }, `help ${name}`);
    // Anywhere after the command, and whatever else is there: help wins over a flag that does not exist.
    assert.deepEqual(await cli([...command, '--bogus', 'x', '--help']), { code: 0, out: page, err: '' }, `${name} --bogus x --help`);
  }
  assert.deepEqual(await cli(['run', 'a.yaml', '--tag', 'smoke', '-h']), { code: 0, out: RUN_USAGE, err: '' });
  assert.deepEqual(await cli(['mcp', 'help']), { code: 0, out: MCP_USAGE, err: '' });
  assert.deepEqual(await cli(['mcp', 'help', 'install']), { code: 0, out: MCP_INSTALL_USAGE, err: '' });
  assert.deepEqual(await cli(['mcp', '--help', 'uninstall']), { code: 0, out: MCP_UNINSTALL_USAGE, err: '' });
});

test('--debug is documented on every command\'s page, in the short help and with APOLLO_DEBUG in the Environment section', async () => {
  for (const [command, page] of PAGES) {
    const name = command.join(' ');
    if (name === 'mcp') {
      assert.match(page, /Every\s+subcommand takes --debug/, 'mcp lists it for its subcommands');
      continue;
    }
    assert.match(page, /^ {2}--debug +\S/m, `${name}: --debug is in the options`);
    assert.match(page, /^ {2}--debug [^]*?APOLLO_DEBUG=1/m, `${name}: and names APOLLO_DEBUG`);
    if (name !== 'run') assert.match(page.split('\n\n')[0]!, /\[--debug\]/, `${name}: and in the usage line`);
    // The flag parses on every command: only its page is printed here, so nothing runs.
    assert.deepEqual(await cli([...command, '--debug', '--help']), { code: 0, out: page, err: '' }, `${name} --debug --help`);
    assert.deepEqual(await cli(['--debug', ...command, '--help']), { code: 0, out: page, err: '' }, `--debug ${name} --help`);
  }
  assert.match(USAGE, /^ {2}--debug +With any command: diagnostic lines on stderr/m);
  assert.match(ENVIRONMENT_HELP, /^ {2}APOLLO_DEBUG +Set to 1 for what --debug gives, on any command/m);
  assert.match(ENVIRONMENT_SUMMARY, /^ {2}APOLLO_DEBUG +Set to 1 for debug lines on stderr \(as --debug\)$/m);
  const docs = readFileSync(path.join(REPO, 'docs/how-it-works.md'), 'utf8');
  assert.match(docs, /^\| `APOLLO_DEBUG=1` \| What `--debug` gives, on any command/m, 'and in the docs table of public variables');
});

test('the help for list, devices and doctor mentions --json', () => {
  for (const page of [LIST_USAGE, DEVICES_USAGE, DOCTOR_USAGE]) {
    assert.match(page, /^ {2}--json +Print /m);
    assert.ok(examples(page).some((l) => l.includes('--json')), 'an example uses --json');
  }
});

test('the long explanations left the default help and are topics: apollo-run help <topic>', async () => {
  assert.deepEqual(HELP_TOPIC_NAMES, ['cache', 'install', 'allow', 'reset', 'video', 'signals', 'exit-codes', 'json', 'environment']);
  const marks: Record<string, RegExp> = {
    cache: /later runs replay them\s+with no model call/,
    install: /installs it\s+once on each device the run leases/,
    allow: /The workspace apollo\.config\.yaml arrives through pull requests and cannot grant them/,
    reset: /is quarantined/,
    video: /Android records with scrcpy/,
    signals: /The first one cancels the run/,
    'exit-codes': /130 {2}interrupted \(a second Ctrl-C\)/,
    json: /stdout is exactly one JSON document/,
    environment: /APOLLO_MODEL/,
  };
  for (const topic of HELP_TOPIC_NAMES) {
    const r = await cli(['help', topic]);
    assert.deepEqual(r, { code: 0, out: HELP_TOPICS[topic].text, err: '' }, topic);
    assert.match(r.out, marks[topic]!, topic);
    assert.ok(r.out.endsWith('\n') && !r.out.endsWith('\n\n'), topic);
    if (topic !== 'exit-codes' && topic !== 'environment') {
      assert.doesNotMatch(USAGE, marks[topic]!, `${topic} is not in the default help`);
      assert.doesNotMatch(RUN_USAGE, marks[topic]!, `${topic} is not in run --help`);
    }
  }
  assert.ok((COMMANDS as readonly string[]).every((c) => !(HELP_TOPIC_NAMES as string[]).includes(c)), 'no topic hides a command');
  assert.deepEqual(await cli(['help', 'cach']), { code: 2, out: '', err: 'apollo-run help: no help for "cach". Did you mean "cache"?\nRun "apollo-run --help" for the commands and the help topics.\n' });
  assert.deepEqual(await cli(['help', 'mcp', 'instal']), { code: 2, out: '', err: 'apollo-run help: no help for "mcp instal". Did you mean "mcp install"?\nRun "apollo-run --help" for the commands and the help topics.\n' });
  assert.equal((await cli(['help', 'nonsense'])).err, 'apollo-run help: no help for "nonsense"\nRun "apollo-run --help" for the commands and the help topics.\n');
});

test('Environment: the public variables of docs/how-it-works.md, the provider keys and XDG_CONFIG_HOME', () => {
  const docs = readFileSync(path.join(REPO, 'docs/how-it-works.md'), 'utf8');
  const table = docs.slice(docs.indexOf('| Variable | What it does |'), docs.indexOf('## 10.'));
  const documented = [...table.matchAll(/`(APOLLO_[A-Z0-9_]+)/g)].map((m) => m[1]!);
  assert.ok(documented.length >= 11, `the docs table lists the public variables, got ${documented.join(', ')}`);
  for (const name of [...documented, 'APOLLO_ANDROID_DRIVER_SHA256', 'APOLLO_ANDROID_TEST_SHA256', 'APOLLO_MODEL_<ROLE>', 'XDG_CONFIG_HOME', 'ANTHROPIC_API_KEY', 'OPENAI_API_KEY', 'api_key_env']) {
    assert.ok(ENVIRONMENT_HELP.includes(name), `${name} is in the Environment section`);
  }
  // Nothing in the help that the docs do not call public.
  for (const [name] of ENVIRONMENT_HELP.matchAll(/APOLLO_[A-Z0-9_]+/g)) assert.ok(table.includes(name.replace(/_$/, '')), `${name} is documented`);
  assert.ok(documented.includes('APOLLO_DEBUG'), 'APOLLO_DEBUG is a public variable');
  // The driver's start timeout names this one, so the help has to say what it is.
  assert.match(ENVIRONMENT_HELP, /^ {2}APOLLO_READINESS_TIMEOUT_MS +How long the driver on the device has to get ready/m);
  for (const name of ['APOLLO_MODEL', 'APOLLO_MODEL_<ROLE>', 'APOLLO_LLM_TIMEOUT_MS', 'APOLLO_TRUSTED_CREDENTIAL_ENVS', 'APOLLO_ANDROID_DRIVER_APK', 'APOLLO_IOS_RUNNER_APP', 'APOLLO_IOS_DEVICE_XCTESTRUN', 'APOLLO_ALLOW_UNVERIFIED_HELPERS', 'APOLLO_DEBUG', 'ANTHROPIC_API_KEY', 'XDG_CONFIG_HOME']) {
    assert.ok(ENVIRONMENT_SUMMARY.includes(name), `${name} is in the short Environment section`);
  }
  assert.ok(USAGE.includes(ENVIRONMENT_SUMMARY));
  assert.ok(RUN_USAGE.includes(ENVIRONMENT_HELP));
  for (const page of [USAGE, ...PAGES.map(([, p]) => p), ...HELP_TOPIC_NAMES.map((t) => HELP_TOPICS[t].text)]) {
    assert.doesNotMatch(page, /APOLLO_ALLOW_HELPER_INSTALL/, 'removed in 0.2.0');
  }
});

test('the lists the help copies from other packages match them', () => {
  assert.deepEqual([...ALLOW_NAMES_HELP], Object.keys(ALLOW_NAMES));
  assert.deepEqual([...HOST_ONLY_ALLOW_NAMES], Object.entries(ALLOW_NAMES).filter(([, field]) => field === null).map(([name]) => name));
  assert.equal(ALLOW_NAMES_HELP.join(', '), ALLOW_FLAG_NAMES);
  for (const name of ALLOW_NAMES_HELP) {
    assert.ok(RUN_USAGE.includes(name), `run --help names ${name}`);
    assert.ok(HELP_TOPICS.allow.text.includes(name), `help allow names ${name}`);
  }
  assert.equal(MCP_CLIENTS_HELP, CLIENT_IDS.join(', '));
  for (const page of [MCP_USAGE, MCP_INSTALL_USAGE, MCP_UNINSTALL_USAGE]) assert.ok(page.includes(MCP_CLIENTS_HELP));
  for (const client of CLIENT_IDS) assert.match(MCP_INSTALL_USAGE, new RegExp(`^ {2}${client} +\\S`, 'm'), `${client}'s config file`);
  assert.match(MCP_INSTALL_USAGE, /@apollo-run npm scope is not ours/);
});

// ---- 5. -V ----

test('-V, --version, version and -v print the version', async () => {
  const version = cliVersion();
  assert.match(version, /^\d+\.\d+\.\d+/);
  for (const flag of ['-V', '--version', 'version', '-v']) {
    assert.deepEqual(await cli([flag]), { code: 0, out: `${version}\n`, err: '' }, flag);
  }
});

// ---- 6. No workspace ----

test('with no workspace, the error says to run apollo-run init in the project root', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-nows-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const r = await cli(['list'], { cwd: dir, home: dir });
  assert.equal(r.code, 2);
  // The error, then its hint on a line of its own: what to do is said once.
  assert.match(r.err, /^apollo-run list: No apollo workspace found from [^\n:]*\nRun "apollo-run init" in the project root to start one \(or create \.apollo\/ or apollo\.config\.yaml there yourself\), or run the command from inside the project\.\n$/);
});

// ---- 7. Startup: what the entry loads ----

/** The bare (package) imports a compiled module pulls in when it loads: its own and its relative imports', not the `import()` calls. */
function staticImports(file: string, seen = new Set<string>()): Set<string> {
  const packages = new Set<string>();
  if (seen.has(file)) return packages;
  seen.add(file);
  const source = readFileSync(file, 'utf8');
  for (const [, spec] of source.matchAll(/^\s*(?:import|export)\s[^;]*?\sfrom\s+['"]([^'"]+)['"]|^\s*import\s+['"]([^'"]+)['"]/gm)) {
    const name = spec ?? '';
    if (name.startsWith('.')) for (const p of staticImports(path.resolve(path.dirname(file), name), seen)) packages.add(p);
    else packages.add(name);
  }
  return packages;
}

test('the entry statically imports nothing but node\'s own modules', () => {
  const imported = [...staticImports(path.join(DIST, 'bin.js'))];
  assert.ok(imported.length > 0);
  assert.deepEqual(imported.filter((name) => !name.startsWith('node:')), [], 'bin.js loads only node: modules until a command needs more');
  // The commands whose flags are checked before their heavy imports stay that way too.
  for (const file of ['doctor-command.js', 'list-command.js', 'init-command.js', 'report-command.js', 'mcp-command.js']) {
    assert.deepEqual([...staticImports(path.join(DIST, file))].filter((name) => !name.startsWith('node:')), [], file);
  }
});

/**
 * The modules a command loads, as `<package>/<file under dist>` for the workspace's own and `npm:<name>`
 * for a third-party package, from a child that records every module it resolves. Undefined where
 * Node has no `module.registerHooks` (before 22.15). The test below is openspec/specs/cli-setup,
 * "Setup commands load only what they use".
 */
async function loadedBy(t: TestContext, args: string[]): Promise<Set<string> | undefined> {
  if (typeof (nodeModule as { registerHooks?: unknown }).registerHooks !== 'function') return undefined;
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-loads-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const home = path.join(dir, 'home');
  const cwd = path.join(dir, 'project');
  mkdirSync(home);
  mkdirSync(cwd);
  const hook = path.join(dir, 'hook.mjs');
  const loads = path.join(dir, 'loads.txt');
  writeFileSync(hook, [
    "import { registerHooks } from 'node:module';",
    "import { appendFileSync } from 'node:fs';",
    `registerHooks({ resolve(specifier, context, next) { const r = next(specifier, context); appendFileSync(${JSON.stringify(loads)}, r.url + '\\n'); return r; } });`,
  ].join('\n'));
  const env = { ...process.env, HOME: home, USERPROFILE: home, XDG_CONFIG_HOME: path.join(home, '.config'), APOLLO_DEBUG: '' };
  const child = run(process.execPath, ['--import', pathToFileURL(hook).href, path.join(DIST, 'bin.js'), ...args], { cwd, env, timeout: 60_000 });
  child.child.stdin?.end(); // mcp serve ends when its stdin does
  await child;
  const names = new Set<string>();
  for (const url of readFileSync(loads, 'utf8').split('\n')) {
    const own = /\/packages\/([^/]+)\/dist\/(.+)$/.exec(url);
    const npm = /\/node_modules\/((?:@[^/]+\/)?[^/]+)\//.exec(url);
    if (own) names.add(`${own[1]}/${own[2]}`);
    else if (npm) names.add(`npm:${npm[1]}`);
  }
  return names;
}

test('init loads the workspace code and the config path, not the runner; mcp install and uninstall load the installer, not the server', async (t) => {
  const init = await loadedBy(t, ['init']);
  if (!init) return t.skip('this Node has no module.registerHooks');
  const packageOf = (name: string): string => name.split('/')[0]!;
  // spec brings otp and security, whose rules it applies at load; both have no dependencies.
  assert.deepEqual([...new Set([...init].map(packageOf))].sort(), ['cli', 'npm:yaml', 'npm:zod', 'otp', 'runner', 'security', 'spec'], [...init].join(' '));
  assert.deepEqual([...init].filter((name) => packageOf(name) === 'runner'), ['runner/user-config-path.js']);

  for (const args of [['mcp', 'install', '--client', 'claude-code', '--tools', 'tests', '--dry-run'], ['mcp', 'uninstall', '--client', 'cursor', '--dry-run']]) {
    const loaded = (await loadedBy(t, args))!;
    assert.deepEqual([...new Set([...loaded].map(packageOf))].sort(), ['cli', 'mcp'], `${args.join(' ')}: ${[...loaded].join(' ')}`);
    const mcp = [...loaded].filter((name) => packageOf(name) === 'mcp');
    assert.deepEqual(mcp.filter((name) => !name.startsWith('mcp/install/') && name !== 'mcp/tools/groups.js'), [], args.join(' '));
  }

  // serve is the server: it loads it, with its SDK.
  const serve = (await loadedBy(t, ['mcp', 'serve']))!;
  for (const name of ['mcp/server.js', 'npm:@modelcontextprotocol/server']) assert.ok(serve.has(name), name);
});

test('--version, --help and usage errors work with no other package installed', async (t) => {
  // A copy of this package's own modules, where no @apollo-run/* package (or any other) can be
  // resolved: whatever still works there loads nothing else.
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-light-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  cpSync(DIST, path.join(dir, 'dist'), { recursive: true, filter: (f) => !f.endsWith('.test.js') && !f.endsWith('.map') && !f.endsWith('.d.ts') });
  writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ name: 'light', version: '9.8.7', type: 'module' }));
  const bin = path.join(dir, 'dist', 'bin.js');
  const light = async (args: string[]): Promise<{ code: number; out: string; err: string }> => {
    try {
      const { stdout, stderr } = await run(process.execPath, [bin, ...args], { cwd: dir });
      return { code: 0, out: stdout, err: stderr };
    } catch (e) {
      const failed = e as { code?: number; stdout?: string; stderr?: string };
      return { code: failed.code ?? -1, out: failed.stdout ?? '', err: failed.stderr ?? '' };
    }
  };
  assert.deepEqual(await light(['--version']), { code: 0, out: '9.8.7\n', err: '' });
  assert.deepEqual(await light(['-V']), { code: 0, out: '9.8.7\n', err: '' });
  assert.deepEqual(await light(['--help']), { code: 0, out: USAGE, err: '' });
  assert.deepEqual(await light([]), { code: 2, out: '', err: USAGE });
  assert.deepEqual(await light(['run', '--help']), { code: 0, out: RUN_USAGE, err: '' });
  assert.deepEqual(await light(['help', 'mcp', 'install']), { code: 0, out: MCP_INSTALL_USAGE, err: '' });
  assert.deepEqual(await light(['help', 'cache']), { code: 0, out: HELP_TOPICS.cache.text, err: '' });
  const usage: [string[], string][] = [
    [['rnu'], 'apollo-run: unknown command "rnu". Did you mean "run"?\nRun "apollo-run --help" for the commands.\n'],
    [['run', '--platfrom', 'ios'], 'apollo-run run: unknown option "--platfrom". Did you mean "--platform"?\nRun "apollo-run run --help" for usage.\n'],
    [['doctor', '--jsno'], 'apollo-run doctor: unknown option "--jsno". Did you mean "--json"?\nRun "apollo-run doctor --help" for usage.\n'],
    [['doctor', '--platform', 'windows'], 'apollo-run doctor: --platform must be android or ios, got "windows"\nRun "apollo-run doctor --help" for usage.\n'],
    [['list', '--bogus'], 'apollo-run list: unknown option "--bogus"\nRun "apollo-run list --help" for usage.\n'],
    [['devices', 'extra'], 'apollo-run devices: unexpected argument "extra"\nRun "apollo-run devices --help" for usage.\n'],
    [['init', '--android', 'nope'], 'apollo-run init: --android must be an app id like com.example.app, got "nope"\nRun "apollo-run init --help" for usage.\n'],
    [['report', '--port', 'x'], 'apollo-run report: --port must be a port number from 1 to 65535, got "x"\nRun "apollo-run report --help" for usage.\n'],
    [['mcp', 'install', '--cleint', 'codex'], 'apollo-run mcp install: unknown option "--cleint". Did you mean "--client"?\nRun "apollo-run mcp install --help" for usage.\n'],
    [['mcp', 'instal'], 'apollo-run mcp: unknown subcommand "instal". Did you mean "install"?\nRun "apollo-run mcp --help" for usage.\n'],
  ];
  for (const [args, err] of usage) assert.deepEqual(await light(args), { code: 2, out: '', err }, args.join(' '));
  // --debug is checked without loading anything more: a mistyped flag next to it is still two lines.
  // The two runs are two processes, so the time on their debug line may differ.
  const untimed = (r: { code: number; out: string; err: string }) => ({ ...r, err: r.err.replace(/^debug: \+\d+\.\d{3}s /gm, 'debug: +<time> ') });
  assert.deepEqual(untimed(await light(['--debug', 'doctor', '--jsno'])), {
    code: 2,
    out: '',
    err: untimed(await light(['doctor', '--jsno', '--debug'])).err,
  });
  assert.match((await light(['doctor', '--jsno', '--debug'])).err, /^debug: \+\d+\.\d{3}s apollo-run 9\.8\.7 .*\napollo-run doctor: unknown option "--jsno"\. Did you mean "--json"\?\nRun "apollo-run doctor --help" for usage\.\n$/);
  // --json is checked without loading anything more too: the usage error is also the error document
  // on stdout (the catalogue is in @apollo-run/runner, which cannot be resolved here).
  for (const [args, command, message] of [
    [['run', '--platfrom', 'ios', '--json'], 'run', 'unknown option "--platfrom". Did you mean "--platform"?'],
    [['list', '--json', '--bogus'], 'list', 'unknown option "--bogus"'],
    [['devices', '--json', 'extra'], 'devices', 'unexpected argument "extra"'],
    [['doctor', '--jsno', '--json'], 'doctor', 'unknown option "--jsno". Did you mean "--json"?'],
  ] as [string[], string, string][]) {
    const r = await light(args);
    const hint = `Run "apollo-run ${command} --help" for usage.`;
    assert.equal(r.code, 2, args.join(' '));
    assert.equal(r.err, `apollo-run ${command}: ${message}\n${hint}\n`, args.join(' '));
    assert.deepEqual(JSON.parse(r.out), { schemaVersion: 1, exitCode: 2, error: { code: 'usage_error', message, hint, retryable: false } }, args.join(' '));
  }
  assert.deepEqual(await light(['help', 'json']), { code: 0, out: HELP_TOPICS.json.text, err: '' });
  // The check itself: a command that does need the runner fails here, as an unexpected error:
  // its message and how to get the stack trace, and the stack trace with --debug or APOLLO_DEBUG.
  const needsRunner = await light(['run', '--profile', 'max']);
  assert.match(needsRunner.err, /^apollo-run: unexpected error: .*Cannot find package '@apollo-run\//);
  assert.match(needsRunner.err, /\nRun it again with --debug \(or APOLLO_DEBUG=1\) for the stack trace, and please report it: /);
  assert.doesNotMatch(needsRunner.err, /\n\s+at /);
  assert.equal(needsRunner.code, 2);
  // With --json, stdout is the error document for it (code internal_error), and stderr the same lines.
  const asJson = await light(['run', '--profile', 'max', '--json']);
  assert.equal(asJson.code, 2);
  assert.equal(asJson.err, needsRunner.err);
  const doc = JSON.parse(asJson.out) as { schemaVersion: number; exitCode: number; error: { code: string; message: string; hint: string; retryable: boolean } };
  assert.deepEqual([doc.schemaVersion, doc.exitCode, doc.error.code, doc.error.retryable], [1, 2, 'internal_error', false]);
  assert.match(doc.error.message, /^unexpected error: .*Cannot find package '@apollo-run\//);
  assert.match(doc.error.hint, /^Run it again with --debug /);
  const withStack = await light(['run', '--profile', 'max', '--debug']);
  assert.match(withStack.err, /apollo-run: unexpected error: .*Cannot find package '@apollo-run\/[^]*\n\s+at /);
  assert.doesNotMatch(withStack.err, /Run it again with --debug/);
  assert.equal(withStack.code, 2);
});

test('the all-skipped exit code is stated for both cases: 3 for no connected device, 2 for the platform asked for', async () => {
  const readme = readFileSync(path.join(REPO, 'packages/cli/README.md'), 'utf8');
  for (const [where, text] of [['help exit-codes', HELP_TOPICS['exit-codes'].text], ['README', readme]] as const) {
    const flat = text.replace(/\s+/g, ' ');
    assert.doesNotMatch(flat, /a run whose every test was skipped has no tests and exits 3/, where);
    assert.match(flat, /skipped for lack of a connected device exits 3/, where);
    assert.match(flat, /`?--platform`? or `?--device`? leaves no test to run exits 2/, where);
  }
});

test('list warns about a section of apollo.config.yaml that is not read, keeping stdout as it is', async (t) => {
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-config-warn-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  mkdirSync(path.join(dir, '.apollo', 'tests'), { recursive: true });
  writeFileSync(path.join(dir, '.apollo', 'tests', 'a.yaml'), 'name: a\nsteps: [Tap]\n');
  writeFileSync(path.join(dir, 'apollo.config.yaml'), 'path:\n  tests: e2e\n');
  const r = await cli(['list', '--json'], { cwd: dir, home: dir });
  assert.equal(r.code, 0, r.err);
  assert.match(r.err, /^warning: .*apollo\.config\.yaml:1: unknown section path: is ignored \(did you mean paths:\?\)\n$/);
  assert.equal(JSON.parse(r.out).tests.length, 1);
});
