// Proves the stub LLM (stub-llm.mjs) drives the real agent loop and the real CLI without a device:
// a FakeApp that mimics the sample app's one screen stands in for the emulator.
// Run with `npm run test:e2e-stub` (after `npm run build`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { runFlashStep } from '@apollo-run/agent';
import { FakeApp } from '@apollo-run/agent/testing';
import { createLlmClient } from '@apollo-run/providers';
import { main } from '@apollo-run/cli';
import { answer, elementsAfter, grounder, parseElementLine, planner, startStubServer, SAMPLE_APP_ID } from './stub-llm.mjs';

const here = path.dirname(fileURLToPath(import.meta.url));
const WORKSPACE = path.resolve(here, '../../examples/e2e-android');
const W = 1080;

/** The sample app's one screen, as plain Android views (see the e2e workspace). */
function sampleApp() {
  return {
    appId: SAMPLE_APP_ID,
    start: 'main',
    screens: {
      main: {
        render: (app) => [
          { key: 'title', className: 'android.widget.TextView', text: 'Apollo Sample', bounds: { x: 0, y: 150, width: W, height: 120 } },
          { key: 'email', className: 'android.widget.EditText', id: 'email', hint: 'Email', field: 'email', bounds: { x: 60, y: 320, width: 960, height: 140 } },
          { key: 'remember', className: 'android.widget.CheckBox', id: 'remember', text: 'Remember me', bounds: { x: 60, y: 500, width: 960, height: 120 }, onTap: () => {} },
          { key: 'notifications', className: 'android.widget.Switch', id: 'notifications', text: 'Notifications', bounds: { x: 60, y: 640, width: 960, height: 120 }, onTap: () => {} },
          { key: 'help', className: 'android.widget.TextView', id: 'help', text: 'Need help?', bounds: { x: 60, y: 780, width: 400, height: 100 }, onTap: () => {} },
          { key: 'status', className: 'android.widget.TextView', id: 'status', text: String(app.data.status ?? 'Signed out'), bounds: { x: 60, y: 900, width: 960, height: 100 } },
          {
            key: 'sign_in', className: 'android.widget.Button', id: 'sign_in', text: 'Sign in', bounds: { x: 60, y: 1040, width: 960, height: 140 },
            onTap: (a) => { a.data.status = a.fields.email ? `Welcome, ${a.fields.email}` : 'Email is required'; },
          },
        ],
      },
    },
  };
}

/** A pool of one FakeApp, with the app not yet launched (the launcher in front). */
function fakePool(app) {
  return {
    list: async () => [app.device],
    acquire: async () => app,
    release: async () => {},
  };
}

async function withStub(fn) {
  const lines = [];
  const { server, port } = await startStubServer({ port: 0, log: (l) => lines.push(l) });
  try {
    return await fn(port, lines);
  } finally {
    await new Promise((r) => server.close(r));
  }
}

const stubModels = (port) => ({
  default: 'stub/planner',
  roles: { grounder: { model: 'stub/grounder' }, verifier: { model: 'stub/verifier' } },
  providers: { stub: { type: 'openai-compatible', baseUrl: `http://127.0.0.1:${port}/v1`, structuredOutputs: true } },
  retry: { maxAttempts: 1 },
});

test('element lines parse as formatNode writes them', () => {
  assert.deepEqual(parseElementLine('[12] edit_text "Email" id="email" hint="Email" @(60,320,960,140) unchecked focused'), {
    index: 12, role: 'edit_text', text: 'Email', label: undefined, id: 'email', hint: 'Email',
    bounds: { x: 60, y: 320, width: 960, height: 140 }, flags: ['unchecked', 'focused'],
  });
  assert.equal(parseElementLine('[3] button "say \\"hi\\"" @(0,0,1,1)').text, 'say "hi"');
  assert.equal(elementsAfter('Elements:\n[1] button "A" @(0,0,1,1)\n(2 more elements not listed)').length, 1);
});

test('planner rules: launch, type, tap, done', () => {
  // As formatNode lists the sample app since the driver reports hints and checkable state: the empty
  // Email field shows only its hint, and plain text (the status line) is left to the screenshot.
  const screen = (app, email, { welcome = false, history = '(none)' } = {}) => `Goal:\nType qa@example.com in the Email field and tap Sign in\n\nHistory:\n${history}\n\n`
    + `Current screen:\nPlatform: Android\nApp in foreground: "${app}"\nScreen: 1080x2400\nElements:\n`
    + `[3] EditText ${email ? `"${email}" ` : ''}hint="Email" @(60,320,960,140) editable\n[8] Button "Sign in" @(60,1040,960,140)\n`
    + (welcome ? '[9] TextView "Welcome, qa@example.com" @(60,1200,960,100) clickable\n' : '')
    + '\nCurrent screenshot:';
  assert.deepEqual(planner(screen('com.android.launcher', '')).decision, { status: 'act', action: { type: 'launch_app', appId: SAMPLE_APP_ID } });
  assert.equal(planner(screen(SAMPLE_APP_ID, '')).decision.action.type, 'input_text');
  assert.equal(planner(screen(SAMPLE_APP_ID, 'qa@example.com')).decision.action.type, 'tap');
  assert.equal(planner(screen(SAMPLE_APP_ID, 'qa@example.com', { welcome: true })).decision.status, 'done');
  // The welcome line is not listed: a Sign in tap that changed the screen ends the step.
  const tapped = '1. input_text "qa@example.com" on the Email field -> done\n2. tap on the "Sign in" button -> done';
  assert.equal(planner(screen(SAMPLE_APP_ID, 'qa@example.com', { history: tapped })).decision.status, 'done');
  const unchanged = '1. tap on the "Sign in" button -> done, screen unchanged';
  assert.equal(planner(screen(SAMPLE_APP_ID, 'qa@example.com', { history: unchanged })).decision.action.type, 'tap');
});

test('grounder picks the described element, or not_found', () => {
  const els = 'Elements:\n[2] text_view "Apollo Sample" @(0,0,1,1)\n[3] EditText hint="Email" id="email" @(0,0,1,1)\n[9] button "Sign in" id="sign_in" @(0,0,1,1)\n[10] text_view "Need help?" id="help" @(0,0,1,1)';
  assert.deepEqual(grounder(`Target: the Email field\nFor action: input_text\n\n${els}`).result, { status: 'index', index: 3 });
  assert.deepEqual(grounder(`Target: the "Sign in" button\n\n${els}`).result, { status: 'index', index: 9 });
  assert.deepEqual(grounder(`Target: the Logout button\n\n${els}`).result, { status: 'not_found' });
});

test('the role comes from the JSON schema in the system prompt or response_format, else the model name', () => {
  const sys = (props) => ({ role: 'system', content: `rules\n\nIt must validate against this JSON Schema:\n${JSON.stringify({ type: 'object', properties: props })}` });
  assert.equal(answer({ model: 'x', messages: [sys({ verdict: {} }), { role: 'user', content: 'Screen now:\nElements:\n' }] }).role, 'verifier');
  assert.equal(answer({ model: 'x', response_format: { type: 'json_schema', json_schema: { schema: { properties: { reason: {}, result: {} } } } }, messages: [] }).role, 'grounder');
  assert.equal(answer({ model: 'stub/planner', messages: [] }).role, 'planner');
});

for (const profile of ['flash', 'pro']) {
  test(`${profile}: the real agent loop signs in on a fake sample app through the stub over HTTP`, async () => {
    await withStub(async (port, log) => {
      const app = new FakeApp(sampleApp());
      app.foreground = 'com.android.launcher';
      const llm = createLlmClient({ config: stubModels(port), trust: { trusted: true }, env: {} });
      const res = await runFlashStep({
        goal: 'Type qa@example.com in the Email field and tap Sign in',
        driver: app, llm, signal: AbortSignal.timeout(30_000), maxActions: 10,
        appIds: [SAMPLE_APP_ID], platform: 'android', profile,
      });
      assert.equal(res.status, 'passed', res.reason);
      assert.equal(app.data.status, 'Welcome, qa@example.com');
      assert.deepEqual(res.actions.map((a) => a.action.type), ['launch_app', 'tap', 'input_text', 'tap']);
      const roles = log.map((l) => /^stub-llm #\d+ (\w+)/.exec(l)[1]);
      assert.deepEqual(roles, ['planner', 'planner', 'grounder', 'planner', 'grounder', 'planner', ...(profile === 'pro' ? ['verifier'] : [])]);
    });
  });
}

test('the CLI runs the e2e workspace against a fake device through the stub and exits 0', async () => {
  await withStub(async (port, log) => {
    const tmp = await mkdtemp(path.join(tmpdir(), 'apollo-stub-e2e-'));
    try {
      const models = path.join(tmp, 'models.yaml');
      const yaml = (await readFile(path.join(here, 'models.yaml'), 'utf8')).replace('127.0.0.1:41234', `127.0.0.1:${port}`);
      await writeFile(models, yaml);
      const app = new FakeApp(sampleApp());
      app.foreground = 'com.android.launcher';
      const out = [];
      const err = [];
      const code = await main(['run', '--models', models, '--artifacts', path.join(tmp, 'artifacts'), '--cache', 'off', '--profile', 'flash', '--max-run-cost-usd', '1'], {
        cwd: WORKSPACE,
        env: { PATH: process.env.PATH },
        home: '',
        stdout: { write: (t) => out.push(t) },
        stderr: { write: (t) => err.push(t) },
        signals: { on: () => {}, off: () => {} },
        exit: () => {},
        createPool: () => fakePool(app),
      });
      assert.equal(code, 0, `stdout:\n${out.join('')}\nstderr:\n${err.join('')}`);
      assert.match(out.join(''), /models: .*models\.yaml \(flag, trusted\)/);
      assert.equal(app.data.status, 'Welcome, qa@example.com');
      const junit = await readFile(path.join(tmp, 'artifacts', 'junit.xml'), 'utf8');
      assert.match(junit, /<testsuites name="e2e-android" tests="1" failures="0" errors="0" skipped="0"/);
      assert.match(junit, /<testcase name="sign-in" [^>]*file="tests\/sign-in\.yaml"/);
      // models.yaml turns structuredOutputs on: the schema went in response_format (json_schema).
      assert.ok(log.some((l) => / grounder \(model grounder, json_schema\): index /.test(l)), log.join('\n'));
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

test('the stub answers bad requests with 400 and keeps serving', async () => {
  await withStub(async (port) => {
    const post = (body) => fetch(`http://127.0.0.1:${port}/v1/chat/completions`, { method: 'POST', headers: { 'content-type': 'application/json' }, body });
    for (const body of ['null', '[1]', '"x"', '{not json']) assert.equal((await post(body)).status, 400, body);
    assert.equal((await fetch(`http://127.0.0.1:${port}/health`)).status, 200);
  });
});

/**
 * Runs run-android.sh with a fake adb and, on PATH as `node`, a shell script: the stub runs for real
 * (or `stub` runs instead), and the CLI is replaced by one that asks the stub its --models file names.
 */
async function runAndroidScript(t, { stub = 'exec "$REAL_NODE" "$@"' } = {}) {
  const tmp = await mkdtemp(path.join(tmpdir(), 'apollo-run-android-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const bin = path.join(tmp, 'bin');
  await mkdir(bin);
  const shim = async (name, body) => {
    await writeFile(path.join(bin, name), `#!/bin/sh\n${body}\n`);
    await chmod(path.join(bin, name), 0o755);
  };
  await shim('adb', 'exit 0');
  await shim('node', `case "$1" in\n  */stub-llm.mjs) ${stub} ;;\n  *) exec "$REAL_NODE" "$FAKE_CLI" "$@" ;;\nesac`);
  const seen = path.join(tmp, 'seen.json');
  await writeFile(path.join(tmp, 'cli.mjs'), `
    import { readFile, writeFile } from 'node:fs/promises';
    const arg = (name) => process.argv[process.argv.indexOf(name) + 1];
    const url = /base_url: (\\S+)\\/v1/.exec(await readFile(arg('--models'), 'utf8'))[1];
    const health = await fetch(url + '/health');
    await writeFile(process.env.SEEN, JSON.stringify({ url, ok: health.ok, artifacts: arg('--artifacts') }));
  `);
  const env = { ...process.env, PATH: `${bin}${path.delimiter}${process.env.PATH}`, REAL_NODE: process.execPath, FAKE_CLI: path.join(tmp, 'cli.mjs'), SEEN: seen };
  const script = path.join(here, 'run-android.sh');
  const res = await new Promise((resolve) => {
    execFile(script, ['emulator-0', 'sample.apk', 'out'], { cwd: tmp, env, timeout: 60_000 }, (error, stdout, stderr) => {
      resolve({ code: error ? error.code : 0, stdout, stderr });
    });
  });
  const cli = await readFile(seen, 'utf8').then(JSON.parse, () => undefined);
  return { ...res, tmp: await realpath(tmp), cli };
}

const noBash = process.platform === 'win32' && 'run-android.sh needs bash';

test('run-android.sh starts the stub on a free port, so a busy 41234 does not stop the run', { skip: noBash }, async (t) => {
  // Another listener on the old fixed port, answering /health as the stub would.
  const other = createServer((_req, res) => res.end('ok'));
  await new Promise((resolve) => other.once('error', resolve).listen(41234, '127.0.0.1', resolve));
  t.after(() => other.close());
  const { code, stdout, stderr, tmp, cli } = await runAndroidScript(t);
  assert.equal(code, 0, stdout + stderr);
  assert.ok(cli?.ok, stdout + stderr);
  assert.notEqual(new URL(cli.url).port, '41234');
  // Under the folder the script was given, not under the workspace it runs the CLI from.
  assert.equal(cli.artifacts, path.join(tmp, 'out', 'run'));
});

test('run-android.sh prints the stub log when the stub does not come up, and runs nothing', { skip: noBash }, async (t) => {
  const { code, stdout, cli } = await runAndroidScript(t, { stub: 'echo "stub-llm: listen EADDRINUSE" >&2; exit 1' });
  assert.equal(code, 1);
  assert.match(stdout, /did not come up[^]*listen EADDRINUSE/);
  assert.equal(cli, undefined);
});
