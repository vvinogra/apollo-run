import { TOOL_ERROR_CODES } from './errors.js';
import { format } from 'node:util';
import type { Env } from '@apollo-run/providers';
import { McpServer } from '@modelcontextprotocol/server';
import { PACKAGE_INFO } from './package-info.js';
import { secretRedactor, type Redactor } from './redaction.js';
import { InflightCalls, registerTools, type AnyTool } from './registry.js';
import { RunService, type RunServiceOptions } from './runs.js';
import { APP_CONTENT_INSTRUCTION } from './tools/app-content.js';
import { checkToolGroups, TOOL_GROUPS, type ToolGroup } from './tools/groups.js';
import { BUILTIN_TOOLS, enabledTools } from './tools/index.js';
import { setWorkspaceTool } from './tools/set-workspace.js';

export interface Output {
  write(text: string): unknown;
}

/** What every server needs; see ServerDeps. */
export interface ServerBaseDeps {
  /** Where workspace discovery starts: the directory the host launched the server in. */
  cwd: string;
  /**
   * The agent names the project with `set_workspace`, which is then exposed, and `cwd` is not searched:
   * for a client that starts the server outside the project (`--choose-workspace`). Default: false.
   * With `runs` given, that service decides.
   */
  chooseWorkspace?: boolean;
  /** Home directory for discovery (`~/.apollo` alone does not make it a workspace). Empty: none. */
  home: string;
  /**
   * The environment runs read model credentials and the env files' secrets from (never returned).
   * Default: `process.env`.
   */
  env?: Env;
  /** Diagnostics. Never stdout: on stdio, stdout carries only protocol messages. */
  stderr: Output;
  /**
   * Masks secret values in text that leaves the server (tool results and errors, diagnostics);
   * tools add secrets to it with `ctx.addSecret`. Default: `secretRedactor()` (URL passwords only).
   */
  redact?: Redactor;
  /** Where running tool calls are tracked, so shutdown can wait for them. Default: a new one. */
  inflight?: InflightCalls;
  /** Shutdown's bound, for the RunService the server builds (`RunServiceDeps.closeTimeoutMs`). */
  closeTimeoutMs?: number;
  /** For the RunService the server builds (`RunServiceDeps.hurry`). */
  hurry?: AbortSignal;
}

/**
 * A server's dependencies. `shutdown` is required unless `runs` is given: a server that builds its
 * own RunService can start runs, and only `shutdown` cancels them and releases their device pool.
 * `createServer` also checks it at runtime.
 */
export type ServerDeps = ServerBaseDeps &
  (
    | {
        /** Aborted when the server shuts down: tools see it through `ToolContext.signal`; the runs are cancelled and the pool released. */
        shutdown: AbortSignal;
        /** Default: a new RunService over these deps. */
        runs?: RunService;
      }
    | {
        /** Aborted when the server shuts down; tools see it through `ToolContext.signal`. Default: never. */
        shutdown?: AbortSignal;
        /**
         * The test runs and device pool, shared by every server instance of the process (`serveStdio`
         * may build more than one per connection); its own `shutdown` cancels the runs.
         */
        runs: RunService;
      }
  );

export interface CreateServerOptions {
  /** The tools the server has. Default: `BUILTIN_TOOLS`. */
  tools?: readonly AnyTool[];
  /**
   * The tool groups to expose (tools/groups.ts): a tool of another group is not registered. The two
   * always-on tools, and a tool of `tools` that is in no group, are exposed whatever this is.
   * Default: every group. A selection that cannot work (`debug` without `device`) throws ToolGroupsError.
   */
  toolGroups?: readonly ToolGroup[];
  /** How runs get their devices and models (tests inject fakes), when `deps.runs` is not given. */
  runs?: RunServiceOptions;
}

/** Largest number of array elements plus object members one `tools/call` may carry. */
export const MAX_TOOL_INPUT_ELEMENTS = 10_000;

/** A group in a few words, for the sentence about the groups that are off. */
const GROUP_IS_FOR: Readonly<Record<ToolGroup, string>> = {
  tests: 'running YAML tests',
  device: 'driving a device yourself',
  debug: 'reading the app\'s logs, requests and data in a device session',
};

const list = (items: readonly string[]): string => (items.length <= 1 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)!}`);

/**
 * The server instructions of a server that exposes `groups`: what its tools are for, group by
 * group, and nothing about a group that is off but one sentence saying that it is and how the user
 * turns it on. With `chooseWorkspace` it starts with `set_workspace`. Every tool it names is exposed.
 */
export function serverInstructions(groups: readonly ToolGroup[] = TOOL_GROUPS, chooseWorkspace = false): string {
  const on = (group: ToolGroup): boolean => groups.includes(group);
  const off = TOOL_GROUPS.filter((group) => !on(group));
  return (
    'apollo-run tests Android and iOS apps from plain-language YAML tests. ' +
    (chooseWorkspace ? 'First call `set_workspace` with the absolute path of the project you are working in. ' : '') +
    `Call \`get_server_info\` to check the server and see which apollo workspace it will use${on('tests') ? ', `list_tests` to see the tests' : ''}. ` +
    (on('tests')
      ? '`run_tests` starts a run on a real device; it returns a run id at once. With a configured model it spends model budget (capped per run); ' +
        'without one, no API key is needed: you are the model, and answer each `question` of the run with `answer_run`. ' +
        'Poll it with `get_run` (waitS waits for progress), cancel it with `stop_run`. ' +
        '`inspect_trace` shows what happened in a test of a run, step by step (by default its first step that did not pass, with the screen it saw). '
      : '') +
    (on('device')
      ? 'To drive a device yourself (no apollo model or API key needed): `list_devices`, `acquire_device` for a session, then `observe_device` ' +
        '(the element list, and the screenshot when it helps) and `act_on_device` (one action or a short list of them, an element by its [index] or a point), and ' +
        '`release_device` when done. '
      : '') +
    (on('debug')
      ? 'In a session, `get_app_logs`, `get_network_requests` and `get_app_state` show what the app logged, sent and stored. '
      : '') +
    (off.length > 0
      ? `The ${list(off.map((group) => `${group} (${GROUP_IS_FOR[group]})`))} tool group${off.length === 1 ? ' is' : 's are'} off on this server: ` +
        `the user turns ${off.length === 1 ? 'it' : 'them'} on with \`--tools\` in this server's entry of the MCP client's config. `
      : '') +
    `${APP_CONTENT_INSTRUCTION} ` +
    'When a run or a device fails for a setup reason (no device, adb or Xcode missing, a key unset), `diagnose_setup` says what is wrong and how to fix it. ' +
    `A failed call's text starts with a code: ${TOOL_ERROR_CODES.join(', ')} (busy: wait and retry; invalid or not_found: fix the call; ` +
    'not_allowed, no_device or unavailable: tell the user; the message says what to do).'
  );
}

/** One MCP server with the tools of the enabled groups registered. Cheap: `serveStdio` builds one per connection. */
export function createServer(deps: ServerDeps, options: CreateServerOptions = {}): McpServer {
  const toolGroups = checkToolGroups(options.toolGroups ?? TOOL_GROUPS);
  const redact = deps.redact ?? secretRedactor();
  const log = (line: string): void => {
    deps.stderr.write(`apollo-mcp: ${redact(line)}\n`);
  };
  if (!deps.runs && !deps.shutdown) {
    throw new TypeError(
      'createServer: deps.shutdown is required unless deps.runs is given: it cancels the runs the server starts and releases their device pool',
    );
  }
  const shutdown = deps.shutdown ?? new AbortController().signal;
  const inflight = deps.inflight ?? new InflightCalls();
  const runs =
    deps.runs ??
    new RunService({
      cwd: deps.cwd,
      ...(deps.chooseWorkspace ? { chooseWorkspace: true } : {}),
      home: deps.home,
      env: deps.env ?? process.env,
      shutdown,
      inflight,
      ...(deps.closeTimeoutMs !== undefined ? { closeTimeoutMs: deps.closeTimeoutMs } : {}),
      ...(deps.hurry ? { hurry: deps.hurry } : {}),
      log,
      ...(options.runs ? { options: options.runs } : {}),
    });
  const server = new McpServer(
    { name: PACKAGE_INFO.name, version: PACKAGE_INFO.version, title: 'apollo-run' },
    {
      capabilities: { tools: {} },
      instructions: serverInstructions(toolGroups, runs.project.choosable),
      // The SDK's default sink is `console`, whose debug output would go to stdout.
      logger: { warn: (...args: unknown[]) => log(format(...args)) },
      maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
    },
  );
  const tools = enabledTools(toolGroups, options.tools ?? BUILTIN_TOOLS);
  registerTools(server, runs.project.choosable ? [setWorkspaceTool, ...tools] : tools, {
    workspace: () => runs.project.workspace(),
    redact,
    addSecret: (value) => redact.add(value),
    shutdown,
    inflight,
    log,
    runs,
    toolGroups,
  });
  return server;
}
