/**
 * `apollo-run mcp serve | install | uninstall`. `serve` hands the process to the MCP server (stdio);
 * `install` and `uninstall` edit a coding agent's MCP config through @apollo-run/mcp's installer.
 */
import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs, type ParseArgsConfig } from 'node:util';
import {
  CLIENT_IDS,
  ConfigFileError,
  INSTALL_SCOPES,
  InstallError,
  MCP_CLIENTS,
  installMcpServer,
  uninstallMcpServer,
  type ClientId,
  type InstallReport,
  type InstallScope,
  type ServerCommand,
} from '@apollo-run/mcp';

export const EXIT_MCP_FAILED = 1;
const EXIT_USAGE = 2;

export const MCP_USAGE = `Usage: apollo-run mcp <serve|install|uninstall> [options]

  serve [--workspace <dir>]
      Serve the apollo MCP server on stdio (what a coding agent starts). It finds the workspace
      upward from --workspace, else from the current directory.

  install --client <client> [--scope user|project] [--dry-run] [--with-skills]
      Add the server to a coding agent's MCP config, keeping every other entry; the file is backed
      up to ~/.apollo/backups/ first. Running it again changes nothing. The entry runs this
      checkout: the absolute paths of this node and of the apollo bin.
  uninstall --client <client> [--scope user|project] [--dry-run] [--with-skills]
      Remove the server (and, with --with-skills, the unedited apollo skills) again.

  --client       ${CLIENT_IDS.join(', ')}
  --scope        user (default; a file in your home) or project (a file in the current directory:
                 it gets this machine's absolute paths, so do not commit it); Windsurf: user only
  --dry-run      Show what would change, write nothing
  --with-skills  Also copy the apollo skills to the client's skills folder (Claude Code)

The packages are not published, and the @apollo-run npm scope is not ours: never install @apollo-run/*
from the npm registry.

Config files:
  (user | project)
  claude-code  ~/.claude.json ($CLAUDE_CONFIG_DIR/.claude.json) | .mcp.json, mcpServers.apollo
  codex        ~/.codex/config.toml ($CODEX_HOME) | .codex/config.toml, [mcp_servers.apollo]
  cursor       ~/.cursor/mcp.json | .cursor/mcp.json, mcpServers.apollo
  vscode       the user profile's mcp.json | .vscode/mcp.json, servers.apollo
  windsurf     ~/.codeium/windsurf/mcp_config.json, mcpServers.apollo
  gemini       ~/.gemini/settings.json | .gemini/settings.json, mcpServers.apollo
`;

export interface McpCommandDeps {
  cwd: string;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  /** Runs the MCP server on stdio; it owns the process from then on and exits it itself. */
  serveMcp(cwd: string): Promise<number>;
  /** The node binary the installed entry runs (default: this process's). */
  nodePath: string;
  /** This CLI's bin, which the installed entry runs with `mcp serve`. */
  cliBin: string;
}

/** `dist/bin.js` of this package. */
export const CLI_BIN = fileURLToPath(new URL('./bin.js', import.meta.url));

/**
 * The server command an install writes: this checkout's node and bin, both absolute (on Windows
 * `C:\...\node.exe` and the bin's path), run directly with an argument array, never through a
 * shell, `PATH` or a package registry.
 */
export function serverCommand(nodePath: string, cliBin: string): ServerCommand {
  return { command: nodePath, args: [cliBin, 'mcp', 'serve'] };
}

class McpUsageError extends Error {}

function oneOf<T extends string>(flag: string, raw: string | undefined, allowed: readonly T[]): T | undefined {
  if (raw === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(raw)) throw new McpUsageError(`--${flag} must be one of ${allowed.join(', ')}, got "${raw}"`);
  return raw as T;
}

function parse(args: readonly string[], options: NonNullable<ParseArgsConfig['options']>): { values: Record<string, unknown> } {
  try {
    return parseArgs({ args: [...args], options: { ...options, help: { type: 'boolean', short: 'h' } }, allowPositionals: false, strict: true });
  } catch (err) {
    throw new McpUsageError(err instanceof Error ? err.message : String(err));
  }
}

/**
 * The workspace dir for `serve`. A `${...}` the client did not expand is not a path: the server then
 * looks from where it was started, with a warning.
 */
function workspaceDir(raw: string | undefined, deps: McpCommandDeps): string {
  if (raw === undefined) return deps.cwd;
  if (raw.includes('${')) {
    deps.stderr.write(`apollo-run mcp serve: --workspace ${raw} was not expanded by the client; looking for the workspace from ${deps.cwd}\n`);
    return deps.cwd;
  }
  const dir = path.resolve(deps.cwd, raw);
  let isDir = false;
  try {
    isDir = statSync(dir).isDirectory();
  } catch {
    // reported below
  }
  if (!isDir) throw new McpUsageError(`--workspace ${raw} is not a directory`);
  return dir;
}

const VERBS: Record<string, [done: string, dry: string]> = {
  created: ['created', 'would create'],
  updated: ['updated', 'would update'],
  removed: ['removed the apollo entry from', 'would remove the apollo entry from'],
  unchanged: ['unchanged', 'unchanged'],
  absent: ['no apollo entry in', 'no apollo entry in'],
  kept: ['kept', 'would keep'],
  skipped: ['skipped', 'would skip'],
};

function printReport(report: InstallReport, server: ServerCommand | undefined, out: McpCommandDeps['stdout']): void {
  out.write(`${report.clientName} (${report.scope} scope)${report.dryRun ? ', dry run: nothing written' : ''}\n`);
  for (const f of report.files) {
    const [done, dry] = VERBS[f.action] ?? [f.action, f.action];
    let verb = report.dryRun ? dry : done;
    if (f.kind === 'skill' && f.action === 'removed') verb = report.dryRun ? 'would remove' : 'removed';
    if (f.kind === 'skill' && f.action === 'absent') verb = 'not installed:';
    const backup = f.backup ? (report.dryRun ? ` (a backup would be saved in ${f.backup})` : ` (backup ${f.backup})`) : '';
    out.write(`  ${verb} ${f.path}${backup}\n`);
    for (const line of f.preview) out.write(`      ${line}\n`);
  }
  if (server) out.write(`  server: ${[server.command, ...server.args].join(' ')}\n`);
  for (const note of report.notes) out.write(`  note: ${note}\n`);
}

/** `apollo-run mcp ...`: returns the exit code. */
export async function mcpCommand(args: readonly string[], deps: McpCommandDeps): Promise<number> {
  const [sub, ...rest] = args;
  if (sub === undefined || sub === 'help' || sub === '--help' || sub === '-h') {
    (sub === undefined ? deps.stderr : deps.stdout).write(MCP_USAGE);
    return sub === undefined ? EXIT_USAGE : 0;
  }
  try {
    if (sub === 'serve') {
      const { values } = parse(rest, { workspace: { type: 'string' } });
      if (values.help) {
        deps.stdout.write(MCP_USAGE);
        return 0;
      }
      return await deps.serveMcp(workspaceDir(values.workspace as string | undefined, deps));
    }
    if (sub !== 'install' && sub !== 'uninstall') throw new McpUsageError(`unknown subcommand "${sub}"`);
    const install = sub === 'install';
    const { values } = parse(rest, {
      client: { type: 'string' },
      scope: { type: 'string' },
      'dry-run': { type: 'boolean' },
      'with-skills': { type: 'boolean' },
    });
    if (values.help) {
      deps.stdout.write(MCP_USAGE);
      return 0;
    }
    const client = oneOf<ClientId>('client', values.client as string | undefined, CLIENT_IDS);
    if (!client) throw new McpUsageError(`--client is required (${CLIENT_IDS.join(', ')})`);
    const scope = oneOf<InstallScope>('scope', values.scope as string | undefined, INSTALL_SCOPES);
    const { name, scopes } = MCP_CLIENTS[client];
    if (scope && !scopes.includes(scope)) throw new McpUsageError(`${name} has no ${scope} config; use --scope ${scopes.join(' or ')}`);
    const server = install ? serverCommand(deps.nodePath, deps.cliBin) : undefined;
    const options = {
      client,
      ...(scope ? { scope } : {}),
      ...(server ? { server } : {}),
      dryRun: values['dry-run'] === true,
      withSkills: values['with-skills'] === true,
      env: { cwd: deps.cwd, home: deps.home, env: deps.env, platform: deps.platform },
    };
    const report = await (install ? installMcpServer(options) : uninstallMcpServer(options));
    printReport(report, server, deps.stdout);
    return 0;
  } catch (err) {
    if (err instanceof McpUsageError) {
      deps.stderr.write(`apollo-run mcp${sub === 'serve' || sub === 'install' || sub === 'uninstall' ? ` ${sub}` : ''}: ${err.message}\nRun "apollo-run mcp --help" for usage.\n`);
      return EXIT_USAGE;
    }
    if (err instanceof InstallError || err instanceof ConfigFileError) {
      const nothing = err instanceof ConfigFileError || err.written.length === 0;
      deps.stderr.write(`apollo-run mcp ${sub}: ${err.message}\n${nothing ? 'Nothing was written.\n' : ''}`);
      return EXIT_MCP_FAILED;
    }
    const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
    if (typeof code === 'string') {
      // An I/O error while planning (a file that cannot be read): nothing was written yet.
      deps.stderr.write(`apollo-run mcp ${sub}: ${err instanceof Error ? err.message : String(err)}\nNothing was written.\n`);
      return EXIT_MCP_FAILED;
    }
    throw err;
  }
}
