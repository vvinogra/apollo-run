/**
 * The `apollo-run` entry: picks the command and loads its module. Everything a command needs beyond
 * node's own modules, the help pages and the argument parser is imported on demand (the imports
 * from @apollo-run packages below are types only), so `--version`, `--help` and a usage error start
 * as fast as node does.
 */
import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import type { StructuredLlm } from '@apollo-run/agent';
import type { DevicePool, SignalCleanup } from '@apollo-run/devices';
import type { ToolGroup } from '@apollo-run/mcp';
import type { CostMeter, Env, ProvidersConfig } from '@apollo-run/providers';
import type { ReportServer, ServeReportOptions } from '@apollo-run/report-web';
import type { DoctorOptions, DoctorReport, RunFromOptionsDeps, SuiteTestOptions } from '@apollo-run/runner';
import type { CompiledTest } from '@apollo-run/spec';
import { ENTRY_ERROR_CODES, EXIT_USAGE, UsageError, closest, didYouMean, errorDocumentText, parseFlags, usageError, wantsHelp, wantsJson, type Output } from './args.js';
import { COMMANDS, HELP_TOPIC_NAMES, ISSUES_URL, MCP_SUBCOMMANDS, USAGE, commandHelp, helpPage, type Command } from './help.js';
import { createDebugLog, debugRequested, type DebugLog } from './output.js';
import { RUN_FLAGS } from './run-flags.js';

export { EXIT_USAGE, UsageError, type Output };
export { USAGE };

/** Where SIGINT/SIGTERM/SIGHUP come from (process by default). */
export interface SignalSource {
  on(signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP', listener: (signal: NodeJS.Signals) => void): unknown;
  off(signal: 'SIGINT' | 'SIGTERM' | 'SIGHUP', listener: (signal: NodeJS.Signals) => void): unknown;
}

/** A device pool; `releaseAll` (LocalDevicePool) is called when the run ends. */
export type CliPool = DevicePool & { releaseAll?(): Promise<void> };

export interface CliDeps {
  cwd: string;
  env: Env;
  /** Home directory, for the user-level config path and workspace discovery. Empty or relative: no user-level config. */
  home: string;
  /** The user-level models config. Default: `$XDG_CONFIG_HOME/apollo/config.yaml` or `~/.config/apollo/config.yaml`. */
  userConfigPath?: string;
  stdout: Output;
  stderr: Output;
  signals: SignalSource;
  /** Called on the second Ctrl-C only, and at most once. */
  exit(code: number): void;
  /**
   * Called once, when the run first needs the device pool: to list its devices before the first
   * lease (`--device` without `--platform`, or a test for one platform), else for the first lease.
   * `signals`: where the pool's drivers register their cleanup (createDevicePool `signals`). It
   * runs their cleanup on SIGINT/SIGTERM and never exits: the CLI's own handling cancels the run,
   * so each test's sink still finishes (a video that may show a secret is deleted, not left
   * behind) and the reports are written. Default: createDevicePool from @apollo-run/devices.
   */
  createPool?(opts: { signals: SignalCleanup; platform?: 'android' | 'ios' }): CliPool;
  /** The model client for one test, charged to `meter`. Default: a real LlmClient over `config`. */
  llm?(config: ProvidersConfig, meter: CostMeter, test: CompiledTest): StructuredLlm;
  /** Extra runSuite test options (tests shorten grace periods). */
  testOptions?: Partial<SuiteTestOptions>;
  /** RunNetworkCapture options for `--capture-network` (tests: a fake mitmdump). */
  networkCapture?: RunFromOptionsDeps['networkCapture'];
  /** Least time between two writes of summary.json while a run goes (tests: 0, a write after every test). Default: the runner's. */
  liveSummaryIntervalMs?: number;
  /**
   * `apollo-run mcp serve`: runs the MCP server on stdio, looking for the workspace from `cwd`, with
   * the tools of `toolGroups` (`--tools`); with `chooseWorkspace` the agent names the project. The server owns the process from then on and exits it
   * itself, so the default never resolves.
   */
  serveMcp?(cwd: string, toolGroups: readonly ToolGroup[], chooseWorkspace: boolean): Promise<number>;
  /** For `apollo-run mcp install`: the platform (VS Code's user dir) and the node binary the entry runs. */
  platform?: NodeJS.Platform;
  nodePath?: string;
  /** `apollo-run report`'s server. Default: serveReport from @apollo-run/report-web. */
  serveReport?: (opts: ServeReportOptions) => Promise<ReportServer>;
  /** `apollo-run doctor`'s checks. Default: runDoctor from @apollo-run/runner. */
  runDoctor?: (opts: DoctorOptions) => Promise<DoctorReport>;
  /** `apollo-run init`: which of several found app ids to use (an index). Default: ask on the terminal, if any. */
  chooseAppId?: (platform: 'android' | 'ios', candidates: readonly { id: string; source: string }[]) => Promise<number>;
}

function defaultDeps(): CliDeps {
  return {
    cwd: process.cwd(),
    env: process.env,
    home: homedir(),
    stdout: process.stdout,
    stderr: process.stderr,
    signals: process,
    exit: (code) => process.exit(code),
    serveMcp: async (cwd, toolGroups, chooseWorkspace) => {
      const { serveMcpProcess } = await import('@apollo-run/mcp');
      serveMcpProcess({ cwd, toolGroups, chooseWorkspace });
      return new Promise<number>(() => {});
    },
    platform: process.platform,
    nodePath: process.execPath,
  };
}

/**
 * This CLI's version: `../package.json` from `dist/` is packages/cli/package.json in a checkout and
 * the `apollo-run` package's own package.json once published (`dist/bin.js` and its chunks, all in
 * `dist/`).
 */
export function cliVersion(): string {
  try {
    const raw: unknown = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
    const version = (raw as { version?: unknown }).version;
    return typeof version === 'string' && version ? version : 'unknown';
  } catch {
    return 'unknown';
  }
}

/** An error's stack trace and those of its causes (`--debug`). */
function stackOf(err: unknown): string {
  const parts: string[] = [];
  let current: unknown = err;
  for (let depth = 0; current !== undefined && current !== null && depth < 5; depth++) {
    const text = current instanceof Error ? (current.stack ?? `${current.name}: ${current.message}`) : String(current);
    parts.push(depth === 0 ? text : `Caused by: ${text}`);
    current = current instanceof Error ? current.cause : undefined;
  }
  return parts.join('\n');
}

/** The hint of an unexpected error (the catalogue's, for `internal_error`: a test holds the two equal). */
export const UNEXPECTED_ERROR_HINT = `Run it again with --debug (or APOLLO_DEBUG=1) for the stack trace, and please report it: ${ISSUES_URL}`;

/**
 * What bin.ts prints when `main` rejects (a bug, not a usage error): the error's message and how to
 * get its stack trace, or with `debug` (`--debug`, `APOLLO_DEBUG=1`) the stack trace and its causes.
 * With `json` (the command was given `--json`: its stdout) the error document goes there too, code
 * `internal_error`. Returns the exit code.
 */
export function unexpectedError(err: unknown, stderr: Output, opts: { debug?: boolean; json?: Output } = {}): number {
  const message = err instanceof Error ? `${err.name && err.name !== 'Error' ? `${err.name}: ` : ''}${err.message}` : String(err);
  const hint = opts.debug ? `Please report it: ${ISSUES_URL}` : UNEXPECTED_ERROR_HINT;
  stderr.write(`apollo-run: unexpected error: ${opts.debug ? stackOf(err) : message}\n${hint}\n`);
  opts.json?.write(errorDocumentText({ code: 'internal_error', message: `unexpected error: ${message}`, hint, retryable: ENTRY_ERROR_CODES.internal_error.retryable }, EXIT_USAGE));
  return EXIT_USAGE;
}

/** The commands that take `--json`: with it, stdout is one JSON document, an error included. */
const JSON_COMMANDS: readonly string[] = ['run', 'list', 'devices', 'doctor'];

/**
 * Whether this invocation's stdout is one JSON document: `--json` given to a command that takes it
 * (and no `--help`, which wins). bin.ts needs it for an error `main` did not catch.
 */
export function jsonRequested(argv: readonly string[]): boolean {
  let args = argv;
  while (args[0] === '--debug') args = args.slice(1);
  const [command, ...rest] = args;
  return command !== undefined && JSON_COMMANDS.includes(command) && wantsJson(rest) && !wantsHelp(rest);
}

/** Whether this invocation asked for debug output: bin.ts needs it for an error `main` did not catch. */
export { debugRequested };

const isCommand = (name: string): name is Command => (COMMANDS as readonly string[]).includes(name);

/** `apollo-run help [name...]`: a command's page (`help run`, `help mcp install`) or a topic's (`help cache`). */
function helpCommand(args: readonly string[], deps: CliDeps): number {
  const names = args.filter((a) => !a.startsWith('-'));
  const page = helpPage(names);
  if (page !== undefined) {
    deps.stdout.write(page);
    return 0;
  }
  const [name, sub] = names as [string, string | undefined];
  const near = name === 'mcp' && sub !== undefined ? closest(sub, MCP_SUBCOMMANDS) : closest(name, [...COMMANDS, ...HELP_TOPIC_NAMES]);
  const suggestion = near === undefined ? undefined : name === 'mcp' && sub !== undefined ? `mcp ${near}` : near;
  deps.stderr.write(
    `apollo-run help: no help for "${names.join(' ')}"${didYouMean(suggestion)}\n` +
      'Run "apollo-run --help" for the commands and the help topics.\n',
  );
  return EXIT_USAGE;
}

/** The CLI entry: returns the exit code. Never calls process.exit, except through `deps.exit` on a second Ctrl-C. */
export async function main(argv: readonly string[], overrides: Partial<CliDeps> = {}): Promise<number> {
  const deps: CliDeps = { ...defaultDeps(), ...overrides };
  // `--debug` may come before the command (`apollo-run --debug doctor`); after it, the command's own flags take it.
  let args = argv;
  while (args[0] === '--debug') args = args.slice(1);
  const debug: DebugLog | undefined = debugRequested(argv, deps.env) ? createDebugLog(deps.stderr) : undefined;
  const [command, ...rest] = args;
  if (command === undefined) {
    deps.stderr.write(USAGE);
    return EXIT_USAGE;
  }
  if (command === '--help' || command === '-h') {
    deps.stdout.write(USAGE);
    return 0;
  }
  if (command === '--version' || command === '-V' || command === '-v' || command === 'version') {
    deps.stdout.write(`${cliVersion()}\n`);
    return 0;
  }
  if (command === 'help') return helpCommand(rest, deps);
  if (!isCommand(command)) {
    const option = command.startsWith('-');
    const near = option ? closest(command.replace(/^-+/, ''), ['help', 'version']) : closest(command, COMMANDS);
    const suggestion = near !== undefined && option ? `--${near}` : near;
    deps.stderr.write(`apollo-run: unknown ${option ? 'option' : 'command'} "${command}"${didYouMean(suggestion)}\nRun "apollo-run --help" for the commands.\n`);
    return EXIT_USAGE;
  }
  // -h or --help anywhere after a command shows that command's page, whatever else is there.
  if (wantsHelp(rest)) {
    deps.stdout.write(commandHelp(command, rest) ?? USAGE);
    return 0;
  }
  debug?.(`apollo-run ${cliVersion()} (node ${process.version}, ${process.platform} ${process.arch}): ${command}, from ${deps.cwd}`);
  const withDebug = debug ? { debug } : {};
  if (command === 'mcp') {
    // Loaded on demand: `apollo-run run` does not need the MCP server and its SDK.
    const { CLI_BIN, mcpCommand } = await import('./mcp-command.js');
    return mcpCommand(rest, {
      ...withDebug,
      cwd: deps.cwd,
      home: deps.home,
      env: deps.env,
      platform: deps.platform ?? process.platform,
      stdout: deps.stdout,
      stderr: deps.stderr,
      serveMcp: deps.serveMcp ?? (() => Promise.reject(new Error('apollo-run mcp serve: no server'))),
      nodePath: deps.nodePath ?? process.execPath,
      cliBin: CLI_BIN,
    });
  }
  if (command === 'report') {
    const { reportCommand } = await import('./report-command.js');
    return reportCommand(rest, {
      ...withDebug,
      cwd: deps.cwd,
      stdout: deps.stdout,
      stderr: deps.stderr,
      signals: deps.signals,
      ...(deps.serveReport ? { serveReport: deps.serveReport } : {}),
    });
  }
  if (command === 'list') {
    const { listCommand } = await import('./list-command.js');
    return listCommand(rest, { ...withDebug, cwd: deps.cwd, home: deps.home, stdout: deps.stdout, stderr: deps.stderr });
  }
  if (command === 'devices') {
    const { devicesCommand } = await import('./list-command.js');
    return devicesCommand(rest, {
      ...withDebug,
      stdout: deps.stdout,
      stderr: deps.stderr,
      listDevices: async (platform) => {
        // The device drivers load here, once the flags are known to be fine.
        const { SignalCleanup, defaultCreatePool, defaultRunner } = await import('./pool.js');
        const poolOptions = { signals: new SignalCleanup(deps.signals, () => {}), ...(platform ? { platform } : {}) };
        let pool: CliPool;
        if (deps.createPool) {
          pool = deps.createPool(poolOptions);
        } else if (debug) {
          // The listing's adb commands are logged as they run; the iOS tools are named (they are not traced).
          const { tracedRunner } = await import('@apollo-run/runner');
          pool = defaultCreatePool({ ...poolOptions, adbRun: tracedRunner(defaultRunner, debug, 'devices ran') });
          if (platform !== 'android') debug('devices: iOS simulators come from "xcrun simctl list devices --json", real devices from "xcrun devicectl list devices" (once the device runner is built)');
        } else {
          pool = defaultCreatePool(poolOptions);
        }
        try {
          return await pool.list(undefined, { checkTunnel: true });
        } finally {
          await pool.releaseAll?.();
        }
      },
    });
  }
  if (command === 'doctor' || command === 'init') {
    const common = {
      ...withDebug,
      cwd: deps.cwd,
      home: deps.home,
      env: deps.env,
      ...(deps.userConfigPath !== undefined ? { userConfigPath: deps.userConfigPath } : {}),
      stdout: deps.stdout,
      stderr: deps.stderr,
    };
    if (command === 'init') {
      const { initCommand } = await import('./init-command.js');
      return initCommand(rest, { ...common, ...(deps.chooseAppId ? { choose: deps.chooseAppId } : {}) });
    }
    const { doctorCommand } = await import('./doctor-command.js');
    return doctorCommand(rest, { ...common, ...(deps.runDoctor ? { runDoctor: deps.runDoctor } : {}) });
  }
  let opts;
  try {
    // The flags' shape first: a mistyped flag fails before the runner, the device drivers and the
    // model clients load. Their values are checked by parseRunArgs, which needs the runner's limits.
    parseFlags({ args: [...rest], options: RUN_FLAGS, allowPositionals: true, strict: true });
    const { parseRunArgs } = await import('./run-command.js');
    opts = parseRunArgs(rest);
  } catch (err) {
    if (!(err instanceof UsageError)) throw err;
    return usageError(deps.stderr, 'run', err.message, 'run', wantsJson(rest) ? deps.stdout : undefined);
  }
  const { runCommand } = await import('./run-command.js');
  return runCommand(opts, deps, debug);
}
