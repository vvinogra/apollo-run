/**
 * `wait_for`: wait in one call for what the app does on its own after an act (a toast, a log
 * line, a request, a spinner that goes away), instead of observing again and again (../host-wait.ts).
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
});

export const waitForTool = defineTool({
  name: 'wait_for',
  title: 'Wait for a log line, a request or an element',
  description:
    'Wait until one condition holds on the host session\'s device, up to timeoutS (default 15, at most 60): `log`, a line of the ' +
    'session app\'s device log holding this text (as logs reads it; every app\'s for a session without an app); `request`, a captured ' +
    'request whose method or URL holds it (needs a session acquired with captureNetwork: true; the capture\'s live flows are read, ' +
    'nothing restarts, and the wait is refused as soon as the capture stops); `element`, an element the element list shows whose text, label, hint or id holds it appears; `gone`, no element holds it any more. ' +
    'Give exactly one. Only what happens after the call starts counts for log and request. Texts are compared case-insensitively ' +
    'after masking, and what matched is returned masked. Returns matched, what matched (detail), the time it took and a fresh ' +
    'observation (its [index] values are valid for act; the screenshot only with includeScreenshot). Not matched by the timeout is a ' +
    `normal result, not an error. Read-only; needs no model or API key. ${appContent('what matched and the observation')}`,
  input: z.object({
    session: SessionArg,
    log: Text.optional().describe('Wait for a log line of the session app holding this text'),
    request: Text.optional().describe('Wait for a request whose method or URL holds this text (captureNetwork sessions)'),
    element: Text.optional().describe('Wait for an element whose text, label, hint or id holds this text'),
    gone: Text.optional().describe('Wait until no element\'s text, label, hint or id holds this text'),
    timeoutS: z.number().min(1).max(MAX_WAIT_S).optional().describe(`Seconds to wait at most (default ${DEFAULT_WAIT_S})`),
    includeScreenshot: z.boolean().optional().describe('Also send the screenshot of the observation (default false)'),
  }),
  output: z.object({
    session: z.string(),
    matched: z.boolean(),
    /** The condition waited on: `element "Saved"`. */
    condition: z.string(),
    /** What matched, masked: the log line, the request (`GET url status`), the element line; for gone the element last seen, or null. */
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
