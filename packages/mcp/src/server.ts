import { TOOL_ERROR_CODES } from './errors.js';
import { format } from 'node:util';
import type { Env } from '@apollo-run/providers';
import { findWorkspace } from '@apollo-run/spec';
import { McpServer } from '@modelcontextprotocol/server';
import { PACKAGE_INFO } from './package-info.js';
import { secretRedactor, type Redactor } from './redaction.js';
import { InflightCalls, registerTools, type AnyTool } from './registry.js';
import { RunService, type RunServiceOptions } from './runs.js';
import { APP_CONTENT_INSTRUCTION } from './tools/app-content.js';
import { BUILTIN_TOOLS } from './tools/index.js';

export interface Output {
  write(text: string): unknown;
}

/** What every server needs; see ServerDeps. */
export interface ServerBaseDeps {
  /** Where workspace discovery starts: the directory the host launched the server in. */
  cwd: string;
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
  /** The tools to expose. Default: `BUILTIN_TOOLS`. */
  tools?: readonly AnyTool[];
  /** How runs get their devices and models (tests inject fakes), when `deps.runs` is not given. */
  runs?: RunServiceOptions;
}

/** Largest number of array elements plus object members one `tools/call` may carry. */
export const MAX_TOOL_INPUT_ELEMENTS = 10_000;

const INSTRUCTIONS =
  'apollo-run tests Android and iOS apps from plain-language YAML tests. ' +
  'Call `version` to check the server and see which apollo workspace it will use, `list_tests` to see the tests. ' +
  '`run_tests` starts a run on a real device and spends model budget (capped per run); it returns a run id at once. ' +
  'Poll it with `get_run` (waitS waits for progress), cancel it with `stop_run`. ' +
  '`inspect_trace` shows what happened in a test of a run, step by step (by default its first step that did not pass, with the screen it saw). ' +
  'To drive a device yourself (no apollo model or API key needed): `list_devices`, `acquire_device` for a session, then `observe` ' +
  '(the element list, and the screenshot when it helps) and `act` (one action, an element by its [index] or a point), and ' +
  '`release_device` when done. ' +
  `${APP_CONTENT_INSTRUCTION} ` +
  'When a run or a device fails for a setup reason (no device, adb or Xcode missing, a key unset), `diagnose` says what is wrong and how to fix it. ' +
  `A failed call's text starts with a code: ${TOOL_ERROR_CODES.join(', ')} (busy: wait and retry; invalid or not_found: fix the call; ` +
  'not_allowed, no_device or unavailable: tell the user; the message says what to do).';

/** One MCP server with every tool registered. Cheap: `serveStdio` builds one per connection. */
export function createServer(deps: ServerDeps, options: CreateServerOptions = {}): McpServer {
  const redact = deps.redact ?? secretRedactor();
  const log = (line: string): void => {
    deps.stderr.write(`apollo-mcp: ${redact(line)}\n`);
  };
  const server = new McpServer(
    { name: PACKAGE_INFO.name, version: PACKAGE_INFO.version, title: 'apollo-run' },
    {
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
      // The SDK's default sink is `console`, whose debug output would go to stdout.
      logger: { warn: (...args: unknown[]) => log(format(...args)) },
      maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
    },
  );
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
      home: deps.home,
      env: deps.env ?? process.env,
      shutdown,
      inflight,
      ...(deps.closeTimeoutMs !== undefined ? { closeTimeoutMs: deps.closeTimeoutMs } : {}),
      log,
      ...(options.runs ? { options: options.runs } : {}),
    });
  registerTools(server, options.tools ?? BUILTIN_TOOLS, {
    workspace: () => findWorkspace(deps.cwd, { home: deps.home }),
    redact,
    addSecret: (value) => redact.add(value),
    shutdown,
    inflight,
    log,
    runs,
  });
  return server;
}
