import path from 'node:path';
import type { Env } from '@apollo-run/providers';

/**
 * Where the user-level config is: `$XDG_CONFIG_HOME/apollo/config.yaml` (models-config.ts and
 * allow.ts read it). This module imports only `node:path`, so a command can load it
 * (`@apollo-run/runner/user-config-path`) without loading the runner: `apollo-run init` writes the
 * file with it and loads nothing else of this package.
 */

/**
 * `$XDG_CONFIG_HOME/apollo/config.yaml` when XDG_CONFIG_HOME is an absolute path, else
 * `<home>/.config/apollo/config.yaml` when `home` is an absolute path, else undefined: an empty or
 * relative home would resolve against the cwd, which is usually the workspace.
 */
export function defaultUserConfigPath(env: Env, home: string | undefined): string | undefined {
  const xdg = env.XDG_CONFIG_HOME;
  if (xdg && path.isAbsolute(xdg)) return path.join(xdg, 'apollo', 'config.yaml');
  if (home && path.isAbsolute(home)) return path.join(home, '.config', 'apollo', 'config.yaml');
  return undefined;
}
