// `diagnose_setup` through an in-process MCP client, with a fake host: every host command is answered
// from a table (or missing), so the checks are the same on any machine. The checks themselves are
// runDoctor's (packages/runner/src/doctor.test.ts); this pins the tool: its shape, the platform
// filter, the server's own mcp: config check, and that key values never reach the result.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Runner } from '@apollo-run/devices';
import { Client } from '@modelcontextprotocol/client';
import { InMemoryTransport } from '@modelcontextprotocol/server';
import { InflightCalls } from './registry.js';
import { createServer } from './server.js';
import type { ToolGroup } from './tools/groups.js';

interface Check {
  id: string;
  title: string;
  platform: 'android' | 'ios' | null;
  status: 'ok' | 'warn' | 'fail' | 'skip';
  summary: string;
  fix: string | null;
}
interface Diagnosis {
  schemaVersion: number;
  ok: boolean;
  counts: Record<Check['status'], number>;
  checks: Check[];
  next: string;
}

const KEY = 'sk-ant-diagnose-test-0123456789abcdef';

/** A fake host where only the commands in `table` exist (`<program> <args...>` prefixes). */
function fakeHost(table: Record<string, string>): { run: Runner; calls: string[] } {
  const calls: string[] = [];
  const run: Runner = async (file, args, opts) => {
    assert.ok(opts?.timeoutMs, 'every host command has a timeout');
    const line = [path.basename(file), ...args].join(' ');
    calls.push(line);
    const key = Object.keys(table).find((k) => line.startsWith(k));
    if (key === undefined) throw Object.assign(new Error(`spawn ${file} ENOENT`), { code: 'ENOENT' });
    return { code: 0, stdout: table[key]!, stderr: '', timedOut: false };
  };
  return { run, calls };
}

async function connect(
  t: { after(fn: () => Promise<void>): void },
  opts: { table?: Record<string, string>; userConfig?: string; env?: Record<string, string>; workspaceConfig?: string; checkout?: boolean; toolGroups?: readonly ToolGroup[] } = {},
): Promise<{ client: Client; calls: string[]; stderr: string[] }> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), 'apollo-mcp-diagnose-')));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  await mkdir(path.join(root, '.apollo', 'tests'), { recursive: true });
  await mkdir(home, { recursive: true });
  // `checkout`: the project and the home directory in one git checkout (HOME in the checkout).
  if (opts.checkout) await mkdir(path.join(dir, '.git'));
  if (opts.workspaceConfig !== undefined) await writeFile(path.join(root, 'apollo.config.yaml'), opts.workspaceConfig);
  const apk = path.join(dir, 'driver.apk');
  await writeFile(apk, 'apk');
  if (opts.userConfig !== undefined) await writeFile(path.join(home, 'config.yaml'), opts.userConfig);
  const host = fakeHost(opts.table ?? {});
  const stderr: string[] = [];
  const shutdown = new AbortController();
  const inflight = new InflightCalls();
  const env = {
    APOLLO_ANDROID_DRIVER_APK: apk,
    APOLLO_ANDROID_TEST_APK: apk,
    APOLLO_ANDROID_DRIVER_SHA256: 'a'.repeat(64),
    APOLLO_ANDROID_TEST_SHA256: 'b'.repeat(64),
    ...opts.env,
  };
  const server = createServer(
    { cwd: root, home, env, stderr: { write: (s: string) => stderr.push(s) }, shutdown: shutdown.signal, inflight },
    {
      toolGroups: opts.toolGroups,
      runs: {
        createPool: () => {
          throw new Error('diagnose_setup must not create the device pool');
        },
        userConfigPath: path.join(home, 'config.yaml'),
        doctor: { run: host.run, hostPlatform: 'linux', nodeVersion: '22.14.0', timeoutMs: 5_000 },
      },
    },
  );
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await server.connect(serverSide);
  const client = new Client({ name: 'apollo-mcp-diagnose-test', version: '0.0.0' });
  await client.connect(clientSide);
  t.after(async () => {
    shutdown.abort(new Error('test over'));
    await inflight.settled();
    await client.close();
    await server.close();
    await rm(dir, { recursive: true, force: true });
  });
  return { client, calls: host.calls, stderr };
}

async function diagnose(client: Client, args: Record<string, unknown> = {}): Promise<{ out: Diagnosis; text: string; byId: Record<string, Check> }> {
  const result = await client.callTool({ name: 'diagnose_setup', arguments: args });
  const first = result.content[0];
  assert.ok(first && first.type === 'text');
  assert.equal(result.isError, undefined, first.text);
  const out = result.structuredContent as unknown as Diagnosis;
  return { out, text: first.text, byId: Object.fromEntries(out.checks.map((c) => [c.id, c])) };
}

test('diagnose_setup: adb missing fails and says how to install it (scenario)', async (t) => {
  const { client, calls } = await connect(t, { table: { 'mitmdump --version': 'Mitmproxy: 11.0.2\n', 'scrcpy --version': 'scrcpy 2.4\n' } });
  const { out, byId } = await diagnose(client, { platform: 'android' });
  assert.equal(out.ok, false);
  assert.equal(byId.adb!.status, 'fail');
  assert.match(byId.adb!.summary, /adb was not found/);
  assert.match(byId.adb!.fix ?? '', /Install the Android SDK platform-tools/);
  assert.match(out.next, /Fix the failed checks \(adb, android-devices\)/);
  assert.equal(out.checks.filter((c) => c.platform === 'ios').length, 0, 'only the platform asked for');
  assert.equal(byId['mcp-config']!.status, 'ok');
  assert.match(byId['mcp-config']!.summary, /limits from defaults: .*runs and host-agent actions: the default policy, inside the app \(no allow: grants\)/);
  assert.equal(out.counts.fail, out.checks.filter((c) => c.status === 'fail').length);
  assert.ok(calls.includes('adb version'));
  assert.ok(!calls.some((c) => c.startsWith('adb devices')), 'devices are not listed without adb');
});

test('diagnose_setup: the result carries the doctor report\'s schemaVersion as its first key, and the output schema requires it', async (t) => {
  const { client } = await connect(t, { table: { 'mitmdump --version': 'Mitmproxy: 11.0.2\n' } });
  const { out, text } = await diagnose(client, { platform: 'android' });
  assert.equal(out.schemaVersion, 1);
  assert.equal(Object.keys(out)[0], 'schemaVersion');
  assert.deepEqual(Object.keys(out), ['schemaVersion', 'ok', 'counts', 'checks', 'next']);
  assert.equal(Object.keys(JSON.parse(text) as object)[0], 'schemaVersion', 'in the text content too');
  const { tools } = await client.listTools();
  const schema = tools.find((x) => x.name === 'diagnose_setup')!.outputSchema as { properties: Record<string, { const?: unknown }>; required: string[] };
  assert.equal(schema.properties.schemaVersion!.const, 1);
  assert.equal(Object.keys(schema.properties)[0], 'schemaVersion');
  assert.ok(schema.required.includes('schemaVersion'));
});

test('diagnose_setup: a ready emulator on linux is ready to test; iOS is skipped, a failure only when asked for', async (t) => {
  const { client } = await connect(t, {
    table: {
      'adb version': 'Android Debug Bridge version 1.0.41\n',
      'adb devices -l': 'List of devices attached\nemulator-5554\tdevice model:Pixel_8\n\n',
      'adb -s': '1\n',
      'mitmdump --version': 'Mitmproxy: 11.0.2\n',
      'scrcpy --version': 'scrcpy 2.4\n',
    },
  });
  const all = await diagnose(client);
  assert.equal(all.out.ok, true, all.out.checks.filter((c) => c.status === 'fail').map((c) => `${c.id}: ${c.summary}`).join('\n'));
  assert.equal(all.byId['android-devices']!.status, 'ok');
  assert.deepEqual(all.out.checks.filter((c) => c.platform === 'ios').map((c) => c.status), ['skip', 'skip', 'skip', 'skip', 'skip']);
  assert.match(all.out.next, /^Ready to test/);

  const ios = await diagnose(client, { platform: 'ios' });
  assert.equal(ios.out.ok, false);
  assert.equal(ios.byId.xcode!.status, 'fail');
  assert.match(ios.byId.xcode!.fix ?? '', /Mac with Xcode/);
  assert.equal(ios.byId.adb, undefined);
});

test('diagnose_setup: its next step names list_devices only on a server that exposes the device group', async (t) => {
  const table = {
    'adb version': 'Android Debug Bridge version 1.0.41\n',
    'adb devices -l': 'List of devices attached\nemulator-5554\tdevice model:Pixel_8\n\n',
    'adb -s': '1\n',
    'mitmdump --version': 'Mitmproxy: 11.0.2\n',
    'scrcpy --version': 'scrcpy 2.4\n',
  };
  const full = await diagnose((await connect(t, { table })).client);
  assert.equal(full.out.next, 'Ready to test; the warnings are optional tools or a partial setup. list_devices shows the devices.');
  const narrowed = await connect(t, { table, toolGroups: ['tests'] });
  assert.ok(!(await narrowed.client.listTools()).tools.some((tool) => tool.name === 'list_devices'));
  const tests = await diagnose(narrowed.client);
  assert.equal(tests.out.ok, true);
  assert.equal(tests.out.next, 'Ready to test; the warnings are optional tools or a partial setup.');
  // A failed check points at diagnose_setup itself, which every server has.
  const failing = await diagnose((await connect(t, { toolGroups: ['tests'] })).client, { platform: 'android' });
  assert.match(failing.out.next, /^Fix the failed checks \(.*\) as each fix says, then call diagnose_setup again\.$/);
});

test('diagnose_setup: provider keys by name only; an invalid limits: section or allow: fails with the file to fix', async (t) => {
  const { client, stderr } = await connect(t, {
    userConfig: 'models:\n  default: anthropic/claude-test\nlimits:\n  max_run_cost_usd: -1\n',
    env: { ANTHROPIC_API_KEY: KEY },
  });
  const { byId, text } = await diagnose(client);
  assert.equal(byId.models!.status, 'ok');
  assert.match(byId.models!.summary, /anthropic\/claude-test/);
  assert.ok(!text.includes(KEY) && !stderr.join('').includes(KEY), 'the key value is never shown');
  assert.equal(byId['mcp-config']!.status, 'fail');
  assert.match(byId['mcp-config']!.summary, /invalid limits: section/);
  assert.match(byId['mcp-config']!.fix ?? '', /config\.yaml as the message says/);

  const granted = await connect(t, { userConfig: 'allow: [other-apps, deep-links, clear-state]\n' });
  const g = await diagnose(granted.client);
  assert.equal(g.byId['mcp-config']!.status, 'ok');
  assert.match(g.byId['mcp-config']!.summary, /also allowed \(allow:\): clear-state, deep-links, other-apps/);

  const unknown = await connect(t, { userConfig: 'allow: [clear_state]\n' });
  const u = await diagnose(unknown.client);
  assert.equal(u.byId['mcp-config']!.status, 'fail');
  assert.match(u.byId['mcp-config']!.summary, /allow: unknown name "clear_state"; valid names: clear-state, /);
  assert.match(u.byId['mcp-config']!.fix ?? '', /allow: names: clear-state, .*other-apps/);
});

test('diagnose_setup: a section of apollo.config.yaml that is not read is warned about once, under workspace', async (t) => {
  const { byId } = await diagnose((await connect(t, { workspaceConfig: 'path:\n  tests: e2e\n' })).client);
  assert.equal(byId.workspace!.status, 'warn');
  assert.match(byId.workspace!.summary, /unknown section path: is ignored \(did you mean paths:\?\)/);
  assert.equal(byId['mcp-config']!.status, 'ok', byId['mcp-config']!.summary);
  assert.doesNotMatch(byId['mcp-config']!.summary, /unknown section/);
  // allow: there is not the workspace check's to report: it stays with the opt-ins.
  const allow = await diagnose((await connect(t, { workspaceConfig: 'allow: [other-apps]\n' })).client);
  assert.equal(allow.byId['mcp-config']!.status, 'warn');
  assert.match(allow.byId['mcp-config']!.summary, /apollo\.config\.yaml: allow:/);
});

test('diagnose_setup: a workspace config that does not load does not make a user config in the checkout trusted', async (t) => {
  const userConfig = 'models:\n  default: anthropic/claude-test\nallow: [other-apps, clear-state]\nlimits:\n  max_run_cost_usd: 50\n';
  const env = { ANTHROPIC_API_KEY: KEY };
  // HOME in the checkout, and apollo.config.yaml does not load: both the models config and the
  // opt-ins are judged against the checkout the workspace would be loaded from.
  const inside = await connect(t, { userConfig, env, checkout: true, workspaceConfig: 'paths: 5\n' });
  const i = await diagnose(inside.client);
  assert.match(i.byId.models!.summary, /config\.yaml \(untrusted\)/);
  assert.equal(i.byId['mcp-config']!.status, 'warn');
  assert.match(i.byId['mcp-config']!.summary, /limits from defaults: .*the default policy, inside the app \(no allow: grants\)/);
  assert.match(i.byId['mcp-config']!.summary, /allow: is ignored: no workspace loaded, and this user-level config is inside the directory it would be loaded from or the git checkout of /);
  // Outside the checkout, the same broken workspace changes nothing: trusted, as before.
  const outside = await connect(t, { userConfig, env, workspaceConfig: 'paths: 5\n' });
  const o = await diagnose(outside.client);
  assert.match(o.byId.models!.summary, /config\.yaml \(trusted\)/);
  assert.equal(o.byId['mcp-config']!.status, 'ok');
  assert.match(o.byId['mcp-config']!.summary, /limits from .*config\.yaml: \$50 per run.*also allowed \(allow:\): clear-state, other-apps/);
});

test('diagnose_setup: unknown arguments and platforms are refused', async (t) => {
  const { client } = await connect(t);
  for (const args of [{ platform: 'windows' }, { fix: true }]) {
    const result = await client.callTool({ name: 'diagnose_setup', arguments: args });
    assert.equal(result.isError, true);
  }
});
