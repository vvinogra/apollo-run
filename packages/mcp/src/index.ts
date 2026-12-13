/**
 * @appolo/mcp: the appolo-run MCP server (stdio). `createServer` builds a server with every tool
 * in the registry; `runStdio` serves it on stdin/stdout; the `appolo-mcp` bin wires both to the
 * process. Tools so far: `version`. Planned: run_test, run_suite, get_run, stop_run,
 * inspect_trace, diagnose, generate_test, and host-agent observe/act (no API key needed).
 */
export { createServer, MAX_TOOL_INPUT_ELEMENTS, type CreateServerOptions, type Output, type ServerDeps } from './server.js';
export {
  defineTool,
  InflightCalls,
  registerTools,
  TOOL_NAME,
  type AnyTool,
  type ToolContext,
  type ToolDefinition,
  type ToolHints,
  type ToolHost,
} from './registry.js';
export { BUILTIN_TOOLS, versionTool } from './tools/index.js';
export {
  CLOSED_PIPE_CODES,
  DEFAULT_CLOSE_TIMEOUT_MS,
  EXIT_OK,
  EXIT_SIGHUP,
  EXIT_SIGINT,
  EXIT_SIGTERM,
  isClosedPipeError,
  routeConsoleToStderr,
  runStdio,
  type ShutdownSignal,
  type SignalSource,
  type StdioDeps,
  type StdioOptions,
} from './stdio.js';
export {
  envSecretRedactor,
  isSecretEnvName,
  MIN_SECRET_VALUE_LENGTH,
  NOT_SECRET_ENV_NAMES,
  SECRET_ENV_NAME,
  secretRedactor,
  type Redactor,
} from './redaction.js';
export { PACKAGE_INFO, type PackageInfo } from './package-info.js';
