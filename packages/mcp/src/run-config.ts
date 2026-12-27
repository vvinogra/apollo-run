import type { ActionPolicy } from '@apollo-run/agent';
import { allowPolicy, DEFAULT_BUDGETS, loadAllowConfig, loadUserLimits, type AllowName, type WorkspaceFrom } from '@apollo-run/runner';
import type { Workspace } from '@apollo-run/spec';

/** What the run tools may do on this server. Only the user can change it (`limits:` in the user-level config). */
export interface RunLimits {
  /**
   * The run cost limit (USD) of a run whose call sets none, and the highest one a call may set: a
   * call asking for more is refused. Every run has one.
   */
  maxRunCostUsd: number;
  /** Runs at once on this server; a call that would start one more is refused. */
  maxConcurrentRuns: number;
  /**
   * What all runs of this server process may spend together (USD); unset: no total, only each
   * run's own limit. A run's limit is lowered to what is left (the spend of ended runs and the
   * limits of running ones count), and a run is refused once nothing is left.
   */
  maxServerCostUsd?: number;
}

/** The CLI's default run cost limit, and one run at a time. */
export const DEFAULT_RUN_LIMITS: Readonly<RunLimits> = { maxRunCostUsd: DEFAULT_BUDGETS.maxCostUsdPerRun, maxConcurrentRuns: 1 };

export { MAX_CONCURRENT_RUNS, MAX_CONFIG_RUN_COST_USD, MAX_CONFIG_SERVER_COST_USD } from '@apollo-run/runner';

/**
 * What host-agent `act_on_device` may do beyond the session's app, on top of the planner's default policy
 * (`flashPolicy`: everything here denied). Only the user grants these, with the top-level `allow:`
 * of the user-level config (the list `apollo-run run` reads: ALLOW_NAMES, loadAllowConfig); a tool
 * argument never does.
 */
export type HostAllow = Required<Omit<ActionPolicy, 'appIds' | 'allowedActions'>>;

/** Nothing beyond the session's app: the planner's default. */
export const DEFAULT_HOST_ALLOW: Readonly<HostAllow> = {
  allowDeepLinks: false,
  allowSetPermissions: false,
  allowClearState: false,
  allowLeaveApp: false,
  allowDeviceSettings: false,
  allowBiometrics: false,
};

export interface LoadedRunLimits {
  limits: RunLimits;
  /** The opt-ins the user-level config's `allow:` grants (loadAllowConfig), in ALLOW_NAMES order. */
  names: AllowName[];
  /** What host-agent `act_on_device` may do beyond the session's app (from `names`); DEFAULT_HOST_ALLOW otherwise. */
  allow: HostAllow;
  /** `other-apps`: acquire_device may name an app that is no workspace env's `app:`. Default false. */
  allowOtherApps: boolean;
  /** Where the limits (the `limits:` section) came from, for messages: the file, or `defaults`. */
  source: string;
  /** Where the opt-ins (`names`) came from, for messages: the user-level config, or `none` when it grants none. */
  allowSource: string;
  /** Config that was not honoured, and why, one warning each: an untrusted `limits:` section or `allow:`. */
  ignored: string[];
}

/**
 * The run limits: the `limits:` section of the user-level config (loadUserLimits) (`$XDG_CONFIG_HOME/apollo/config.yaml`
 * or `~/.config/apollo/config.yaml`, the file `apollo-run run` reads its trusted models config from),
 * over DEFAULT_RUN_LIMITS; and the host-agent opt-ins: the same file's top-level `allow:`
 * (loadAllowConfig, the list and trust rule of `apollo-run run` and this server's runs) over
 * DEFAULT_HOST_ALLOW and no other apps. A user config inside the workspace or its git checkout
 * (HOME in the checkout) arrives through pull requests like the workspace config, so its section
 * and its `allow:` are ignored, with a warning; the workspace config (`apollo.config.yaml`) is never
 * read for limits, and its `allow:` grants nothing. Without a workspace (none found, or its config
 * does not load), "inside" is judged from where it was looked for (`from`: the directory it would
 * be loaded from, the cwd's checkout); without `from` either, neither is trusted. An invalid section
 * or `allow:` is an error, not a fallback.
 */
export async function loadRunLimits(userConfigPath: string | undefined, workspace: Workspace | undefined, from?: WorkspaceFrom): Promise<LoadedRunLimits> {
  const granted = await loadAllowConfig({
    ...(userConfigPath !== undefined ? { userConfigPath } : {}),
    ...(workspace ? { workspace } : {}),
    ...(from ? { from } : {}),
  });
  const out: LoadedRunLimits = {
    limits: { ...DEFAULT_RUN_LIMITS },
    names: granted.names,
    allow: { ...DEFAULT_HOST_ALLOW, ...allowPolicy(granted.names) },
    allowOtherApps: granted.names.includes('other-apps'),
    source: 'defaults',
    allowSource: granted.names.length && userConfigPath !== undefined ? userConfigPath : 'none',
    ignored: [...granted.ignored],
  };
  const loaded = await loadUserLimits(userConfigPath, workspace, from);
  out.ignored.unshift(...(workspace?.configWarnings ?? []), ...loaded.ignored);
  const l = loaded.limits;
  out.limits = {
    maxRunCostUsd: l.maxRunCostUsd ?? DEFAULT_RUN_LIMITS.maxRunCostUsd,
    maxConcurrentRuns: l.maxConcurrentRuns ?? DEFAULT_RUN_LIMITS.maxConcurrentRuns,
    ...(l.maxServerCostUsd !== undefined ? { maxServerCostUsd: l.maxServerCostUsd } : {}),
  };
  out.source = loaded.source;
  return out;
}
