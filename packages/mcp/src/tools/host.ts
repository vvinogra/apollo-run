/**
 * Host-agent tools: the host's own model drives a device, with no model or API key on this side.
 * `list_devices` shows the devices, `acquire_device` leases one (from the pool the runs use),
 * `observe` returns its screen as the agent's compact element list plus the screenshot, `act`
 * performs one action of the planner's schema under the planner's ActionPolicy, and
 * `release_device` gives the device back. See `../host.ts`.
 */
import { z } from 'zod';
import { HOST_SESSION_ID, HostAction, HostObservation, HostRefusal, HostScreenshot, MAX_ACT_BATCH, type HostCallContext } from '../host.js';
import { ObservationChanges } from '../host-wait.js';
import { defineTool, type ToolContext } from '../registry.js';
import { appContent } from './app-content.js';
import { EnvName, PlatformArg } from './args.js';

const SessionArg = z.string().regex(HOST_SESSION_ID, 'a session id from acquire_device').describe('The session id from acquire_device');
const DeviceIdArg = z
  .string()
  .regex(/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/, 'a device serial or simulator UDID')
  .describe('The device id (adb serial or simulator UDID) from list_devices');

const hostContext = (ctx: ToolContext): HostCallContext => ({
  signal: ctx.signal,
  redact: ctx.redact,
  addSecret: ctx.addSecret,
  attachImage: (image) => ctx.attachImage(image),
  workspace: ctx.workspace,
});

const Device = z.object({
  id: z.string(),
  platform: z.string(),
  kind: z.string(),
  name: z.string(),
  osVersion: z.string(),
});

export const listDevicesTool = defineTool({
  name: 'list_devices',
  title: 'List devices',
  description:
    'List the Android devices and emulators (adb) and iOS simulators and devices this machine can test on, with their state ' +
    '(ready, offline, unauthorized, booting, shutdown, ...) and whether a run or the host session of this server is using them. ' +
    'Read-only. Pass a ready device\'s id to acquire_device, or to run_tests as device.',
  input: z.object({ platform: PlatformArg.optional().describe('Only devices of this platform') }),
  output: z.object({
    devices: z.array(
      Device.extend({
        state: z.string(),
        /** Why it is not ready, in words a user can act on. */
        stateReason: z.string().nullable(),
        /** `run`: a run of this server leases it; `host`: the host session does. Other processes' leases are not seen. */
        inUse: z.enum(['run', 'host']).nullable(),
      }),
    ),
    hostSession: z.object({ session: z.string(), device: z.string() }).nullable(),
  }),
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(input, ctx) {
    const pool = ctx.runs.pool();
    const devices = await pool.list();
    const leased = new Set(pool.leased?.() ?? []);
    const host = ctx.runs.host.active;
    return {
      devices: devices
        .filter((d) => !input.platform || d.platform === input.platform)
        .map((d) => ({
          id: d.id,
          platform: d.platform,
          kind: d.kind,
          name: d.name,
          osVersion: d.osVersion,
          state: d.state ?? 'ready',
          stateReason: d.stateReason ?? null,
          inUse: host?.device.id === d.id ? ('host' as const) : leased.has(d.id) ? ('run' as const) : null,
        })),
      hostSession: host ? { session: host.id, device: host.device.id } : null,
    };
  },
});

export const acquireDeviceTool = defineTool({
  name: 'acquire_device',
  title: 'Acquire a device for observe and act',
  description:
    'Lease a device and start its driver, for driving it yourself with observe and act (host-agent mode: no model or API key ' +
    'is needed on the apollo side). Returns a session id. One session at a time; a device a run is using is refused. ' +
    '`app` is the app the session is for (it may launch, stop and grant permissions to it, and must stay in it): one of the workspace ' +
    'envs\' app: ids (default: the env\'s app for the device\'s platform). A session needs an app: with none known it is refused unless ' +
    'the user allowed other-apps or leave-app; any other app, and system apps and browsers even when an env names them, are refused ' +
    'unless the user allowed it (other-apps, in the allow: list of the user-level config). `env` names the workspace env whose app: is the default app (default: dev, ' +
    'or the only env). Host mode types no secrets: act refuses ${secrets.*} and ${memory.*} placeholders (secrets are for tests: ' +
    'run_tests). Starting the session clears the Android device log buffer; captureNetwork replaces the device\'s HTTP proxy until ' +
    'release. The device is released by release_device, after 10 minutes without a call on the session, or when the server stops.',
  input: z.object({
    platform: PlatformArg.optional().describe('Lease a device of this platform'),
    device: DeviceIdArg.optional(),
    app: z
      .string()
      .min(3)
      .max(200)
      .optional()
      .describe('The app under test, one of the workspace envs\' app: ids (default: the env\'s app): launch_app, kill_app and set_permissions may name only it'),
    env: EnvName.optional().describe('Env whose app: is the session\'s default app (default: dev, or the only env)'),
    captureNetwork: z
      .boolean()
      .optional()
      .describe(
        'Capture the device\'s HTTP(S) traffic for the network tool (needs mitmdump). Android: the device proxy is set, and reset at release. ' +
          'iOS only with the user\'s ios-network-capture opt-in: a simulator is captured on this Mac; a real iPhone needs its Wi-Fi proxy set by ' +
          'hand, following networkSetup in the result (docs/ios-network-capture.md). A real iPhone\'s proxy requires authentication: ' +
          'networkSetup.proxyPassword (new each session) is shown once, in this result only (masked in every other result); give it to the user ' +
          'with the steps',
      ),
  }),
  output: z.object({
    session: z.string(),
    device: Device,
    /** The apps launch_app, kill_app and set_permissions may name. */
    appIds: z.array(z.string()),
    /** The session's env (its app: is the default app), or null. */
    env: z.string().nullable(),
    /** What act may do beyond the app (the user's allow: opt-ins), and whether any app may be named (other-apps). */
    allowed: z.object({
      deepLinks: z.boolean(),
      setPermissions: z.boolean(),
      clearState: z.boolean(),
      leaveApp: z.boolean(),
      deviceSettings: z.boolean(),
      biometrics: z.boolean(),
      otherApps: z.boolean(),
    }),
    idleTimeoutS: z.number(),
    /** The session captures network traffic (captureNetwork). */
    networkCapture: z.boolean(),
    /** iOS capture: how the traffic reaches it, and for a real iPhone the proxy to set and the steps; else null. */
    networkSetup: z
      .object({
        mode: z.enum(['simulator', 'wifi-proxy']),
        proxyHost: z.string().nullable(),
        proxyPort: z.number().nullable(),
        /** The proxy's Authentication user and password, to type on the iPhone (wifi-proxy), else null. */
        proxyUser: z.string().nullable(),
        proxyPassword: z.string().nullable(),
        steps: z.array(z.string()),
        undo: z.array(z.string()),
        guide: z.string(),
      })
      .nullable(),
    next: z.string(),
  }),
  // Destructive: starting the session clears the Android log buffer (logcat -c) and replaces apollo's
  // helper apps; captureNetwork replaces the device's HTTP proxy (cleared at release, not put back)
  // and leaves the capture's CA in an iOS simulator's keychain.
  hints: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: false },
  async run(input, ctx) {
    const s = await ctx.runs.host.acquire(
      {
        ...(input.platform ? { platform: input.platform } : {}),
        ...(input.device ? { deviceId: input.device } : {}),
        ...(input.app ? { app: input.app } : {}),
        ...(input.env ? { env: input.env } : {}),
        ...(input.captureNetwork ? { captureNetwork: true } : {}),
      },
      hostContext(ctx),
    );
    const p = s.policy;
    return {
      session: s.id,
      device: { id: s.device.id, platform: s.device.platform, kind: s.device.kind, name: s.device.name, osVersion: s.device.osVersion },
      appIds: [...s.appIds],
      env: s.env?.name ?? null,
      allowed: {
        deepLinks: p.allowDeepLinks ?? false,
        setPermissions: p.allowSetPermissions ?? false,
        clearState: p.allowClearState ?? false,
        leaveApp: p.allowLeaveApp ?? false,
        deviceSettings: p.allowDeviceSettings ?? false,
        biometrics: p.allowBiometrics ?? false,
        otherApps: s.otherApps,
      },
      idleTimeoutS: Math.round(ctx.runs.host.idleMs / 1000),
      networkCapture: s.network !== undefined,
      networkSetup: s.network?.setup ?? null,
      next:
        (s.network?.setup?.mode === 'wifi-proxy'
          ? 'Ask the user to set the iPhone\'s Wi-Fi proxy and trust the certificate (networkSetup.steps) before the app\'s requests can be listed; after the session, to turn the proxy off (networkSetup.undo). '
          : '') +
        (s.appIds.length
          ? `Call observe with session "${s.id}"; act {type: "launch_app", appId: "${s.appIds[0]}"} starts the app.`
          : `Call observe with session "${s.id}". No app id (the user's opt-in allows a session without one): launch_app is refused.`),
    };
  },
});

export const releaseDeviceTool = defineTool({
  name: 'release_device',
  title: 'Release the host session\'s device',
  description: 'End a host session and give its device back (an observe or act call still running is cancelled). Idempotent.',
  input: z.object({ session: SessionArg }),
  output: z.object({
    session: z.string(),
    /** The device given back now; null when the session had already ended. */
    device: z.string().nullable(),
    /** Why the session had already ended (idle, server shutdown, an earlier release), else null. */
    alreadyEnded: z.string().nullable(),
    /** What the user must undo by hand (a real iPhone's Wi-Fi proxy); absent when nothing. */
    reminder: z.string().optional(),
  }),
  hints: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  async run(input, ctx) {
    const { deviceId, alreadyEnded, reminder } = await ctx.runs.host.release(input.session);
    return { session: input.session, device: deviceId, alreadyEnded, ...(reminder ? { reminder } : {}) };
  },
});

export const observeTool = defineTool({
  name: 'observe',
  title: 'Observe the device screen',
  description:
    'The session device\'s screen once it is stable: the foreground app, the screen size and the element list (one line per ' +
    'element: `[index] Role "text" id="..." @(x,y,width,height)` and flags), plus the screenshot as an image unless includeScreenshot ' +
    'is false. Name an element in act by its [index] in the latest observation. Known secret values are masked, and then no ' +
    'screenshot is sent (screenshot.note says why). observation.leftApp says when the screen is outside the session\'s app, and ' +
    'observation.systemDialog when a system dialog is in front (an iOS SpringBoard alert: com.apple.springboard). With changes: ' +
    'true, compared with the session\'s previous observation (observe, act or wait_for): elements lists only the added elements ' +
    '(changes.added) and the unchanged ones whose [index] changed (changes.moved: use their new index), with its header and notes, ' +
    'and changes.removed the gone ones; every other element keeps its index. The whole list with changes.full when there was none ' +
    'or most of the screen changed. A list too long to show whole ends with how many elements are not listed and what to do ' +
    `(ui_tree, or scroll). Needs no model or API key. ${appContent('the element list and the screenshot')}`,
  input: z.object({
    session: SessionArg,
    includeScreenshot: z.boolean().optional().describe('Send the screenshot as an image (default true)'),
    changes: z
      .boolean()
      .optional()
      .describe('Only what changed since the previous observation: elements lists the added and re-indexed elements, changes.removed the gone ones (the whole list on a new screen: changes.full)'),
  }),
  output: z.object({ session: z.string(), observation: HostObservation, screenshot: HostScreenshot, changes: ObservationChanges.optional() }),
  // Not idempotent: `changes` reads against the session's previous observation, which every call replaces.
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const result = await host.observe(session, input.includeScreenshot ?? true, hostContext(ctx), input.changes ?? false);
    return { session: session.id, ...result };
  },
});

export const actTool = defineTool({
  name: 'act',
  title: 'Perform actions on the device',
  description:
    'Perform one action on the session\'s device: the apollo planner\'s actions (tap, long_press, input_text, erase_text, swipe to ' +
    'scroll, drag, pinch, back, home, hide_keyboard, press_key, launch_app, kill_app, deep_link, set_permissions, wait, ...; the ' +
    'schema describes each), with ' +
    'each target an element {index} from the latest observation or a point {x, y}. An index is checked against the screen first: if ' +
    'the element is gone, nothing is done. The same policy as the planner applies: launch_app, kill_app and set_permissions only for ' +
    'the session\'s app; deep links, clearState, leaving the app (home), device settings and biometrics only when the user allowed ' +
    'them. Before anything is performed the screen is observed afresh: outside the app only back or launch_app of the app may follow; ' +
    'on a system dialog only tap and back (on a permission prompt only back, unless the user allowed set_permissions; on the android ' +
    'package, a share chooser or app picker, only back and taps on an app-not-responding or crash dialog\'s buttons; on iOS, while a ' +
    'SpringBoard alert is shown, nothing unless the user allowed set_permissions, then only a tap on the alert); no tap, long press, ' +
    'pinch or swipe/drag start may lie in the status or navigation bar, nor (Android) on another app\'s window over the app, such as ' +
    'a heads-up notification (the keyboard is fine). With a keyboard up, a swipe stays above it, or is refused when too little of its ' +
    'target is above it (hide_keyboard first). input_text with a target taps the field, observes again ' +
    'and types only if that still holds. Host mode types no secrets: any ${secrets.*} or ${memory.*} placeholder in the action is ' +
    'refused and nothing is performed (type only values you already know; secrets are for tests: run_tests). Returns what was ' +
    'performed, any device error and a fresh observation (its screenshot only with includeScreenshot). Needs no model or API key; a ' +
    'call is cancelled after 60 s, and the next call waits briefly for its device action, else is refused. To save round trips, pass ' +
    'actions (up to 10) instead of action: they run in order in one call, each judged on the stable screen after the one before ' +
    '(every index refers to the observation you named it from, and is found again where it moved). All are checked against the policy ' +
    'first: one refused there refuses the call. The batch stops at the first device error or refused action; error names it and ' +
    'completed counts the actions that ran. Batch what you would not look at in between (fill a form, then submit). timings says ' +
    'where the call\'s time went. ' +
    appContent('the observation it returns'),
  input: z.object({
    session: SessionArg,
    action: HostAction.optional().describe('The action to perform (or actions)'),
    actions: z.array(HostAction).min(1).max(MAX_ACT_BATCH).optional().describe(`Up to ${MAX_ACT_BATCH} actions performed in order in one call, instead of action`),
    includeScreenshot: z.boolean().optional().describe('Also send the screenshot after the action (default false)'),
  }),
  output: z.object({
    session: z.string(),
    action: z.string(),
    /** The device actions performed, in order. */
    performed: z.array(z.string()),
    /** The device's error, or why a device action after the first was refused on the screen observed again; the rest of the action was not performed. */
    error: z.string().nullable(),
    /** With actions: how many of them ran through without an error. */
    completed: z.number().int().optional(),
    /** Where the call's time went, in ms: observing before acting, the device actions, the stable observation after each action. */
    timings: z.object({ observeMs: z.number(), performMs: z.number(), settleMs: z.number() }),
    observation: HostObservation,
    screenshot: HostScreenshot,
  }),
  hints: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    if ((input.action === undefined) === (input.actions === undefined)) {
      throw new HostRefusal('pass either action or actions (a list of up to 10), not both and not neither', 'invalid');
    }
    const actions = (input.actions ?? input.action) as Parameters<typeof host.act>[1];
    const result = await host.act(session, actions, input.includeScreenshot ?? false, hostContext(ctx));
    return { session: session.id, ...result };
  },
});
