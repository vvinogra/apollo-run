// The installer end to end on temp directories: every client's file in both scopes, merges into
// empty, existing and malformed files, idempotency, backups, dry runs, uninstall, symlinks, skills.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { chmodSync, chownSync, closeSync, cpSync, existsSync, ftruncateSync, lstatSync, mkdirSync, mkdtempSync, openSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CLIENT_IDS, MCP_CLIENTS, WORKSPACE_FOLDER_ARGS, type ClientId, type InstallEnv, type InstallScope, type ServerCommand } from './clients.js';
import { backupDirOf, InstallError, MAX_CONFIG_BYTES, resolveTarget, writeTarget } from './files.js';
import { ConfigFileError } from './json-config.js';
import { BUNDLED_SKILLS, bundledSkillsDir, installMcpServer, uninstallMcpServer, type InstallOptions } from './install.js';
import { BUILTIN_TOOLS } from '../tools/index.js';

const SERVER: ServerCommand = { command: '/usr/bin/node', args: ['/opt/apollo/packages/cli/dist/bin.js', 'mcp', 'serve'] };

interface Box {
  root: string;
  home: string;
  proj: string;
  /** A directory outside both home and the project. */
  outside: string;
  env: InstallEnv;
  opts(client: ClientId, more?: Partial<InstallOptions>): InstallOptions;
}

function sandbox(t: { after(fn: () => void): void }, vars: Record<string, string> = {}, platform: NodeJS.Platform = 'linux'): Box {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'apollo-install-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  const outside = path.join(root, 'outside');
  for (const d of [home, proj, outside]) mkdirSync(d);
  const env: InstallEnv = { cwd: proj, home, env: vars, platform };
  return { root, home, proj, outside, env, opts: (client, more = {}) => ({ client, server: SERVER, env, ...more }) };
}

const read = (file: string): string => readFileSync(file, 'utf8');
/** The backups the installer made, oldest first. */
const backups = (box: Box): string[] => {
  const dir = backupDirOf(box.home);
  return existsSync(dir) ? readdirSync(dir).sort().map((f) => path.join(dir, f)) : [];
};
const json = (file: string): Record<string, unknown> => JSON.parse(read(file)) as Record<string, unknown>;
const mode = (file: string): number => statSync(file).mode & 0o777;

/** Where each JSON client keeps its servers, and our entry. */
function jsonEntry(client: ClientId, file: string): unknown {
  const format = MCP_CLIENTS[client].format;
  assert.equal(format.kind, 'json');
  const servers = json(file)[format.container] as Record<string, unknown>;
  return servers.apollo;
}

const EXPECTED_ARGS = (client: ClientId, scope: InstallScope): string[] =>
  client === 'cursor' || (client === 'vscode' && scope === 'project') ? [...SERVER.args, ...WORKSPACE_FOLDER_ARGS] : [...SERVER.args];

test('config paths per client and scope, including the env vars that move them', (t) => {
  const box = sandbox(t);
  const p = (client: ClientId, scope: InstallScope, env: InstallEnv = box.env): string => path.relative(box.root, MCP_CLIENTS[client].configPath(scope, env));
  assert.equal(p('claude-code', 'project'), 'proj/.mcp.json');
  assert.equal(p('claude-code', 'user'), 'home/.claude.json');
  assert.equal(p('codex', 'project'), 'proj/.codex/config.toml');
  assert.equal(p('codex', 'user'), 'home/.codex/config.toml');
  assert.equal(p('cursor', 'project'), 'proj/.cursor/mcp.json');
  assert.equal(p('cursor', 'user'), 'home/.cursor/mcp.json');
  assert.equal(p('vscode', 'project'), 'proj/.vscode/mcp.json');
  assert.equal(p('vscode', 'user'), 'home/.config/Code/User/mcp.json');
  assert.equal(p('windsurf', 'user'), 'home/.codeium/windsurf/mcp_config.json');
  assert.equal(p('gemini', 'project'), 'proj/.gemini/settings.json');
  assert.equal(p('gemini', 'user'), 'home/.gemini/settings.json');
  const moved: InstallEnv = { ...box.env, env: { CLAUDE_CONFIG_DIR: '~/cc', CODEX_HOME: path.join(box.root, 'codex'), XDG_CONFIG_HOME: path.join(box.root, 'xdg') } };
  assert.equal(p('claude-code', 'user', moved), 'home/cc/.claude.json');
  assert.equal(path.relative(box.root, MCP_CLIENTS['claude-code'].skillsDir?.('user', moved) ?? ''), 'home/cc/skills');
  assert.equal(path.relative(box.root, MCP_CLIENTS['claude-code'].skillsDir?.('user', box.env) ?? ''), 'home/.claude/skills');
  assert.equal(p('codex', 'user', moved), 'codex/config.toml');
  assert.equal(p('vscode', 'user', moved), 'xdg/Code/User/mcp.json');
  assert.equal(p('vscode', 'user', { ...box.env, platform: 'darwin' }), 'home/Library/Application Support/Code/User/mcp.json');
  assert.equal(p('vscode', 'user', { ...box.env, platform: 'win32', env: {} }), path.join('home', 'AppData', 'Roaming', 'Code', 'User', 'mcp.json'));
  assert.deepEqual(MCP_CLIENTS.windsurf.scopes, ['user']);
});

test('user scope is the default for every client; a project install warns about its absolute paths', async (t) => {
  for (const client of CLIENT_IDS) {
    const box = sandbox(t);
    const report = await installMcpServer(box.opts(client));
    assert.equal(report.scope, 'user', client);
    assert.ok(existsSync(MCP_CLIENTS[client].configPath('user', box.env)), client);
    assert.deepEqual(readdirSync(box.proj), [], `${client}: nothing in the project`);
    assert.ok(!report.notes.some((n) => n.includes('do not commit')), client);
    if (!MCP_CLIENTS[client].scopes.includes('project')) continue;
    const project = await installMcpServer(box.opts(client, { scope: 'project' }));
    assert.ok(project.notes.some((n) => n.includes('absolute paths on this machine') && n.includes('do not commit')), client);
  }
});

for (const client of CLIENT_IDS) {
  for (const scope of MCP_CLIENTS[client].scopes) {
    test(`${client} (${scope}): create, idempotent re-run, merge, backup, uninstall`, async (t) => {
      const box = sandbox(t);
      const file = MCP_CLIENTS[client].configPath(scope, box.env);
      const toml = MCP_CLIENTS[client].format.kind === 'toml';

      // Missing file: created (with its directories), private in user scope.
      const created = await installMcpServer(box.opts(client, { scope }));
      assert.equal(created.files[0]?.action, 'created');
      assert.equal(created.files[0]?.backup, undefined);
      assert.ok(created.notes.some((n) => n.startsWith('Restart')));
      assert.equal(created.notes.some((n) => n.includes('do not commit')), scope === 'project');
      if (scope === 'user') assert.equal(mode(file), 0o600);
      if (toml) {
        assert.equal(read(file), `[mcp_servers.apollo]\ncommand = "/usr/bin/node"\nargs = ["/opt/apollo/packages/cli/dist/bin.js", "mcp", "serve"]\n`);
      } else {
        const entry = jsonEntry(client, file) as Record<string, unknown>;
        assert.equal(entry.command, SERVER.command);
        assert.deepEqual(entry.args, EXPECTED_ARGS(client, scope));
        assert.equal(entry.type, client === 'claude-code' || client === 'vscode' ? 'stdio' : undefined);
      }

      // Again: nothing changes, nothing is backed up.
      const before = read(file);
      const again = await installMcpServer(box.opts(client, { scope }));
      assert.equal(again.files[0]?.action, 'unchanged');
      assert.deepEqual(again.notes, []);
      assert.equal(read(file), before);
      assert.deepEqual(backups(box), []);

      // An existing file with other servers and settings: merged, backed up first (in ~/.apollo/backups).
      const original = toml
        ? '# mine\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\n'
        : `${JSON.stringify({ theme: 'dark', [MCP_CLIENTS[client].format.kind === 'json' && client === 'vscode' ? 'servers' : 'mcpServers']: { other: { command: 'other', args: ['x'] } } }, null, 2)}\n`;
      writeFileSync(file, original);
      const merged = await installMcpServer(box.opts(client, { scope }));
      assert.equal(merged.files[0]?.action, 'updated');
      assert.deepEqual(backups(box), [merged.files[0]?.backup]);
      assert.equal(read(merged.files[0]?.backup ?? ''), original);
      assert.equal(existsSync(`${file}.bak`), false, 'no backup next to the file');
      if (toml) {
        assert.ok(read(file).startsWith(original));
      } else {
        const config = json(file);
        assert.equal(config.theme, 'dark');
        const servers = config[client === 'vscode' ? 'servers' : 'mcpServers'] as Record<string, unknown>;
        assert.deepEqual(servers.other, { command: 'other', args: ['x'] });
        assert.deepEqual(Object.keys(servers), ['other', 'apollo']);
      }

      // Uninstall: only our entry goes, the file is as it was; it is backed up again.
      const merged2 = read(file);
      const removed = await uninstallMcpServer(box.opts(client, { scope }));
      assert.equal(removed.files[0]?.action, 'removed');
      assert.equal(read(removed.files[0]?.backup ?? ''), merged2);
      assert.equal(backups(box).length, 2);
      assert.equal(read(file), original);
      assert.equal((await uninstallMcpServer(box.opts(client, { scope }))).files[0]?.action, 'absent');
    });
  }
}

/** The server command with `--tools <groups>`, as `apollo-run mcp install --tools` passes it. */
const withTools = (groups: string): ServerCommand => ({ command: SERVER.command, args: [...SERVER.args, '--tools', groups] });

for (const client of CLIENT_IDS) {
  test(`${client}: an entry with --tools is written as given, updated to another selection with every other byte kept, and uninstalled whatever its --tools`, async (t) => {
    const box = sandbox(t);
    const file = MCP_CLIENTS[client].configPath('user', box.env);
    const toml = MCP_CLIENTS[client].format.kind === 'toml';
    const original = toml
      ? '# mine\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\n'
      : `${JSON.stringify({ theme: 'dark', [client === 'vscode' ? 'servers' : 'mcpServers']: { other: { command: 'other', args: ['x'] } } }, null, 2)}\n`;
    mkdirSync(path.dirname(file), { recursive: true });
    writeFileSync(file, original);
    /** The entry's arguments, read back from the file. */
    const args = (): string[] =>
      toml ? [.../^args = \[(.*)\]$/m.exec(read(file).slice(read(file).indexOf('[mcp_servers.apollo]')))![1]!.matchAll(/"([^"]*)"/g)].map((m) => m[1]!) : (jsonEntry(client, file) as { args: string[] }).args;
    // A client that expands ${workspaceFolder} gets --workspace after the server's own arguments.
    const expected = (server: ServerCommand): string[] => [...server.args, ...EXPECTED_ARGS(client, 'user').slice(SERVER.args.length)];

    const first = await installMcpServer(box.opts(client, { server: withTools('tests') }));
    assert.equal(first.files[0]?.action, 'updated');
    assert.deepEqual(args(), expected(withTools('tests')));
    assert.ok(first.files[0]?.preview.some((line) => line.startsWith('+') && line.includes('--tools')), 'the preview shows the flag');
    const narrowed = read(file);
    assert.equal((await installMcpServer(box.opts(client, { server: withTools('tests') }))).files[0]?.action, 'unchanged');

    // Another selection: only the list changes.
    const dry = await installMcpServer(box.opts(client, { server: withTools('tests,device'), dryRun: true }));
    assert.equal(dry.files[0]?.action, 'updated');
    assert.equal(read(file), narrowed, 'a dry run writes nothing');
    const second = await installMcpServer(box.opts(client, { server: withTools('tests,device') }));
    assert.equal(second.files[0]?.action, 'updated');
    assert.equal(read(file), narrowed.replace('"tests"', '"tests,device"'), 'every other byte is unchanged');

    // Every group: the entry as an install without --tools writes it.
    const all = await installMcpServer(box.opts(client));
    assert.equal(all.files[0]?.action, 'updated');
    assert.deepEqual(args(), expected(SERVER));
    assert.ok(!read(file).includes('--tools'));

    // Uninstall finds the entry by its name: the file is as it was before the first install.
    await installMcpServer(box.opts(client, { server: withTools('device,debug') }));
    assert.deepEqual(args(), expected(withTools('device,debug')));
    const removed = await uninstallMcpServer(box.opts(client));
    assert.equal(removed.files[0]?.action, 'removed');
    assert.equal(read(file), original);
  });
}

for (const client of CLIENT_IDS) {
  test(`${client}: a malformed config is an error and is not written`, async (t) => {
    const box = sandbox(t);
    const scope = MCP_CLIENTS[client].scopes[0];
    const file = MCP_CLIENTS[client].configPath(scope ?? 'user', box.env);
    mkdirSync(path.dirname(file), { recursive: true });
    const bad = MCP_CLIENTS[client].format.kind === 'toml' ? '[mcp_servers.x\ncommand = "a"\n' : '{ "mcpServers": { "a": 1 "b": 2 } }\n';
    writeFileSync(file, bad);
    for (const call of [installMcpServer, uninstallMcpServer]) {
      await assert.rejects(call(box.opts(client)), ConfigFileError);
      assert.equal(read(file), bad);
      assert.deepEqual(backups(box), []);
    }
  });
}

test('JSON shapes the installer refuses: not an object, servers not an object, entry not an object', async (t) => {
  const box = sandbox(t);
  const file = path.join(box.proj, '.mcp.json');
  for (const text of ['[]', '{"mcpServers": []}', '{"mcpServers": {"apollo": "x"}}', 'null']) {
    writeFileSync(file, text);
    await assert.rejects(installMcpServer(box.opts('claude-code', { scope: 'project' })), ConfigFileError, text);
    assert.equal(read(file), text);
  }
});

test('an existing entry keeps the keys the user added; the preview does not show their values', async (t) => {
  const box = sandbox(t);
  const file = path.join(box.proj, '.mcp.json');
  writeFileSync(file, JSON.stringify({ mcpServers: { apollo: { command: 'old', args: [], url: 'http://x', env: { ANTHROPIC_API_KEY: 'sk-ant-secret-value' }, alwaysLoad: true } } }));
  const report = await installMcpServer(box.opts('claude-code', { scope: 'project' }));
  assert.deepEqual(jsonEntry('claude-code', file), {
    type: 'stdio',
    command: SERVER.command,
    args: SERVER.args,
    env: { ANTHROPIC_API_KEY: 'sk-ant-secret-value' },
    alwaysLoad: true,
  });
  const preview = report.files[0]?.preview.join('\n') ?? '';
  assert.ok(!preview.includes('sk-ant-secret-value'), preview);
  assert.match(preview, /- {3}"command": "old"/);
  assert.match(preview, /\+ {3}"env": "\(kept\)"/);
  // No final newline before, none after.
  assert.ok(!read(file).endsWith('\n'));
});

test('JSON layout is kept: tabs, CRLF and the final newline', async (t) => {
  const box = sandbox(t);
  const file = path.join(box.proj, '.cursor', 'mcp.json');
  mkdirSync(path.dirname(file));
  writeFileSync(file, '{\r\n\t"mcpServers": {}\r\n}\r\n');
  await installMcpServer(box.opts('cursor', { scope: 'project' }));
  const text = read(file);
  assert.match(text, /^\{\r\n\t"mcpServers": \{\r\n\t\t"apollo": \{\r\n\t\t\t"command"/);
  assert.ok(text.endsWith('}\r\n'));
  assert.ok(!/[^\r]\n/.test(text));
  await uninstallMcpServer(box.opts('cursor', { scope: 'project' }));
  assert.equal(read(file), '{\r\n\t"mcpServers": {}\r\n}\r\n');
});

test('a UTF-8 byte order mark is set aside while editing and kept', async (t) => {
  const box = sandbox(t);
  const file = path.join(box.proj, '.vscode', 'mcp.json');
  mkdirSync(path.dirname(file));
  const original = '\uFEFF{\n  // mine\n  "servers": {}\n}\n';
  writeFileSync(file, original);
  assert.equal((await installMcpServer(box.opts('vscode', { scope: 'project' }))).files[0]?.action, 'updated');
  const text = read(file);
  assert.ok(text.startsWith('\uFEFF{\n  // mine\n  "servers": {\n    "apollo": {'), text);
  assert.equal((await installMcpServer(box.opts('vscode', { scope: 'project' }))).files[0]?.action, 'unchanged');
  await uninstallMcpServer(box.opts('vscode', { scope: 'project' }));
  assert.equal(read(file), original);
  // TOML too.
  const toml = path.join(box.home, '.codex', 'config.toml');
  mkdirSync(path.dirname(toml));
  writeFileSync(toml, '\uFEFFmodel = "x"\n');
  await installMcpServer(box.opts('codex'));
  assert.ok(read(toml).startsWith('\uFEFFmodel = "x"\n\n[mcp_servers.apollo]\n'));
  // A file that is not UTF-8 is refused, not mangled.
  const latin1 = Buffer.from([0x7b, 0x22, 0xe9, 0x22, 0x3a, 0x31, 0x7d]);
  writeFileSync(path.join(box.home, '.claude.json'), latin1);
  await assert.rejects(installMcpServer(box.opts('claude-code')), /not valid UTF-8/);
  assert.deepEqual(readFileSync(path.join(box.home, '.claude.json')), latin1);
});

test('backups: a byte copy in ~/.apollo/backups (private), never replacing a file, not even the user\'s own .bak', async (t) => {
  const box = sandbox(t);
  const file = path.join(box.home, '.gemini', 'settings.json');
  mkdirSync(path.dirname(file));
  writeFileSync(file, '{"theme": "a"}\n');
  writeFileSync(`${file}.bak`, 'the user\'s own backup');
  const first = await installMcpServer(box.opts('gemini'));
  assert.equal(read(`${file}.bak`), 'the user\'s own backup');
  const backup = first.files[0]?.backup ?? '';
  assert.equal(path.dirname(backup), backupDirOf(box.home));
  assert.match(path.basename(backup), /^\d{8}T\d{9}Z-\.gemini-settings\.json\.bak$/);
  assert.equal(read(backup), '{"theme": "a"}\n');
  assert.equal(mode(backup), 0o600);
  assert.equal(mode(backupDirOf(box.home)), 0o700);
  // Every rewrite gets a new backup; none is replaced.
  for (let i = 0; i < 3; i++) {
    await uninstallMcpServer(box.opts('gemini'));
    await installMcpServer(box.opts('gemini'));
  }
  assert.equal(backups(box).length, 7);
  // The original, the file with our entry, and with an empty mcpServers (uninstall leaves the key).
  assert.equal(new Set(backups(box).map(read)).size, 3);
  assert.equal(read(backups(box)[0] ?? ''), '{"theme": "a"}\n');
});

test('the backup folder is private: a wider one is narrowed, a symlinked one or another user\'s is refused before anything is written', async (t) => {
  const box = sandbox(t);
  const file = path.join(box.home, '.claude.json');
  const original = '{"mcpServers": {}}\n';
  writeFileSync(file, original);
  chmodSync(file, 0o666);
  const apollo = path.join(box.home, '.apollo');
  const dir = backupDirOf(box.home);
  mkdirSync(dir, { recursive: true });
  chmodSync(apollo, 0o777);
  chmodSync(dir, 0o777);
  const report = await installMcpServer(box.opts('claude-code'));
  assert.equal(mode(apollo), 0o700);
  assert.equal(mode(dir), 0o700);
  assert.equal(mode(report.files[0]?.backup ?? ''), 0o600, 'the copy is private, whatever the file\'s mode');
  assert.equal(read(report.files[0]?.backup ?? ''), original);
  assert.equal(mode(file), 0o666, 'the file keeps its own mode');

  // ~/.apollo, then ~/.apollo/backups, a link to a folder elsewhere: refused, nothing written anywhere.
  for (const linked of [apollo, dir]) {
    rmSync(apollo, { recursive: true });
    if (linked === dir) mkdirSync(apollo, { mode: 0o700 });
    symlinkSync(box.outside, linked);
    writeFileSync(file, original);
    await assert.rejects(installMcpServer(box.opts('claude-code')), (err: unknown) => err instanceof InstallError && err.message.includes(`${linked} is a symlink`));
    assert.equal(read(file), original);
    assert.deepEqual(readdirSync(box.outside), []);
  }
  if (process.getuid?.() !== 0) return;
  // Another user's folder (only root can make one here).
  rmSync(apollo, { recursive: true });
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  chownSync(dir, 4321, 4321);
  await assert.rejects(installMcpServer(box.opts('claude-code')), /belongs to another user \(uid 4321\)/);
  assert.equal(read(file), original);
  assert.deepEqual(readdirSync(dir), []);
});

test('a config larger than 64 MiB is refused, not read; one at the limit is read', async (t) => {
  const box = sandbox(t);
  const file = path.join(box.home, '.claude.json');
  // A sparse file: nothing near 64 MiB is written to disk.
  const sized = (bytes: number): void => {
    const fd = openSync(file, 'w');
    ftruncateSync(fd, bytes);
    closeSync(fd);
  };
  sized(MAX_CONFIG_BYTES + 1);
  for (const call of [installMcpServer, uninstallMcpServer]) {
    await assert.rejects(call(box.opts('claude-code')), /\.claude\.json is larger than 64 MiB; not editing it/);
  }
  assert.equal(statSync(file).size, MAX_CONFIG_BYTES + 1);
  assert.deepEqual(backups(box), []);
  // At the limit the file is read: here it is refused only because NUL bytes are not JSON.
  sized(MAX_CONFIG_BYTES);
  await assert.rejects(installMcpServer(box.opts('claude-code')), ConfigFileError);
});

test('the file keeps its mode, and its owner when root rewrites it', async (t) => {
  const box = sandbox(t);
  const file = path.join(box.home, '.cursor', 'mcp.json');
  mkdirSync(path.dirname(file));
  writeFileSync(file, '{}\n');
  chmodSync(file, 0o640);
  const root = process.getuid?.() === 0;
  if (root) chownSync(file, 4321, 4322);
  await installMcpServer(box.opts('cursor'));
  assert.equal(mode(file), 0o640);
  if (root) {
    assert.equal(statSync(file).uid, 4321);
    assert.equal(statSync(file).gid, 4322);
  }
  chmodSync(file, 0o604);
  await uninstallMcpServer(box.opts('cursor'));
  assert.equal(mode(file), 0o604);
});

test('a write that fails after the backup says where the backup is', async (t) => {
  const box = sandbox(t);
  // A name the file system takes, but too long for the temp file next to it.
  const file = path.join(box.proj, `${'x'.repeat(240)}.json`);
  writeFileSync(file, '{}');
  const target = await resolveTarget(file, [box.proj]);
  const err = await writeTarget(target, '{"a": 1}', '{}', 0o644, backupDirOf(box.home)).then(
    () => assert.fail('the write should fail'),
    (e: unknown) => e,
  );
  assert.ok(err instanceof InstallError);
  assert.match(err.message, /was not changed .*its backup was written to /);
  assert.equal(err.written.length, 1);
  assert.equal(read(err.written[0] ?? ''), '{}');
  assert.equal(read(file), '{}');
});

test('dry run: reports and previews, writes nothing', async (t) => {
  const box = sandbox(t);
  const report = await installMcpServer(box.opts('claude-code', { dryRun: true, withSkills: true }));
  assert.equal(report.dryRun, true);
  assert.deepEqual(report.files.map((f) => f.action), ['created', 'created', 'created', 'created', 'created', 'created', 'created']);
  assert.ok(report.files[0]?.preview.some((l) => l.startsWith('+ ') && l.includes('"command": "/usr/bin/node"')));
  assert.deepEqual(readdirSync(box.proj), []);

  assert.deepEqual(readdirSync(box.home), []);

  const file = path.join(box.home, '.claude.json');
  writeFileSync(file, '{"mcpServers": {"apollo": {"command": "x"}}}');
  const update = await installMcpServer(box.opts('claude-code', { dryRun: true }));
  assert.equal(update.files[0]?.action, 'updated');
  assert.equal(update.files[0]?.backup, backupDirOf(box.home));
  const remove = await uninstallMcpServer(box.opts('claude-code', { dryRun: true }));
  assert.equal(remove.files[0]?.action, 'removed');
  assert.equal(read(file), '{"mcpServers": {"apollo": {"command": "x"}}}');
  assert.deepEqual(readdirSync(box.home), ['.claude.json']);
});

test('a scope the client does not have, or no home directory, is refused', async (t) => {
  const box = sandbox(t);
  await assert.rejects(installMcpServer({ ...box.opts('cursor', { scope: 'user' }), env: { ...box.env, home: '' } }), /no home directory/);
  await assert.rejects(installMcpServer({ ...box.opts('cursor'), env: { ...box.env, cwd: 'proj' } }), /must be an absolute path/);
  await assert.rejects(installMcpServer(box.opts('windsurf', { scope: 'project' })), /Windsurf has no project config/);
  assert.equal((await installMcpServer(box.opts('windsurf'))).scope, 'user');
});

test('symlinks: refused when they lead outside home and the project, followed inside', async (t) => {
  const box = sandbox(t);
  // The config file is a link to a file outside.
  const victim = path.join(box.outside, 'victim.json');
  writeFileSync(victim, '{}');
  symlinkSync(victim, path.join(box.proj, '.mcp.json'));
  const project = { scope: 'project' } as const;
  await assert.rejects(installMcpServer(box.opts('claude-code', project)), (err: unknown) => err instanceof InstallError && /outside your home directory and the project/.test(err.message));
  await assert.rejects(installMcpServer(box.opts('claude-code', { ...project, dryRun: true })), InstallError);
  await assert.rejects(uninstallMcpServer(box.opts('claude-code', project)), InstallError);
  assert.equal(read(victim), '{}');

  // A directory on the way is a link outside.
  symlinkSync(box.outside, path.join(box.proj, '.cursor'));
  await assert.rejects(installMcpServer(box.opts('cursor', project)), InstallError);
  assert.equal(existsSync(path.join(box.outside, 'mcp.json')), false);

  // A dangling link.
  symlinkSync(path.join(box.outside, 'missing.json'), path.join(box.home, '.claude.json'));
  await assert.rejects(installMcpServer(box.opts('claude-code', { scope: 'user' })), /symlink to a file that does not exist/);

  // A link inside home (dotfiles): written through, the link stays a link.
  const dotfiles = path.join(box.home, 'dotfiles');
  mkdirSync(dotfiles);
  writeFileSync(path.join(dotfiles, 'settings.json'), '{"theme": "x"}\n');
  mkdirSync(path.join(box.home, '.gemini'));
  symlinkSync(path.join(dotfiles, 'settings.json'), path.join(box.home, '.gemini', 'settings.json'));
  const report = await installMcpServer(box.opts('gemini', { scope: 'user' }));
  assert.equal(report.files[0]?.action, 'updated');
  assert.ok(lstatSync(path.join(box.home, '.gemini', 'settings.json')).isSymbolicLink());
  assert.equal((json(path.join(dotfiles, 'settings.json')).mcpServers as Record<string, unknown>).apollo !== undefined, true);
  assert.equal(read(report.files[0]?.backup ?? ''), '{"theme": "x"}\n');
  assert.deepEqual(readdirSync(dotfiles), ['settings.json']);

  // A path that is not a regular file.
  mkdirSync(path.join(box.proj, '.vscode', 'mcp.json'), { recursive: true });
  await assert.rejects(installMcpServer(box.opts('vscode', project)), /not a regular file/);
});

test('a file changed between reading and writing is not overwritten', async (t) => {
  const box = sandbox(t);
  const file = path.join(box.proj, 'x.json');
  writeFileSync(file, 'one');
  const target = await resolveTarget(file, [box.proj]);
  writeFileSync(file, 'two');
  await assert.rejects(writeTarget(target, 'three', 'one', 0o644, backupDirOf(box.home)), /changed while apollo was editing it/);
  assert.equal(read(file), 'two');
  assert.deepEqual(readdirSync(box.proj), ['x.json']);
  assert.deepEqual(backups(box), []);
});

test('skills: copied for Claude Code, idempotent, edited copies backed up and kept on uninstall', async (t) => {
  const box = sandbox(t, { CLAUDE_CONFIG_DIR: '~/claude-config' });
  const dir = path.join(box.proj, '.claude', 'skills');
  const project = { scope: 'project', withSkills: true } as const;
  const report = await installMcpServer(box.opts('claude-code', project));
  assert.deepEqual(report.files.map((f) => [f.kind, f.action]), [['config', 'created'], ...BUNDLED_SKILLS.map(() => ['skill', 'created'])]);
  for (const name of BUNDLED_SKILLS) {
    assert.equal(read(path.join(dir, name, 'SKILL.md')), read(path.join(bundledSkillsDir(), name, 'SKILL.md')));
  }
  const again = await installMcpServer(box.opts('claude-code', project));
  assert.deepEqual(again.files.map((f) => f.action), ['unchanged', 'unchanged', 'unchanged', 'unchanged', 'unchanged', 'unchanged', 'unchanged']);

  // An edited copy is replaced, its edit backed up (outside the project); uninstall keeps a copy that differs.
  const edited = path.join(dir, 'apollo-use-cli', 'SKILL.md');
  writeFileSync(edited, 'my notes');
  const update = await installMcpServer(box.opts('claude-code', project));
  const updated = update.files.find((f) => f.path === edited);
  assert.equal(updated?.action, 'updated');
  assert.equal(read(updated?.backup ?? ''), 'my notes');
  assert.deepEqual(readdirSync(path.dirname(edited)), ['SKILL.md']);
  writeFileSync(path.join(dir, 'apollo-test-and-fix', 'SKILL.md'), 'edited again');
  const removed = await uninstallMcpServer(box.opts('claude-code', project));
  assert.deepEqual(removed.files.map((f) => f.action), ['removed', 'removed', 'kept', 'removed', 'removed', 'removed', 'removed']);
  assert.ok(removed.notes.some((n) => n.includes('apollo-test-and-fix') && n.includes('left in place')));
  assert.equal(existsSync(path.join(dir, 'apollo-generate-test')), false, 'an emptied skill dir is removed');
  assert.equal(existsSync(path.join(dir, 'apollo-use-cli')), false);
  assert.equal(read(path.join(dir, 'apollo-test-and-fix', 'SKILL.md')), 'edited again');

  // User scope goes to the Claude config dir.
  await installMcpServer(box.opts('claude-code', { scope: 'user', withSkills: true }));
  assert.ok(existsSync(path.join(box.home, 'claude-config', 'skills', 'apollo-generate-test', 'SKILL.md')));
  assert.ok(existsSync(path.join(box.home, 'claude-config', '.claude.json')));
});

/** A copy of the bundled skills in a checkout of its own (`<home>/src/apollo-run/skills`). */
function checkoutCopy(box: Box): { checkout: string; skillsDir: string } {
  const checkout = path.join(box.home, 'src', 'apollo-run');
  const skillsDir = path.join(checkout, 'skills');
  cpSync(bundledSkillsDir(), skillsDir, { recursive: true });
  return { checkout, skillsDir };
}

test('skills: nothing in the apollo-run checkout is written or removed, whichever link leads there', async (t) => {
  const box = sandbox(t);
  const { checkout, skillsDir } = checkoutCopy(box);
  const opts = (more: Partial<InstallOptions> = {}): InstallOptions => box.opts('claude-code', { withSkills: true, skillsDir, ...more });
  const dest = path.join(box.home, '.claude', 'skills');
  const source = (name: string): string => path.join(skillsDir, name, 'SKILL.md');
  const bundled = read(source('apollo-use-cli'));

  // The skill's directory is a link to the checkout's own skill: uninstall must not delete the source.
  await installMcpServer(opts());
  rmSync(path.join(dest, 'apollo-use-cli'), { recursive: true });
  symlinkSync(path.join(skillsDir, 'apollo-use-cli'), path.join(dest, 'apollo-use-cli'));
  const removed = await uninstallMcpServer(opts());
  assert.deepEqual(removed.files.map((f) => f.action), ['removed', 'removed', 'removed', 'kept', 'removed', 'removed', 'removed']);
  assert.ok(removed.notes.some((n) => n.includes(path.join('apollo-use-cli', 'SKILL.md')) && n.includes('left in place') && n.includes('checkout')));
  assert.equal(read(source('apollo-use-cli')), bundled, 'the source skill is still there');
  assert.ok(lstatSync(path.join(dest, 'apollo-use-cli')).isSymbolicLink());
  // Install does not write through it either.
  const installed = await installMcpServer(opts());
  assert.equal(installed.files.find((f) => f.path.includes('apollo-use-cli'))?.action, 'skipped');
  assert.equal(read(source('apollo-use-cli')), bundled);
  rmSync(path.join(dest, 'apollo-use-cli'));

  // The skills folder itself leads into the checkout: nothing is written there.
  rmSync(path.join(box.home, '.claude'), { recursive: true });
  mkdirSync(path.join(box.home, '.claude'));
  symlinkSync(checkout, dest);
  rmSync(path.join(box.home, '.claude.json'));
  const into = await installMcpServer(opts());
  assert.deepEqual(into.files.slice(1).map((f) => f.action), ['skipped', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped']);
  assert.deepEqual(readdirSync(checkout), ['skills']);
  assert.equal(into.files[0]?.action, 'created', 'the config is still written');

  // A project that is the checkout itself: its .claude/skills is not written either.
  const inCheckout = await installMcpServer({ ...opts({ scope: 'project', dryRun: true }), env: { ...box.env, cwd: checkout } });
  assert.deepEqual(inCheckout.files.slice(1).map((f) => f.action), ['skipped', 'skipped', 'skipped', 'skipped', 'skipped', 'skipped']);
});

test('skills: links inside home are followed by install and uninstall alike (dotfiles); links elsewhere are refused by both', async (t) => {
  const box = sandbox(t);
  const { skillsDir } = checkoutCopy(box);
  const opts = (more: Partial<InstallOptions> = {}): InstallOptions => box.opts('claude-code', { withSkills: true, skillsDir, ...more });
  const bundled = (name: string): string => read(path.join(skillsDir, name, 'SKILL.md'));

  // ~/.claude is a link to a dotfiles folder: install writes the skills there, uninstall removes them.
  const dotfiles = path.join(box.home, 'dotfiles', 'claude');
  mkdirSync(dotfiles, { recursive: true });
  symlinkSync(dotfiles, path.join(box.home, '.claude'));
  const installed = await installMcpServer(opts());
  assert.deepEqual(installed.files.map((f) => f.action), ['created', 'created', 'created', 'created', 'created', 'created', 'created']);
  for (const name of BUNDLED_SKILLS) assert.equal(read(path.join(dotfiles, 'skills', name, 'SKILL.md')), bundled(name));
  const removed = await uninstallMcpServer(opts());
  assert.deepEqual(removed.files.map((f) => f.action), ['removed', 'removed', 'removed', 'removed', 'removed', 'removed', 'removed']);
  assert.deepEqual(removed.notes, []);
  assert.deepEqual(readdirSync(path.join(dotfiles, 'skills')), [], 'the skill folders install made are gone');
  assert.ok(lstatSync(path.join(box.home, '.claude')).isSymbolicLink(), 'the link stays');
  assert.equal((await installMcpServer(opts())).files[1]?.action, 'created', 'and the next install writes through it again');

  // One skill's folder is a link to dotfiles: the copy is replaced and removed through it; the
  // linked folder stays, so the link still leads somewhere.
  const skill = path.join(dotfiles, 'skills', 'apollo-use-cli');
  const linked = path.join(box.home, 'dotfiles', 'apollo-use-cli');
  rmSync(skill, { recursive: true });
  mkdirSync(linked);
  writeFileSync(path.join(linked, 'SKILL.md'), 'an older version');
  symlinkSync(linked, skill);
  const updated = await installMcpServer(opts());
  assert.equal(updated.files.find((f) => f.path.includes('apollo-use-cli'))?.action, 'updated');
  assert.equal(read(path.join(linked, 'SKILL.md')), bundled('apollo-use-cli'));
  const gone = await uninstallMcpServer(opts());
  assert.equal(gone.files.find((f) => f.path.includes('apollo-use-cli'))?.action, 'removed');
  assert.deepEqual(readdirSync(linked), []);
  assert.ok(lstatSync(skill).isSymbolicLink());
  // Through the same link, a skill that is not there is just absent.
  assert.equal((await uninstallMcpServer(opts())).files.find((f) => f.path.includes('apollo-use-cli'))?.action, 'absent');

  // A skill file that is a link into dotfiles: removed with its target, so no dangling link is left.
  rmSync(skill);
  mkdirSync(skill);
  writeFileSync(path.join(linked, 'SKILL.md'), bundled('apollo-use-cli'));
  symlinkSync(path.join(linked, 'SKILL.md'), path.join(skill, 'SKILL.md'));
  assert.equal((await uninstallMcpServer(opts())).files.find((f) => f.path.includes('apollo-use-cli'))?.action, 'removed');
  assert.equal(existsSync(skill), false);
  assert.deepEqual(readdirSync(linked), []);

  // The project's skills folder leads outside home and the project: install and uninstall both refuse.
  const project = { scope: 'project', withSkills: true, skillsDir } as const;
  mkdirSync(path.join(box.proj, '.claude'));
  symlinkSync(box.outside, path.join(box.proj, '.claude', 'skills'));
  await assert.rejects(installMcpServer(box.opts('claude-code', project)), /outside your home directory and the project/);
  assert.deepEqual(readdirSync(box.outside), []);
  assert.equal(existsSync(path.join(box.proj, '.mcp.json')), false, 'nothing is written when a later file is refused');
  mkdirSync(path.join(box.outside, 'apollo-use-cli'));
  writeFileSync(path.join(box.outside, 'apollo-use-cli', 'SKILL.md'), bundled('apollo-use-cli'));
  writeFileSync(path.join(box.proj, '.mcp.json'), '{"mcpServers": {"apollo": {"command": "x"}}}');
  await assert.rejects(uninstallMcpServer(box.opts('claude-code', project)), /outside your home directory and the project/);
  assert.equal(read(path.join(box.outside, 'apollo-use-cli', 'SKILL.md')), bundled('apollo-use-cli'));
  assert.equal(read(path.join(box.proj, '.mcp.json')), '{"mcpServers": {"apollo": {"command": "x"}}}');
});

test('skills: other clients get a note, not files', async (t) => {
  const box = sandbox(t);
  for (const client of ['codex', 'cursor', 'vscode', 'gemini', 'windsurf'] as const) {
    const report = await installMcpServer(box.opts(client, { withSkills: true }));
    assert.equal(report.files.length, 1);
    assert.ok(report.notes.some((n) => n.includes('Claude Code\'s skills folder only')), client);
  }
  await assert.rejects(installMcpServer(box.opts('claude-code', { withSkills: true, skillsDir: path.join(box.root, 'none') })), /skill apollo-generate-test not found/);
});

/** The skills that started as third-party Apache-2.0 files, so they must say they were modified. */
const MODIFIED_SKILLS = new Set(['apollo-generate-test', 'apollo-test-and-fix', 'apollo-use-cli']);

test('bundled skills: Claude Code frontmatter and no source project named', () => {
  const dir = bundledSkillsDir();
  for (const name of MODIFIED_SKILLS) assert.ok((BUNDLED_SKILLS as readonly string[]).includes(name), `${name} is bundled`);
  assert.deepEqual(readdirSync(dir).sort(), [...BUNDLED_SKILLS].sort());
  for (const name of BUNDLED_SKILLS) {
    const text = read(path.join(dir, name, 'SKILL.md'));
    const front = /^---\n([\s\S]*?)\n---\n/.exec(text);
    assert.ok(front, `${name}: starts with YAML frontmatter`);
    const fields = Object.fromEntries((front[1] ?? '').split('\n').map((l) => [l.slice(0, l.indexOf(':')), l.slice(l.indexOf(':') + 1).trim()]));
    assert.equal(fields.name, name);
    assert.ok((fields.description ?? '').length > 50 && (fields.description ?? '').length <= 1024, `${name}: description`);
    assert.equal(fields.license, 'Apache-2.0');
    const head = text.split('\n').slice(0, 15).join('\n');
    assert.doesNotMatch(text, /(Derived|Ported) from|Based on skills\//, `${name}: names no source project`);
    if (MODIFIED_SKILLS.has(name)) assert.match(head, /<!--\nLicensed under Apache-2\.0\. Modified by apollo-run\./);
  }
});

test('apollo-explore-app states its rules: a bug is confirmed from a fresh start, no harm, no test that would pass', () => {
  const text = read(path.join(bundledSkillsDir(), 'apollo-explore-app', 'SKILL.md')).replace(/\s+/g, ' ');
  const rules = [
    /If it does not come back after two tries, list it as "seen once"/,
    /`assertsHold` in the result says, in order, which checks hold at this moment\. At least one must be `false`/,
    /would give a test that passes today\. Don't save one/,
    /For a crash, the screen it kept you from and then the app itself/,
    /do no harm/i,
  ];
  for (const rule of rules) assert.match(text, rule);
});

test('host-mode skills name only real tools, and use the debugging tools', () => {
  const dir = bundledSkillsDir();
  const tools = new Set(BUILTIN_TOOLS.map((t) => t.name));
  const uses: Record<string, string[]> = {
    'apollo-explore-app': ['list_devices', 'acquire_device', 'observe_device', 'act_on_device', 'wait_for_condition', 'get_app_logs', 'get_network_requests', 'set_network_faults', 'save_as_test', 'export_bug_report', 'release_device'],
    'apollo-reproduce-bug': ['wait_for_condition', 'set_network_faults', 'get_app_state', 'get_app_performance', 'record_screen', 'export_bug_report', 'save_as_test', 'get_app_logs', 'get_network_requests'],
    'apollo-fix-app': ['wait_for_condition', 'set_network_faults', 'get_app_state', 'get_app_performance', 'export_bug_report', 'install_app', 'get_app_logs', 'get_network_requests'],
  };
  for (const [name, expected] of Object.entries(uses)) {
    const text = read(path.join(dir, name, 'SKILL.md'));
    for (const tool of expected) {
      assert.ok(tools.has(tool), `${tool} is a tool`);
      assert.match(text, new RegExp(`\`${tool}[\` ]`), `${name} uses ${tool}`);
    }
    // A call written as `name { session, ... }` must name a tool the server has (act_on_device's
    // actions are written without a session).
    for (const m of text.matchAll(/`([a-z][a-z_]+) \{ session\b/g)) assert.ok(tools.has(m[1]!), `${name}: ${m[1]} is a tool`);
  }
});
