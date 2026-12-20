/**
 * The coding agents `apollo-run mcp install` knows: where each reads its MCP servers (per scope), the
 * file's format and the entry it expects. Paths and formats were checked against `claude mcp add`
 * and against the CodeGraph installer's targets (see packages/mcp/README.md, "Install").
 */
import path from 'node:path';

/** The key our server is installed under, in every client. */
export const MCP_SERVER_NAME = 'apollo';

export const CLIENT_IDS = ['claude-code', 'codex', 'cursor', 'vscode', 'windsurf', 'gemini'] as const;
export type ClientId = (typeof CLIENT_IDS)[number];

export const INSTALL_SCOPES = ['user', 'project'] as const;
export type InstallScope = (typeof INSTALL_SCOPES)[number];

/** Where the installer runs: the project directory, home and the environment that moves config dirs. */
export interface InstallEnv {
  /** The project directory (project scope), absolute. */
  cwd: string;
  /** The user's home directory, absolute. */
  home: string;
  /** Read for CLAUDE_CONFIG_DIR, CODEX_HOME, XDG_CONFIG_HOME and APPDATA. */
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
}

/** How a client starts the server: a program and its arguments, never a shell string. */
export interface ServerCommand {
  command: string;
  args: readonly string[];
}

/** The format of a client's config file and where the servers live in it. */
export type ConfigFormat =
  | { kind: 'json'; container: 'mcpServers' | 'servers' }
  | { kind: 'toml'; table: 'mcp_servers' };

export interface McpClient {
  id: ClientId;
  name: string;
  /**
   * Scopes the client has a config file for; the first is the default. User scope comes first: the
   * entry holds absolute paths on this machine, which a project file (often committed) should not.
   */
  scopes: readonly InstallScope[];
  format: ConfigFormat;
  configPath(scope: InstallScope, env: InstallEnv): string;
  /** The server's entry (JSON object, or the TOML table's keys). */
  entry(server: ServerCommand, scope: InstallScope): Record<string, string | string[]>;
  /** Where the client reads skills, if this installer copies them there. */
  skillsDir?(scope: InstallScope, env: InstallEnv): string;
  /** Said after an install. */
  notes(scope: InstallScope): string[];
}

/**
 * `${workspaceFolder}` as Cursor and VS Code expand it in `args`: those hosts may start a stdio
 * server outside the project, so the server is told where to look for the workspace. Not in VS
 * Code's user-profile entry: there it fails to resolve in a window with no folder open (or with
 * several), and VS Code starts the server in the window's workspace folder anyway.
 */
export const WORKSPACE_FOLDER_ARGS = ['--workspace', '${workspaceFolder}'] as const;

/** A directory named by an env var (`~` expanded, relative to the project), or undefined when unset or blank. */
function envDir(env: InstallEnv, name: string): string | undefined {
  const value = env.env[name]?.trim();
  if (!value) return undefined;
  if (value === '~' || value.startsWith('~/')) return path.join(env.home, value.slice(1));
  return path.resolve(env.cwd, value);
}

/** Claude Code's config directory: `$CLAUDE_CONFIG_DIR`, else `~/.claude`. */
function claudeConfigDir(env: InstallEnv): string {
  return envDir(env, 'CLAUDE_CONFIG_DIR') ?? path.join(env.home, '.claude');
}

/** VS Code's user profile directory (the default profile). */
function vscodeUserDir(env: InstallEnv): string {
  if (env.platform === 'win32') return path.join(envDir(env, 'APPDATA') ?? path.join(env.home, 'AppData', 'Roaming'), 'Code', 'User');
  if (env.platform === 'darwin') return path.join(env.home, 'Library', 'Application Support', 'Code', 'User');
  return path.join(envDir(env, 'XDG_CONFIG_HOME') ?? path.join(env.home, '.config'), 'Code', 'User');
}

const restart = (name: string): string => `Restart ${name} (or reload its MCP servers) to start apollo.`;

const plain = (server: ServerCommand): Record<string, string | string[]> => ({ command: server.command, args: [...server.args] });

export const MCP_CLIENTS: Readonly<Record<ClientId, McpClient>> = {
  'claude-code': {
    id: 'claude-code',
    name: 'Claude Code',
    scopes: ['user', 'project'],
    format: { kind: 'json', container: 'mcpServers' },
    // The files `claude mcp add --scope project|user` writes: .mcp.json, ~/.claude.json (top-level mcpServers).
    configPath: (scope, env) =>
      scope === 'project' ? path.join(env.cwd, '.mcp.json') : path.join(envDir(env, 'CLAUDE_CONFIG_DIR') ?? env.home, '.claude.json'),
    entry: (server) => ({ type: 'stdio', ...plain(server) }),
    skillsDir: (scope, env) => (scope === 'project' ? path.join(env.cwd, '.claude', 'skills') : path.join(claudeConfigDir(env), 'skills')),
    notes: (scope) => [
      restart('Claude Code'),
      ...(scope === 'project' ? ['Claude Code asks once before it starts a server from a project\'s .mcp.json.'] : []),
    ],
  },
  codex: {
    id: 'codex',
    name: 'Codex',
    scopes: ['user', 'project'],
    format: { kind: 'toml', table: 'mcp_servers' },
    configPath: (scope, env) =>
      path.join(scope === 'project' ? path.join(env.cwd, '.codex') : (envDir(env, 'CODEX_HOME') ?? path.join(env.home, '.codex')), 'config.toml'),
    entry: plain,
    notes: (scope) => [
      restart('Codex'),
      ...(scope === 'project' ? ['Codex reads a project\'s .codex/config.toml only when the project is trusted.'] : []),
    ],
  },
  cursor: {
    id: 'cursor',
    name: 'Cursor',
    scopes: ['user', 'project'],
    format: { kind: 'json', container: 'mcpServers' },
    configPath: (scope, env) => path.join(scope === 'project' ? env.cwd : env.home, '.cursor', 'mcp.json'),
    entry: (server) => ({ command: server.command, args: [...server.args, ...WORKSPACE_FOLDER_ARGS] }),
    notes: () => [restart('Cursor')],
  },
  vscode: {
    id: 'vscode',
    name: 'VS Code',
    scopes: ['user', 'project'],
    format: { kind: 'json', container: 'servers' },
    configPath: (scope, env) => (scope === 'project' ? path.join(env.cwd, '.vscode', 'mcp.json') : path.join(vscodeUserDir(env), 'mcp.json')),
    entry: (server, scope) => ({ type: 'stdio', command: server.command, args: [...server.args, ...(scope === 'project' ? WORKSPACE_FOLDER_ARGS : [])] }),
    notes: (scope) => [
      restart('VS Code'),
      ...(scope === 'user' ? ['VS Code starts the server in the window\'s workspace folder; in a window with no folder open it finds no apollo workspace.'] : []),
    ],
  },
  windsurf: {
    id: 'windsurf',
    name: 'Windsurf',
    // Windsurf has one MCP config, the user's.
    scopes: ['user'],
    format: { kind: 'json', container: 'mcpServers' },
    configPath: (_scope, env) => path.join(env.home, '.codeium', 'windsurf', 'mcp_config.json'),
    entry: plain,
    notes: () => [
      restart('Windsurf'),
      'If the version tool finds no workspace, Windsurf started the server outside the project: add "--workspace", "<project dir>" to its args.',
    ],
  },
  gemini: {
    id: 'gemini',
    name: 'Gemini CLI',
    scopes: ['user', 'project'],
    format: { kind: 'json', container: 'mcpServers' },
    configPath: (scope, env) => path.join(scope === 'project' ? env.cwd : env.home, '.gemini', 'settings.json'),
    entry: plain,
    notes: () => [restart('Gemini CLI')],
  },
};

/**
 * Keys of an existing entry that the install replaces: how the server is started (or reached).
 * Every other key of the entry (`env`, `disabled`, `trust`, `alwaysAllow`, ...) is kept.
 */
export const TRANSPORT_KEYS: ReadonlySet<string> = new Set(['type', 'command', 'args', 'url', 'httpUrl', 'serverUrl', 'headers', 'transport']);

/** The same for Codex's TOML table. */
export const TOML_TRANSPORT_KEYS: ReadonlySet<string> = new Set(['command', 'args', 'url', 'bearer_token_env_var', 'http_headers', 'env_http_headers']);
