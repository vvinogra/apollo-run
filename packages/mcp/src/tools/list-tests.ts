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
 * env file is loaded against an empty environment, so its secrets stay unset placeholders. A file
 * that does not compile is listed in `problems`, not a failure of the call.
 */
export const listTestsTool = defineTool({
  name: 'list_tests',
  title: 'List apollo tests',
  description:
    'List the tests of the apollo workspace: id, name, file, tags, platforms, device roles and params rows, plus the suite names ' +
    'and any file that does not compile (with the error). Read-only; runs nothing and reads no secret. ' +
    'Pass a test\'s `file` (or a directory or glob) as `tests`, or a suite name as `suite`, to run_tests. ' +
    `At most ${MAX_TESTS_LISTED} tests a call: when more match, omittedTests counts the rest and warnings says how to narrow the list.`,
  input: z.object({
    tests: z.array(Selector).max(50).optional().describe('Only these files, directories or globs (relative to the tests dir or the workspace root)'),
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
    /** What the list left out (`omittedTests`) and which arguments narrow it. */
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
    return { ...listed, warnings: omittedTestsNotes(listed.omittedTests) };
  },
});
