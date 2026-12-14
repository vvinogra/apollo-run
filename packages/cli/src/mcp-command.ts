/**
 * `appolo mcp serve | install | uninstall`. `serve` hands the process to the MCP server (stdio);
 * `install` and `uninstall` edit a coding agent's MCP config through @appolo/mcp's installer.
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
} from '@appolo/mcp';

export const EXIT_MCP_FAILED = 1;
const EXIT_USAGE = 2;

/** The package `npx` runs for `--npx`. */
export const NPX_PACKAGE = '@appolo/cli';

export const MCP_USAGE = `Usage: appolo mcp <serve|install|uninstall> [options]

  serve [--workspace <dir>]
      Serve the appolo MCP server on stdio (what a coding agent starts). It finds the workspace
      upward from --workspace, else from the current directory.

  install --client <client> [--scope project|user] [--dry-run] [--with-skills] [--npx]
      Add the server to a coding agent's MCP config, keeping every other entry; the file is backed
      up to <file>.bak first. Running it again changes nothing.
  uninstall --client <client> [--scope project|user] [--dry-run] [--with-skills]
      Remove the server (and, with --with-skills, the unedited appolo skills) again.

  --client       ${CLIENT_IDS.join(', ')}
  --scope        project (default; a file in the current directory) or user (your home); Windsurf: user only
  --dry-run      Show what would change, write nothing
  --with-skills  Also copy the appolo skills to the client's skills folder (Claude Code)
  --npx          Start the server with "npx -y ${NPX_PACKAGE} mcp serve" instead of this checkout's
                 node and bin (for an installed package)

Config files:
  claude-code  .mcp.json | ~/.claude.json ($CLAUDE_CONFIG_DIR/.claude.json), mcpServers.appolo
  codex        .codex/config.toml | ~/.codex/config.toml ($CODEX_HOME), [mcp_servers.appolo]
  cursor       .cursor/mcp.json | ~/.cursor/mcp.json, mcpServers.appolo
  vscode       .vscode/mcp.json | the user profile's mcp.json, servers.appolo
  windsurf     ~/.codeium/windsurf/mcp_config.json, mcpServers.appolo
  gemini       .gemini/settings.json | ~/.gemini/settings.json, mcpServers.appolo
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

/** The server command an install writes: this checkout's node and bin, or npx. */
export function serverCommand(npx: boolean, nodePath: string, cliBin: string): ServerCommand {
  return npx ? { command: 'npx', args: ['-y', NPX_PACKAGE, 'mcp', 'serve'] } : { command: nodePath, args: [cliBin, 'mcp', 'serve'] };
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
    deps.stderr.write(`appolo mcp serve: --workspace ${raw} was not expanded by the client; looking for the workspace from ${deps.cwd}\n`);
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
  removed: ['removed the appolo entry from', 'would remove the appolo entry from'],
  unchanged: ['unchanged', 'unchanged'],
  absent: ['no appolo entry in', 'no appolo entry in'],
  kept: ['kept', 'would keep'],
};

function printReport(report: InstallReport, server: ServerCommand | undefined, out: McpCommandDeps['stdout']): void {
  out.write(`${report.clientName} (${report.scope} scope)${report.dryRun ? ', dry run: nothing written' : ''}\n`);
  for (const f of report.files) {
    const [done, dry] = VERBS[f.action] ?? [f.action, f.action];
    let verb = report.dryRun ? dry : done;
    if (f.kind === 'skill' && f.action === 'removed') verb = report.dryRun ? 'would remove' : 'removed';
    if (f.kind === 'skill' && f.action === 'absent') verb = 'not installed:';
    out.write(`  ${verb} ${f.path}${f.backup ? ` (backup ${report.dryRun ? 'would be ' : ''}${f.backup})` : ''}\n`);
    for (const line of f.preview) out.write(`      ${line}\n`);
  }
  if (server) out.write(`  server: ${[server.command, ...server.args].join(' ')}\n`);
  for (const note of report.notes) out.write(`  note: ${note}\n`);
}

/** `appolo mcp ...`: returns the exit code. */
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
      ...(install ? { npx: { type: 'boolean' } } : {}),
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
    const server = install ? serverCommand(values.npx === true, deps.nodePath, deps.cliBin) : undefined;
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
      deps.stderr.write(`appolo mcp${sub === 'serve' || sub === 'install' || sub === 'uninstall' ? ` ${sub}` : ''}: ${err.message}\nRun "appolo mcp --help" for usage.\n`);
      return EXIT_USAGE;
    }
    if (err instanceof InstallError || err instanceof ConfigFileError) {
      const nothing = err instanceof ConfigFileError || err.written.length === 0;
      deps.stderr.write(`appolo mcp ${sub}: ${err.message}\n${nothing ? 'Nothing was written.\n' : ''}`);
      return EXIT_MCP_FAILED;
    }
    const code = typeof err === 'object' && err !== null ? (err as { code?: unknown }).code : undefined;
    if (typeof code === 'string') {
      // An I/O error while planning (a file that cannot be read): nothing was written yet.
      deps.stderr.write(`appolo mcp ${sub}: ${err instanceof Error ? err.message : String(err)}\nNothing was written.\n`);
      return EXIT_MCP_FAILED;
    }
    throw err;
  }
}
