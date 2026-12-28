/**
 * `apollo-run mcp serve | install | uninstall`. `serve` hands the process to the MCP server (stdio);
 * `install` and `uninstall` edit a coding agent's MCP config through @apollo-run/mcp's installer.
 * They load only the installer (`@apollo-run/mcp/install`) and the tool groups
 * (`@apollo-run/mcp/tool-groups`), which import nothing but Node's own modules: not the server,
 * its SDK or the runner (help.test.ts checks it).
 */
import { statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { ParseArgsConfig } from 'node:util';
import type { ClientId, InstallReport, InstallScope, ServerCommand } from '@apollo-run/mcp/install';
import type { ToolGroup } from '@apollo-run/mcp/tool-groups';
import { EXIT_USAGE, UsageError, closest, didYouMean, parseFlags, usageError, wantsHelp } from './args.js';
import { MCP_SUBCOMMANDS, MCP_USAGE, commandHelp } from './help.js';

export { MCP_USAGE };

export const EXIT_MCP_FAILED = 1;

export interface McpCommandDeps {
  cwd: string;
  /** `--debug` / APOLLO_DEBUG: gets each debug line (main writes it to stderr). */
  debug?: (message: string) => void;
  home: string;
  env: Readonly<Record<string, string | undefined>>;
  platform: NodeJS.Platform;
  stdout: { write(text: string): unknown };
  stderr: { write(text: string): unknown };
  /**
   * Runs the MCP server on stdio with the tools of `toolGroups`; it owns the process from then on
   * and exits it itself. With `chooseWorkspace` the agent names the project (`set_workspace`) and
   * `cwd` is not searched.
   */
  serveMcp(cwd: string, toolGroups: readonly ToolGroup[], chooseWorkspace: boolean): Promise<number>;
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
 * shell, `PATH` or a package registry. `toolGroups` (a selection narrower than every group) adds
 * `--tools <groups>`; left out, the server exposes every tool, as an entry without the flag does.
 */
export function serverCommand(nodePath: string, cliBin: string, toolGroups?: readonly string[]): ServerCommand {
  return { command: nodePath, args: [cliBin, 'mcp', 'serve', ...(toolGroups ? ['--tools', toolGroups.join(',')] : [])] };
}

/**
 * The tool groups `--tools` names (every group when it is not given). The check is the server's own
 * (`parseToolGroups`): an unknown group, an empty list, or debug without device is a usage error
 * that lists the groups.
 */
async function toolGroupsOf(raw: unknown): Promise<{ groups: ToolGroup[]; every: boolean }> {
  const { ToolGroupsError, isEveryToolGroup, parseToolGroups } = await import('@apollo-run/mcp/tool-groups');
  try {
    const groups = parseToolGroups((raw as string[] | undefined) ?? [], closest);
    return { groups, every: isEveryToolGroup(groups) };
  } catch (err) {
    if (err instanceof ToolGroupsError) throw new UsageError(err.message);
    throw err;
  }
}

function oneOf<T extends string>(flag: string, raw: string | undefined, allowed: readonly T[]): T | undefined {
  if (raw === undefined) return undefined;
  if (!(allowed as readonly string[]).includes(raw)) throw new UsageError(`--${flag} must be one of ${allowed.join(', ')}, got "${raw}"`);
  return raw as T;
}

function parse(args: readonly string[], options: NonNullable<ParseArgsConfig['options']>): { values: Record<string, unknown> } {
  return parseFlags({ args: [...args], options: { ...options, debug: { type: 'boolean' }, help: { type: 'boolean', short: 'h' } }, allowPositionals: false, strict: true });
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
  if (!isDir) throw new UsageError(`--workspace ${raw} is not a directory`);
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
  if (sub === undefined) {
    deps.stderr.write(MCP_USAGE);
    return EXIT_USAGE;
  }
  // `mcp help [subcommand]`, or -h / --help anywhere: the subcommand's page when one is named.
  if (sub === 'help' || wantsHelp(args)) {
    deps.stdout.write(commandHelp('mcp', sub === 'help' ? rest : args) ?? MCP_USAGE);
    return 0;
  }
  try {
    if (sub === 'serve') {
      const { values } = parse(rest, { workspace: { type: 'string' }, 'choose-workspace': { type: 'boolean' }, tools: { type: 'string', multiple: true } });
      const choose = values['choose-workspace'] === true;
      if (choose && values.workspace !== undefined) throw new UsageError('--choose-workspace and --workspace exclude each other: with --choose-workspace the agent names the project');
      const { groups, every } = await toolGroupsOf(values.tools);
      const dir = workspaceDir(values.workspace as string | undefined, deps);
      deps.debug?.(
        choose
          ? 'mcp serve: the agent names the project with set_workspace (--choose-workspace)'
          : `mcp serve: looking for the workspace upward from ${dir}${values.workspace === undefined ? ' (the current directory)' : ' (--workspace)'}`,
      );
      deps.debug?.(
        `mcp serve: starting the MCP server on stdio with ${every ? 'every tool group' : `the tool groups ${groups.join(', ')} (--tools)`}; ` +
          'from here the server owns the process, and stdout carries the protocol only',
      );
      return await deps.serveMcp(dir, groups, choose);
    }
    if (sub !== 'install' && sub !== 'uninstall') {
      throw new UsageError(`unknown ${sub.startsWith('-') ? 'option' : 'subcommand'} "${sub}"${didYouMean(sub.startsWith('-') ? undefined : closest(sub, MCP_SUBCOMMANDS))}`);
    }
    const install = sub === 'install';
    const { values } = parse(rest, {
      client: { type: 'string' },
      scope: { type: 'string' },
      // The entry is the only thing --tools changes, so uninstall (which finds it by name) has no such flag.
      ...(install ? { tools: { type: 'string' as const, multiple: true } } : {}),
      'dry-run': { type: 'boolean' },
      'with-skills': { type: 'boolean' },
    });
    // Loaded here, after the flags are checked: a mistyped flag does not wait for the installer.
    const { CLIENT_IDS, INSTALL_SCOPES, MCP_CLIENTS, installMcpServer, uninstallMcpServer } = await import('@apollo-run/mcp/install');
    const client = oneOf<ClientId>('client', values.client as string | undefined, CLIENT_IDS);
    if (!client) throw new UsageError(`--client is required (${CLIENT_IDS.join(', ')})`);
    const scope = oneOf<InstallScope>('scope', values.scope as string | undefined, INSTALL_SCOPES);
    const { name, scopes } = MCP_CLIENTS[client];
    if (scope && !scopes.includes(scope)) throw new UsageError(`${name} has no ${scope} config; use --scope ${scopes.join(' or ')}`);
    // Checked before anything is planned: a list the server would refuse is never written into an entry.
    const tools = install ? await toolGroupsOf(values.tools) : undefined;
    const server = tools ? serverCommand(deps.nodePath, deps.cliBin, tools.every ? undefined : tools.groups) : undefined;
    const options = {
      client,
      ...(scope ? { scope } : {}),
      ...(server ? { server } : {}),
      dryRun: values['dry-run'] === true,
      withSkills: values['with-skills'] === true,
      env: { cwd: deps.cwd, home: deps.home, env: deps.env, platform: deps.platform },
    };
    deps.debug?.(`mcp ${sub}: client ${client}, scope ${scope ?? 'the default'}, home ${deps.home || 'none'}, from ${deps.cwd}${server ? `; the entry runs ${[server.command, ...server.args].join(' ')}` : ''}`);
    const report = await (install ? installMcpServer(options) : uninstallMcpServer(options));
    deps.debug?.(`mcp ${sub}: ${report.files.map((f) => `${f.action} ${f.path}`).join(', ') || 'no file'}${report.dryRun ? ' (dry run)' : ''}`);
    printReport(report, server, deps.stdout);
    return 0;
  } catch (err) {
    if (err instanceof UsageError) {
      return usageError(deps.stderr, (MCP_SUBCOMMANDS as readonly string[]).includes(sub) ? `mcp ${sub}` : 'mcp', err.message);
    }
    const { ConfigFileError, InstallError } = await import('@apollo-run/mcp/install');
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
