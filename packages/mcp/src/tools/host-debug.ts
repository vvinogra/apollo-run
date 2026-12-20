/**
 * Host-agent debugging tools, next to observe and act (./host.ts): `logs` reads the session
 * device's log, filtered to the session's app and masked (`../host-logs.ts`); `save_as_test`
 * writes the session's recorded acts as a YAML test (`../host-record.ts`); `ui_tree` shows the
 * whole view hierarchy; `network` lists the requests a captureNetwork session saw (`../host-network.ts`).
 */
import { z } from 'zod';
import { DEFAULT_UI_TREE_NODES, HOST_SESSION_ID, HostObservation, MAX_UI_TREE_NODES, type HostCallContext } from '../host.js';
import { DEFAULT_LOG_LINES, LOG_LEVELS, MAX_LOG_LINES } from '../host-logs.js';
import { DEFAULT_NETWORK_REQUESTS, MAX_NETWORK_REQUESTS } from '../host-network.js';
import { defineTool, type ToolContext } from '../registry.js';
import { appContent } from './app-content.js';
import { FaultSummaryOut } from './host-network-fault.js';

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
    'leave-app or other-apps opt-in. crashes lists crash and app-not-responding reports (stack traces) on their own, mapped back ' +
    'to source when the build\'s symbols are known (Android mapping.txt, iOS dSYM via atos on macOS: the env\'s symbols:, next to ' +
    'its app_file, or install_app symbols); otherwise as captured, with a note. Every line ' +
    'is masked: env secret values, Authorization/Bearer values, JWTs and values of keys such as password= or access_token. ' +
    'When lines, an older part of the window or earlier crashes are left out, warnings says so and which parameters get them. ' +
    `Read-only; needs no model or API key. ${appContent('log lines and crash reports')}`,
  input: z.object({
    session: SessionArg,
    since: z.enum(['session', 'last_act', 'last_read']).optional().describe('Where to start reading: the session start, the last act (default), or the end of the previous logs call'),
    scope: z.enum(['app', 'all']).optional().describe('The session app\'s lines (default) or every app\'s (needs the leave-app or other-apps opt-in)'),
    minLevel: z.enum(LOG_LEVELS).optional().describe('Only lines of this level or above'),
    match: z.string().min(1).max(200).optional().describe('Only lines holding this text (case-insensitive, plain text)'),
    limit: z.number().int().min(1).max(MAX_LOG_LINES).optional().describe(`The last this many matching lines (default ${DEFAULT_LOG_LINES})`),
  }),
  output: z.object({
    session: z.string(),
    /** The session's app (whose lines scope app keeps), or null for a session without one. */
    app: z.string().nullable(),
    lines: z.array(z.string()),
    /** Lines that matched before the `limit` tail. */
    matched: z.number(),
    /** Earlier lines were left out (over `limit`, or older than the read window). */
    truncated: z.boolean(),
    /**
     * Crash reports; `symbolicated` when frames were mapped back to source with the build's symbols
     * (env symbols:, next to app_file, or install_app symbols), else `note` says why not.
     */
    crashes: z.array(z.object({ text: z.string(), symbolicated: z.boolean(), note: z.string().nullable() })),
    /** Why there is no log (the driver cannot capture it, or its capture failed), else null. */
    capture: z.string().nullable(),
    /** What was left out (lines over `limit`, an older part of the window, earlier crashes) and which parameters get it. */
    warnings: z.array(z.string()),
  }),
  // Not idempotent: each call moves the `since: last_read` mark.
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
        maxLines: input.limit ?? DEFAULT_LOG_LINES,
      },
      hostContext(ctx),
    );
    return {
      session: session.id,
      app: result.app,
      lines: result.lines,
      matched: result.matched,
      truncated: result.truncated,
      crashes: result.crashes,
      capture: result.capture,
      warnings: result.warnings,
    };
  },
});

const Text = z.string().min(1).max(200);

/** One `assert:` of the test DSL (spec Assertion), with bounded texts. */
const SaveAssertion = z.union([
  z.strictObject({ visible: Text }),
  z.strictObject({ not_visible: Text }),
  z.strictObject({ text_equals: z.strictObject({ target: Text, value: z.string().max(200) }) }),
  z.strictObject({ app_in_foreground: Text }),
  z.strictObject({ checked: Text }),
]);

export const saveAsTestTool = defineTool({
  name: 'save_as_test',
  title: 'Save the host session\'s steps as a test',
  description:
    'Write what this host session did as an apollo YAML test, to keep a reproduced bug or a checked flow as a regression test. ' +
    'Every act whose device actions all ran is recorded, with its target described from the screen (text, label or id, and a kind ' +
    'of element): it becomes a natural-language step ("Tap the \\"Sign in\\" button", "Type \\"ada@example.com\\" in the \\"Email\\" field"); ' +
    'set_network and biometric become deterministic device: steps; a step holding a ${variables|secrets|params|memory.*} reference is left out (a test would replace it); name and the assert texts may use such references on purpose. `steps` picks recorded steps by number (dryRun lists them), ' +
    '`assert` adds checks at the end, in the test YAML\'s own assert: shape ({visible}, {not_visible}, {text_equals: {target, value}}, {app_in_foreground}, {checked}). The test is compiled first and written only inside the workspace tests ' +
    'directory (not a dot directory, config, env, flows or suites), never over an existing file unless overwrite (which replaces only a test). Masked values stay *** and are listed in warnings (use ${secrets.*} ' +
    'placeholders there). dryRun returns the YAML without writing. Run it with run_tests.',
  input: z.object({
    session: SessionArg,
    name: Text.describe('The test\'s name'),
    file: z.string().min(1).max(300).describe('Path of the new test file, relative to the tests directory, ending in .yaml or .yml (e.g. bugs/cart-crash.yaml)'),
    steps: z.array(z.number().int().min(1)).min(1).max(500).optional().describe('Recorded step numbers to keep, in order (default all)'),
    assert: z
      .array(SaveAssertion)
      .min(1)
      .max(20)
      .optional()
      .describe('Checks the test makes at the end, each one assert: of the test YAML, e.g. {"visible": "Order placed"} or {"text_equals": {"target": "Total", "value": "$10"}}'),
    tags: z.array(z.string().regex(/^[A-Za-z0-9_.-]{1,40}$/)).max(10).optional(),
    overwrite: z.boolean().optional().describe('Replace an existing file (default false)'),
    dryRun: z.boolean().optional().describe('Return the YAML and the recorded steps without writing'),
  }),
  output: z.object({
    session: z.string(),
    /** Relative to the workspace root. */
    file: z.string(),
    written: z.boolean(),
    yaml: z.string(),
    warnings: z.array(z.string()),
    /** Every recorded step, numbered. */
    recorded: z.array(z.string()),
  }),
  hints: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const result = await host.saveAsTest(
      session,
      {
        name: input.name,
        file: input.file,
        ...(input.steps ? { steps: input.steps } : {}),
        ...(input.assert ? { assert: input.assert } : {}),
        ...(input.tags ? { tags: input.tags } : {}),
        ...(input.overwrite ? { overwrite: true } : {}),
        ...(input.dryRun ? { dryRun: true } : {}),
      },
      hostContext(ctx),
    );
    return { session: session.id, ...result };
  },
});

export const uiTreeTool = defineTool({
  name: 'ui_tree',
  title: 'The full view hierarchy of the device screen',
  description:
    'Every node of the session device\'s screen once it is stable, as an indented tree: `[index] Role "text" label="..." hint="..." ' +
    'id="..." @(x,y,width,height) flags pkg=...` (the Android resource id or iOS accessibility identifier is what to search the ' +
    'source for). Unlike observe it leaves nothing out (containers, hidden and off-screen nodes, other windows), up to `limit` nodes ' +
    '(a cut tree ends with how many nodes are not shown and whether a higher limit gets them), ' +
    'and sends no screenshot. Known secret values are masked. It is not an observation for act: act takes indices from the latest ' +
    `observe, or a point inside a node's bounds. Read-only; needs no model or API key. ${appContent('the texts in the tree')}`,
  input: z.object({
    session: SessionArg,
    limit: z.number().int().min(1).max(MAX_UI_TREE_NODES).optional().describe(`At most this many nodes (default ${DEFAULT_UI_TREE_NODES}, at most ${MAX_UI_TREE_NODES})`),
  }),
  output: z.object({ session: z.string(), foregroundApp: z.string(), nodes: z.number(), shown: z.number(), tree: z.string() }),
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const result = await host.uiTree(session, input.limit ?? DEFAULT_UI_TREE_NODES, hostContext(ctx));
    return { session: session.id, ...result };
  },
});

export const networkTool = defineTool({
  name: 'network',
  title: 'The HTTP(S) requests the host session\'s app made',
  description:
    'The requests the session device made, captured through mitmdump when acquire_device had captureNetwork: true (Android; iOS with the ' +
    'user\'s ios-network-capture opt-in): ' +
    'method, URL, status (0: no response), time, sizes and response type, since the last act (default), the previous network call or the session began. ' +
    'Header, query and body values are redacted as in a run\'s HAR (env secrets, token-like keys), and URLs through token patterns. ' +
    'Each call reads what the running capture logged so far: nothing restarts, the device proxy and the app\'s connections are not touched ' +
    '(only once mitmdump has stopped on its own is the proxy the session set on an Android device reset, so the device has its network back). ' +
    'faults lists the active network_fault rules; faulted marks a request a rule changed. When more requests match than are returned, ' +
    `warnings says how many and which parameters get them. Read-only; needs no model. ${appContent('the requests it lists')}`,
  input: z.object({
    session: SessionArg,
    since: z.enum(['session', 'last_act', 'last_read']).optional().describe('Requests since the session began, the last act (default), or the previous network call'),
    match: z.string().min(1).max(200).optional().describe('Only requests whose method or URL holds this text (case-insensitive)'),
    failedOnly: z.boolean().optional().describe('Only status 400 and above, or no response'),
    limit: z.number().int().min(1).max(MAX_NETWORK_REQUESTS).optional().describe(`The last this many matching requests (default ${DEFAULT_NETWORK_REQUESTS})`),
  }),
  output: z.object({
    session: z.string(),
    /** Why there is no capture (off, or stopped), else null. */
    capture: z.string().nullable(),
    requests: z.array(
      z.object({
        startedMs: z.number(),
        method: z.string(),
        url: z.string(),
        status: z.number(),
        timeMs: z.number(),
        requestBytes: z.number().nullable(),
        responseBytes: z.number().nullable(),
        mimeType: z.string().nullable(),
        /** A network_fault rule changed it. */
        faulted: z.boolean(),
      }),
    ),
    matched: z.number(),
    /**
     * Problems of the capture so far (it stopped, records that could not be read), then what the
     * result left out (requests over `limit`, requests the session no longer keeps) and which parameters get it.
     */
    warnings: z.array(z.string()),
    /** The active network_fault rules. */
    faults: z.array(FaultSummaryOut),
  }),
  // Read-only: a call reads the running capture's live flows (HostNetworkCapture.poll); mitmdump is not
  // restarted and the device proxy is not set again. Not idempotent: each call moves the `last_read` mark.
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const result = await host.network(
      session,
      {
        since: input.since ?? 'last_act',
        ...(input.match ? { match: input.match } : {}),
        ...(input.failedOnly ? { failedOnly: true } : {}),
        max: input.limit ?? DEFAULT_NETWORK_REQUESTS,
      },
      hostContext(ctx),
    );
    const { problems, cut, ...rest } = result;
    return { session: session.id, ...rest, warnings: [...problems, ...cut] };
  },
});

export const installAppTool = defineTool({
  name: 'install_app',
  title: 'Install a new build of the session\'s app',
  description:
    'Install a build of the host session\'s app on its device, then launch it (launch: false to only install): after you change ' +
    'the app\'s code and rebuild, to check the fix on the device. `file` is the .apk / .app / .ipa, inside the workspace (relative ' +
    'to its root); without it the session env\'s app_file for the device\'s platform. A file whose app id is not the session\'s ' +
    'app, or that does not fit the device (platform, simulator or device build, minimum OS), is refused before anything is ' +
    'installed. clearState (a fresh start) needs the user\'s clear-state opt-in. Returns the installed id and version and a fresh ' +
    'observation. symbols (Android mapping.txt, iOS .app.dSYM, inside the workspace) maps later crashes in logs back to source. ' +
    'Up to 5 minutes; needs no model.',
  input: z.object({
    session: SessionArg,
    file: z.string().min(1).max(1000).optional().describe('The build to install, relative to the workspace root (default: the env\'s app_file)'),
    symbols: z.string().min(1).max(1000).optional().describe('The build\'s symbols, relative to the workspace root: Android mapping.txt or iOS .app.dSYM (default: the env\'s symbols:, or found next to the build)'),
    launch: z.boolean().optional().describe('Launch the app after installing (default true)'),
    clearState: z.boolean().optional().describe('Launch with the app\'s data cleared (needs the clear-state opt-in)'),
  }),
  output: z.object({
    session: z.string(),
    appId: z.string(),
    version: z.string().nullable(),
    file: z.string(),
    /** The symbols install_app was given (workspace-relative), else null. */
    symbols: z.string().nullable(),
    launched: z.boolean(),
    observation: HostObservation,
  }),
  // Destructive: it replaces the installed build (and, with clearState, wipes the app's data).
  // Open-world as act is: it launches the app, which may reach the network.
  hints: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const result = await host.installApp(session, { ...(input.file ? { file: input.file } : {}), ...(input.symbols ? { symbols: input.symbols } : {}), launch: input.launch ?? true, clearState: input.clearState ?? false }, hostContext(ctx));
    return { session: session.id, ...result };
  },
});
