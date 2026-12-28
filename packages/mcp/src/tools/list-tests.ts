import { listWorkspaceTests } from '@apollo-run/spec';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { EnvName, PlatformArg, Selector, TagArg } from './args.js';

/** Tests listed per call; the rest are counted in `omittedTests`. */
export const MAX_TESTS_LISTED = 1_000;

/** What a cut list says: how many tests are not listed and which of list_tests' own arguments narrow it. */
export function omittedTestsNotes(omitted: number, limit = MAX_TESTS_LISTED): string[] {
  if (omitted <= 0) return [];
  return [`${omitted} more test${omitted === 1 ? '' : 's'} not listed (a call lists at most ${limit}): narrow with tests (a directory or glob), tags or platform`];
}

/**
 * Lists the workspace's tests as `apollo-run run` would compile them, without reading any secret: the
 * env file is loaded against an empty environment, so its secrets stay unset placeholders. What does
 * not load (a test; with no selection, also a suite, flow or env file, with the shared-folder limits
 * of `listWorkspaceTests`) is listed in `problems`, not a failure of the call.
 */
export const listTestsTool = defineTool({
  name: 'list_tests',
  title: 'List apollo tests',
  description:
    'List the workspace\'s tests (id, name, file, tags, platforms, device roles, params rows), its suites, and the problems: ' +
    'tests that do not compile and, without tests, tags or platform, broken suite, flow, env files (fewer if folders are shared). Read-only; runs nothing. Pass a test\'s `file`, a directory or a glob as `tests`, or a suite ' +
    `name as \`suite\`, to run_tests. At most ${MAX_TESTS_LISTED} tests a call: warnings says how to narrow a longer list.`,
  input: z.object({
    tests: z.array(Selector).max(50).optional().describe('Only these (default: every test)'),
    tags: z.array(TagArg).max(20).optional().describe('Only tests with at least one of these tags'),
    platform: PlatformArg.optional().describe('Only tests that can run on this platform'),
    env: EnvName.optional().describe('Env name whose variables the tests are compiled with (default: dev, or the only env)'),
  }),
  output: z.object({
    workspace: z.string(),
    /** Relative to the workspace root. */
    testsDir: z.string(),
    /** The env the tests were compiled with (`none` without env files); null when it could not be loaded. */
    env: z.string().nullable(),
    tests: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        /** Relative to the workspace root; run_tests takes it as is. */
        file: z.string(),
        description: z.string().nullable(),
        tags: z.array(z.string()),
        /** null: any platform. */
        platforms: z.array(z.string()).nullable(),
        /** Device roles of a multi-device test; null for a one-device test. */
        devices: z.array(z.object({ role: z.string(), platform: z.string().nullable() })).nullable(),
        /** The params row of a data-driven case. */
        params: z.record(z.string(), z.string()).nullable(),
        retries: z.number().int(),
        steps: z.number().int(),
      }),
    ),
    omittedTests: z.number().int(),
    suites: z.array(z.string()),
    problems: z.array(z.object({ file: z.string().nullable(), message: z.string() })),
    /** What the list left out (`omittedTests`) and which arguments narrow it; steps that pass but do less than they read like. */
    warnings: z.array(z.string()),
  }),
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(input, ctx) {
    const listed = await listWorkspaceTests(await ctx.workspace(), {
      ...(input.tests?.length ? { tests: input.tests } : {}),
      ...(input.tags?.length ? { tags: input.tags } : {}),
      ...(input.platform ? { platform: input.platform } : {}),
      ...(input.env !== undefined ? { env: input.env } : {}),
      limit: MAX_TESTS_LISTED,
      signal: ctx.signal,
    });
    // The suites' names and descriptions are `apollo-run list`'s; run_tests takes a suite by the name in `suites`.
    const { suiteDetails: _suiteDetails, ...result } = listed;
    return { ...result, warnings: [...omittedTestsNotes(listed.omittedTests), ...listed.warnings.map((w) => `${w.file}: ${w.message}`)] };
  },
});
