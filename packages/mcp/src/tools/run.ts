/**
 * The run tools: run_tests starts a run in the background and return its id at once
 * (or after `waitS`); get_run polls it, stop_run cancels it. A run is the run `apollo-run run` makes
 * (runFromOptions), on the server's shared device pool, with its reports under
 * `artifacts/mcp/<run id>`. Every run has a cost limit no higher than the server allows
 * (`limits.max_run_cost_usd` in the user config, default 20 USD) nor than what is left of the server's
 * optional total (`limits.max_server_cost_usd`), and one run at a time by default.
 *
 * Without a configured model the calling agent is the run's model (host-model.ts): a result then
 * holds the question the run waits on, and answer_run answers it and returns the next.
 */
import { z } from 'zod';
import { ToolError } from '../errors.js';
import { defineTool, type ToolContext } from '../registry.js';
import { RunQuestion } from '../host-model.js';
import { answerNext, RunStatus, type Run, type RunRequest } from '../runs.js';
import { appContent } from './app-content.js';
import { MAX_WAIT_S, RunIdArg, runOptionsShape, Selector, SuiteName, WaitS } from './args.js';

/** Starting a run drives a real device (launches the app under test, taps, types) and calls paid models. */
const RUN_HINTS = { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true };

/** Seconds answer_run waits for the next question by default: about as long as a few device actions take. */
const DEFAULT_ANSWER_WAIT_S = 60;

/** Wait for `run` up to `waitS` seconds, sending progress notifications meanwhile if the client asked for them. */
async function waitFor(run: Run, waitS: number | undefined, ctx: ToolContext): Promise<void> {
  const ms = (waitS ?? 0) * 1000;
  if (ms > 0 && !run.ended) {
    const progress = ctx.progress;
    progress?.({ progress: run.seq, message: run.progressMessage() });
    await ctx.runs.wait(run, ms, ctx.signal, progress ? (seq, message) => progress({ progress: seq, message }) : undefined);
  }
}

/** `repeat`: the question's instructions and images again, also when this run already sent them. */
async function waitAndReport(run: Run, waitS: number | undefined, ctx: ToolContext, repeat = false): Promise<RunStatus> {
  await waitFor(run, waitS, ctx);
  return run.status(questionOf(run, ctx, repeat));
}

const questionOf = (run: Run, ctx: ToolContext, repeat: boolean): RunQuestion | null =>
  run.waiting ? run.host!.question((image) => ctx.attachImage(image), repeat) : null;

type RunInput = Omit<RunRequest, 'tests' | 'suite'> & { waitS?: number | undefined };

async function start(request: RunRequest, waitS: number | undefined, ctx: ToolContext): Promise<RunStatus> {
  const run = await ctx.runs.start(request, ctx.addSecret);
  return waitAndReport(run, waitS, ctx);
}

/** The request without `waitS` and undefined members. */
function requestOf(tests: string[], suite: string | undefined, options: RunInput): RunRequest {
  const { waitS: _waitS, ...rest } = options;
  const defined = Object.fromEntries(Object.entries(rest).filter(([, v]) => v !== undefined)) as Partial<RunRequest>;
  return { ...defined, tests, ...(suite !== undefined ? { suite } : {}) };
}

const RUN_DESCRIPTION_TAIL =
  ' Starts the run in the background on a real device and returns its runId at once (or after waitS seconds): ' +
  'poll it with get_run, cancel it with stop_run. Runs spend model budget: each has a cost limit (maxRunCostUsd, ' +
  'at most the server\'s per-run limit, 20 USD unless the user raised it, and at most what is left of the server\'s total if the user set one) ' +
  'and the server runs one at a time by default. ' +
  'The result has each test\'s verdict (with its events.jsonl), the cost, problems and the artifacts dir (reports, per-test events and screenshots). ' +
  'Without a configured model, or with model "host", you are the run\'s model: answer each `question` with answer_run. ' +
  appContent('a question');

export const runTestsTool = defineTool({
  name: 'run_tests',
  title: 'Run apollo tests',
  description:
    'Run apollo tests: a suite (a name from list_tests `suites`, i.e. a file in the suites dir), test files or ids (from list_tests), ' +
    'directories or globs under the tests dir, or every test of the workspace when neither `suite` nor `tests` is given. ' +
    'With both, only the suite\'s tests that `tests` also selects run.' +
    RUN_DESCRIPTION_TAIL,
  input: z.object({
    suite: SuiteName.optional().describe('Suite name; omit for no suite'),
    tests: z.array(Selector).min(1).max(50).optional().describe('Test files or ids, directories or globs; omit to run every test (or every test of the suite)'),
    ...runOptionsShape,
  }),
  output: RunStatus,
  hints: RUN_HINTS,
  async run({ suite, tests, ...options }, ctx) {
    return start(requestOf(tests ?? [], suite, options), options.waitS, ctx);
  },
});

/** A run by id (or the latest); a tool error naming what to do when there is none. */
function findRun(runId: string | undefined, ctx: ToolContext): Run {
  const run = ctx.runs.get(runId);
  if (run) return run;
  throw new ToolError(
    'not_found',
    runId === undefined
      ? 'no run has been started on this server yet; start one with run_tests'
      : `no run ${runId} on this server (only the last runs since it started are kept); its reports, if any, are under artifacts/mcp/${runId}`,
  );
}

export const getRunTool = defineTool({
  name: 'get_run',
  title: 'Get an apollo-run run',
  description:
    'Status of a run started by run_tests: state (running, stopping, done), outcome and exit code once done, ' +
    'progress (tests finished, the step each running test is on), per-test verdicts with messages and cost, problems, the run\'s ' +
    'spend against its cost limit, the artifacts dir and the last log lines. Without runId: the latest run. ' +
    'waitS (up to 300; 30-60 is a good poll) waits for the run to end, or to ask you something, before answering. ' +
    '`question` is what the run waits for you to answer, in full. ' +
    appContent('a question'),
  input: z.object({
    runId: RunIdArg.optional().describe('The run id; default the latest run'),
    waitS: WaitS.optional(),
  }),
  output: RunStatus,
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run({ runId, waitS }, ctx) {
    return waitAndReport(findRun(runId, ctx), waitS, ctx, true);
  },
});

export const answerRunTool = defineTool({
  name: 'answer_run',
  title: 'Answer an apollo-run run',
  description:
    'Answer a run\'s `question` when you are its model: decide from the prompt and its images as the instructions say. ' +
    'Judge honestly: a step the app does not pass must fail. The run acts on the answer, and this returns its next question or the end. ' +
    'An answer that does not fit is refused and the question stays open. ' +
    'Instructions come once per role (get_run repeats them). A run left unanswered for 10 minutes stops. ' +
    appContent('a question'),
  input: z.object({
    runId: RunIdArg.describe('The run id'),
    questionId: z.string().regex(/^q\d{1,9}$/, 'a question id, such as q1').describe('The id of the question'),
    answer: z.union([z.record(z.string(), z.unknown()), z.string().max(100_000)]).describe('JSON that matches the schema in the instructions'),
    waitS: z.number().int().min(0).max(MAX_WAIT_S).optional().describe(`Seconds to wait for the next question or the end (0 to ${MAX_WAIT_S}, default ${DEFAULT_ANSWER_WAIT_S})`),
  }),
  output: z.object({
    runId: z.string(),
    state: RunStatus.shape.state,
    outcome: RunStatus.shape.outcome,
    /** Finished tests so far. */
    results: z.array(z.object({ id: z.string(), status: z.string(), message: z.string().nullable() })),
    question: RunQuestion.nullable(),
    next: z.string(),
  }),
  hints: RUN_HINTS,
  async run({ runId, questionId, answer, waitS }, ctx) {
    const run = findRun(runId, ctx);
    if (!run.host) throw new ToolError('invalid', `run ${runId} is decided by the configured model; it asks nothing`);
    if (run.ended) throw new ToolError('not_found', `run ${runId} has ended; get_run has its result`);
    run.host.answer(questionId, answer);
    await waitFor(run, waitS ?? DEFAULT_ANSWER_WAIT_S, ctx);
    const question = questionOf(run, ctx, false);
    const { state, outcome, tests, next } = run.status();
    return {
      runId,
      state,
      outcome,
      results: tests.map(({ id, status, message }) => ({ id, status, message })),
      question,
      next: question ? answerNext(runId, question) : state === 'done' ? `Done: ${outcome}. get_run has the verdicts, problems and reports.` : next,
    };
  },
});

export const stopRunTool = defineTool({
  name: 'stop_run',
  title: 'Stop an apollo-run run',
  description:
    'Cancel a run gracefully: the current step is cut short, no further test starts, devices are released and the reports are written ' +
    '(outcome stopped, exit code 4). Stopping a run that has ended changes nothing. waitS waits for it to end.',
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

export const RUN_TOOLS = [runTestsTool, getRunTool, answerRunTool, stopRunTool] as const;
