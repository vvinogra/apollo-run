/**
 * `set_network_faults`: make the captured host session's requests fail (../host-network-fault.ts), to
 * see how the app handles a server error, a slow or dropped connection, or an unexpected body.
 */
import { z } from 'zod';
import { HOST_SESSION_ID, type HostCallContext } from '../host.js';
import { MAX_FAULT_BODY_BYTES, MAX_FAULT_DELAY_MS, MAX_FAULT_MATCH_CHARS, MAX_FAULT_RULES } from '@apollo-run/network';
import { defineTool, type ToolContext } from '../registry.js';

const SessionArg = z.string().regex(HOST_SESSION_ID, 'a session id from acquire_device').describe('The session id from acquire_device');

const hostContext = (ctx: ToolContext): HostCallContext => ({
  signal: ctx.signal,
  redact: ctx.redact,
  addSecret: ctx.addSecret,
  attachImage: (image) => ctx.attachImage(image),
  workspace: ctx.workspace,
  toolNames: ctx.toolNames,
});

export const FaultRuleArg = z
  .object({
    match: z
      .string()
      .min(1)
      .max(MAX_FAULT_MATCH_CHARS)
      .describe('The server and path: host (or a subdomain of it), optional scheme and port, and a path prefix, e.g. api.example.com/checkout or https://api.example.com:8443/v1 (a path alone, e.g. /checkout, only on an iOS simulator, matched as URL text)'),
    method: z.string().regex(/^[A-Za-z]{1,16}$/).optional().describe('Only requests with this method, e.g. POST'),
    status: z.number().int().min(100).max(599).optional().describe('Answer with this status without contacting the server'),
    delayMs: z.number().int().min(0).max(MAX_FAULT_DELAY_MS).optional().describe(`Wait this long first (at most ${MAX_FAULT_DELAY_MS} ms); alone, the request then goes through`),
    drop: z.literal(true).optional().describe('Drop the connection: the app gets no response'),
    body: z.string().optional().describe(`Answer with this body (status 200 unless status is given; at most ${MAX_FAULT_BODY_BYTES / 1024} KiB)`),
    contentType: z.string().min(1).max(200).optional().describe('The body\'s Content-Type (default text/plain)'),
  })
  .strict();

export const FaultSummaryOut = z.object({
  n: z.number(),
  match: z.string(),
  method: z.string().nullable(),
  status: z.number().nullable(),
  delayMs: z.number().nullable(),
  drop: z.boolean(),
  bodyBytes: z.number().nullable(),
  contentType: z.string().nullable(),
});

export const setNetworkFaultsTool = defineTool({
  name: 'set_network_faults',
  title: 'Make the host session\'s requests fail',
  description:
    'Make requests of a session acquired with captureNetwork: true fail, to see how the app handles it. The call replaces every ' +
    'active rule; [] clears them, and so does release_device. The first rule a request matches applies: after delayMs it drops the ' +
    'connection (drop), or answers with status and/or body without contacting the server, or (delayMs alone) lets the request ' +
    'through late. The rules apply to every app on the device, so each `match` starts with the app server\'s host. ' +
    'get_network_requests lists the active rules (faults) and marks each request one changed (faulted). Android ' +
    'refuses https:// rules. Needs the user\'s network-faults opt-in.',
  input: z.object({
    session: SessionArg,
    rules: z.array(FaultRuleArg).max(MAX_FAULT_RULES).describe('The rules, in order (first match wins); [] clears them'),
  }),
  output: z.object({ session: z.string(), faults: z.array(FaultSummaryOut) }),
  // Destructive: a call replaces every active rule, and its rules make requests of every app on the
  // device fail. Idempotent: the same rules again change nothing.
  hints: { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: false },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const rules = input.rules.map((r) => ({
      match: r.match,
      ...(r.method !== undefined ? { method: r.method } : {}),
      ...(r.status !== undefined ? { status: r.status } : {}),
      ...(r.delayMs !== undefined ? { delayMs: r.delayMs } : {}),
      ...(r.drop ? { drop: true } : {}),
      ...(r.body !== undefined ? { body: r.body } : {}),
      ...(r.contentType !== undefined ? { contentType: r.contentType } : {}),
    }));
    const result = await host.networkFault(session, rules, hostContext(ctx));
    return { session: session.id, ...result };
  },
});
