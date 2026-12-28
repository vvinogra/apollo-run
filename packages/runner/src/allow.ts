import path from 'node:path';
import type { ActionPolicy } from '@apollo-run/agent';
import { APOLLO_DIR, CONFIG_FILE, YamlSource, type Workspace } from '@apollo-run/spec';
import { insideWorkspace, isFile, type WorkspaceFrom } from './models-config.js';

/**
 * The opt-ins (appolo-va1.10, appolo-n72.8): one list for everything the user can let the agent do
 * beyond the default policy, for `apollo-run run --allow <list>`, the user-level config's top-level
 * `allow:` (loadAllowConfig), the MCP server's runs and its host mode (acquire_device / act). Each
 * name maps to the ActionPolicy field it sets, or to null for an opt-in that is no policy field. By
 * default the agent may do none of these (but a run's tests may leave the app, see `leave-app`). The CLI parses `--allow` with parseAllow and passes the
 * names as `RunFromOptions.allow`; runFromOptions merges them with the user-level config's. The MCP
 * server takes none from tool input: its runs and host sessions get only the user-level config's.
 */
export const ALLOW_NAMES = {
  /** `launch_app` with `clearState` (wipes the app's data). */
  'clear-state': 'allowClearState',
  /** Device-wide settings: rotate, location, appearance, locale, network (DEVICE_SETTINGS_ACTIONS). */
  'device-settings': 'allowDeviceSettings',
  /** Answering fingerprint / Face ID prompts (`biometric`). */
  'biometrics': 'allowBiometrics',
  'deep-links': 'allowDeepLinks',
  /** `set_permissions`; in host mode also more than back on a permission prompt. */
  'set-permissions': 'allowSetPermissions',
  /**
   * Host mode only: `home` and `press_key` with a key that leaves the app, touches in the system
   * bars, staying outside the app and a session with no app. A run needs no opt-in for leaving the
   * app: its tests may unless they set `stay_in_app` (runTest), which this name does not override.
   */
  'leave-app': 'allowLeaveApp',
  /**
   * Host mode only: a session for an app no workspace env names, a system app or browser, or with
   * no app. Not a policy field; a run's apps are always its env's, so it changes nothing for a run.
   */
  'other-apps': null,
  /** Host mode only: `set_network_faults` (failing, delaying or replacing the captured session's requests). Not a policy field. */
  'network-faults': null,
  /**
   * Host mode only: `captureNetwork` on iOS (mitmdump's local capture and mitmproxy's CA in a
   * simulator's keychain, or a Wi-Fi proxy the user sets on a real iPhone). Not a policy field.
   */
  'ios-network-capture': null,
} as const satisfies Record<string, keyof ActionPolicy | null>;

export type AllowName = keyof typeof ALLOW_NAMES;
/** The ActionPolicy fields the names set. */
export type AllowField = NonNullable<(typeof ALLOW_NAMES)[AllowName]>;
/** What a run passes as `SuiteTestOptions.allow`. */
export type AllowPolicy = { -readonly [K in AllowField]?: boolean };

const VALID = Object.keys(ALLOW_NAMES) as AllowName[];

const isAllowName = (name: string): name is AllowName => Object.hasOwn(ALLOW_NAMES, name);

/**
 * Names from comma-separated lists (`--allow` values, or an `allow:` entry), merged and in
 * ALLOW_NAMES order. Throws on an empty or unknown name, listing the valid ones; `what` names the
 * source in the message.
 */
export function parseAllow(lists: readonly string[], what: string): AllowName[] {
  const names = new Set<AllowName>();
  for (const list of lists) {
    for (const raw of list.split(',')) {
      const name = raw.trim();
      if (name === '') throw new Error(`${what}: empty name in "${list}"; valid names: ${VALID.join(', ')}`);
      if (!isAllowName(name)) throw new Error(`${what}: unknown name "${name}"; valid names: ${VALID.join(', ')}`);
      names.add(name);
    }
  }
  return VALID.filter((n) => names.has(n));
}

/** Two lists of names as one, in ALLOW_NAMES order. */
export function mergeAllow(a: readonly AllowName[], b: readonly AllowName[]): AllowName[] {
  const all = new Set([...a, ...b]);
  return VALID.filter((n) => all.has(n));
}

/** The ActionPolicy opt-ins the names grant (`other-apps` is none). */
export function allowPolicy(names: readonly AllowName[]): AllowPolicy {
  const policy: AllowPolicy = {};
  for (const n of names) {
    const field = ALLOW_NAMES[n];
    if (field !== null) policy[field] = true;
  }
  return policy;
}

const isMapping = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The top-level `allow:` value of a YAML file, or undefined when it has none. */
async function readAllowKey(file: string): Promise<unknown> {
  const { data } = await YamlSource.read(file);
  return isMapping(data) && 'allow' in data ? data.allow : undefined;
}

/** An `allow:` value: a list of names, or one comma-separated string. */
function allowValue(raw: unknown, what: string): AllowName[] {
  if (raw === null) return [];
  if (typeof raw === 'string') return parseAllow([raw], what);
  if (Array.isArray(raw) && raw.every((x): x is string => typeof x === 'string')) return parseAllow(raw, what);
  throw new Error(`${what}: must be a list of names or a comma-separated string; valid names: ${VALID.join(', ')}`);
}

export interface AllowConfig {
  /** What the user-level config grants. */
  names: AllowName[];
  /** An `allow:` that was not honoured because its file is untrusted, one warning each. */
  ignored: string[];
}

export interface LoadAllowConfigOptions {
  /** The user-level config file (see defaultUserConfigPath); none when undefined. */
  userConfigPath?: string;
  /** The `--models` file, absolute (resolved against the cwd). */
  flagPath?: string;
  workspace?: Workspace;
  /**
   * Where the workspace was looked for (its `cwd` and `home`): without a workspace (none found, or
   * its config does not load), the user-level config is checked against the directory it would
   * have been loaded from and the cwd's git checkout (insideWorkspace). Without a workspace and
   * without this, whether the config is in a checkout is unknown: its `allow:` grants nothing.
   */
  from?: WorkspaceFrom;
}

/**
 * The opt-ins granted by config: the top-level `allow:` of the user-level config
 * (`$XDG_CONFIG_HOME/apollo/config.yaml` or `~/.config/apollo/config.yaml`), read whichever
 * models config the run uses. `apollo-run run`, the MCP server's runs and its host mode (loadRunLimits)
 * all read it here, so one list grants both and the names are validated once. Only that file can grant them, and only when it is outside the
 * workspace and its git checkout (insideWorkspace, the `--models` check): the workspace
 * `apollo.config.yaml`, and a user-level config in the checkout (HOME or XDG_CONFIG_HOME pointing
 * into it, or a symlink into it, or a home whose `.apollo/` holds a workspace's directories: a
 * copy of a checkout), arrive through pull requests, so an `allow:` in them is ignored,
 * with a warning (it grants nothing). An `allow:` in a `--models` file is ignored too, with a
 * warning: that flag picks models, not opt-ins. `--allow` is the other trusted source (apollo-run run
 * only); the caller merges the two. An invalid `allow:` in the user-level config throws. Without a
 * workspace (none found, or its config does not load), the check is made from where it was looked
 * for (`from`), and without that the `allow:` grants nothing, with a warning saying why.
 */
export async function loadAllowConfig(opts: LoadAllowConfigOptions): Promise<AllowConfig> {
  const out: AllowConfig = { names: [], ignored: [] };
  const user = opts.userConfigPath;
  if (user !== undefined && path.isAbsolute(user) && (await isFile(user))) {
    const raw = await readAllowKey(user);
    if (raw !== undefined) {
      if (!opts.workspace && !opts.from) {
        out.ignored.push(`${user}: allow: is ignored: no workspace was loaded and where to look for one is unknown, so whether this user-level config is inside a checkout cannot be checked`);
      } else {
        const inside = await insideWorkspace(opts.workspace, user, opts.from);
        if (inside === 'home') {
          out.ignored.push(`${user}: allow: is ignored: this user-level config is in a home directory that is part of a workspace (${CONFIG_FILE}, or ${APOLLO_DIR}/ with tests, flows, env or suites, in it or above it: a copy of a checkout, such as a container whose HOME is the repository), so it is untrusted; set XDG_CONFIG_HOME outside it (apollo-run run also takes --allow)`);
        } else if (inside) {
          out.ignored.push(
            opts.workspace
              ? `${user}: allow: is ignored: this user-level config is inside the workspace or its git checkout, so it is untrusted; move it outside the checkout (apollo-run run also takes --allow)`
              : `${user}: allow: is ignored: no workspace loaded, and this user-level config is inside the directory it would be loaded from or the git checkout of ${opts.from!.cwd}, so it is untrusted; move it outside the checkout (apollo-run run also takes --allow)`,
          );
        } else {
          out.names = allowValue(raw, `${user}: allow`);
        }
      }
    }
  }
  const flag = opts.flagPath;
  // A --models file that cannot be read is reported by the models loader.
  if (flag !== undefined && flag !== user && (await isFile(flag)) && (await readAllowKey(flag).catch(() => undefined)) !== undefined) {
    out.ignored.push(`${flag}: allow: is ignored in a --models file; use --allow or the user-level config`);
  }
  const ws = opts.workspace?.configPath;
  // A workspace config that cannot be read is reported by the workspace and models loaders.
  if (ws && ws !== user && ws !== flag && (await isFile(ws)) && (await readAllowKey(ws).catch(() => undefined)) !== undefined) {
    out.ignored.push(`${ws}: allow: is ignored: the workspace config is untrusted; use the user-level config (apollo-run run also takes --allow)`);
  }
  return out;
}
