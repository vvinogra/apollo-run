// The installer end to end on temp directories: every client's file in both scopes, merges into
// empty, existing and malformed files, idempotency, backups, dry runs, uninstall, symlinks, skills.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { existsSync, lstatSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CLIENT_IDS, MCP_CLIENTS, WORKSPACE_FOLDER_ARGS, type ClientId, type InstallEnv, type InstallScope, type ServerCommand } from './clients.js';
import { InstallError, resolveTarget, writeTarget } from './files.js';
import { ConfigFileError } from './json-config.js';
import { BUNDLED_SKILLS, bundledSkillsDir, installMcpServer, uninstallMcpServer, type InstallOptions } from './install.js';

const SERVER: ServerCommand = { command: '/usr/bin/node', args: ['/opt/appolo/packages/cli/dist/bin.js', 'mcp', 'serve'] };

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
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'appolo-install-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const home = path.join(root, 'home');
  const proj = path.join(root, 'proj');
  const outside = path.join(root, 'outside');
  for (const d of [home, proj, outside]) mkdirSync(d);
  const env: InstallEnv = { cwd: proj, home, env: vars, platform };
  return { root, home, proj, outside, env, opts: (client, more = {}) => ({ client, server: SERVER, env, ...more }) };
}

const read = (file: string): string => readFileSync(file, 'utf8');
const json = (file: string): Record<string, unknown> => JSON.parse(read(file)) as Record<string, unknown>;
const mode = (file: string): number => statSync(file).mode & 0o777;

/** Where each JSON client keeps its servers, and our entry. */
function jsonEntry(client: ClientId, file: string): unknown {
  const format = MCP_CLIENTS[client].format;
  assert.equal(format.kind, 'json');
  const servers = json(file)[format.container] as Record<string, unknown>;
  return servers.appolo;
}

const EXPECTED_ARGS = (client: ClientId): string[] =>
  client === 'cursor' || client === 'vscode' ? [...SERVER.args, ...WORKSPACE_FOLDER_ARGS] : [...SERVER.args];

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
      if (scope === 'user') assert.equal(mode(file), 0o600);
      if (toml) {
        assert.equal(read(file), `[mcp_servers.appolo]\ncommand = "/usr/bin/node"\nargs = ["/opt/appolo/packages/cli/dist/bin.js", "mcp", "serve"]\n`);
      } else {
        const entry = jsonEntry(client, file) as Record<string, unknown>;
        assert.equal(entry.command, SERVER.command);
        assert.deepEqual(entry.args, EXPECTED_ARGS(client));
        assert.equal(entry.type, client === 'claude-code' || client === 'vscode' ? 'stdio' : undefined);
      }

      // Again: nothing changes, nothing is backed up.
      const before = read(file);
      const again = await installMcpServer(box.opts(client, { scope }));
      assert.equal(again.files[0]?.action, 'unchanged');
      assert.deepEqual(again.notes, []);
      assert.equal(read(file), before);
      assert.equal(existsSync(`${file}.bak`), false);

      // An existing file with other servers and settings: merged, backed up first.
      const original = toml
        ? '# mine\nmodel = "gpt-5"\n\n[mcp_servers.other]\ncommand = "other"\n'
        : `${JSON.stringify({ theme: 'dark', [MCP_CLIENTS[client].format.kind === 'json' && client === 'vscode' ? 'servers' : 'mcpServers']: { other: { command: 'other', args: ['x'] } } }, null, 2)}\n`;
      writeFileSync(file, original);
      const merged = await installMcpServer(box.opts(client, { scope }));
      assert.equal(merged.files[0]?.action, 'updated');
      assert.equal(merged.files[0]?.backup, `${file}.bak`);
      assert.equal(read(`${file}.bak`), original);
      if (toml) {
        assert.ok(read(file).startsWith(original));
      } else {
        const config = json(file);
        assert.equal(config.theme, 'dark');
        const servers = config[client === 'vscode' ? 'servers' : 'mcpServers'] as Record<string, unknown>;
        assert.deepEqual(servers.other, { command: 'other', args: ['x'] });
        assert.deepEqual(Object.keys(servers), ['other', 'appolo']);
      }

      // Uninstall: only our entry goes; the file is backed up again.
      const merged2 = read(file);
      const removed = await uninstallMcpServer(box.opts(client, { scope }));
      assert.equal(removed.files[0]?.action, 'removed');
      assert.equal(read(`${file}.bak`), merged2);
      if (toml) assert.equal(read(file), original);
      else assert.deepEqual(json(file), JSON.parse(original));
      assert.equal((await uninstallMcpServer(box.opts(client, { scope }))).files[0]?.action, 'absent');
    });
  }
}

for (const client of CLIENT_IDS) {
  test(`${client}: a malformed config is an error and is not written`, async (t) => {
    const box = sandbox(t);
    const scope = MCP_CLIENTS[client].scopes[0];
    const file = MCP_CLIENTS[client].configPath(scope ?? 'user', box.env);
    mkdirSync(path.dirname(file), { recursive: true });
    const bad = MCP_CLIENTS[client].format.kind === 'toml' ? '[mcp_servers.x\ncommand = "a"\n' : '{ "mcpServers": { // a comment\n } }\n';
    writeFileSync(file, bad);
    for (const call of [installMcpServer, uninstallMcpServer]) {
      await assert.rejects(call(box.opts(client)), ConfigFileError);
      assert.equal(read(file), bad);
      assert.equal(existsSync(`${file}.bak`), false);
    }
  });
}

test('JSON shapes the installer refuses: not an object, servers not an object, entry not an object', async (t) => {
  const box = sandbox(t);
  const file = path.join(box.proj, '.mcp.json');
  for (const text of ['[]', '{"mcpServers": []}', '{"mcpServers": {"appolo": "x"}}', 'null']) {
    writeFileSync(file, text);
    await assert.rejects(installMcpServer(box.opts('claude-code')), ConfigFileError, text);
    assert.equal(read(file), text);
  }
});

test('an existing entry keeps the keys the user added; the preview does not show their values', async (t) => {
  const box = sandbox(t);
  const file = path.join(box.proj, '.mcp.json');
  writeFileSync(file, JSON.stringify({ mcpServers: { appolo: { command: 'old', args: [], url: 'http://x', env: { ANTHROPIC_API_KEY: 'sk-ant-secret-value' }, alwaysLoad: true } } }));
  const report = await installMcpServer(box.opts('claude-code'));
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
  await installMcpServer(box.opts('cursor'));
  const text = read(file);
  assert.match(text, /^\{\r\n\t"mcpServers": \{\r\n\t\t"appolo": \{\r\n\t\t\t"command"/);
  assert.ok(text.endsWith('}\r\n'));
  assert.ok(!/[^\r]\n/.test(text));
});

test('dry run: reports and previews, writes nothing', async (t) => {
  const box = sandbox(t);
  const report = await installMcpServer(box.opts('claude-code', { dryRun: true, withSkills: true }));
  assert.equal(report.dryRun, true);
  assert.deepEqual(report.files.map((f) => f.action), ['created', 'created', 'created', 'created']);
  assert.ok(report.files[0]?.preview.some((l) => l.startsWith('+ ') && l.includes('"command": "/usr/bin/node"')));
  assert.deepEqual(readdirSync(box.proj), []);

  const file = path.join(box.proj, '.mcp.json');
  writeFileSync(file, '{"mcpServers": {"appolo": {"command": "x"}}}');
  const update = await installMcpServer(box.opts('claude-code', { dryRun: true }));
  assert.equal(update.files[0]?.action, 'updated');
  assert.equal(update.files[0]?.backup, `${file}.bak`);
  const remove = await uninstallMcpServer(box.opts('claude-code', { dryRun: true }));
  assert.equal(remove.files[0]?.action, 'removed');
  assert.equal(read(file), '{"mcpServers": {"appolo": {"command": "x"}}}');
  assert.equal(existsSync(`${file}.bak`), false);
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
  await assert.rejects(installMcpServer(box.opts('claude-code')), (err: unknown) => err instanceof InstallError && /outside your home directory and the project/.test(err.message));
  await assert.rejects(installMcpServer(box.opts('claude-code', { dryRun: true })), InstallError);
  await assert.rejects(uninstallMcpServer(box.opts('claude-code')), InstallError);
  assert.equal(read(victim), '{}');

  // A directory on the way is a link outside.
  symlinkSync(box.outside, path.join(box.proj, '.cursor'));
  await assert.rejects(installMcpServer(box.opts('cursor')), InstallError);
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
  assert.equal((json(path.join(dotfiles, 'settings.json')).mcpServers as Record<string, unknown>).appolo !== undefined, true);
  assert.equal(read(path.join(dotfiles, 'settings.json.bak')), '{"theme": "x"}\n');

  // A path that is not a regular file.
  mkdirSync(path.join(box.proj, '.vscode', 'mcp.json'), { recursive: true });
  await assert.rejects(installMcpServer(box.opts('vscode')), /not a regular file/);
});

test('a file changed between reading and writing is not overwritten', async (t) => {
  const box = sandbox(t);
  const file = path.join(box.proj, 'x.json');
  writeFileSync(file, 'one');
  const target = await resolveTarget(file, [box.proj]);
  writeFileSync(file, 'two');
  await assert.rejects(writeTarget(target, 'three', 'one', 0o644), /changed while appolo was editing it/);
  assert.equal(read(file), 'two');
  assert.deepEqual(readdirSync(box.proj), ['x.json']);
});

test('skills: copied for Claude Code, idempotent, edited copies backed up and kept on uninstall', async (t) => {
  const box = sandbox(t, { CLAUDE_CONFIG_DIR: '~/claude-config' });
  const dir = path.join(box.proj, '.claude', 'skills');
  const report = await installMcpServer(box.opts('claude-code', { withSkills: true }));
  assert.deepEqual(report.files.map((f) => [f.kind, f.action]), [['config', 'created'], ...BUNDLED_SKILLS.map(() => ['skill', 'created'])]);
  for (const name of BUNDLED_SKILLS) {
    assert.equal(read(path.join(dir, name, 'SKILL.md')), read(path.join(bundledSkillsDir(), name, 'SKILL.md')));
  }
  const again = await installMcpServer(box.opts('claude-code', { withSkills: true }));
  assert.deepEqual(again.files.map((f) => f.action), ['unchanged', 'unchanged', 'unchanged', 'unchanged']);

  // An edited copy is replaced, its edit backed up; uninstall keeps a copy that differs.
  const edited = path.join(dir, 'appolo-use-cli', 'SKILL.md');
  writeFileSync(edited, 'my notes');
  const update = await installMcpServer(box.opts('claude-code', { withSkills: true }));
  assert.equal(update.files.find((f) => f.path === edited)?.action, 'updated');
  assert.equal(read(`${edited}.bak`), 'my notes');
  writeFileSync(path.join(dir, 'appolo-test-and-fix', 'SKILL.md'), 'edited again');
  const removed = await uninstallMcpServer(box.opts('claude-code', { withSkills: true }));
  assert.deepEqual(removed.files.map((f) => f.action), ['removed', 'removed', 'kept', 'removed']);
  assert.ok(removed.notes.some((n) => n.includes('appolo-test-and-fix') && n.includes('left in place')));
  assert.equal(existsSync(path.join(dir, 'appolo-generate-test')), false, 'an emptied skill dir is removed');
  assert.equal(existsSync(path.join(dir, 'appolo-use-cli', 'SKILL.md')), false);
  assert.equal(existsSync(`${edited}.bak`), true, 'a backup stays');
  assert.equal(read(path.join(dir, 'appolo-test-and-fix', 'SKILL.md')), 'edited again');

  // User scope goes to the Claude config dir.
  await installMcpServer(box.opts('claude-code', { scope: 'user', withSkills: true }));
  assert.ok(existsSync(path.join(box.home, 'claude-config', 'skills', 'appolo-generate-test', 'SKILL.md')));
  assert.ok(existsSync(path.join(box.home, 'claude-config', '.claude.json')));
});

test('skills: a symlinked skill file is never removed, and a skills dir leading outside is refused', async (t) => {
  const box = sandbox(t);
  const dir = path.join(box.proj, '.claude', 'skills', 'appolo-use-cli');
  mkdirSync(dir, { recursive: true });
  symlinkSync(path.join(bundledSkillsDir(), 'appolo-use-cli', 'SKILL.md'), path.join(dir, 'SKILL.md'));
  const report = await uninstallMcpServer(box.opts('claude-code', { withSkills: true }));
  assert.equal(report.files.find((f) => f.path.endsWith(path.join('appolo-use-cli', 'SKILL.md')))?.action, 'kept');
  assert.ok(existsSync(path.join(bundledSkillsDir(), 'appolo-use-cli', 'SKILL.md')));
  rmSync(path.join(box.proj, '.claude'), { recursive: true });

  mkdirSync(path.join(box.proj, '.claude'));
  symlinkSync(box.outside, path.join(box.proj, '.claude', 'skills'));
  await assert.rejects(installMcpServer(box.opts('claude-code', { withSkills: true })), InstallError);
  assert.deepEqual(readdirSync(box.outside), []);
  assert.equal(existsSync(path.join(box.proj, '.mcp.json')), false, 'nothing is written when a later file is refused');
});

test('skills: other clients get a note, not files', async (t) => {
  const box = sandbox(t);
  for (const client of ['codex', 'cursor', 'vscode', 'gemini', 'windsurf'] as const) {
    const report = await installMcpServer(box.opts(client, { withSkills: true }));
    assert.equal(report.files.length, 1);
    assert.ok(report.notes.some((n) => n.includes('Claude Code\'s skills folder only')), client);
  }
  await assert.rejects(installMcpServer(box.opts('claude-code', { withSkills: true, skillsDir: path.join(box.root, 'none') })), /skill appolo-generate-test not found/);
});

test('bundled skills: Claude Code frontmatter and the finalrun attribution header', () => {
  const dir = bundledSkillsDir();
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
    assert.match(head, /<!--\nDerived from finalrun-agent \(https:\/\/github\.com\/final-run\/finalrun-agent\), Apache-2\.0\. Modified by appolo-run\./);
    assert.match(head, new RegExp(`Based on skills/${name.replace('appolo-', 'finalrun-')}/SKILL\\.md`));
    assert.doesNotMatch(text, /finalrun (check|test|suite|doctor|runs)|\.finalrun\//, `${name}: no finalrun commands or paths left`);
  }
});
