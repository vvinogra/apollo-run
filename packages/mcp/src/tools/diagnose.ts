/**
 * `diagnose_setup`: what keeps this machine from testing, each problem with its fix. The checks are
 * `runDoctor` from @apollo-run/runner (host tools, devices, drivers, models, workspace), the same
 * `apollo-run doctor` runs, plus this server's own config (`limits:` and `allow:`). Read-only: host commands are
 * version and list calls with argument arrays and timeouts; key variables are named, never shown.
 */
import { ALLOW_NAMES, DOCTOR_SCHEMA_VERSION, runDoctor, type DoctorCheck, type DoctorStatus } from '@apollo-run/runner';
import { z } from 'zod';
import { defineTool, type ToolContext } from '../registry.js';
import { PlatformArg } from './args.js';

const Status = z.enum(['ok', 'warn', 'fail', 'skip']);

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The `limits:` section and the `allow:` list of the user config: run limits and opt-ins. */
async function mcpConfigCheck(ctx: ToolContext): Promise<DoctorCheck> {
  const base = { id: 'mcp-config', title: 'MCP server config (limits:, allow:)', platform: null };
  const file = ctx.runs.userConfigPath ?? '~/.config/apollo/config.yaml';
  const workspace = await ctx.workspace().catch(() => undefined);
  try {
    const run = await ctx.runs.limits(workspace);
    const { limits, names, source } = run;
    // The config's own warnings are the `workspace` check's to report.
    const ignored = run.ignored.filter((w) => !workspace?.configWarnings.includes(w));
    const summary =
      `limits from ${source}: $${limits.maxRunCostUsd} per run, ${limits.maxConcurrentRuns} concurrent run(s)` +
      `${limits.maxServerCostUsd !== undefined ? `, $${limits.maxServerCostUsd} per server` : ''}; ` +
      `runs and host-agent actions: ${names.length ? `also allowed (allow:): ${names.join(', ')}` : 'the default policy, inside the app (no allow: grants)'}`;
    if (ignored.length) {
      return {
        ...base,
        status: 'warn',
        summary: `${summary}; ${ignored.join('; ')}`,
        fix: 'Only the user-level config outside the project grants limits and opt-ins: keep HOME and XDG_CONFIG_HOME outside the workspace, and put allow: there, not in apollo.config.yaml.',
      };
    }
    return { ...base, status: 'ok', summary, fix: null };
  } catch (err) {
    return {
      ...base,
      status: 'fail',
      summary: messageOf(err),
      fix: `Fix ${file} as the message says (limits: keys: max_run_cost_usd, max_cost_usd, timeout_s, max_actions, max_concurrent_runs, max_server_cost_usd; allow: names: ${Object.keys(ALLOW_NAMES).join(', ')}).`,
    };
  }
}

export const diagnoseSetupTool = defineTool({
  name: 'diagnose_setup',
  title: 'Diagnose the test setup',
  description:
    'Check what testing on this machine needs and say how to fix each problem: Node.js, the workspace config and env files, the ' +
    'models config and provider keys (names only), adb and the Android SDK, devices, the driver apps, scrcpy, Xcode and ' +
    'simulators, mitmdump, and this server\'s limits: and allow: config. Each check has a status (ok, warn, fail, skip) and a fix. ' +
    'Read-only. Call it first when a run or a device session fails for a setup reason.',
  input: z.object({ platform: PlatformArg.optional().describe('Only the checks for this platform, plus the common ones') }),
  output: z.object({
    /** The version of this result's shape, the doctor report's (`apollo-run doctor --json` has the same): a new field keeps it, a breaking change increases it. */
    schemaVersion: z.literal(DOCTOR_SCHEMA_VERSION),
    /** No check failed. */
    ok: z.boolean(),
    counts: z.object({ ok: z.number(), warn: z.number(), fail: z.number(), skip: z.number() }),
    checks: z.array(
      z.object({
        id: z.string(),
        title: z.string(),
        platform: z.enum(['android', 'ios']).nullable(),
        status: Status,
        summary: z.string(),
        /** What to do; null when nothing is needed. */
        fix: z.string().nullable(),
      }),
    ),
    next: z.string(),
  }),
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(input, ctx) {
    const [report, mcp] = await Promise.all([
      runDoctor({ ...ctx.runs.doctorOptions(), ...(input.platform ? { platform: input.platform } : {}), signal: ctx.signal }),
      mcpConfigCheck(ctx),
    ]);
    // Doctor's `user-config` reads the same file: `mcp-config` says it with this server's own limits.
    const checks = [...report.checks.filter((c) => c.id !== 'user-config'), mcp];
    const counts: Record<DoctorStatus, number> = { ok: 0, warn: 0, fail: 0, skip: 0 };
    for (const c of checks) counts[c.status]++;
    const failed = checks.filter((c) => c.status === 'fail').map((c) => c.id);
    // list_devices is in the device group: named only when this server exposes it.
    const devices = ctx.toolNames.includes('list_devices') ? ' list_devices shows the devices.' : '';
    const next = failed.length
      ? `Fix the failed checks (${failed.join(', ')}) as each fix says, then call diagnose_setup again.`
      : counts.warn
        ? `Ready to test; the warnings are optional tools or a partial setup.${devices}`
        : `Ready to test.${devices}`;
    return { schemaVersion: report.schemaVersion, ok: failed.length === 0, counts, checks, next };
  },
});
