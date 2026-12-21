/**
 * `apollo-run mcp install` / `uninstall`: the MCP server in a coding agent's config, plus the
 * skills this package ships. Its modules import only Node's own, so the CLI loads them
 * (`@apollo-run/mcp/install`) without the server and its SDK.
 */
export {
  CLIENT_IDS,
  INSTALL_SCOPES,
  MCP_CLIENTS,
  MCP_SERVER_NAME,
  TOML_TRANSPORT_KEYS,
  TRANSPORT_KEYS,
  WORKSPACE_FOLDER_ARGS,
  type ClientId,
  type ConfigFormat,
  type InstallEnv,
  type InstallScope,
  type McpClient,
  type ServerCommand,
} from './clients.js';
export { InstallError, MAX_CONFIG_BYTES, resolveTarget, type Target } from './files.js';
export { ConfigFileError, parseJsonConfig, removeJsonServer, upsertJsonServer, type JsonEdit } from './json-config.js';
export { removeTomlServer, scanToml, tomlString, upsertTomlServer, type TomlEdit, type TomlStatement } from './toml-config.js';
export {
  BUNDLED_SKILLS,
  bundledSkillsDir,
  installMcpServer,
  uninstallMcpServer,
  type FileAction,
  type FileReport,
  type InstallOptions,
  type InstallReport,
} from './install.js';
