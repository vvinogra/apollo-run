// The replay cache through `apollo-run run` end to end (openspec/specs/replay-cache/spec.md; the scenario
// map is in runner/src/replay-spec.test.ts): a temp workspace whose env file sets app_file, so the
// build is hashed and the cache is read; fake devices; a scripted fake planner whose calls are counted.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import type { CacheFile } from '@apollo-run/replay';
import { main, type CliDeps } from './main.js';

/** A counter with Next (+1) and a +10 button whose text can change. */
function counterApp(tenText: string): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: (app) => [
          { key: 'count', className: 'android.widget.TextView', id: 'count', text: `Count: ${Number(app.data.count ?? 0)}`, bounds: { x: 0, y: 200, width: 1080, height: 120 } },
          {
            key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 },
            onTap: (a) => { a.data.count = Number(a.data.count ?? 0) + 1; },
          },
          {
            key: 'ten', className: 'android.widget.Button', id: 'ten', text: tenText, bounds: { x: 60, y: 900, width: 960, height: 140 },
            onTap: (a) => { a.data.count = Number(a.data.count ?? 0) + 10; },
          },
        ],
      },
    },
  };
}
const probe = new FakeApp(counterApp('Add ten'));
const base = { plan: '[→ step]', think: 'thinking' };
const act = (description: string, index: number): FakeStep => reply({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description, index } } } });
const tapNext = (): FakeStep => act('the Next button', probe.find('next').index);
const tapTen = (): FakeStep => act('the +10 button', probe.find('ten').index);
const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });

class Capture {
  text = '';
  write(s: string): void { this.text += s; }
}

const testYaml = (second: string): string => `name: Counter\nsteps:\n  - Tap Next\n  - ${second}\n  - Tap Next again\n`;

test('CLI round trip: record, replay with no model call, edit a step, rename a button and heal, then replay everything', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-cli-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(path.join(root, '.apollo', 'tests'), { recursive: true });
  await mkdir(path.join(root, '.apollo', 'env'), { recursive: true });
  await mkdir(path.join(root, 'build'), { recursive: true });
  await mkdir(home);
  const testFile = path.join(root, '.apollo', 'tests', 'counter.yaml');
  await writeFile(testFile, testYaml('Tap Add ten'));
  // app_file pins the build (its sha256 is in every key), so the CLI reads the cache.
  await writeFile(path.join(root, '.apollo', 'env', 'dev.yaml'), 'app:\n  android: com.example.shop\napp_file:\n  android: ../../build/app.apk\n');
  await writeFile(path.join(root, 'build', 'app.apk'), 'apk build 1');

  let tenText = 'Add ten';
  let script: FakeStep[] = [];
  let calls = 0;
  const apps: FakeApp[] = [];
  const stdout = new Capture();
  const stderr = new Capture();
  const deps: Partial<CliDeps> = {
    cwd: root,
    env: {},
    home,
    stdout,
    stderr,
    signals: new EventEmitter(),
    exit: () => {},
    createPool: () => ({
      list: async () => [],
      acquire: async () => { const app = new FakeApp(counterApp(tenText)); apps.push(app); return app; },
      release: async () => {},
    }),
    llm: (_config, meter) => {
      const fake = fakeLlm({ planner: script }, { meter });
      const generateStructured: typeof fake.llm.generateStructured = (...args) => { calls++; return fake.llm.generateStructured(...args); };
      return { generateStructured };
    },
    testOptions: { graceMs: 50 },
  };
  /** One `apollo-run run`: exit code 0, and the test's cache line (replayed, live, healed) and model calls. */
  const runOnce = async (planner: FakeStep[]): Promise<{ counts: string; calls: number; count: unknown }> => {
    script = planner;
    calls = 0;
    stdout.text = '';
    const code = await main(['run'], deps);
    assert.equal(code, 0, stderr.text + stdout.text);
    const line = /^ {2}cache {2}(\d+) replayed {2}(\d+) live {2}(\d+) healed$/m.exec(stdout.text);
    assert.ok(line, stdout.text);
    return { counts: line.slice(1).join(' '), calls, count: apps.at(-1)!.data.count };
  };
  const cacheDir = path.join(root, '.apollo', 'cache');
  const entries = async (): Promise<CacheFile['steps']> => {
    const files = await readdir(cacheDir);
    assert.deepEqual(files.length, 1, files.join(', '));
    return (JSON.parse(await readFile(path.join(cacheDir, files[0]!), 'utf8')) as CacheFile).steps;
  };

  // Run 1 records: every step runs live and is stored.
  const first = await runOnce([tapNext(), done(), tapTen(), done(), tapNext(), done()]);
  assert.deepEqual(first, { counts: '0 3 0', calls: 6, count: 12 });
  assert.deepEqual((await entries()).map((s) => s.index), [0, 1, 2]);
  assert.doesNotMatch(stderr.text, /not read for/, 'app_file is set: the cache is read');

  // Run 2 replays every step: zero model calls, same outcome on the device.
  assert.deepEqual(await runOnce([]), { counts: '3 0 0', calls: 0, count: 12 });
  assert.match(stdout.text, /^cache {2}3 steps replayed {2}0 live {2}0 healed$/m);

  // Run 3: step 2 edited. Step 1 replays; step 2 and the step after it run live (their keys chain the edit).
  await writeFile(testFile, testYaml('Tap the Add ten button'));
  assert.deepEqual(await runOnce([tapTen(), done(), tapNext(), done()]), { counts: '1 2 0', calls: 4, count: 12 });
  const edited = await entries();
  const atStep2 = edited.filter((s) => s.index === 1);
  assert.deepEqual(atStep2.map((s) => s.actions[0]!.selector?.text), ['Add ten', 'Add ten'], 'the edited text keys a new variant');

  // Run 4: the +10 button is renamed. Only step 2 calls the model; it heals under its own key.
  tenText = 'Plus ten';
  assert.deepEqual(await runOnce([tapTen(), done()]), { counts: '2 1 1', calls: 2, count: 12 });
  const healed = await entries();
  const healedStep2 = healed.filter((s) => s.index === 1);
  assert.deepEqual(healedStep2.map((s) => s.key), atStep2.map((s) => s.key), 'replaced in place, no new variant');
  assert.deepEqual(healedStep2.map((s) => s.actions[0]!.selector?.text), ['Add ten', 'Plus ten'], 'the current key holds the healed path');
  // Other steps keep their keys and paths (their screenshot hashes change with the renamed button).
  const paths = (steps: CacheFile['steps']) => steps.filter((s) => s.index !== 1).map((s) => [s.index, s.key, s.actions.map((a) => [a.action, a.selector])]);
  assert.deepEqual(paths(healed), paths(edited), 'other steps untouched');

  // Run 5: every step replays.
  assert.deepEqual(await runOnce([]), { counts: '3 0 0', calls: 0, count: 12 });
});
