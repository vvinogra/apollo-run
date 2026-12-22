// Tool groups: which tools a server exposes (tools/groups.ts), through an in-process MCP client. The
// two always-on tools are in every list; a tool of a group that is off is not registered, so a
// host cannot list it or call it; the server instructions, `get_server_info` and every text that
// points from one group at another follow the selection. The same over stdio is in e2e.test.ts
// (the server process) and packages/cli/src/mcp-command.test.ts (`apollo-run mcp serve --tools`).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { tmpdir } from 'node:os';
import { SHOP_APP } from '@apollo-run/agent/testing';
import { HOST_NO_SECRETS, HOST_NO_SECRETS_NO_RUN_TOOL } from './host.js';
import { descriptionOf } from './registry.js';
import { createServer, serverInstructions } from './server.js';
import {
  ALWAYS_ON_TOOLS,
  checkToolGroups,
  isEveryToolGroup,
  isToolEnabled,
  normalizeToolGroups,
  parseToolGroups,
  TOOL_GROUP_TOOLS,
  TOOL_GROUPS,
  toolGroupOf,
  ToolGroupsError,
  validToolGroupSelections,
  type ToolGroup,
} from './tools/groups.js';
import { BUILTIN_TOOLS, enabledTools } from './tools/index.js';
import { acquire, call, refused, world } from './test-support/host-world.js';

const ALWAYS = ['get_server_info', 'diagnose_setup'];
const TESTS = ['list_tests', 'run_tests', 'get_run', 'answer_run', 'stop_run', 'inspect_trace'];
const DEVICE = ['list_devices', 'acquire_device', 'observe_device', 'act_on_device', 'wait_for_condition', 'get_ui_tree', 'install_app', 'save_as_test', 'release_device'];
const DEBUG = ['get_app_logs', 'get_network_requests', 'set_network_faults', 'get_app_state', 'get_app_performance', 'record_screen', 'export_bug_report'];
const OF: Record<ToolGroup, string[]> = { tests: TESTS, device: DEVICE, debug: DEBUG };

/** The selections a server starts with, written out: debug never without device. */
const SELECTIONS: ToolGroup[][] = [['tests'], ['device'], ['tests', 'device'], ['device', 'debug'], ['tests', 'device', 'debug']];

const expectedTools = (groups: readonly ToolGroup[]): string[] => [...ALWAYS, ...TOOL_GROUPS.filter((g) => groups.includes(g)).flatMap((g) => OF[g])];

test('tool groups: the membership is the documented one, and every built-in tool is always on or in exactly one group', () => {
  assert.deepEqual([...TOOL_GROUPS], ['tests', 'device', 'debug']);
  assert.deepEqual([...ALWAYS_ON_TOOLS], ALWAYS);
  assert.deepEqual(TOOL_GROUP_TOOLS, OF);
  // The definitions, in the order tools/list gives them: always-on first, then group by group.
  assert.deepEqual(BUILTIN_TOOLS.map((tool) => tool.name), [...ALWAYS, ...TESTS, ...DEVICE, ...DEBUG]);
  assert.equal(BUILTIN_TOOLS.length, 24);
  for (const tool of BUILTIN_TOOLS) {
    const groups = TOOL_GROUPS.filter((group) => TOOL_GROUP_TOOLS[group].includes(tool.name));
    assert.equal(groups.length + (ALWAYS.includes(tool.name) ? 1 : 0), 1, `${tool.name} is always on or in one group`);
    assert.equal(toolGroupOf(tool.name), groups[0]);
  }
  // A tool that is in no group (a test's own) is exposed whatever the selection.
  assert.equal(toolGroupOf('slow_tool'), undefined);
  assert.equal(isToolEnabled('slow_tool', ['tests']), true);
  assert.equal(isToolEnabled('acquire_device', ['tests']), false);
  assert.deepEqual(enabledTools(['tests']).map((tool) => tool.name), [...ALWAYS, ...TESTS]);
});

test('tool groups: the valid selections are tests, device, tests+device, device+debug and all; debug without device is refused', () => {
  assert.deepEqual(validToolGroupSelections(), SELECTIONS);
  assert.deepEqual(checkToolGroups(['debug', 'device', 'device']), ['device', 'debug'], 'no repeats, in the groups\' own order');
  assert.deepEqual(normalizeToolGroups(['device', 'tests']), ['tests', 'device']);
  assert.throws(
    () => checkToolGroups(['debug']),
    (err: unknown) => err instanceof ToolGroupsError && err.message === '--tools debug needs the device group too (every debug tool takes a session that only acquire_device gives): write --tools device,debug',
  );
  assert.throws(() => checkToolGroups(['tests', 'debug']), /^ToolGroupsError: --tools tests,debug needs the device group too .*: write --tools tests,device,debug$/);
  assert.throws(() => checkToolGroups([]), /^ToolGroupsError: --tools names no group: the groups are tests, device, debug \(or all\)$/);
  assert.equal(isEveryToolGroup(['tests', 'device', 'debug']), true);
  assert.equal(isEveryToolGroup(['tests', 'device']), false);
});

test('parseToolGroups: comma-separated and repeated values name one selection; all and no value are every group; an unknown group lists the valid ones', () => {
  const all = ['tests', 'device', 'debug'];
  assert.deepEqual(parseToolGroups([]), all);
  assert.deepEqual(parseToolGroups(['all']), all);
  assert.deepEqual(parseToolGroups(['tests']), ['tests']);
  assert.deepEqual(parseToolGroups(['tests,device']), ['tests', 'device']);
  assert.deepEqual(parseToolGroups(['device', 'tests']), ['tests', 'device'], 'a repeated flag; the order given does not matter');
  assert.deepEqual(parseToolGroups([' device , debug ']), ['device', 'debug']);
  assert.deepEqual(parseToolGroups(['tests', 'all']), all);
  assert.deepEqual(parseToolGroups(['tests,tests']), ['tests']);
  assert.throws(() => parseToolGroups(['devices']), /^ToolGroupsError: --tools: unknown group "devices": the groups are tests, device, debug \(or all\)$/);
  // The caller's own "did you mean" (the CLI passes the one its flags use).
  assert.throws(
    () => parseToolGroups(['tests,devices'], (unknown, groups) => (unknown === 'devices' && groups.includes('device') ? 'device' : undefined)),
    /^ToolGroupsError: --tools: unknown group "devices"\. Did you mean "device"\? The groups are tests, device, debug \(or all\)$/,
  );
  assert.throws(() => parseToolGroups(['']), /^ToolGroupsError: --tools "" holds an empty group name: the groups are tests, device, debug \(or all\)$/);
  assert.throws(() => parseToolGroups(['tests,']), /holds an empty group name/);
  assert.throws(() => parseToolGroups(['debug']), /--tools debug needs the device group too/);
  assert.throws(() => parseToolGroups(['tests', 'debug']), /write --tools tests,device,debug$/);
  // Names are exact: no case folding, nothing but the three groups and all.
  assert.throws(() => parseToolGroups(['Tests']), /unknown group "Tests"/);
  assert.throws(() => parseToolGroups(['none']), /unknown group "none"/);
});

test('tool groups: with no selection the server exposes all 24 tools, the always-on two first', async (t) => {
  const w = await world(t);
  const { tools } = await w.client.listTools();
  assert.deepEqual(tools.map((tool) => tool.name), [...ALWAYS, ...TESTS, ...DEVICE, ...DEBUG]);
  const { out } = await call<{ tools: string[]; groups: { name: string; enabled: boolean; tools: string[] }[] }>(w, 'get_server_info', {});
  assert.deepEqual(out.tools, tools.map((tool) => tool.name));
  assert.deepEqual(out.groups, TOOL_GROUPS.map((name) => ({ name, enabled: true, tools: OF[name] })));
  assert.doesNotMatch(w.client.getInstructions() ?? '', /--tools|tool groups? (is|are) off/, 'nothing is off, so nothing is said about groups');
});

for (const selection of SELECTIONS) {
  const name = selection.join(',');
  test(`tool groups ${name}: tools/list holds exactly its tools and the two always-on ones; get_server_info and the instructions say which groups are on`, async (t) => {
    const w = await world(t, {}, { toolGroups: selection });
    const { tools } = await w.client.listTools();
    const listed = tools.map((tool) => tool.name);
    assert.deepEqual(listed, expectedTools(selection));
    const off = TOOL_GROUPS.filter((group) => !selection.includes(group));

    const { out } = await call<{ tools: string[]; groups: { name: ToolGroup; enabled: boolean; tools: string[] }[] }>(w, 'get_server_info', {});
    assert.deepEqual(out.tools, listed);
    assert.deepEqual(out.groups, TOOL_GROUPS.map((group) => ({ name: group, enabled: selection.includes(group), tools: OF[group] })));

    // The instructions: each enabled group described by its own tools, nothing of a group that is off
    // but one sentence that names it and says who turns it on, and where.
    const instructions = w.client.getInstructions() ?? '';
    assert.equal(instructions, serverInstructions(selection));
    for (const tool of ALWAYS) assert.ok(instructions.includes(`\`${tool}\``), `${tool} is always described`);
    const described: Record<ToolGroup, string[]> = {
      tests: ['list_tests', 'run_tests', 'get_run', 'answer_run', 'stop_run', 'inspect_trace'],
      device: ['list_devices', 'acquire_device', 'observe_device', 'act_on_device', 'release_device'],
      debug: ['get_app_logs', 'get_network_requests', 'get_app_state'],
    };
    for (const group of TOOL_GROUPS) {
      for (const tool of described[group]) assert.equal(instructions.includes(`\`${tool}\``), selection.includes(group), `${tool} is described only when ${group} is on`);
      for (const tool of OF[group]) if (!selection.includes(group)) assert.ok(!instructions.includes(tool), `${tool} of the disabled ${group} group is not named`);
    }
    if (off.length === 0) {
      assert.doesNotMatch(instructions, /--tools/);
    } else {
      const sentence = /The ([^.]*) tool groups? (?:is|are) off on this server: the user turns (?:it|them) on with `--tools` in this server's entry of the MCP client's config\. /.exec(instructions);
      assert.ok(sentence, `one sentence says which groups are off: ${instructions}`);
      for (const group of TOOL_GROUPS) assert.equal(new RegExp(`\\b${group} \\(`).test(sentence[1]!), off.includes(group), `${group} is named as off only when it is`);
      assert.equal(instructions.split('--tools').length, 2, 'said once');
    }
  });
}

test('tool groups: a tool of a disabled group is the protocol\'s unknown-tool error, and nothing runs', async (t) => {
  const w = await world(t, { '.apollo/tests/a.yaml': 'name: A\nsteps:\n  - Open the app\n' }, { toolGroups: ['tests'] });
  for (const name of [...DEVICE, ...DEBUG]) {
    await assert.rejects(
      w.client.callTool({ name, arguments: { session: 'hs-00000000' } }),
      (err: unknown) => (err as { code?: number }).code === -32602 && new RegExp(`Tool ${name} not found`).test((err as Error).message),
      `${name} is not registered`,
    );
  }
  assert.equal(w.drivers.length, 0, 'no device was leased');
  // The tools of the enabled group work as on any server.
  const { out } = await call<{ tests: { id: string }[] }>(w, 'list_tests', {});
  assert.deepEqual(out.tests.map((x) => x.id), ['a']);

  const device = await world(t, {}, { toolGroups: ['device'] });
  for (const name of [...TESTS, ...DEBUG]) await assert.rejects(device.client.callTool({ name, arguments: {} }), /not found/, name);
  const session = await acquire(device);
  await call(device, 'observe_device', { session });
  await call(device, 'release_device', { session });
});

test('tool groups: createServer refuses a selection that cannot work, before it registers anything', () => {
  const deps = { cwd: tmpdir(), home: '', stderr: { write: () => true }, shutdown: new AbortController().signal };
  assert.throws(() => createServer(deps, { toolGroups: ['debug'] }), ToolGroupsError);
  assert.throws(() => createServer(deps, { toolGroups: [] }), /--tools names no group/);
  assert.throws(() => createServer(deps, { toolGroups: ['tests', 'debug'] }), /needs the device group too/);
});

test('tool groups: a description points at a tool of another group only when the server exposes it', async (t) => {
  const byName = async (groups: readonly ToolGroup[]): Promise<Map<string, string>> => {
    const w = await world(t, {}, { toolGroups: groups });
    return new Map((await w.client.listTools()).tools.map((tool) => [tool.name, tool.description ?? '']));
  };
  const all = await byName(['tests', 'device', 'debug']);
  const device = await byName(['device']);
  assert.match(all.get('list_devices')!, /Pass a ready device's id to acquire_device, or to run_tests as device\.$/);
  assert.match(device.get('list_devices')!, /Pass a ready device's id to acquire_device\.$/);
  assert.match(all.get('save_as_test')!, /put \$\{secrets\.\*\} placeholders there\. Run the test with run_tests\.$/);
  assert.match(device.get('save_as_test')!, /put \$\{secrets\.\*\} placeholders there\.$/);
  for (const [name, description] of device) assert.doesNotMatch(description, /run_tests|get_run|stop_run|list_tests|inspect_trace/, `${name}: the tests group is off`);
  // The definitions give the same text: every pointer when nothing says which tools there are.
  for (const tool of BUILTIN_TOOLS) assert.equal(descriptionOf(tool), all.get(tool.name), tool.name);
  assert.equal(descriptionOf(BUILTIN_TOOLS.find((tool) => tool.name === 'list_devices')!, ['list_devices']), device.get('list_devices'));
});

test('tool groups: without the tests group, the refusal to type a secret names no tool the server lacks', async (t) => {
  const action = { type: 'input_text', text: '${secrets.password}' };
  const all = await world(t);
  await refused(all, 'act_on_device', { session: await acquire(all, { app: SHOP_APP }), action }, new RegExp(`placeholder: ${HOST_NO_SECRETS.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}; nothing was performed$`));
  assert.match(HOST_NO_SECRETS, /run it with run_tests$/);

  const device = await world(t, {}, { toolGroups: ['device', 'debug'] });
  const session = await acquire(device, { app: SHOP_APP });
  const result = await device.client.callTool({ name: 'act_on_device', arguments: { session, action } });
  assert.equal(result.isError, true);
  const message = JSON.stringify(result.content);
  assert.ok(message.includes(HOST_NO_SECRETS_NO_RUN_TOOL), message);
  assert.doesNotMatch(message, /run_tests/);
  assert.match(HOST_NO_SECRETS_NO_RUN_TOOL, /^host mode does not type secrets: type a value you already know, or put the step in a test that uses secrets: \(`apollo-run run` runs it\)$/);
});
