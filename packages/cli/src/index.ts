export { CLI_BIN, EXIT_MCP_FAILED, MCP_USAGE, NPX_PACKAGE, mcpCommand, serverCommand, type McpCommandDeps } from './mcp-command.js';
export { main, parseRunArgs, UsageError, USAGE, EXIT_USAGE, EXIT_INTERRUPTED, MAX_SHARDS, type CliDeps, type CliPool, type Output, type RunOptions, type SignalSource } from './main.js';
/** Moved to @appolo/runner (the MCP server runs tests the same way); re-exported for existing callers. */
export {
  AppInstallError,
  appInstaller,
  defaultUserConfigPath,
  EVENTS_FILE,
  jsonlSink,
  loadModelsConfig,
  versionLabel,
  type AppInstaller,
  type AppInstallerOptions,
  type JsonlSinkOptions,
  type LoadModelsConfigOptions,
  type ModelsConfigSource,
  type ModelsConfigSourceKind,
} from '@appolo/runner';
