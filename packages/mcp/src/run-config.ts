import { stat } from 'node:fs/promises';
import { DEFAULT_BUDGETS, insideWorkspace } from '@appolo/runner';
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

/** The `mcp:` section of the user-level config. Unknown keys are an error, so a typo is not ignored. */
const McpSection = z.strictObject({
  max_run_cost_usd: z.number().positive().max(MAX_CONFIG_RUN_COST_USD).optional(),
  max_concurrent_runs: z.number().int().min(1).max(MAX_CONCURRENT_RUNS).optional(),
  max_server_cost_usd: z.number().positive().max(MAX_CONFIG_SERVER_COST_USD).optional(),
});

export interface LoadedRunLimits {
  limits: RunLimits;
  /** Where they came from, for messages: the file, or `defaults`. */
  source: string;
  /** Set when the file's `mcp:` section was ignored, and why. */
  ignored?: string;
}

/**
 * The run limits: the `mcp:` section of the user-level config (`$XDG_CONFIG_HOME/appolo/config.yaml`
 * or `~/.config/appolo/config.yaml`, the file `appolo run` reads its trusted models config from),
 * over DEFAULT_RUN_LIMITS. A user config inside the workspace or its git checkout (HOME in the checkout) arrives through
 * pull requests like the workspace config, so its section is ignored; the workspace config
 * (`appolo.config.yaml`) is never read for limits. An invalid section is an error, not a fallback.
 */
export async function loadRunLimits(userConfigPath: string | undefined, workspace: Workspace | undefined): Promise<LoadedRunLimits> {
  const defaults: LoadedRunLimits = { limits: { ...DEFAULT_RUN_LIMITS }, source: 'defaults' };
  if (userConfigPath === undefined || !(await stat(userConfigPath).catch(() => undefined))?.isFile()) return defaults;
  const { data } = await YamlSource.read(userConfigPath);
  if (data === null || data === undefined) return defaults;
  if (typeof data !== 'object' || Array.isArray(data)) throw new Error(`${userConfigPath}: must be a mapping`);
  const raw = (data as Record<string, unknown>).mcp;
  if (raw === undefined || raw === null) return defaults;
  if (await insideWorkspace(workspace, userConfigPath)) {
    return { ...defaults, ignored: `${userConfigPath} is inside the workspace or its git checkout, so its mcp: section is not trusted` };
  }
  const parsed = McpSection.safeParse(raw);
  if (!parsed.success) throw new Error(`${userConfigPath}: invalid mcp: section: ${z.prettifyError(parsed.error)}`);
  return {
    limits: {
      maxRunCostUsd: parsed.data.max_run_cost_usd ?? DEFAULT_RUN_LIMITS.maxRunCostUsd,
      maxConcurrentRuns: parsed.data.max_concurrent_runs ?? DEFAULT_RUN_LIMITS.maxConcurrentRuns,
      ...(parsed.data.max_server_cost_usd !== undefined ? { maxServerCostUsd: parsed.data.max_server_cost_usd } : {}),
    },
    source: userConfigPath,
  };
}
