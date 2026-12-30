/**
 * `wait_for_condition`: wait in one call for what the app does on its own after an action (a toast,
 * a log line, a request, a spinner that goes away), instead of observing again and again (../host-wait.ts).
 */
import { z } from 'zod';
import { HOST_SESSION_ID, HostObservation, HostScreenshot, type HostCallContext } from '../host.js';
import { DEFAULT_WAIT_S, MAX_WAIT_S, waitCondition } from '../host-wait.js';
import { defineTool, type ToolContext } from '../registry.js';
import { appContent } from './app-content.js';

const SessionArg = z.string().regex(HOST_SESSION_ID, 'a session id from acquire_device').describe('The session id from acquire_device');
const Text = z.string().min(1).max(200);

const hostContext = (ctx: ToolContext): HostCallContext => ({
  signal: ctx.signal,
  redact: ctx.redact,
  addSecret: ctx.addSecret,
  attachImage: (image) => ctx.attachImage(image),
  workspace: ctx.workspace,
  toolNames: ctx.toolNames,
});

export const waitForConditionTool = defineTool({
  name: 'wait_for_condition',
  title: 'Wait for a log line, a request or an element',
  description:
    'Wait, up to timeoutS, until one condition holds on the session\'s device: give exactly one of `log`, `request`, `element` and ' +
    '`gone`. Only log lines and requests after the call starts count; texts are compared case-insensitively. Returns `matched`, ' +
    'what matched (`detail`), the time it took and a fresh observation whose [index] values act_on_device takes. Running out of time is a ' +
    `normal result (matched: false), not an error. Read-only. ${appContent('what matched and the observation')}`,
  input: z.object({
    session: SessionArg,
    log: Text.optional().describe('A line of the session app\'s device log holds this text'),
    request: Text.optional().describe('A captured request\'s method or URL holds this text (needs a session acquired with captureNetwork: true)'),
    element: Text.optional().describe('An element of the element list holds this text in its text, label, hint or id'),
    gone: Text.optional().describe('No element of the element list holds this text any more'),
    timeoutS: z.number().min(1).max(MAX_WAIT_S).optional().describe(`Seconds to wait at most (default ${DEFAULT_WAIT_S}, at most ${MAX_WAIT_S})`),
    includeScreenshot: z.boolean().optional().describe('Also send the screenshot of the observation (default false)'),
  }),
  output: z.object({
    session: z.string(),
    matched: z.boolean(),
    /** The condition waited on: `element "Saved"`. */
    condition: z.string(),
    /** What matched, masked: the log line, the request (`GET url status`), the element line; for gone the element last seen, or null. A gone that missed on a part-read screen says so here. */
    detail: z.string().nullable(),
    elapsedMs: z.number(),
    observation: HostObservation,
    screenshot: HostScreenshot,
  }),
  // Not idempotent: a log or request condition counts only what happens after the call starts, and
  // its observation replaces the session's previous one.
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(input, ctx) {
    const condition = waitCondition(input);
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const result = await host.waitFor(session, condition, Math.round((input.timeoutS ?? DEFAULT_WAIT_S) * 1000), input.includeScreenshot ?? false, hostContext(ctx));
    return { session: session.id, ...result };
  },
});
