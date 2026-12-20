import path from 'node:path';
import {
  compileTestFile,
  filterTests,
  FlowLibrary,
  listTestFiles,
  listYamlFiles,
  resolveEnv,
  selectTestFiles,
  toPosix,
  type CompiledTest,
  type LoadedEnv,
} from '@apollo-run/spec';
import { z } from 'zod';
import { defineTool } from '../registry.js';
import { EnvName, PlatformArg, Selector, TagArg } from './args.js';

/** Tests listed per call; the rest are counted in `omittedTests`. */
export const MAX_TESTS_LISTED = 1_000;

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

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
    'Pass a test\'s `file` (or a directory or glob) as `tests`, or a suite name as `suite`, to run_tests.',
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
  }),
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(input, ctx) {
    const ws = await ctx.workspace();
    const rel = (file: string): string => toPosix(path.relative(ws.root, file));
    const problems: { file: string | null; message: string }[] = [];
    let env: LoadedEnv | undefined;
    try {
      // No secret values: an empty environment leaves every secret unset, which compiling allows.
      env = await resolveEnv(ws, input.env, { processEnv: {}, cwd: ws.root });
    } catch (err) {
      problems.push({ file: null, message: `env: ${messageOf(err)}` });
    }
    const files = input.tests?.length ? await selectTestFiles(ws, input.tests) : await listTestFiles(ws);
    const flows = new FlowLibrary(ws.flowsDir);
    const compiled: CompiledTest[] = [];
    for (const file of files) {
      ctx.signal.throwIfAborted();
      try {
        compiled.push(...(await compileTestFile(file, { workspace: ws, flows, ...(env ? { env } : {}) })));
      } catch (err) {
        problems.push({ file: rel(file), message: messageOf(err) });
      }
    }
    const { selected } = filterTests(compiled, {
      ...(input.tags?.length ? { tags: input.tags } : {}),
      ...(input.platform ? { platform: input.platform } : {}),
    });
    // run_tests takes a suite by name: the files directly in the suites dir.
    const suites = (await listYamlFiles(ws.suitesDir, { within: ws.root }))
      .filter((f) => path.dirname(f) === path.resolve(ws.suitesDir))
      .map((f) => path.basename(f).replace(/\.ya?ml$/i, ''));
    const tests = selected.slice(0, MAX_TESTS_LISTED).map((t) => ({
      id: t.id,
      name: t.name,
      file: rel(t.file),
      description: t.description ?? null,
      tags: [...t.tags],
      platforms: t.platforms ? [...t.platforms] : null,
      devices: t.devices ? t.devices.map((d) => ({ role: d.role, platform: d.platform ?? null })) : null,
      params: t.params ? { ...t.params } : null,
      retries: t.retries,
      steps: t.setup.length + t.steps.length + t.expected_state.length,
    }));
    return {
      workspace: ws.root,
      testsDir: rel(ws.testsDir),
      env: env ? env.name : null,
      tests,
      omittedTests: selected.length - tests.length,
      suites: [...new Set(suites)].sort(),
      problems,
    };
  },
});
