import { stat } from 'node:fs/promises';
import type { ActionPolicy } from '@appolo/agent';
import { allowPolicy, DEFAULT_BUDGETS, insideWorkspace, loadAllowConfig, type AllowName } from '@appolo/runner';
import { YamlSource, type Workspace } from '@appolo/spec';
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
 * of the user-level config (the list `appolo run` reads: ALLOW_NAMES, loadAllowConfig); a tool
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
  /** Where the limits came from, for messages: the file, or `defaults`. */
  source: string;
  /** Config that was not honoured, and why, one warning each: an untrusted `mcp:` section or `allow:`. */
  ignored: string[];
}

/**
 * The run limits: the `mcp:` section of the user-level config (`$XDG_CONFIG_HOME/appolo/config.yaml`
 * or `~/.config/appolo/config.yaml`, the file `appolo run` reads its trusted models config from),
 * over DEFAULT_RUN_LIMITS; and the host-agent opt-ins: the same file's top-level `allow:`
 * (loadAllowConfig, the list and trust rule of `appolo run` and this server's runs) over
 * DEFAULT_HOST_ALLOW and no other apps. A user config inside the workspace or its git checkout
 * (HOME in the checkout) arrives through pull requests like the workspace config, so its section
 * and its `allow:` are ignored, with a warning; the workspace config (`appolo.config.yaml`) is never
 * read for limits, and its `allow:` grants nothing. An invalid section or `allow:` is an error, not
 * a fallback.
 */
export async function loadRunLimits(userConfigPath: string | undefined, workspace: Workspace | undefined): Promise<LoadedRunLimits> {
  const granted = await loadAllowConfig({ ...(userConfigPath !== undefined ? { userConfigPath } : {}), ...(workspace ? { workspace } : {}) });
  const out: LoadedRunLimits = {
    limits: { ...DEFAULT_RUN_LIMITS },
    names: granted.names,
    allow: { ...DEFAULT_HOST_ALLOW, ...allowPolicy(granted.names) },
    allowOtherApps: granted.names.includes('other-apps'),
    source: 'defaults',
    ignored: [...granted.ignored],
  };
  if (userConfigPath === undefined || !(await stat(userConfigPath).catch(() => undefined))?.isFile()) return out;
  const { data } = await YamlSource.read(userConfigPath);
  if (data === null || data === undefined) return out;
  if (typeof data !== 'object' || Array.isArray(data)) throw new Error(`${userConfigPath}: must be a mapping`);
  const raw = (data as Record<string, unknown>).mcp;
  if (raw === undefined || raw === null) return out;
  if (await insideWorkspace(workspace, userConfigPath)) {
    out.ignored.unshift(`${userConfigPath} is inside the workspace or its git checkout, so its mcp: section is not trusted`);
    return out;
  }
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
