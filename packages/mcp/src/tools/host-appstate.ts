/**
 * Host-agent tools that look inside the session app: `app_state` reads its own data (files,
 * preferences, text files, a read-only SQLite query; `../host-appstate.ts`) and `perf` its frame
 * statistics and memory (`../host-perf.ts`). `app_state` is read-only; `perf` is not, because its
 * `reset` clears the app's frame counters on the device (nothing else changes).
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
});

const Entry = z.object({ name: z.string(), type: z.enum(['file', 'dir', 'link', 'other']), size: z.number().nullable(), modified: z.string().nullable() });

export const appStateTool = defineTool({
  name: 'app_state',
  title: 'Read the host session app\'s own data',
  description:
    'Read (never write) the session app\'s data, to check what it stored: kind "files" lists a path of its data directory ' +
    '(default the directory itself); "prefs" returns preference keys and values (Android: every shared_prefs/*.xml, or the one ' +
    'path names; iOS: Library/Preferences/<bundle id>.plist, or the plist path names); "file" returns a text file (maxBytes, default ' +
    `${DEFAULT_APP_STATE_BYTES / 1024} KiB); "db" copies a SQLite database (path; on Android a bare name is under databases/) and runs ` +
    'one read-only query on the copy: a single SELECT, WITH ... SELECT or PRAGMA table_info(<table>), anything else is refused ' +
    `(default: list its tables; at most ${MAX_DB_ROWS} rows). Paths are relative to the app's data directory, without "..". ` +
    'Android uses run-as and needs a debuggable build of the app; on iOS it reads a simulator\'s data container (not a real ' +
    'iPhone). Values are masked: env secret values, tokens, and the value of every key or column whose name looks secret ' +
    '(token, password, session id...). When a result is cut (truncated), warnings says which parameter gets the rest. ' +
    `Read-only; needs no model. ${appContent('file names, values, text and rows')}`,
  input: z.object({
    session: SessionArg,
    kind: z.enum(APP_STATE_KINDS).describe('files, prefs, file or db'),
    path: z.string().min(1).max(512).optional().describe('Relative to the app\'s data directory (e.g. shared_prefs/auth.xml, files/log.txt, databases/app.db); for prefs a preferences file name'),
    query: z.string().min(1).max(4000).optional().describe('kind db: one read-only SQL statement'),
    maxBytes: z.number().int().min(1).max(MAX_APP_STATE_BYTES).optional().describe(`kind file: at most this many bytes (default ${DEFAULT_APP_STATE_BYTES})`),
    limit: z.number().int().min(1).max(MAX_DB_ROWS).optional().describe(`kind db: at most this many rows (default ${DEFAULT_DB_ROWS})`),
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

export const perfTool = defineTool({
  name: 'perf',
  title: 'Frame statistics and memory of the host session app',
  description:
    'The session app\'s rendering and memory. Android: frames rendered, janky frames and their share, 50th/90th/95th/99th ' +
    'percentile frame times (dumpsys gfxinfo), and total PSS memory in KB (dumpsys meminfo). iOS simulator: memory only (the ' +
    'app process\'s physical footprint when vmmap can read it, and its RSS, which overstates it); frames is null. `since` says whether the frames count from the last reset or the app\'s start. To ' +
    'measure an interaction: perf with reset: true, act (scroll, open a screen), then perf. Needs no model.',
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
