// `apollo-run list` as a preview of `apollo-run run` (openspec/specs/cli-setup, "List selects what
// run selects" and the requirements next to it), and the flags `run` and `list` refuse: through main().
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DeviceInfo } from '@apollo-run/devices';
import { main, type CliDeps, type CliPool } from './main.js';

class Stream {
  text = '';
  write(s: string): void {
    this.text += s;
  }
}

const EMU: DeviceInfo = { id: 'emu-1', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' };

const TEST = (name: string, extra = ''): string => `name: ${name}\n${extra}steps:\n  - Tap Next\n`;
const ENV = 'app:\n  android: com.acme.shop\n';

/** `login` (smoke), `cart` (smoke, slow), `search` (slow), one suite. */
const WORKSPACE = {
  '.apollo/env/dev.yaml': ENV,
  '.apollo/tests/login.yaml': TEST('Log in', 'tags: [smoke]\n'),
  '.apollo/tests/cart.yaml': TEST('Fill the cart', 'tags: [smoke, slow]\n'),
  '.apollo/tests/search.yaml': TEST('Search', 'tags: [slow]\n'),
  '.apollo/suites/nightly.yaml': 'name: Nightly checks\ndescription: |\n  Everything that runs\n  at night.\ntests: ["**"]\nexclude_tags: [wip]\n',
  '.apollo/suites/quick.yaml': 'name: Quick\ntests: [login.yaml, cart.yaml]\n',
};

interface Listing {
  env: string | null;
  tests: { id: string }[];
  suites: string[];
  suiteDetails: { id: string; file: string; name: string; description: string | null }[];
  problems: { file: string | null; message: string }[];
}

async function world(t: { after(fn: () => Promise<void>): void }, files: Record<string, string> = WORKSPACE) {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-preview-')));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(root, { recursive: true });
  await mkdir(home, { recursive: true });
  const put = async (rel: string, text: string): Promise<void> => {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  };
  for (const [rel, text] of Object.entries(files)) await put(rel, text);
  const stdout = new Stream();
  const stderr = new Stream();
  const pool: CliPool = {
    list: async () => [EMU],
    acquire: async () => { throw new Error('a dry run and a listing take no device'); },
    release: async () => {},
  };
  const cli = (args: readonly string[], over: Partial<CliDeps> = {}): Promise<number> => {
    stdout.text = '';
    stderr.text = '';
    return main(args, {
      cwd: root,
      env: { APOLLO_MODEL: 'openai/gpt-5' },
      home,
      userConfigPath: path.join(home, 'config.yaml'),
      stdout,
      stderr,
      signals: new EventEmitter(),
      exit: () => {},
      createPool: () => pool,
      ...over,
    });
  };
  /** `apollo-run list --json <args>`: the exit code and the document. */
  const list = async (args: readonly string[] = [], over: Partial<CliDeps> = {}): Promise<Listing & { code: number; ids: string[] }> => {
    const code = await cli(['list', '--json', ...args], over);
    const doc = JSON.parse(stdout.text) as Listing;
    return { ...doc, code, ids: (doc.tests ?? []).map((x) => x.id) };
  };
  /** The ids `run --dry-run` would run with the same selection. */
  const planned = async (args: readonly string[]): Promise<string[]> => {
    assert.equal(await cli(['run', '--json', '--dry-run', ...args]), 0, stderr.text);
    return (JSON.parse(stdout.text) as { tests: { id: string }[] }).tests.map((x) => x.id);
  };
  return { dir, root, home, stdout, stderr, cli, list, planned, put };
}

// ---- list previews a run's selection ----

test('list --suite and --exclude-tag list what run would run with the same flags', async (t) => {
  const w = await world(t);
  for (const args of [
    ['--suite', 'quick'],
    ['--exclude-tag', 'slow'],
    ['--suite', 'quick', '--tag', 'smoke', '--exclude-tag', 'slow'],
    ['--suite', '.apollo/suites/quick.yaml', 'cart.yaml'],
    ['--tag', 'smoke,slow', '--exclude-tag', 'smoke'],
  ]) {
    const listed = await w.list(args);
    assert.equal(listed.code, 0, `${args.join(' ')}: ${w.stderr.text}`);
    assert.deepEqual(listed.ids, await w.planned(args), args.join(' '));
  }
  // The suite's order, as run takes it.
  assert.deepEqual((await w.list(['--suite', 'quick'])).ids, ['login', 'cart']);
});

test('list warns about a push the app never receives, on stderr and in the JSON, and still exits 0', async (t) => {
  const w = await world(t, { ...WORKSPACE, '.apollo/tests/push.yaml': 'name: Push\nsteps:\n  - device: { push: { title: Hi, body: There } }\n' });
  const listed = await w.list();
  assert.equal(listed.code, 0, w.stderr.text);
  assert.match(w.stderr.text, /^warning: \.apollo\/tests\/push\.yaml: line 3: push without android_action/m);
  assert.deepEqual((listed as unknown as { warnings: { file: string }[] }).warnings.map((x) => x.file), ['.apollo/tests/push.yaml']);
  await w.list(['--platform', 'ios']);
  assert.doesNotMatch(w.stderr.text, /android_action/);
});

test('list takes a params row as run does, alone and narrowing a suite', async (t) => {
  const w = await world(t, {
    ...WORKSPACE,
    '.apollo/tests/find.yaml': 'name: Find ${params.q}\nparams: [{ q: tea }, { q: rice }]\nsteps:\n  - Tap Next\n',
  });
  for (const args of [['find[1]'], ['--suite', 'nightly', 'find[1]']]) {
    const listed = await w.list(args);
    assert.equal(listed.code, 0, `${args.join(' ')}: ${w.stderr.text}`);
    assert.deepEqual(listed.ids, ['find[1]'], args.join(' '));
    assert.deepEqual(await w.planned(args), ['find[1]'], args.join(' '));
  }
});

test('list --suite: a suite that does not load, or that matches no test, is an error as in run', async (t) => {
  const w = await world(t);
  assert.equal(await w.cli(['list', '--suite', 'nightlyy']), 2);
  assert.equal(w.stdout.text, '');
  assert.match(w.stderr.text, /^apollo-run list: .*nightlyy\.yaml/);
  assert.equal(await w.cli(['list', '--suite', 'quick', 'search.yaml']), 2);
  assert.match(w.stderr.text, /no test of suite "Quick" matches search\.yaml/);
});

test('list does not fail on a broken file the selection leaves out, as run does not', async (t) => {
  const w = await world(t, { ...WORKSPACE, '.apollo/tests/broken.yaml': 'name: broken\ntags: [slow]\nstepz: []\n' });
  const listed = await w.list(['--tag', 'smoke']);
  assert.deepEqual([listed.code, listed.ids, listed.problems], [0, ['cart', 'login'], []], w.stderr.text);
  assert.deepEqual(await w.planned(['--tag', 'smoke']), ['cart', 'login']);
  // Selected, it is a problem.
  const slow = await w.list(['--tag', 'slow']);
  assert.deepEqual([slow.code, slow.problems.map((p) => p.file)], [2, ['.apollo/tests/broken.yaml']]);
});

test('list reports two files with one test id, as run does', async (t) => {
  const w = await world(t, { ...WORKSPACE, '.apollo/tests/login.yml': TEST('Log in again') });
  const listed = await w.list();
  assert.equal(listed.code, 2);
  assert.deepEqual(listed.problems.map((p) => p.file), ['.apollo/tests/login.yml']);
  assert.match(listed.problems[0]!.message, /test id "login" is also used by .*login\.yaml/);
});

// ---- a full listing checks the whole workspace ----

const BROKEN = {
  ...WORKSPACE,
  '.apollo/suites/typo.yaml': 'name: Typo\ntest: [login.yaml]\n',
  '.apollo/suites/ghost.yaml': 'name: Ghost\ntests: [nothing/here.yaml]\n',
  '.apollo/flows/unused.yaml': 'stepz:\n  - Tap Next\n',
  '.apollo/env/staging.yaml': 'ap: {}\n',
};

test('a full listing reports broken suite files, flows and env files nothing selected uses', async (t) => {
  const w = await world(t, BROKEN);
  const listed = await w.list();
  assert.equal(listed.code, 2);
  assert.deepEqual(listed.ids, ['cart', 'login', 'search']);
  const files = listed.problems.map((p) => p.file).sort();
  assert.deepEqual(files, ['.apollo/env/staging.yaml', '.apollo/flows/unused.yaml', '.apollo/suites/ghost.yaml', '.apollo/suites/typo.yaml']);
  // The text listing names them too.
  assert.equal(await w.cli(['list']), 2);
  assert.match(w.stdout.text, /^problem: \.apollo\/suites\/typo\.yaml: /m);
});

test('a narrowed listing checks only what it selected', async (t) => {
  const w = await world(t, BROKEN);
  for (const args of [['--tag', 'smoke'], ['login.yaml'], ['--suite', 'quick'], ['--exclude-tag', 'slow'], ['--platform', 'android']]) {
    const listed = await w.list(args);
    assert.deepEqual([listed.code, listed.problems], [0, []], args.join(' '));
  }
});

test('a broken flow a test uses is reported once, with the test', async (t) => {
  const w = await world(t, { ...WORKSPACE, '.apollo/flows/bad.yaml': 'stepz: []\n', '.apollo/tests/uses.yaml': 'name: uses\nsteps:\n  - flow: bad\n' });
  const listed = await w.list();
  assert.deepEqual(listed.problems.map((p) => p.file), ['.apollo/tests/uses.yaml']);
});

test('list shows each suite with its name and description', async (t) => {
  const w = await world(t);
  const listed = await w.list();
  assert.deepEqual(listed.suites, ['nightly', 'quick']);
  assert.deepEqual(listed.suiteDetails, [
    { id: 'nightly', file: '.apollo/suites/nightly.yaml', name: 'Nightly checks', description: 'Everything that runs\nat night.\n' },
    { id: 'quick', file: '.apollo/suites/quick.yaml', name: 'Quick', description: null },
  ]);
  assert.equal(await w.cli(['list']), 0);
  assert.match(w.stdout.text, /^SUITE +NAME +DESCRIPTION$/m);
  assert.match(w.stdout.text, /^nightly +Nightly checks +Everything that runs at night\.$/m);
});

// ---- --env and empty values ----

test('list --env <file> is relative to the current folder, as in run', async (t) => {
  const w = await world(t);
  await w.put('sub/mine.yaml', 'app:\n  android: com.acme.mine\n');
  const cwd = path.join(w.root, 'sub');
  const listed = await w.list(['--env', 'mine.yaml'], { cwd });
  assert.deepEqual([listed.code, listed.env, listed.problems], [0, 'mine', []], w.stderr.text);
});

test('list --tag, --exclude-tag, --env and --suite refuse an empty value, as run does', async (t) => {
  const w = await world(t);
  for (const flag of ['--tag', '--exclude-tag', '--env', '--suite']) {
    assert.equal(await w.cli(['run', flag, '', '--dry-run']), 2, `run ${flag}`);
    const message = w.stderr.text.replace('apollo-run run:', 'apollo-run list:').replace('"apollo-run run --help"', '"apollo-run list --help"');
    assert.equal(await w.cli(['list', flag, '']), 2, `list ${flag}`);
    assert.equal(w.stderr.text, message);
    assert.equal(w.stdout.text, '');
  }
});

// ---- flags ----

test('a single-value flag given twice is a usage error; a repeatable one is not', async (t) => {
  const w = await world(t);
  const cases: [string[], string][] = [
    [['list', '--env', 'nosuch', '--env', 'dev'], '--env'],
    [['list', '--suite=quick', '--suite', 'nightly'], '--suite'],
    [['run', '--dry-run', '--max-run-cost-usd', '1', '--max-run-cost-usd', '500'], '--max-run-cost-usd'],
    [['run', '--dry-run', '--platform', 'ios', '--platform', 'android'], '--platform'],
    [['init', '--android', 'com.a.b', '--android', 'com.c.d'], '--android'],
  ];
  for (const [args, flag] of cases) {
    assert.equal(await w.cli(args), 2, args.join(' '));
    assert.equal(w.stderr.text, `apollo-run ${args[0]}: ${flag} is given more than once\nRun "apollo-run ${args[0]} --help" for usage.\n`);
    assert.equal(w.stdout.text, '');
  }
  assert.deepEqual((await w.list(['--tag', 'smoke', '--tag', 'slow', '--debug', '--debug'])).ids, ['cart', 'login', 'search']);
});

test('-h inside grouped short flags shows the help and runs nothing', async (t) => {
  const w = await world(t);
  for (const bundle of ['-qh', '-hq', '-hh']) {
    assert.equal(await w.cli(['run', bundle, '--dry-run']), 0, bundle);
    assert.match(w.stdout.text, /^Usage: apollo-run run /, bundle);
  }
});

test('list prints nothing from the workspace files that could rewrite the terminal', async (t) => {
  const w = await world(t, {
    ...WORKSPACE,
    '.apollo/suites/sly.yaml': 'name: "Sly\\e[2J"\ndescription: "a\\e]0;owned\\ab\\u202Ec"\ntests: ["**"]\n',
  });
  assert.equal(await w.cli(['list']), 0, w.stderr.text);
  assert.match(w.stdout.text, /sly +Sly +abc/);
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  assert.doesNotMatch(w.stdout.text, /[\x00-\x08\x0b-\x1f\u202E]/);
  // The same name quoted by an error.
  await w.put('.apollo/suites/narrow.yaml', 'name: "Narrow\\e[2J"\ntests: [login.yaml]\n');
  assert.equal(await w.cli(['list', '--suite', 'narrow', 'cart.yaml']), 2);
  assert.match(w.stderr.text, /no test of suite "Narrow" matches cart\.yaml/);
});

test('list checks one file per flow name, and a blank path is no selection', async (t) => {
  const w = await world(t, {
    ...WORKSPACE,
    '.apollo/flows/twin.yaml': 'stepz: []\n',
    '.apollo/flows/twin.yml': 'steps:\n  - Tap Next\n',
  });
  for (const args of [[], ['']]) {
    const listed = await w.list(args);
    assert.deepEqual([listed.code, listed.problems.map((p) => p.file)], [2, ['.apollo/flows/twin.yaml']], JSON.stringify(args));
  }
});

test('run --allow with a host-mode name warns that it changes nothing in a run', async (t) => {
  const w = await world(t);
  assert.equal(await w.cli(['run', '--dry-run', '--allow', 'other-apps,biometrics', '--allow', 'ios-network-capture']), 0, w.stderr.text);
  assert.match(w.stderr.text, /^warning: --allow other-apps, ios-network-capture changes nothing in a run: only the MCP server's host mode reads it$/m);
  assert.equal(await w.cli(['run', '--dry-run', '--allow', 'biometrics,leave-app']), 0, w.stderr.text);
  assert.doesNotMatch(w.stderr.text, /changes nothing/);
});

// ---- folders that are shared between kinds of files ----

const SMOKE = TEST('Log in', 'tags: [smoke]\nplatforms: [android]\n');
const FLOW = 'name: Sign in\nsteps:\n  - Tap Sign in\n';
const SUITE = 'name: Quick\ntests: [login.yaml]\n';
const COMPOSE = 'services:\n  api:\n    image: acme/api\n';

/** A workspace with `paths:` as written, so folders can hold more than one kind of file. */
const shared = (paths: string, files: Record<string, string>): Record<string, string> => ({ 'apollo.config.yaml': `paths: ${paths}\n`, ...files });

test('list reports nothing about the other files of a shared folder, as run does not', async (t) => {
  const layouts: [string, Record<string, string>][] = [
    ['flows in the tests folder', shared('{ tests: e2e, flows: e2e }', { '.apollo/env/dev.yaml': ENV, 'e2e/login.yaml': SMOKE })],
    ['suites in the tests folder', shared('{ tests: e2e, suites: e2e }', { '.apollo/env/dev.yaml': ENV, 'e2e/login.yaml': SMOKE })],
    ['flows and suites in one folder', shared('{ flows: shared, suites: shared }', { '.apollo/env/dev.yaml': ENV, '.apollo/tests/login.yaml': SMOKE, 'shared/sign-in.yaml': FLOW, 'shared/quick.yaml': SUITE })],
    ['flows at the workspace root', shared("{ flows: '.' }", { '.apollo/env/dev.yaml': ENV, '.apollo/tests/login.yaml': SMOKE, 'docker-compose.yml': COMPOSE })],
    ['suites at the workspace root', shared("{ suites: '.' }", { '.apollo/env/dev.yaml': ENV, '.apollo/tests/login.yaml': SMOKE, 'docker-compose.yml': COMPOSE, 'quick.yaml': SUITE })],
    ['env files at the workspace root', shared("{ env: '.' }", { 'dev.yaml': ENV, '.apollo/tests/login.yaml': SMOKE, 'docker-compose.yml': COMPOSE })],
    ['env and suites in one folder', shared('{ env: shared, suites: shared }', { 'shared/dev.yaml': ENV, '.apollo/tests/login.yaml': SMOKE, 'shared/quick.yaml': SUITE })],
  ];
  for (const [layout, files] of layouts) {
    const w = await world(t, files);
    const listed = await w.list(layout.startsWith('env') ? ['--env', 'dev'] : []);
    assert.deepEqual([listed.code, listed.problems], [0, []], layout);
    assert.deepEqual(listed.ids, await w.planned(layout.startsWith('env') ? ['--env', 'dev'] : []), layout);
  }
});

test('list still reports a broken suite file in a shared folder, once', async (t) => {
  const w = await world(t, shared('{ flows: shared, suites: shared }', {
    '.apollo/env/dev.yaml': ENV,
    '.apollo/tests/login.yaml': SMOKE,
    'shared/sign-in.yaml': FLOW,
    'shared/ghost.yaml': 'name: Ghost\ntests: [nothing/here.yaml]\n',
    'shared/typo.yaml': 'name: Typo\ntests: [login.yaml\n',
  }));
  const listed = await w.list();
  assert.deepEqual([listed.code, listed.problems.map((p) => p.file).sort()], [2, ['shared/ghost.yaml', 'shared/typo.yaml']]);
});

test('list names only suites among the files of a shared folder', async (t) => {
  const layouts: [string, Record<string, string>][] = [
    ['tests, flows and suites in one folder', shared('{ tests: e2e, flows: e2e, suites: e2e }', { '.apollo/env/dev.yaml': ENV, 'e2e/login.yaml': SMOKE, 'e2e/sign-in.yaml': FLOW, 'e2e/quick.yaml': SUITE })],
    ['flows and suites in one folder', shared('{ flows: shared, suites: shared }', { '.apollo/env/dev.yaml': ENV, '.apollo/tests/login.yaml': SMOKE, 'shared/sign-in.yaml': FLOW, 'shared/quick.yaml': SUITE })],
    ['suites at the workspace root', shared("{ suites: '.' }", { '.apollo/env/dev.yaml': ENV, '.apollo/tests/login.yaml': SMOKE, 'docker-compose.yml': COMPOSE, 'quick.yaml': SUITE })],
  ];
  for (const [layout, files] of layouts) {
    const w = await world(t, files);
    assert.deepEqual((await w.list()).suites, ['quick'], layout);
    assert.deepEqual((await w.list(['--tag', 'smoke'])).suites, ['quick'], `${layout}, with a selection`);
  }
});

test('list checks the flows of a folder shared with suites or env files, at the top and below', async (t) => {
  for (const paths of ['{ flows: shared, suites: shared }', '{ flows: shared, env: shared }']) {
    const w = await world(t, shared(paths, {
      '.apollo/env/dev.yaml': ENV,
      'shared/dev.yaml': ENV,
      '.apollo/tests/login.yaml': SMOKE,
      // A suite and an env file in subfolders: `--suite <path>` and `--env <path>` read them there.
      'shared/nightly/full.yaml': 'name: Full\ntests: [login.yaml]\n',
      'shared/ci/prod.yaml': ENV,
      'shared/auth/broken.yaml': 'steps: 7\n',
      'shared/top.yaml': 'name: Top\nsteps: 7\n',
      // Files that do not parse, found by their text: after a byte order mark, and with a quoted key.
      'shared/bom.yaml': '\uFEFFsteps:\n  - [\n',
      'shared/quoted.yaml': 'name: Quoted\n"steps":\n  - [\n',
      'shared/auth/single.yaml': "'steps':\n  - [\n",
    }));
    const listed = await w.list(['--env', 'dev']);
    assert.deepEqual([listed.code, [...new Set(listed.problems.map((p) => p.file))].sort()], [2,
      ['shared/auth/broken.yaml', 'shared/auth/single.yaml', 'shared/bom.yaml', 'shared/quoted.yaml', 'shared/top.yaml']], paths);
  }
});

test('list prints the load warnings on stderr and lists them in --json', async (t) => {
  const w = await world(t, {
    ...WORKSPACE,
    '.apollo/tests/warned.yaml': "name: Warned\nsteps:\n  - Tap\n  - { assert: { not_visible: 'role:password' } }\n",
  });
  assert.equal(await w.cli(['list']), 0, w.stderr.text);
  assert.match(w.stderr.text, /^warning: .*warned\.yaml: line 4: assert not_visible: no control is known to have the role "password"/m);
  const doc = await w.list() as unknown as { code: number; warnings: { file: string; message: string }[] };
  assert.equal(doc.code, 0);
  assert.deepEqual(doc.warnings.map((x) => x.file), ['.apollo/tests/warned.yaml']);
});
