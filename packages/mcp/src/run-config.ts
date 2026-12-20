import { stat } from 'node:fs/promises';
import type { ActionPolicy } from '@apollo-run/agent';
import { ALLOW_NAMES, allowPolicy, DEFAULT_BUDGETS, insideWorkspace, loadAllowConfig, type AllowName, type WorkspaceFrom } from '@apollo-run/runner';
import { YamlSource, type Workspace } from '@apollo-run/spec';
import { z } from 'zod';

/** What the run tools may do on this server. Only the user can change it (`mcp:` in the user-level config). */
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

/** The highest values the user config may set. */
export const MAX_CONFIG_RUN_COST_USD = 1_000;
export const MAX_CONCURRENT_RUNS = 8;
export const MAX_CONFIG_SERVER_COST_USD = 10_000;

/**
 * What host-agent `act` may do beyond the session's app, on top of the planner's default policy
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

/** The `mcp:` section of the user-level config. Unknown keys are an error, so a typo is not ignored. */
const McpSection = z.strictObject({
  max_run_cost_usd: z.number().positive().max(MAX_CONFIG_RUN_COST_USD).optional(),
  max_concurrent_runs: z.number().int().min(1).max(MAX_CONCURRENT_RUNS).optional(),
  max_server_cost_usd: z.number().positive().max(MAX_CONFIG_SERVER_COST_USD).optional(),
});

export interface LoadedRunLimits {
  limits: RunLimits;
  /** The opt-ins the user-level config's `allow:` grants (loadAllowConfig), in ALLOW_NAMES order. */
  names: AllowName[];
  /** What host-agent `act` may do beyond the session's app (from `names`); DEFAULT_HOST_ALLOW otherwise. */
  allow: HostAllow;
  /** `other-apps`: acquire_device may name an app that is no workspace env's `app:`. Default false. */
  allowOtherApps: boolean;
  /** Where the limits (the `mcp:` section) came from, for messages: the file, or `defaults`. */
  source: string;
  /** Where the opt-ins (`names`) came from, for messages: the user-level config, or `none` when it grants none. */
  allowSource: string;
  /** Config that was not honoured, and why, one warning each: an untrusted `mcp:` section or `allow:`. */
  ignored: string[];
}

/**
 * The message for a legacy `mcp.allow` (before appolo-n72.8 host mode read its opt-ins there, as a
 * map of snake_case names): where they went, with the list its true entries would be.
 */
function movedAllow(old: unknown): string {
  const names = typeof old === 'object' && old !== null && !Array.isArray(old)
    ? Object.entries(old).filter(([, on]) => on === true).map(([k]) => k.replaceAll('_', '-')).filter((k) => Object.hasOwn(ALLOW_NAMES, k))
    : [];
  return 'mcp.allow is no longer read: opt-ins moved to the top-level allow: list of the user-level config, ' +
    `and their names are kebab-case now (clear_state is clear-state); write allow: [${names.length ? names.join(', ') : 'clear-state, leave-app'}] at the top level instead`;
}

/**
 * The run limits: the `mcp:` section of the user-level config (`$XDG_CONFIG_HOME/apollo/config.yaml`
 * or `~/.config/apollo/config.yaml`, the file `apollo-run run` reads its trusted models config from),
 * over DEFAULT_RUN_LIMITS; and the host-agent opt-ins: the same file's top-level `allow:`
 * (loadAllowConfig, the list and trust rule of `apollo-run run` and this server's runs) over
 * DEFAULT_HOST_ALLOW and no other apps. A user config inside the workspace or its git checkout
 * (HOME in the checkout) arrives through pull requests like the workspace config, so its section
 * and its `allow:` are ignored, with a warning; the workspace config (`apollo.config.yaml`) is never
 * read for limits, and its `allow:` grants nothing. Without a workspace (none found, or its config
 * does not load), "inside" is judged from where it was looked for (`from`: the directory it would
 * be loaded from, the cwd's checkout); without `from` either, neither is trusted. An invalid section
 * or `allow:` is an error, not a fallback; a legacy `mcp.allow` says where the opt-ins went.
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
  if (userConfigPath === undefined || !(await stat(userConfigPath).catch(() => undefined))?.isFile()) return out;
  const { data } = await YamlSource.read(userConfigPath);
  if (data === null || data === undefined) return out;
  if (typeof data !== 'object' || Array.isArray(data)) throw new Error(`${userConfigPath}: must be a mapping`);
  const raw = (data as Record<string, unknown>).mcp;
  if (raw === undefined || raw === null) return out;
  if (!workspace && !from) {
    out.ignored.unshift(`${userConfigPath}: no workspace was loaded and where to look for one is unknown, so its mcp: section is not trusted`);
    return out;
  }
  const inside = await insideWorkspace(workspace, userConfigPath, from);
  if (inside) {
    out.ignored.unshift(inside === 'home'
      ? `${userConfigPath} is in a home directory that is part of a workspace (apollo.config.yaml, or .apollo/ with tests, flows, env or suites, in it or above it: a copy of a checkout), so its mcp: section is not trusted`
      : `${userConfigPath} is inside the workspace${workspace ? '' : ' (the directory it would be loaded from)'} or its git checkout, so its mcp: section is not trusted`);
    return out;
  }
  if (typeof raw === 'object' && !Array.isArray(raw) && 'allow' in raw) throw new Error(`${userConfigPath}: invalid mcp: section: ${movedAllow((raw as { allow: unknown }).allow)}`);
  const parsed = McpSection.safeParse(raw);
  if (!parsed.success) throw new Error(`${userConfigPath}: invalid mcp: section: ${z.prettifyError(parsed.error)}`);
  out.limits = {
    maxRunCostUsd: parsed.data.max_run_cost_usd ?? DEFAULT_RUN_LIMITS.maxRunCostUsd,
    maxConcurrentRuns: parsed.data.max_concurrent_runs ?? DEFAULT_RUN_LIMITS.maxConcurrentRuns,
    ...(parsed.data.max_server_cost_usd !== undefined ? { maxServerCostUsd: parsed.data.max_server_cost_usd } : {}),
  };
  out.source = userConfigPath;
  return out;
}
