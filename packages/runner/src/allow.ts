import path from 'node:path';
import type { ActionPolicy } from '@appolo/agent';
import { YamlSource, type Workspace } from '@appolo/spec';
import { insideWorkspace, isFile } from './models-config.js';

/**
 * The live agent's opt-ins a run can grant (appolo-va1.10): the names (`appolo run --allow <list>`,
 * the user-level config's `allow:`) and the ActionPolicy fields they set. By default the agent may
 * do none of these. The CLI parses `--allow` with parseAllow and passes the names as
 * `RunFromOptions.allow`; runFromOptions merges them with the user-level config's (loadAllowConfig).
 * The MCP server passes none: a tool call cannot grant an opt-in.
 */
export const ALLOW_NAMES = {
  /** `launch_app` with `clearState` (wipes the app's data). */
  'clear-state': 'allowClearState',
  /** Device-wide settings: rotate, location, appearance, locale, network (DEVICE_SETTINGS_ACTIONS). */
  'device-settings': 'allowDeviceSettings',
  /** Answering fingerprint / Face ID prompts (`biometric`). */
  'biometrics': 'allowBiometrics',
  'deep-links': 'allowDeepLinks',
  'set-permissions': 'allowSetPermissions',
  /** `home` and `press_key` with a key that leaves the app. */
  'leave-app': 'allowLeaveApp',
} as const satisfies Record<string, keyof ActionPolicy>;

export type AllowName = keyof typeof ALLOW_NAMES;
/** What a run passes as `SuiteTestOptions.allow`. */
export type AllowPolicy = { -readonly [K in (typeof ALLOW_NAMES)[AllowName]]?: boolean };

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

/** The ActionPolicy opt-ins the names grant. */
export function allowPolicy(names: readonly AllowName[]): AllowPolicy {
  const policy: AllowPolicy = {};
  for (const n of names) policy[ALLOW_NAMES[n]] = true;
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
}

/**
 * The opt-ins granted by config: the top-level `allow:` of the user-level config
 * (`$XDG_CONFIG_HOME/appolo/config.yaml` or `~/.config/appolo/config.yaml`), read whichever
 * models config the run uses. Only that file can grant them, and only when it is outside the
 * workspace and its git checkout (insideWorkspace, the `--models` check): the workspace
 * `appolo.config.yaml`, and a user-level config in the checkout (HOME or XDG_CONFIG_HOME pointing
 * into it, or a symlink into it), arrive through pull requests, so an `allow:` in them is ignored,
 * with a warning (it grants nothing). An `allow:` in a `--models` file is ignored too, with a
 * warning: that flag picks models, not opt-ins. `--allow` is the other trusted source; the caller
 * merges the two. An invalid `allow:` in the user-level config throws.
 */
export async function loadAllowConfig(opts: LoadAllowConfigOptions): Promise<AllowConfig> {
  const out: AllowConfig = { names: [], ignored: [] };
  const user = opts.userConfigPath;
  if (user !== undefined && path.isAbsolute(user) && (await isFile(user))) {
    const raw = await readAllowKey(user);
    if (raw !== undefined) {
      if (await insideWorkspace(opts.workspace, user)) {
        out.ignored.push(`${user}: allow: is ignored: this user-level config is inside the workspace or its git checkout, so it is untrusted; use --allow`);
      } else {
        out.names = allowValue(raw, `${user}: allow`);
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
    out.ignored.push(`${ws}: allow: is ignored: the workspace config is untrusted; use --allow or the user-level config`);
  }
  return out;
}
