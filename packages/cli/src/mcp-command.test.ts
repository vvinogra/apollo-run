// `apollo-run mcp serve | install | uninstall` through main(): argument handling, output and exit codes,
// plus `apollo-run mcp serve` end to end over a real pipe (spawned with an argument array, no shell).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ALWAYS_ON_TOOLS, TOOL_GROUP_SUMMARIES, TOOL_GROUP_TOOLS, TOOL_GROUPS } from '@apollo-run/mcp';
import { USAGE, main, type CliDeps } from './main.js';
import { CLI_BIN, EXIT_MCP_FAILED, MCP_USAGE, serverCommand } from './mcp-command.js';

class Capture {
  text = '';
  write(s: string): void {
    this.text += s;
  }
}

interface Box {
  proj: string;
  home: string;
  stdout: Capture;
  stderr: Capture;
  served: string[];
  /** Whether each served server lets the agent name the project. */
  choosing: boolean[];
  /** The tool groups each served server was started with. */
  groups: string[][];
  deps: Partial<CliDeps>;
}

function box(t: { after(fn: () => void): void }): Box {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'apollo-cli-mcp-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const proj = path.join(root, 'proj');
  const home = path.join(root, 'home');
  mkdirSync(proj);
  mkdirSync(home);
  const stdout = new Capture();
  const stderr = new Capture();
  const served: string[] = [];
  const choosing: boolean[] = [];
  const groups: string[][] = [];
  return {
    proj,
    home,
    stdout,
    stderr,
    served,
    choosing,
    groups,
    deps: {
      cwd: proj,
      home,
      env: {},
      stdout,
      stderr,
      platform: 'linux',
      nodePath: '/usr/local/bin/node',
      serveMcp: (cwd, toolGroups, chooseWorkspace) => {
        served.push(cwd);
        choosing.push(chooseWorkspace);
        groups.push([...toolGroups]);
        return Promise.resolve(0);
      },
    },
  };
}

test('apollo-run --help lists the mcp commands; apollo-run mcp alone prints its usage', async (t) => {
  assert.match(USAGE, /mcp serve/);
  assert.match(USAGE, /mcp install/);
  const b = box(t);
  assert.equal(await main(['mcp'], b.deps), 2);
  assert.equal(b.stderr.text, MCP_USAGE);
  assert.equal(await main(['mcp', '--help'], b.deps), 0);
  assert.equal(b.stdout.text, MCP_USAGE);
  for (const client of ['claude-code', 'codex', 'cursor', 'vscode', 'windsurf', 'gemini']) assert.match(MCP_USAGE, new RegExp(client));
  assert.match(MCP_USAGE, /^Examples:$/m);
});

test('install writes the entry with this node and bin to the user scope by default; again is unchanged', async (t) => {
  const b = box(t);
  assert.equal(await main(['mcp', 'install', '--client', 'claude-code'], b.deps), 0, b.stderr.text);
  const config = JSON.parse(readFileSync(path.join(b.home, '.claude.json'), 'utf8')) as { mcpServers: Record<string, unknown> };
  assert.deepEqual(config.mcpServers.apollo, { type: 'stdio', command: '/usr/local/bin/node', args: [CLI_BIN, 'mcp', 'serve'] });
  assert.ok(path.isAbsolute(CLI_BIN) && existsSync(CLI_BIN));
  assert.deepEqual(readdirSync(b.proj), [], 'nothing in the project');
  assert.match(b.stdout.text, /^Claude Code \(user scope\)\n {2}created .*\.claude\.json\n/);
  assert.match(b.stdout.text, /server: \/usr\/local\/bin\/node .*bin\.js mcp serve/);
  assert.doesNotMatch(b.stdout.text, /do not commit/);
  b.stdout.text = '';
  assert.equal(await main(['mcp', 'install', '--client', 'claude-code'], b.deps), 0);
  assert.match(b.stdout.text, /unchanged .*\.claude\.json/);
  assert.doesNotMatch(b.stdout.text, /note:/);
});

test('install --scope project warns that the file holds this machine\'s paths; --npx is gone', async (t) => {
  const b = box(t);
  assert.equal(await main(['mcp', 'install', '--client', 'gemini', '--scope', 'project'], b.deps), 0, b.stderr.text);
  const config = JSON.parse(readFileSync(path.join(b.proj, '.gemini', 'settings.json'), 'utf8')) as { mcpServers: Record<string, unknown> };
  assert.deepEqual(config.mcpServers.apollo, { command: '/usr/local/bin/node', args: [CLI_BIN, 'mcp', 'serve'] });
  assert.match(b.stdout.text, /note: .*settings\.json now holds absolute paths on this machine .*do not commit it/);
  // No npx entry: the @apollo-run npm scope is not ours, and nothing is fetched from a registry.
  assert.doesNotMatch(MCP_USAGE, /--npx/);
  assert.match(MCP_USAGE, /@apollo-run npm scope is not ours/);
  for (const sub of ['install', 'uninstall']) {
    const c = box(t);
    assert.equal(await main(['mcp', sub, '--client', 'gemini', '--npx'], c.deps), 2);
    assert.equal(c.stderr.text, `apollo-run mcp ${sub}: unknown option "--npx"\nRun "apollo-run mcp ${sub} --help" for usage.\n`);
  }
});

test('the entry on Windows: absolute node.exe and bin paths, kept apart (no shell, no PATH lookup)', async (t) => {
  const b = box(t);
  const node = 'C:\\Program Files\\nodejs\\node.exe';
  const bin = 'C:\\src\\apollo run\\packages\\cli\\dist\\bin.js';
  assert.deepEqual(serverCommand(node, bin), { command: node, args: [bin, 'mcp', 'serve'] });
  const appdata = path.join(b.home, 'AppData', 'Roaming');
  const deps = { ...b.deps, platform: 'win32' as const, nodePath: node, env: { APPDATA: appdata } };
  assert.equal(await main(['mcp', 'install', '--client', 'vscode'], deps), 0, b.stderr.text);
  const file = path.join(appdata, 'Code', 'User', 'mcp.json');
  const config = JSON.parse(readFileSync(file, 'utf8')) as { servers: Record<string, unknown> };
  assert.deepEqual(config.servers.apollo, { type: 'stdio', command: node, args: [CLI_BIN, 'mcp', 'serve'] });
  assert.match(readFileSync(file, 'utf8'), /"command": "C:\\\\Program Files\\\\nodejs\\\\node\.exe"/);
});

test('install --dry-run --with-skills shows the change and writes nothing', async (t) => {
  const b = box(t);
  assert.equal(await main(['mcp', 'install', '--client', 'claude-code', '--dry-run', '--with-skills'], b.deps), 0, b.stderr.text);
  assert.match(b.stdout.text, /dry run: nothing written/);
  assert.match(b.stdout.text, /would create .*\.claude\.json\n {6}mcpServers\.apollo:\n {6}\+ \{/);
  assert.match(b.stdout.text, /would create .*apollo-generate-test.SKILL\.md/);
  assert.deepEqual(readdirSync(b.proj), []);
  assert.deepEqual(readdirSync(b.home), []);
  writeFileSync(path.join(b.home, '.claude.json'), '{}\n');
  b.stdout.text = '';
  assert.equal(await main(['mcp', 'install', '--client', 'claude-code', '--dry-run'], b.deps), 0, b.stderr.text);
  assert.match(b.stdout.text, /would update .*\.claude\.json \(a backup would be saved in .*\.apollo.backups\)/);
  assert.deepEqual(readdirSync(b.home), ['.claude.json']);
});

test('uninstall removes the entry and keeps the rest', async (t) => {
  const b = box(t);
  const file = path.join(b.proj, '.cursor', 'mcp.json');
  mkdirSync(path.dirname(file));
  writeFileSync(file, JSON.stringify({ mcpServers: { other: { command: 'x' }, apollo: { command: 'y' } } }));
  assert.equal(await main(['mcp', 'uninstall', '--client', 'cursor', '--scope', 'project'], b.deps), 0, b.stderr.text);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { mcpServers: { other: { command: 'x' } } });
  assert.match(b.stdout.text, /removed the apollo entry from .*mcp\.json \(backup .*\.apollo.backups.*-\.cursor-mcp\.json\.bak\)/);
  assert.deepEqual(readdirSync(path.dirname(file)), ['mcp.json'], 'no backup in the project');
  b.stdout.text = '';
  assert.equal(await main(['mcp', 'uninstall', '--client', 'cursor', '--scope', 'project'], b.deps), 0);
  assert.match(b.stdout.text, /no apollo entry in/);
});

test('a malformed config fails with exit 1 and nothing written', async (t) => {
  const b = box(t);
  const file = path.join(b.proj, '.codex', 'config.toml');
  mkdirSync(path.dirname(file));
  writeFileSync(file, 'model = gpt-5\n');
  assert.equal(await main(['mcp', 'install', '--client', 'codex', '--scope', 'project'], b.deps), EXIT_MCP_FAILED);
  assert.match(b.stderr.text, /config\.toml:1: invalid value "gpt-5"\nNothing was written\.\n$/);
  assert.equal(readFileSync(file, 'utf8'), 'model = gpt-5\n');
});

test('usage errors exit 2', async (t) => {
  const cases: [string[], RegExp][] = [
    [['mcp', 'install'], /--client is required/],
    [['mcp', 'install', '--client', 'emacs'], /--client must be one of claude-code, codex, cursor, vscode, windsurf, gemini, got "emacs"/],
    [['mcp', 'install', '--client', 'codex', '--scope', 'global'], /--scope must be one of user, project/],
    [['mcp', 'install', '--client', 'windsurf', '--scope', 'project'], /Windsurf has no project config; use --scope user/],
    [['mcp', 'uninstall', '--client', 'codex', '--npx'], /^apollo-run mcp uninstall: unknown option "--npx"$/m],
    [['mcp', 'install', '--client', 'codex', 'extra'], /^apollo-run mcp install: unexpected argument "extra"$/m],
    [['mcp', 'install', '--cleint', 'codex'], /^apollo-run mcp install: unknown option "--cleint"\. Did you mean "--client"\?$/m],
    [['mcp', 'start'], /^apollo-run mcp: unknown subcommand "start"$/m],
    [['mcp', 'instal', '--client', 'codex'], /^apollo-run mcp: unknown subcommand "instal"\. Did you mean "install"\?$/m],
    [['mcp', 'serve', '--port', '1'], /^apollo-run mcp serve: unknown option "--port"$/m],
    // The entry is found by its name, whatever its --tools: uninstall has no such flag.
    [['mcp', 'uninstall', '--client', 'codex', '--tools', 'tests'], /^apollo-run mcp uninstall: unknown option "--tools"$/m],
    [['mcp', 'serve', '--tools'], /^apollo-run mcp serve: --tools needs a value$/m],
    [['mcp', 'install', '--client', 'codex', '--tools', 'devices'], /^apollo-run mcp install: --tools: unknown group "devices"\. Did you mean "device"\? The groups are tests, device, debug \(or all\)$/m],
    [['mcp', 'install', '--client', 'codex', '--tools', 'debug'], /^apollo-run mcp install: --tools debug needs the device group too .*: write --tools device,debug$/m],
  ];
  for (const [args, message] of cases) {
    const b = box(t);
    assert.equal(await main(args, b.deps), 2, args.join(' '));
    assert.match(b.stderr.text, message, args.join(' '));
    const sub = ['serve', 'install', 'uninstall'].includes(args[1]!) ? ` ${args[1]}` : '';
    assert.ok(b.stderr.text.endsWith(`\nRun "apollo-run mcp${sub} --help" for usage.\n`), b.stderr.text);
    assert.equal(b.stderr.text.trimEnd().split('\n').length, 2, 'one line for the error, one for where the help is');
    assert.deepEqual(readdirSync(b.proj), []);
  }
});

test('serve hands over to the server with the workspace dir', async (t) => {
  const b = box(t);
  assert.equal(await main(['mcp', 'serve'], b.deps), 0);
  assert.equal(await main(['mcp', 'serve', '--workspace', b.home], b.deps), 0);
  assert.equal(await main(['mcp', 'serve', '--workspace', '../home'], b.deps), 0);
  assert.deepEqual(b.served, [b.proj, b.home, b.home]);
  // A ${workspaceFolder} the client did not expand: the server looks from its own directory.
  assert.equal(await main(['mcp', 'serve', '--workspace', '${workspaceFolder}'], b.deps), 0);
  assert.equal(b.served.at(-1), b.proj);
  assert.match(b.stderr.text, /was not expanded by the client/);
  assert.equal(b.stdout.text, '', 'serve never writes to stdout: it carries the protocol');
  assert.equal(await main(['mcp', 'serve', '--workspace', path.join(b.home, 'missing')], b.deps), 2);
  assert.match(b.stderr.text, /is not a directory/);
  assert.equal(b.served.length, 4);
});

test('serve --choose-workspace lets the agent name the project, and excludes --workspace', async (t) => {
  const b = box(t);
  assert.equal(await main(['mcp', 'serve'], b.deps), 0);
  assert.equal(await main(['mcp', 'serve', '--choose-workspace'], b.deps), 0);
  assert.deepEqual(b.choosing, [false, true]);
  assert.equal(await main(['mcp', 'serve', '--choose-workspace', '--workspace', b.home], b.deps), 2);
  assert.match(b.stderr.text, /--choose-workspace and --workspace exclude each other/);
  assert.equal(b.served.length, 2);
});

const ALL_GROUPS = ['tests', 'device', 'debug'];

test('the CLI knows the server\'s tool groups', () => {
  assert.deepEqual([...TOOL_GROUPS], ALL_GROUPS);
});

test('serve --tools: the groups named, comma-separated or repeated, in any order; no flag and all are every group', async (t) => {
  const b = box(t);
  const cases: [flags: string[], groups: string[]][] = [
    [[], ALL_GROUPS],
    [['--tools', 'all'], ALL_GROUPS],
    [['--tools', 'tests'], ['tests']],
    [['--tools=tests,device'], ['tests', 'device']],
    [['--tools', 'device', '--tools', 'tests'], ['tests', 'device']],
    [['--tools', 'debug,device'], ['device', 'debug']],
    [['--tools', 'tests', '--tools', 'device,debug'], ALL_GROUPS],
    [['--tools', 'tests', '--workspace', b.home], ['tests']],
  ];
  for (const [flags, groups] of cases) {
    assert.equal(await main(['mcp', 'serve', ...flags], b.deps), 0, `${flags.join(' ')}: ${b.stderr.text}`);
    assert.deepEqual(b.groups.at(-1), groups, flags.join(' '));
  }
  assert.equal(b.served.at(-1), b.home);
  assert.equal(b.stdout.text, '', 'serve never writes to stdout: it carries the protocol');
  assert.equal(b.stderr.text, '');
  // --debug says which groups the server starts with.
  assert.equal(await main(['mcp', 'serve', '--tools', 'device,tests', '--debug'], b.deps), 0);
  assert.match(b.stderr.text, /^debug: \S+ mcp serve: starting the MCP server on stdio with the tool groups tests, device \(--tools\); /m);
  b.stderr.text = '';
  assert.equal(await main(['mcp', 'serve', '--debug'], b.deps), 0);
  assert.match(b.stderr.text, /^debug: \S+ mcp serve: starting the MCP server on stdio with every tool group; /m);
  assert.equal(b.stdout.text, '');
});

test('serve --tools: an unknown group, an empty one and debug without device are usage errors that list the groups; no server starts', async (t) => {
  const groups = 'the groups are tests, device, debug (or all)';
  const cases: [flags: string[], message: string][] = [
    [['--tools', 'devices'], '--tools: unknown group "devices". Did you mean "device"? The groups are tests, device, debug (or all)'],
    [['--tools', 'tests,everything'], `--tools: unknown group "everything": ${groups}`],
    [['--tools', 'Tests'], `--tools: unknown group "Tests". Did you mean "tests"? The groups are tests, device, debug (or all)`],
    [['--tools', ''], `--tools "" holds an empty group name: ${groups}`],
    [['--tools', 'tests,'], `--tools "tests," holds an empty group name: ${groups}`],
    [['--tools', 'debug'], '--tools debug needs the device group too (every debug tool takes a session that only acquire_device gives): write --tools device,debug'],
    [['--tools', 'tests', '--tools', 'debug'], '--tools tests,debug needs the device group too (every debug tool takes a session that only acquire_device gives): write --tools tests,device,debug'],
  ];
  for (const [flags, message] of cases) {
    const b = box(t);
    assert.equal(await main(['mcp', 'serve', ...flags], b.deps), 2, flags.join(' '));
    assert.equal(b.stderr.text, `apollo-run mcp serve: ${message}\nRun "apollo-run mcp serve --help" for usage.\n`);
    assert.equal(b.stdout.text, '');
    assert.deepEqual(b.served, [], 'the server is not started');
  }
});

/**
 * The apollo entry's server arguments in a client's config, JSON or TOML: the strings after the
 * bin, without the `--workspace ${workspaceFolder}` a client that expands it gets at the end.
 */
function entryArgs(file: string): string[] {
  const text = readFileSync(file, 'utf8');
  const at = text.indexOf(JSON.stringify(CLI_BIN));
  assert.ok(at >= 0, `${file} runs this CLI's bin:\n${text}`);
  const rest = text.slice(at + JSON.stringify(CLI_BIN).length);
  const args = [...rest.slice(0, rest.indexOf(']')).matchAll(/"([^"]*)"/g)].map((m) => m[1]!);
  return args.at(-2) === '--workspace' && args.at(-1) === '${workspaceFolder}' ? args.slice(0, -2) : args;
}

test('install --tools writes the groups into the entry of every client; another list updates it, none removes it; uninstall finds the entry whatever its --tools', async (t) => {
  for (const client of ['claude-code', 'codex', 'cursor', 'vscode', 'windsurf', 'gemini']) {
    const b = box(t);
    const install = async (...flags: string[]): Promise<string> => {
      b.stdout.text = '';
      assert.equal(await main(['mcp', 'install', '--client', client, ...flags], b.deps), 0, `${client} ${flags.join(' ')}: ${b.stderr.text}`);
      return b.stdout.text;
    };
    // A dry run shows the flag in the entry and in the server line, and writes nothing.
    const dry = await install('--tools', 'tests', '--dry-run');
    assert.match(dry, /dry run: nothing written/, client);
    assert.match(dry, /^ {6}\+ .*--tools/m, `${client}: the preview shows the flag:\n${dry}`);
    assert.match(dry, /^ {2}server: \/usr\/local\/bin\/node .*bin\.js mcp serve --tools tests$/m, client);
    assert.deepEqual(readdirSync(b.home), [], client);

    const created = await install('--tools', 'tests');
    const file = /^ {2}created (.+)$/m.exec(created)?.[1];
    assert.ok(file && existsSync(file), `${client}: a config was created:\n${created}`);
    assert.match(created, /^ {2}server: \/usr\/local\/bin\/node .*bin\.js mcp serve --tools tests$/m, client);
    assert.deepEqual(entryArgs(file), ['mcp', 'serve', '--tools', 'tests'], client);
    assert.match(await install('--tools', 'tests'), /^ {2}unchanged /m, `${client}: the same list again`);

    // Another list: the entry is updated, written as the server reads it (the groups' own order).
    const updated = await install('--tools', 'debug', '--tools', 'device');
    assert.match(updated, /^ {2}updated /m, client);
    assert.match(updated, /mcp serve --tools device,debug$/m, client);
    assert.deepEqual(entryArgs(file), ['mcp', 'serve', '--tools', 'device,debug'], client);

    // Every group, by name or by leaving the flag out: an entry without the flag.
    assert.match(await install('--tools', 'all'), /^ {2}updated /m, client);
    assert.deepEqual(entryArgs(file), ['mcp', 'serve'], client);
    assert.match(await install(), /^ {2}unchanged /m, client);
    assert.match(await install('--tools', 'tests,device,debug'), /^ {2}unchanged /m, client);

    // Uninstall finds the entry by its name, flag or no flag.
    await install('--tools', 'tests,device');
    assert.deepEqual(entryArgs(file), ['mcp', 'serve', '--tools', 'tests,device'], client);
    b.stdout.text = '';
    assert.equal(await main(['mcp', 'uninstall', '--client', client], b.deps), 0, b.stderr.text);
    assert.match(b.stdout.text, /^ {2}removed the apollo entry from /m, client);
    assert.doesNotMatch(readFileSync(file, 'utf8'), /--tools|apollo/, client);
  }
});

test('install --tools: a list the server would refuse is a usage error, and nothing is written', async (t) => {
  const b = box(t);
  assert.equal(await main(['mcp', 'install', '--client', 'claude-code', '--tools', 'tests,debug'], b.deps), 2);
  assert.equal(
    b.stderr.text,
    'apollo-run mcp install: --tools tests,debug needs the device group too (every debug tool takes a session that only acquire_device gives): write --tools tests,device,debug\nRun "apollo-run mcp install --help" for usage.\n',
  );
  assert.deepEqual(readdirSync(b.home), []);
  assert.deepEqual(readdirSync(b.proj), []);
});

test('the help of mcp serve and mcp install documents --tools: every group, what is always there, and an example', async (t) => {
  for (const sub of ['serve', 'install']) {
    const b = box(t);
    assert.equal(await main(['mcp', sub, '--help'], b.deps), 0);
    const page = b.stdout.text;
    assert.match(page, /^ {2}--tools <groups>/m, sub);
    for (const group of [...ALL_GROUPS, 'all']) assert.match(page, new RegExp(`^ {2}${group} +[A-Z]`, 'm'), `${sub}: the ${group} group is listed`);
    // The page is static text (the help loads no server code): what it says of each group, and
    // how many tools the group has, are the server's.
    for (const group of TOOL_GROUPS) {
      const said = (new RegExp(`^ {2}${group} +(.*(?:\\n {6,}.*)*)`, 'm').exec(page)?.[1] ?? '').replace(/\s+/g, ' ');
      const summary = TOOL_GROUP_SUMMARIES[group];
      const expected = `${summary.charAt(0).toUpperCase()}${summary.slice(1)} (${TOOL_GROUP_TOOLS[group].length} tools`;
      assert.ok(said.startsWith(expected), `${sub}: the ${group} group is "${expected}...", the page says "${said}"`);
    }
    assert.ok(page.includes(`${ALWAYS_ON_TOOLS.join(' and ')} are always exposed`), sub);
    assert.match(page, new RegExp(`of\\s+${[...TOOL_GROUPS].join(', ')}; default all`), sub);
    assert.match(page, new RegExp(`^ {2}apollo-run mcp ${sub} .*--tools tests`, 'm'), `${sub}: an example`);
  }
  const b = box(t);
  assert.equal(await main(['mcp', 'uninstall', '--help'], b.deps), 0);
  assert.doesNotMatch(b.stdout.text, /^ {2}--tools/m, 'uninstall has no such flag');
  assert.match(b.stdout.text, /whatever its --tools/);
  assert.match(MCP_USAGE, /--tools/);
});

interface Served {
  /** Send one JSON-RPC message to the server's stdin. */
  send(message: object): void;
  /** The response with this id, once the server wrote it. */
  response(id: number): Promise<Record<string, unknown>>;
  /** Close stdin and wait for the exit code; every stdout line was JSON-RPC. */
  close(): Promise<number | null>;
  stderr(): string;
}

/** `apollo-run mcp serve <flags>` as a client starts it: this node, the real bin, an argument array, no shell; initialized. */
async function serve(t: { after(fn: () => void): void }, cwd: string, flags: string[]): Promise<Served> {
  const proc = spawn(process.execPath, [CLI_BIN, 'mcp', 'serve', ...flags], { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  t.after(() => {
    if (proc.exitCode === null && proc.signalCode === null) proc.kill('SIGKILL');
  });
  let out = '';
  let err = '';
  const waiters: (() => void)[] = [];
  proc.stdout.setEncoding('utf8').on('data', (c: string) => {
    out += c;
    for (const w of [...waiters]) w();
  });
  proc.stderr.setEncoding('utf8').on('data', (c: string) => (err += c));
  const exited = new Promise<number | null>((resolve) => proc.on('close', (code) => resolve(code)));
  const response = (id: number): Promise<Record<string, unknown>> =>
    new Promise((resolve, reject) => {
      const check = (): void => {
        const msg = out
          .split('\n')
          .slice(0, -1) // the last piece has no newline yet: a large reply is still arriving
          .filter((l) => l.trim())
          .map((l) => JSON.parse(l) as Record<string, unknown>)
          .find((m) => m.id === id);
        if (msg) {
          waiters.splice(waiters.indexOf(check), 1);
          resolve(msg);
        }
      };
      waiters.push(check);
      void exited.then(() => reject(new Error(`exited before response ${id}\n${err}`)));
      check();
    });
  const send = (m: object): void => {
    proc.stdin.write(`${JSON.stringify(m)}\n`);
  };
  send({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'test', version: '0' } } });
  const init = await response(1);
  assert.equal((init.result as { serverInfo: { name: string } }).serverInfo.name, '@apollo-run/mcp');
  send({ jsonrpc: '2.0', method: 'notifications/initialized' });
  return {
    send,
    response,
    stderr: () => err,
    close: async () => {
      // Every stdout line is JSON-RPC.
      for (const line of out.split('\n').filter((l) => l.trim())) assert.equal((JSON.parse(line) as { jsonrpc: string }).jsonrpc, '2.0');
      proc.stdin.end();
      return exited;
    },
  };
}

test('apollo-run mcp serve speaks MCP on stdio and finds the workspace given', { timeout: 30_000 }, async (t) => {
  const b = box(t);
  const ws = path.join(b.home, 'app');
  mkdirSync(path.join(ws, '.apollo'), { recursive: true });
  const s = await serve(t, b.proj, ['--workspace', ws]);
  s.send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'get_server_info', arguments: {} } });
  const info = await s.response(2);
  const structured = (info.result as { structuredContent: { workspace: { root: string }; tools: string[]; groups: { enabled: boolean }[] } }).structuredContent;
  assert.equal(structured.workspace.root, ws);
  assert.equal(structured.tools.length, 24, 'no --tools: every tool');
  assert.deepEqual(structured.groups.map((g) => g.enabled), [true, true, true]);
  assert.equal(await s.close(), 0, s.stderr());
});

test('apollo-run mcp serve --tools tests serves exactly the tests group and the two always-on tools over stdio', { timeout: 30_000 }, async (t) => {
  const b = box(t);
  const s = await serve(t, b.proj, ['--tools', 'tests']);
  s.send({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const listed = (await s.response(2)).result as { tools: { name: string }[] };
  const expected = ['get_server_info', 'diagnose_setup', 'list_tests', 'run_tests', 'get_run', 'answer_run', 'stop_run', 'inspect_trace'];
  assert.deepEqual(listed.tools.map((tool) => tool.name), expected);

  s.send({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'get_server_info', arguments: {} } });
  const info = ((await s.response(3)).result as { structuredContent: { tools: string[]; groups: { name: string; enabled: boolean }[] } }).structuredContent;
  assert.deepEqual(info.tools, expected);
  assert.deepEqual(info.groups.map((g) => [g.name, g.enabled]), [['tests', true], ['device', false], ['debug', false]]);

  // A tool of a group that is off: the protocol's unknown-tool error, not a tool result.
  s.send({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'acquire_device', arguments: {} } });
  const unknown = await s.response(4);
  assert.equal(unknown.result, undefined);
  assert.deepEqual(unknown.error, { code: -32602, message: 'Tool acquire_device not found' });

  assert.equal(await s.close(), 0, s.stderr());
  assert.match(s.stderr(), /serving MCP on stdio \(tool groups: tests\)/);
});

test('apollo-run mcp serve --tools with an unknown group exits 2 before it serves, with nothing on stdout', { timeout: 30_000 }, async () => {
  const proc = spawn(process.execPath, [CLI_BIN, 'mcp', 'serve', '--tools', 'tests,devices'], { stdio: ['pipe', 'pipe', 'pipe'] });
  let out = '';
  let err = '';
  proc.stdout.setEncoding('utf8').on('data', (c: string) => (out += c));
  proc.stderr.setEncoding('utf8').on('data', (c: string) => (err += c));
  const code = await new Promise<number | null>((resolve) => proc.on('close', resolve));
  assert.equal(code, 2);
  assert.equal(out, '');
  assert.equal(err, 'apollo-run mcp serve: --tools: unknown group "devices". Did you mean "device"? The groups are tests, device, debug (or all)\nRun "apollo-run mcp serve --help" for usage.\n');
});
