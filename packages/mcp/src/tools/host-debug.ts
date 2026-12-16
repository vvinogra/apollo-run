/**
 * Host-agent debugging tools, next to observe and act (./host.ts): `logs` reads the session
 * device's log, filtered to the session's app and masked. See `../host-logs.ts`.
 */
import { z } from 'zod';
import { HOST_SESSION_ID, type HostCallContext } from '../host.js';
import { DEFAULT_LOG_LINES, LOG_LEVELS, MAX_LOG_LINES } from '../host-logs.js';
import { defineTool, type ToolContext } from '../registry.js';

const SessionArg = z.string().regex(HOST_SESSION_ID, 'a session id from acquire_device').describe('The session id from acquire_device');

const hostContext = (ctx: ToolContext): HostCallContext => ({
  signal: ctx.signal,
  redact: ctx.redact,
  addSecret: ctx.addSecret,
  attachImage: (image) => ctx.attachImage(image),
  workspace: ctx.workspace,
});

export const logsTool = defineTool({
  name: 'logs',
  title: 'Read the device log of the host session',
  description:
    'The device log of the host session (Android logcat, the iOS simulator log or a real iPhone\'s syslog), captured since ' +
    'acquire_device: the lines since the session began, the last act (default) or the last logs call. By default only the ' +
    'session app\'s lines (its processes, and lines naming its app id); scope "all" returns every app\'s and needs the user\'s ' +
    'leave-app or other-apps opt-in. crashes lists crash and app-not-responding reports (stack traces) on their own. Every line ' +
    'is masked: env secret values, Authorization/Bearer values, JWTs and values of keys such as password= or access_token. ' +
    'Read-only; needs no model or API key.',
  input: z.object({
    session: SessionArg,
    since: z.enum(['session', 'last_act', 'last_logs']).optional().describe('Where to start reading (default last_act)'),
    scope: z.enum(['app', 'all']).optional().describe('The session app\'s lines (default) or every app\'s (needs the leave-app or other-apps opt-in)'),
    minLevel: z.enum(LOG_LEVELS).optional().describe('Only lines of this level or above'),
    match: z.string().min(1).max(200).optional().describe('Only lines holding this text (case-insensitive, plain text)'),
    maxLines: z.number().int().min(1).max(MAX_LOG_LINES).optional().describe(`The last this many matching lines (default ${DEFAULT_LOG_LINES})`),
  }),
  output: z.object({
    session: z.string(),
    /** The session's app (whose lines scope app keeps), or null for a session without one. */
    app: z.string().nullable(),
    lines: z.array(z.string()),
    /** Lines that matched before the maxLines tail. */
    matched: z.number(),
    /** Earlier lines were left out (over maxLines, or older than the read window). */
    truncated: z.boolean(),
    crashes: z.array(z.object({ text: z.string() })),
    /** Why there is no log (the driver cannot capture it, or its capture failed), else null. */
    capture: z.string().nullable(),
  }),
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const result = await host.logs(
      session,
      {
        since: input.since ?? 'last_act',
        scope: input.scope ?? 'app',
        ...(input.minLevel ? { minLevel: input.minLevel } : {}),
        ...(input.match ? { match: input.match } : {}),
        maxLines: input.maxLines ?? DEFAULT_LOG_LINES,
      },
      hostContext(ctx),
    );
    return { session: session.id, app: result.app, lines: result.lines, matched: result.matched, truncated: result.truncated, crashes: result.crashes, capture: result.capture };
  },
});
