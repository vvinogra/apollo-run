import { format } from 'node:util';
import { findWorkspace } from '@appolo/spec';
import { McpServer } from '@modelcontextprotocol/server';
import { PACKAGE_INFO } from './package-info.js';
import { secretRedactor, type Redactor } from './redaction.js';
import { InflightCalls, registerTools, type AnyTool } from './registry.js';
import { BUILTIN_TOOLS } from './tools/index.js';

export interface Output {
  write(text: string): unknown;
}

export interface ServerDeps {
  /** Where workspace discovery starts: the directory the host launched the server in. */
  cwd: string;
  /** Home directory for discovery (`~/.appolo` alone does not make it a workspace). Empty: none. */
  home: string;
  /** Diagnostics. Never stdout: on stdio, stdout carries only protocol messages. */
  stderr: Output;
  /**
   * Masks secret values in text that leaves the server (tool results and errors, diagnostics);
   * tools add secrets to it with `ctx.addSecret`. Default: `secretRedactor()` (URL passwords only).
   */
  redact?: Redactor;
  /** Aborted when the server shuts down; tools see it through `ToolContext.signal`. */
  shutdown?: AbortSignal;
  /** Where running tool calls are tracked, so shutdown can wait for them. Default: a new one. */
  inflight?: InflightCalls;
}

export interface CreateServerOptions {
  /** The tools to expose. Default: `BUILTIN_TOOLS`. */
  tools?: readonly AnyTool[];
}

/** Largest number of array elements plus object members one `tools/call` may carry. */
export const MAX_TOOL_INPUT_ELEMENTS = 10_000;

const INSTRUCTIONS =
  'appolo-run tests Android and iOS apps from plain-language YAML tests. ' +
  'Call `version` to check the server and see which appolo workspace it will use.';

/** One MCP server with every tool registered. Cheap: `serveStdio` builds one per connection. */
export function createServer(deps: ServerDeps, options: CreateServerOptions = {}): McpServer {
  const redact = deps.redact ?? secretRedactor();
  const log = (line: string): void => {
    deps.stderr.write(`appolo-mcp: ${redact(line)}\n`);
  };
  const server = new McpServer(
    { name: PACKAGE_INFO.name, version: PACKAGE_INFO.version, title: 'appolo-run' },
    {
      capabilities: { tools: {} },
      instructions: INSTRUCTIONS,
      // The SDK's default sink is `console`, whose debug output would go to stdout.
      logger: { warn: (...args: unknown[]) => log(format(...args)) },
      maxToolInputElements: MAX_TOOL_INPUT_ELEMENTS,
    },
  );
  registerTools(server, options.tools ?? BUILTIN_TOOLS, {
    workspace: () => findWorkspace(deps.cwd, { home: deps.home }),
    redact,
    addSecret: (value) => redact.add(value),
    shutdown: deps.shutdown ?? new AbortController().signal,
    inflight: deps.inflight ?? new InflightCalls(),
    log,
  });
  return server;
}
