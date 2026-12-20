// `apollo-run mcp serve | install | uninstall` through main(): argument handling, output and exit codes,
// plus `apollo-run mcp serve` end to end over a real pipe (spawned with an argument array, no shell).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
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
  return {
    proj,
    home,
    stdout,
    stderr,
    served,
    deps: {
      cwd: proj,
      home,
      env: {},
      stdout,
      stderr,
      platform: 'linux',
      nodePath: '/usr/local/bin/node',
      serveMcp: (cwd) => {
        served.push(cwd);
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

test('apollo-run mcp serve speaks MCP on stdio and finds the workspace given', { timeout: 30_000 }, async (t) => {
  const b = box(t);
  const ws = path.join(b.home, 'app');
  mkdirSync(path.join(ws, '.apollo'), { recursive: true });
  const proc = spawn(process.execPath, [CLI_BIN, 'mcp', 'serve', '--workspace', ws], { cwd: b.proj, stdio: ['pipe', 'pipe', 'pipe'] });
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
  send({ jsonrpc: '2.0', id: 2, method: 'tools/call', params: { name: 'version', arguments: {} } });
  const version = await response(2);
  const structured = (version.result as { structuredContent: { workspace: { root: string } } }).structuredContent;
  assert.equal(structured.workspace.root, ws);
  // Every stdout line is JSON-RPC.
  for (const line of out.split('\n').filter((l) => l.trim())) assert.equal((JSON.parse(line) as { jsonrpc: string }).jsonrpc, '2.0');
  proc.stdin.end();
  assert.equal(await exited, 0, err);
});
