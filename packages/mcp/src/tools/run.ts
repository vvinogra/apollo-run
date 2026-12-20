/**
 * The run tools: run_test and run_suite start a run in the background and return its id at once
 * (or after `waitS`); get_run polls it, stop_run cancels it. A run is the run `apollo-run run` makes
 * (runFromOptions), on the server's shared device pool, with its reports under
 * `artifacts/mcp/<run id>`. Every run has a cost limit no higher than the server allows
 * (`mcp.max_run_cost_usd` in the user config, default 20 USD) nor than what is left of the server's
 * optional total (`mcp.max_server_cost_usd`), and one run at a time by default.
 */
import { z } from 'zod';
import { defineTool, type ToolContext } from '../registry.js';
import { RunStatus, type Run, type RunRequest } from '../runs.js';
import { RunIdArg, runOptionsShape, Selector, SuiteName, WaitS } from './args.js';

/** Starting a run drives a real device (launches the app under test, taps, types) and calls paid models. */
const RUN_HINTS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

/** Wait for `run` up to `waitS` seconds, sending progress notifications meanwhile if the client asked for them. */
async function waitAndReport(run: Run, waitS: number | undefined, ctx: ToolContext): Promise<RunStatus> {
  const ms = (waitS ?? 0) * 1000;
  if (ms > 0 && !run.ended) {
    const progress = ctx.progress;
    progress?.({ progress: run.seq, message: run.progressMessage() });
    await ctx.runs.wait(run, ms, ctx.signal, progress ? (seq, message) => progress({ progress: seq, message }) : undefined);
  }
  return run.status();
}

type RunInput = Omit<RunRequest, 'tool' | 'tests' | 'suite'> & { waitS?: number | undefined };

async function start(request: RunRequest, waitS: number | undefined, ctx: ToolContext): Promise<RunStatus> {
  const run = await ctx.runs.start(request, ctx.addSecret);
  return waitAndReport(run, waitS, ctx);
}

/** The request without `waitS` and undefined members. */
function requestOf(tool: RunRequest['tool'], tests: string[], suite: string | undefined, options: RunInput): RunRequest {
  const { waitS: _waitS, ...rest } = options;
  const defined = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Partial<RunRequest>;
  return { ...defined, tool, tests, ...(suite !== undefined ? { suite } : {}) };
}

const RUN_DESCRIPTION_TAIL =
  ' Starts the run in the background on a real device and returns its runId at once (or after waitS seconds): ' +
  'poll it with get_run, cancel it with stop_run. Runs spend model budget: each has a cost limit (maxRunCostUsd, ' +
  'at most the server\'s per-run limit, 20 USD unless the user raised it, and at most what is left of the server\'s total if the user set one) ' +
  'and the server runs one at a time by default. ' +
  'The result has each test\'s verdict (with its events.jsonl), the cost, problems and the artifacts dir (reports, per-test events and screenshots).';

export const runTestTool = defineTool({
  name: 'run_test',
  title: 'Run apollo tests',
  description:
    'Run one or more apollo tests, given as test files or ids (from list_tests), directories or globs under the tests dir.' +
    RUN_DESCRIPTION_TAIL,
  input: z.object({
    tests: z.array(Selector).min(1).max(50).describe('Test files or ids, directories or globs to run'),
    ...runOptionsShape,
  }),
  output: RunStatus,
  hints: RUN_HINTS,
  async run({ tests, ...options }, ctx) {
    return start(requestOf('run_test', tests, undefined, options), options.waitS, ctx);
  },
});

export const runSuiteTool = defineTool({
  name: 'run_suite',
  title: 'Run an apollo suite',
  description:
    'Run a suite (a name from list_tests `suites`, i.e. a file in the suites dir), or every test of the workspace when no suite is given; ' +
    '`tests` narrows the selection.' +
    RUN_DESCRIPTION_TAIL,
  input: z.object({
    suite: SuiteName.optional().describe('Suite name; omit to run every test'),
    tests: z.array(Selector).max(50).optional().describe('Only the tests of the selection that these files, directories or globs also select'),
    ...runOptionsShape,
  }),
  output: RunStatus,
  hints: RUN_HINTS,
  async run({ suite, tests, ...options }, ctx) {
    return start(requestOf('run_suite', tests ?? [], suite, options), options.waitS, ctx);
  },
});

/** A run by id (or the latest); a tool error naming what to do when there is none. */
function findRun(runId: string | undefined, ctx: ToolContext): Run {
  const run = ctx.runs.get(runId);
  if (run) return run;
  throw new Error(
    runId === undefined
      ? 'no run has been started on this server yet; start one with run_test or run_suite'
      : `no run ${runId} on this server (only the last runs since it started are kept); its reports, if any, are under artifacts/mcp/${runId}`,
  );
}

export const getRunTool = defineTool({
  name: 'get_run',
  title: 'Get an apollo-run run',
  description:
    'Status of a run started by run_test or run_suite: state (running, stopping, done), outcome and exit code once done, ' +
    'progress (tests finished, the step each running test is on), per-test verdicts with messages and cost, problems, the run\'s ' +
    'spend against its cost limit, the artifacts dir and the last log lines. Without runId: the latest run. ' +
    'waitS (up to 300; 30-60 is a good poll) waits for the run to end before answering.',
  input: z.object({
    runId: RunIdArg.optional().describe('The run id; default the latest run'),
    waitS: WaitS.optional(),
  }),
  output: RunStatus,
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run({ runId, waitS }, ctx) {
    return waitAndReport(findRun(runId, ctx), waitS, ctx);
  },
});

export const stopRunTool = defineTool({
  name: 'stop_run',
  title: 'Stop an apollo-run run',
  description:
    'Cancel a run gracefully: the current step finishes, no further test starts, devices are released and the reports are written ' +
    '(outcome cancelled, exit code 2). Stopping a run that has ended changes nothing. waitS waits for it to end.',
  input: z.object({
    runId: RunIdArg.describe('The run id'),
    waitS: WaitS.optional(),
  }),
  output: RunStatus,
  // Ends work in progress but changes nothing a host should confirm: stopping is the safe direction.
  hints: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run({ runId, waitS }, ctx) {
    const run = findRun(runId, ctx);
    ctx.runs.stop(run);
    return waitAndReport(run, waitS, ctx);
  },
});

export const RUN_TOOLS = [runTestTool, runSuiteTool, getRunTool, stopRunTool] as const;
