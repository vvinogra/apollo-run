/**
 * The `limits:` section of the user-level config: the ceilings `apollo-run run` and the MCP server's
 * runs both work under. A flag or a tool argument may lower a limit, never raise it.
 */
import { stat } from 'node:fs/promises';
import path from 'node:path';
import { YamlSource, type Workspace } from '@apollo-run/spec';
import { MODELS_FILE_KEYS } from '@apollo-run/providers';
import { z } from 'zod';
import { insideWorkspace, type WorkspaceFrom } from './models-config.js';

/** The highest values the section may set. */
export const MAX_CONFIG_RUN_COST_USD = 1_000;
export const MAX_CONCURRENT_RUNS = 8;
export const MAX_CONFIG_SERVER_COST_USD = 10_000;

/** The top-level sections of the user-level config. */
const USER_SECTIONS: readonly string[] = ['models', 'allow', 'limits'];

/** Unknown keys are an error, so a typo is not ignored. */
const LimitsSection = z.strictObject({
  /** Each run's cost limit (USD): the default, and the most a flag or tool argument may ask for. */
  max_run_cost_usd: z.number().positive().max(MAX_CONFIG_RUN_COST_USD).optional(),
  /** Cap on each test's cost (USD), over what the test file sets. */
  max_cost_usd: z.number().positive().optional(),
  /** Cap on each test's time limit (seconds). */
  timeout_s: z.number().positive().optional(),
  /** Cap on each test's device actions. */
  max_actions: z.number().int().positive().optional(),
  /** MCP server: runs at once. */
  max_concurrent_runs: z.number().int().min(1).max(MAX_CONCURRENT_RUNS).optional(),
  /** MCP server: what all its runs may spend together (USD). */
  max_server_cost_usd: z.number().positive().max(MAX_CONFIG_SERVER_COST_USD).optional(),
});

/** The keys the section may hold. */
export const LIMIT_KEYS: readonly string[] = Object.keys(LimitsSection.shape);

export interface UserLimits {
  maxRunCostUsd?: number;
  maxCostUsd?: number;
  timeoutS?: number;
  maxActions?: number;
  maxConcurrentRuns?: number;
  maxServerCostUsd?: number;
}

export interface LoadedUserLimits {
  limits: UserLimits;
  /** The file the limits came from, or `defaults`. */
  source: string;
  /** A `limits:` section that was not honoured, and why. */
  ignored: string[];
}

/**
 * Read `limits:` from the user-level config. Like its `allow:`, a user-level config inside the
 * workspace or its git checkout arrives through pull requests, so its section is ignored with a
 * warning; the workspace config is never read for limits. An invalid section throws.
 */
export async function loadUserLimits(
  userConfigPath: string | undefined,
  workspace: Workspace | undefined,
  from?: WorkspaceFrom,
  /** The `--models` file, if any: its `limits:` is reported as ignored. */
  modelsFile?: string,
): Promise<LoadedUserLimits> {
  const out: LoadedUserLimits = { limits: {}, source: 'defaults', ignored: [] };
  if (modelsFile !== undefined && await hasStrayLimits(modelsFile, userConfigPath, workspace)) {
    out.ignored.push(`${modelsFile}: limits: is ignored in a --models file; set it in the user-level config`);
  }
  if (userConfigPath === undefined || !(await stat(userConfigPath).catch(() => undefined))?.isFile()) return out;
  const { data } = await YamlSource.read(userConfigPath);
  if (data === null || data === undefined) return out;
  if (typeof data !== 'object' || Array.isArray(data)) throw new Error(`${userConfigPath}: must be a mapping`);
  // Beside `models:` nothing else reads the other keys, so a typo would set no limit. Without it the
  // file is the models config and its loader rejects them, except that `--models` skips that loader:
  // then the keys it would take are the ones left alone.
  const skipped = modelsFile !== undefined && path.resolve(modelsFile) !== path.resolve(userConfigPath);
  const stray = Object.keys(data).filter((key) => !USER_SECTIONS.includes(key)
    && ('models' in data || /^(limits?|allows?)$/i.test(key) || (skipped && !MODELS_FILE_KEYS.includes(key))));
  if (stray.length) throw new Error(`${userConfigPath}: unknown section ${stray.join(', ')}: apollo reads ${USER_SECTIONS.join(', ')}`);
  const raw = (data as Record<string, unknown>).limits;
  if (raw === undefined || raw === null) return out;
  if (!workspace && !from) {
    out.ignored.push(`${userConfigPath}: no workspace was loaded and where to look for one is unknown, so its limits: section is not trusted`);
    return out;
  }
  const inside = await insideWorkspace(workspace, userConfigPath, from);
  if (inside) {
    out.ignored.push(inside === 'home'
      ? `${userConfigPath} is in a home directory that is part of a workspace (apollo.config.yaml, or .apollo/ with tests, flows, env or suites, in it or above it: a copy of a checkout), so its limits: section is not trusted`
      : `${userConfigPath} is inside the workspace${workspace ? '' : ' (the directory it would be loaded from)'} or its git checkout, so its limits: section is not trusted`);
    return out;
  }
  const parsed = LimitsSection.safeParse(raw);
  if (!parsed.success) throw new Error(`${userConfigPath}: invalid limits: section: ${z.prettifyError(parsed.error)}`);
  const d = parsed.data;
  out.limits = {
    ...(d.max_run_cost_usd !== undefined ? { maxRunCostUsd: d.max_run_cost_usd } : {}),
    ...(d.max_cost_usd !== undefined ? { maxCostUsd: d.max_cost_usd } : {}),
    ...(d.timeout_s !== undefined ? { timeoutS: d.timeout_s } : {}),
    ...(d.max_actions !== undefined ? { maxActions: d.max_actions } : {}),
    ...(d.max_concurrent_runs !== undefined ? { maxConcurrentRuns: d.max_concurrent_runs } : {}),
    ...(d.max_server_cost_usd !== undefined ? { maxServerCostUsd: d.max_server_cost_usd } : {}),
  };
  out.source = userConfigPath;
  return out;
}

/**
 * Whether a `--models` file sets `limits:` that nothing will read. The user-level config and the
 * workspace config are left out: the one is read, the other is warned about when it is loaded. A
 * file that cannot be read is the models loader's to report.
 */
async function hasStrayLimits(file: string, userConfigPath: string | undefined, workspace: Workspace | undefined): Promise<boolean> {
  const known = [userConfigPath, workspace?.configPath].filter((p): p is string => p !== undefined);
  if (known.some((p) => path.resolve(p) === path.resolve(file))) return false;
  const data = await YamlSource.read(file).then((s) => s.data, () => undefined);
  return typeof data === 'object' && data !== null && !Array.isArray(data) && 'limits' in data;
}

/** The lower of a requested value and a limit; either may be unset. */
export function lowerOf(requested: number | undefined, limit: number | undefined): number | undefined {
  if (requested === undefined) return limit;
  if (limit === undefined) return requested;
  return Math.min(requested, limit);
}
