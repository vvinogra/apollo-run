/**
 * Host-agent tools that keep what a session showed: `record_screen` screen-records the session's device
 * (`../host-recording.ts`), `export_bug_report` writes the session as a Markdown bug report
 * (`../host-report.ts`). Both write only under the workspace's `.apollo/`, never over a file.
 */
import { z } from 'zod';
import { HOST_SESSION_ID, type HostCallContext } from '../host.js';
import { DEFAULT_RECORDING_S, MAX_RECORDING_S, startRecording, stopRecording } from '../host-recording.js';
import { exportReport } from '../host-report.js';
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
  progress: ctx.progress,
});

export const recordScreenTool = defineTool({
  name: 'record_screen',
  title: 'Screen-record the host session\'s device',
  description:
    'Start or stop a screen recording of the session\'s device, to keep a reproduction as a video (Android and iOS simulators; not ' +
    'real iPhones). start returns the new file\'s path under .apollo/recordings/; one recording at a time. It ends at stop, after ' +
    'maxDurationS, or when the session is released, and is kept either way. The video is not masked: whatever the screen showed ' +
    'is in it, so review it before sharing.',
  input: z.object({
    session: SessionArg,
    command: z.enum(['start', 'stop']).describe('start a recording, or stop the running one'),
    maxDurationS: z.number().int().min(1).max(MAX_RECORDING_S).optional().describe(`start: stop on its own after this many seconds (default ${DEFAULT_RECORDING_S}, at most ${MAX_RECORDING_S})`),
  }),
  output: z.object({
    session: z.string(),
    /** Workspace-relative path of the video. */
    recording: z.string(),
    running: z.boolean(),
    durationMs: z.number().nullable(),
    /** Why it stopped (stop, length cap, release); null while it runs. */
    stoppedBy: z.string().nullable(),
    /** The recorder did not stop cleanly or left no file; stop: a secret value was on screen during the recording (the video shows it). */
    warnings: z.array(z.string()),
  }),
  hints: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const result =
      input.command === 'start'
        ? await startRecording(host, session, input.maxDurationS ?? DEFAULT_RECORDING_S, hostContext(ctx))
        : await stopRecording(host, session, hostContext(ctx));
    const { problem, note: _note, warnings, ...rest } = result;
    return { session: session.id, ...rest, warnings: [...(problem ? [problem] : []), ...warnings] };
  },
});

export const exportBugReportTool = defineTool({
  name: 'export_bug_report',
  title: 'Write the host session as a Markdown bug report',
  description:
    'Write one Markdown bug report of the session under the workspace\'s .apollo/reports/: the device and app build, the recorded ' +
    'steps, crashes and the app\'s warning and error log lines, failed requests (when the network is captured), the session\'s ' +
    'recordings, a final screenshot, and the session as a test YAML. Values are masked as the other host tools mask them. An ' +
    'existing file is never replaced. Refused as busy while another call of the session runs. ' +
    `${appContent('what the report quotes (steps, log lines, URLs)')}`,
  input: z.object({
    session: SessionArg,
    title: z.string().min(1).max(200).describe('The report\'s title (the bug, in a few words)'),
    file: z.string().min(1).max(300).optional().describe('Path of the new report, relative to .apollo/reports/, ending in .md (default: <yyyy-mm-dd>-<title>.md)'),
  }),
  output: z.object({
    session: z.string(),
    /** Workspace-relative path of the report. */
    file: z.string(),
    /** Workspace-relative path of the final screenshot, or null. */
    screenshot: z.string().nullable(),
    sections: z.array(z.string()),
    warnings: z.array(z.string()),
  }),
  hints: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const result = await exportReport(host, session, { title: input.title, ...(input.file ? { file: input.file } : {}) }, hostContext(ctx));
    return { session: session.id, ...result };
  },
});
