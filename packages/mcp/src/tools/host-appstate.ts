/**
 * Host-agent tools that look inside the session app: `get_app_state` reads its own data (files,
 * preferences, text files, a read-only SQLite query; `../host-appstate.ts`) and
 * `get_app_performance` its frame statistics and memory (`../host-perf.ts`). `get_app_state` is
 * read-only; `get_app_performance` is not, because its `reset` clears the app's frame counters on
 * the device (nothing else changes).
 */
import { z } from 'zod';
import { HOST_SESSION_ID, type HostCallContext } from '../host.js';
import { APP_STATE_KINDS, DEFAULT_APP_STATE_BYTES, DEFAULT_DB_ROWS, MAX_APP_STATE_BYTES, MAX_DB_ROWS } from '../host-appstate.js';
import { defineTool, type ToolContext } from '../registry.js';
import { appContent } from './app-content.js';

const SessionArg = z.string().regex(HOST_SESSION_ID, 'a session id from acquire_device').describe('The session id from acquire_device');

const hostContext = (ctx: ToolContext): HostCallContext => ({
  signal: ctx.signal,
  redact: ctx.redact,
  addSecret: ctx.addSecret,
  attachImage: (image) => ctx.attachImage(image),
  workspace: ctx.workspace,
  toolNames: ctx.toolNames,
});

const Entry = z.object({ name: z.string(), type: z.enum(['file', 'dir', 'link', 'other']), size: z.number().nullable(), modified: z.string().nullable() });

export const getAppStateTool = defineTool({
  name: 'get_app_state',
  title: 'Read the host session app\'s own data',
  description:
    'Read (never write) what the session\'s app stored. `kind` files lists a directory of its data directory (default: the ' +
    'directory itself); prefs returns preference keys and values (default: all of them); file returns a text file; db runs one ' +
    'read-only query on a copy of a SQLite database (a SELECT, WITH ... SELECT or PRAGMA table_info(<table>); default: list its ' +
    'tables). Android needs a debuggable build of the app; on iOS only a simulator is read. Secret values, and the values of ' +
    'keys and columns whose name looks secret, are masked. When a result is cut, warnings says which parameter gets the rest. ' +
    `Read-only. ${appContent('file names, values, text and rows')}`,
  input: z.object({
    session: SessionArg,
    kind: z.enum(APP_STATE_KINDS),
    path: z.string().min(1).max(512).optional().describe('Relative to the app\'s data directory, without "..": e.g. shared_prefs/auth.xml, files/log.txt, databases/app.db (Android: a bare database name is under databases/)'),
    query: z.string().min(1).max(4000).optional().describe('kind db: one read-only SQL statement'),
    maxBytes: z.number().int().min(1).max(MAX_APP_STATE_BYTES).optional().describe(`kind file: at most this many bytes (default ${DEFAULT_APP_STATE_BYTES})`),
    limit: z.number().int().min(1).max(MAX_DB_ROWS).optional().describe(`kind db: at most this many rows (default ${DEFAULT_DB_ROWS}, at most ${MAX_DB_ROWS})`),
  }),
  output: z.object({
    session: z.string(),
    app: z.string(),
    platform: z.enum(['android', 'ios']),
    kind: z.enum(APP_STATE_KINDS),
    path: z.string(),
    entries: z.array(Entry).nullable(),
    values: z.array(z.object({ file: z.string(), key: z.string(), type: z.string(), value: z.string().nullable() })).nullable(),
    text: z.string().nullable(),
    columns: z.array(z.string()).nullable(),
    rows: z.array(z.array(z.union([z.string(), z.number(), z.null()]))).nullable(),
    /** More bytes, rows or files than returned. */
    truncated: z.boolean(),
    /** What the result leaves out or why it is empty; for a cut result (`truncated`), which parameter gets the rest. */
    warnings: z.array(z.string()),
  }),
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const result = await host.appState(
      session,
      {
        kind: input.kind,
        ...(input.path !== undefined ? { path: input.path } : {}),
        ...(input.query !== undefined ? { query: input.query } : {}),
        ...(input.maxBytes !== undefined ? { maxBytes: input.maxBytes } : {}),
        ...(input.limit !== undefined ? { maxRows: input.limit } : {}),
      },
      hostContext(ctx),
    );
    const { note, more, ...rest } = result;
    return { session: session.id, ...rest, warnings: [...(note ? [note] : []), ...(more ? [more] : [])] };
  },
});

export const getAppPerformanceTool = defineTool({
  name: 'get_app_performance',
  title: 'Frame statistics and memory of the host session app',
  description:
    'The session app\'s rendering and memory. Android: frames rendered, janky frames and their share, frame-time percentiles, ' +
    'and total PSS memory in KB. iOS simulator: memory only (frames is null). To measure an interaction: call it with reset: true, ' +
    'use act_on_device (scroll, open a screen), then call it again.',
  input: z.object({
    session: SessionArg,
    reset: z.boolean().optional().describe('Clear the frame statistics first; the result is the new baseline (default false)'),
  }),
  output: z.object({
    session: z.string(),
    app: z.string(),
    platform: z.enum(['android', 'ios']),
    frames: z.object({
      totalFrames: z.number(),
      jankyFrames: z.number(),
      jankyPercent: z.number(),
      p50Ms: z.number().nullable(),
      p90Ms: z.number().nullable(),
      p95Ms: z.number().nullable(),
      p99Ms: z.number().nullable(),
    }).nullable(),
    memory: z.object({ totalPssKb: z.number().nullable(), rssKb: z.number().nullable(), footprintKb: z.number().nullable().optional() }).nullable(),
    since: z.enum(['reset', 'app_start']),
    /** What could not be measured, or why the numbers may surprise. */
    warnings: z.array(z.string()),
  }),
  // Not read-only: `reset` clears the app's frame counters on the device. Not destructive: the
  // counters are diagnostics the app's process keeps (they restart with it), nothing of the app's data.
  hints: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const { note, ...result } = await host.perf(session, input.reset ?? false, hostContext(ctx));
    return { session: session.id, ...result, warnings: note ? note.split('; ') : [] };
  },
});
