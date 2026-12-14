/**
 * @appolo/mcp: the appolo-run MCP server (stdio). `createServer` builds a server with every tool
 * in the registry; `runStdio` serves it on stdin/stdout; the `appolo-mcp` bin wires both to the
 * process. Tools so far: `version`, `list_tests`, `run_test`, `run_suite`, `get_run`, `stop_run`,
 * `inspect_trace`. Planned: diagnose, generate_test, and host-agent observe/act (no API key needed).
 */
export { createServer, MAX_TOOL_INPUT_ELEMENTS, type CreateServerOptions, type Output, type ServerBaseDeps, type ServerDeps } from './server.js';
export {
  defineTool,
  InflightCalls,
  MAX_TOOL_IMAGE_BYTES,
  MAX_TOOL_IMAGES,
  registerTools,
  TOOL_NAME,
  type AnyTool,
  type ProgressUpdate,
  type ToolContext,
  type ToolDefinition,
  type ToolHints,
  type ToolHost,
  type ToolImage,
} from './registry.js';
export { BUILTIN_TOOLS, getRunTool, inspectTraceTool, listTestsTool, runSuiteTool, runTestTool, stopRunTool, versionTool } from './tools/index.js';
export {
  CLI_ARTIFACTS_DIR,
  CLI_RUN_ID,
  MAX_EVENTS_BYTES,
  MAX_INLINE_SCREENSHOT_BYTES,
  MAX_STEPS_LISTED,
  MAX_TRACE_OUTPUT_BYTES,
  readTrace,
  TRACE_RUN_ID,
  TraceResult,
  TraceStep,
  TraceStepDetail,
  type TraceContext,
  type TraceImage,
  type TraceRequest,
} from './trace.js';
export {
  MAX_ARTIFACTS_LISTED,
  MAX_ENDED_RUNS,
  MAX_RUN_ID_ATTEMPTS,
  POOL_RELEASE_MARGIN_MS,
  poolCloseTimeoutMs,
  poolReleaseDelayMs,
  Run,
  RUN_ID,
  RUNS_DIR,
  RunService,
  RunStatus,
  type McpPool,
  type RunRequest,
  type RunServiceDeps,
  type RunServiceOptions,
} from './runs.js';
export {
  DEFAULT_RUN_LIMITS,
  loadRunLimits,
  MAX_CONCURRENT_RUNS,
  MAX_CONFIG_RUN_COST_USD,
  MAX_CONFIG_SERVER_COST_USD,
  type LoadedRunLimits,
  type RunLimits,
} from './run-config.js';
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
