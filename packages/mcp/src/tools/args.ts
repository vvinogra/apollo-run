/**
 * Argument schemas shared by the run tools. Arguments come from a model, so each is bounded and
 * names only what the workspace already holds: an env or suite by name (never a path, so no file
 * outside the workspace is read as one), tests by a path that stays inside the tests dir. There is
 * deliberately no models-config argument: a models file outside the workspace is trusted with the
 * user's credentials (SECURITY.md, "LLM credentials"), so only the user picks it.
 */
import { MAX_RETRIES } from '@apollo-run/spec';
import { MAX_SHARDS } from '@apollo-run/runner';
import { z } from 'zod';
import { RUN_ID } from '../runs.js';
import { CLI_RUN_ID, TRACE_RUN_ID } from '../trace.js';

/** Longest wait one call may hold the request open (`waitS`). */
export const MAX_WAIT_S = 300;

// eslint-disable-next-line no-control-regex
const CONTROL = /[\u0000-\u001f\u007f]/;

/** A test id, file, directory or glob, relative to the tests dir or the workspace root. */
export const Selector = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => !CONTROL.test(s) && !s.includes('\\'), 'no control characters or backslashes')
  .refine((s) => !s.startsWith('/') && !/^[A-Za-z]:/.test(s), 'relative to the tests dir or the workspace root, not absolute')
  .refine((s) => !s.split('/').includes('..'), 'must stay inside the tests dir (no "..")')
  .describe('A test file, its id, a directory or a glob, relative to the tests dir or the workspace root');

/** A name as the spec loader takes it for envs and suites; a path or a `.yaml` name would be read as a file. */
const fileName = (what: string) =>
  z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9_.-]{0,99}$/, `a ${what} name: letters, digits, ".", "_" and "-"`)
    .refine((s) => !/\.ya?ml$/i.test(s), `a ${what} name, without .yaml`);

export const EnvName = fileName('env');
export const SuiteName = fileName('suite');
export const TagArg = z.string().min(1).max(64).refine((s) => !CONTROL.test(s), 'no control characters');
export const PlatformArg = z.enum(['android', 'ios']);
export const RunIdArg = z.string().regex(RUN_ID, 'a run id from run_tests');
/** A run id from run_tests or get_run, or `cli` for the last `apollo-run run` from the workspace root. */
export const TraceRunIdArg = z.string().regex(TRACE_RUN_ID, `a run id from run_tests or get_run, or "${CLI_RUN_ID}"`);
/**
 * A test id as a run reports it (`login`, `auth/signup[0]`): a path relative to the tests dir, so
 * every `/` segment is a plain name (not empty, not starting with `.`: no `..`, no absolute path).
 */
export const TestIdArg = z
  .string()
  .min(1)
  .max(256)
  .refine((s) => !CONTROL.test(s) && !s.includes('\\'), 'no control characters or backslashes')
  .refine((s) => s.split('/').every((seg) => seg !== '' && !seg.startsWith('.')), 'a test id: "/"-separated names, none empty or starting with "."');
export const WaitS = z
  .number()
  .int()
  .min(0)
  .max(MAX_WAIT_S)
  .describe(`Seconds to wait for the run to end before answering (0 to ${MAX_WAIT_S}, default 0); progress notifications are sent meanwhile when the client asks for them`);

/**
 * The options of `apollo-run run`, minus `--artifacts` (each run gets its own dir) and `--models` (the
 * user's choice). `tags` and `excludeTags` take one tag per entry (`--tag a,b` is `["a", "b"]`).
 */
export const runOptionsShape = {
  tags: z
    .array(TagArg)
    .min(1)
    .max(20)
    .optional()
    .describe('Only tests with at least one of these tags (--tag); with a suite, a test must also match one of the suite\'s tags'),
  excludeTags: z.array(TagArg).min(1).max(20).optional().describe('Leave out tests with any of these tags (--exclude-tag); wins over tags'),
  profile: z.enum(['flash', 'pro']).optional().describe('Agent profile (default flash; pro is slower and costs more)'),
  platform: PlatformArg.optional().describe('Only use devices of this platform; tests for the other one are skipped'),
  device: z
    .string()
    .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'a device serial or simulator UDID')
    .optional()
    .describe('Use this device (adb serial or simulator UDID)'),
  env: EnvName.optional().describe('Env name (default: dev, or the only env)'),
  retries: z.number().int().min(0).max(MAX_RETRIES).optional().describe(`Retry a failed test up to n times (0 to ${MAX_RETRIES}); overrides each test's retries`),
  shards: z.number().int().min(1).max(MAX_SHARDS).optional().describe(`Tests at once, each on its own device (1 to ${MAX_SHARDS}, default 1)`),
  strict: z.boolean().optional().describe('Flaky tests count as failed'),
  maxCostUsd: z.number().positive().max(100).optional().describe('Cap on each test\'s model cost (USD)'),
  maxRunCostUsd: z
    .number()
    .positive()
    .max(1_000)
    .optional()
    .describe('Cost limit for the whole run (USD); reaching it stops the run. Default and ceiling: the server\'s limit (20 unless the user raised it)'),
  timeoutS: z.number().positive().max(3_600).optional().describe('Cap on each test\'s time limit (seconds)'),
  maxActions: z.number().int().min(1).max(1_000).optional().describe('Cap on each test\'s device actions'),
  cache: z
    .enum(['replay', 'update', 'off'])
    .optional()
    .describe('Replay cache: replay cached steps (default), update (run live, rewrite the cache of passing tests) or off'),
  install: z
    .boolean()
    .optional()
    .describe('Install the env file\'s app build (app_file) on each leased device whose driver can (Android and iOS, emulators, simulators and devices) before its first test (default true); false when the app is already installed'),
  model: z
    .enum(['configured', 'host'])
    .optional()
    .describe('Who decides: the user\'s configured model, or host (you, at no cost). Default: configured if it can be called, else host'),
  waitS: WaitS.optional(),
};
