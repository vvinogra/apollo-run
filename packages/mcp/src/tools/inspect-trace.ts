/**
 * inspect_trace: what happened in one attempt of one test of a run, read from the run's artifacts
 * (see `../trace.ts`): the test's verdict and why, every step with its verdict source, actions,
 * replay-cache use, cost and time, and one step in detail with the screen it last saw. Secrets
 * (`ctx.redact`) and remembered values are masked as the files are read, before any text is cut. Read-only.
 */
import { z } from 'zod';
import { MAX_ATTEMPTS } from '@apollo-run/report-web';
import { ToolError } from '../errors.js';
import { defineTool } from '../registry.js';
import { appContent } from './app-content.js';
import { CLI_ARTIFACTS_DIR, CLI_RUN_ID, MAX_INLINE_SCREENSHOT_BYTES, readTrace, TraceResult } from '../trace.js';
import { TestIdArg, TraceRunIdArg } from './args.js';

/** Highest step index accepted. */
export const MAX_STEP_INDEX = 100_000;

export const inspectTraceTool = defineTool({
  name: 'inspect_trace',
  title: 'Inspect an apollo test trace',
  description:
    'Read the trace of one test of a run (by default the attempt its result comes from, as the report viewer picks it): the test verdict and why (verdict source: assertion, ' +
    'verifier, step, replay, budget, infra or platform), the attempts, and every step with its status, verdict source, actions, whether it ' +
    'was replayed from the cache or run live, cost, time and failure reason. One step (by default the first that did not pass) ' +
    'comes in detail: planner reasoning, actions, assertions, the screen\'s elements and its screenshot path; includeScreenshot ' +
    `also sends the screenshot as an image (up to ${MAX_INLINE_SCREENSHOT_BYTES / (1024 * 1024)} MiB), unless a secret or remembered value was in that step or an earlier one on its device, or a remembered value was not found to mask (unmaskedMemory). runId is one from run_tests or get_run, ` +
    `or "${CLI_RUN_ID}" for the last \`apollo-run run\` started from the workspace root (${CLI_ARTIFACTS_DIR}/). Works while the run is ` +
    `still running (a partial trace). Read-only. ${appContent('the screens, texts and reasoning a trace quotes')}`,
  input: z.object({
    runId: TraceRunIdArg.describe(`The run id (from run_tests or get_run), or "${CLI_RUN_ID}"`),
    testId: TestIdArg.describe('The test id, as get_run lists it (tests[].id) or list_tests'),
    attempt: z
      .number()
      .int()
      .min(1)
      .max(MAX_ATTEMPTS)
      .optional()
      .describe('Which attempt of a retried test: 1 is the first run (default: the attempt the summary\'s result comes from, else the last)'),
    step: z
      .number()
      .int()
      .min(0)
      .max(MAX_STEP_INDEX)
      .optional()
      .describe('The step to show in detail, by index (steps[].index, from 0); default: the first step that did not pass, else the last'),
    includeScreenshot: z.boolean().optional().describe('Also send that step\'s last screenshot as an image (default false)'),
  }),
  output: TraceResult,
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(input, ctx) {
    const ws = await ctx.workspace();
    const known = input.runId === CLI_RUN_ID ? undefined : ctx.runs.get(input.runId);
    if (known?.configFailed) {
      throw new ToolError('not_found', `run ${input.runId} has no trace: its configuration failed before any test started, so it wrote nothing; get_run lists its problems`);
    }
    const runState = known ? (known.ended ? 'done' : known.controller.signal.aborted ? 'stopping' : 'running') : undefined;
    const { result, image } = await readTrace(input, { root: ws.root, runState, signal: ctx.signal, redact: ctx.redact });
    if (image) ctx.attachImage(image);
    return result;
  },
});
