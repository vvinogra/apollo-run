/**
 * Host-agent tools: the host's own model drives a device, with no model or API key on this side.
 * `list_devices` shows the devices, `acquire_device` leases one (from the pool the runs use),
 * `observe_device` returns its screen as the agent's compact element list (and the screenshot when
 * asked for, or when it tells more than the list), `act_on_device` performs one action of the
 * planner's schema, given as one flat object (../host-action.ts), under the planner's ActionPolicy,
 * and `release_device` gives the device back. See `../host.ts`.
 */
import { z } from 'zod';
import { HOST_SESSION_ID, HostObservation, HostScreenshot, MAX_ACT_BATCH, type HostCallContext } from '../host.js';
import { HostActionArg, hostAction } from '../host-action.js';
import { ToolError } from '../errors.js';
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
  progress: ctx.progress,
  redact: ctx.redact,
  addSecret: ctx.addSecret,
  attachImage: (image) => ctx.attachImage(image),
  workspace: ctx.workspace,
  toolNames: ctx.toolNames,
});

const Device = z.object({
  id: z.string(),
  platform: z.string(),
  kind: z.string(),
  name: z.string(),
  osVersion: z.string(),
});

const remoteAdbReason = (host: string): string =>
  `adb's server counts as on another computer (${host}): if it is one, Android tests cannot drive or record this device, since \`adb forward\` opens ` +
  'the driver\'s port there. Run apollo-run on that computer; if the server is on this one, name it `localhost`.';

export const listDevicesTool = defineTool({
  name: 'list_devices',
  title: 'List devices',
  // run_tests is in another group: named only when the server exposes it.
  description: (has) =>
    'List the Android devices and emulators and the iOS simulators and devices this machine can test on, with their state (ready, ' +
    'offline, booting, ...) and whether a run or the host session is using them. Read-only. Pass a ready device\'s id to ' +
    `acquire_device${has('run_tests') ? ', or to run_tests as device' : ''}.`,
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
        .map((d) => {
          // Not shown as ready: its driver's port is opened on the adb server's computer. A device
          // that is not ready anyway keeps its own state and reason, and one the host session
          // drives was reached after all.
          const far = (d.state ?? 'ready') === 'ready' && host?.device.id !== d.id ? d.remoteAdbHost : undefined;
          return {
            id: d.id,
            platform: d.platform,
            kind: d.kind,
            name: d.name,
            osVersion: d.osVersion,
            state: far !== undefined ? 'needs_action' : (d.state ?? 'ready'),
            stateReason: far !== undefined ? remoteAdbReason(far) : (d.stateReason ?? null),
            inUse: host?.device.id === d.id ? ('host' as const) : leased.has(d.id) ? ('run' as const) : null,
          };
        }),
      hostSession: host ? { session: host.id, device: host.device.id } : null,
    };
  },
});

export const acquireDeviceTool = defineTool({
  name: 'acquire_device',
  title: 'Acquire a device to drive yourself',
  description:
    'Lease a device and start a session on it, for driving it yourself with observe_device and act_on_device. Returns the session id, what the ' +
    'session may do (`allowed`: the user\'s opt-ins) and what the device cannot do (`unsupportedActions`). One session at a time. `app` is the app the session is for and must stay in: ' +
    'by default the workspace env\'s app for the device\'s platform. Starting a session clears the Android device log buffer; ' +
    'captureNetwork replaces the device\'s HTTP proxy until release. The session ends at release_device, after idleTimeoutS without ' +
    'a call, or when the server stops.',
  input: z.object({
    platform: PlatformArg.optional().describe('Lease a device of this platform'),
    device: DeviceIdArg.optional(),
    app: z
      .string()
      .min(3)
      .max(200)
      .optional()
      .describe('The app\'s id: one of the workspace envs\' app: ids (default: the env\'s app for the platform)'),
    env: EnvName.optional().describe('Env whose app: is the session\'s default app (default: dev, or the only env)'),
    captureNetwork: z
      .boolean()
      .optional()
      .describe(
        'Capture the device\'s traffic (Android: plain HTTP only), to wait for, list and fail its requests (needs mitmdump; on iOS ' +
          'also the user\'s ios-network-capture opt-in). For a real iPhone the result\'s networkSetup holds the Wi-Fi proxy steps and a ' +
          'proxy password that is shown only there: give both to the user',
      ),
  }),
  output: z.object({
    session: z.string(),
    device: Device,
    /** The apps launch_app, kill_app and set_permissions may name. */
    appIds: z.array(z.string()),
    /** The session's env (its app: is the default app), or null. */
    env: z.string().nullable(),
    /** What act_on_device may do beyond the app (the user's allow: opt-ins), and whether any app may be named (other-apps). */
    allowed: z.object({
      deepLinks: z.boolean(),
      setPermissions: z.boolean(),
      clearState: z.boolean(),
      leaveApp: z.boolean(),
      deviceSettings: z.boolean(),
      biometrics: z.boolean(),
      otherApps: z.boolean(),
    }),
    /** Actions act_on_device refuses on this device whatever the opt-ins: the device cannot do them. */
    unsupportedActions: z.array(z.string()),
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
      unsupportedActions: [...(s.driver.unsupportedActions ?? [])],
      idleTimeoutS: Math.round(ctx.runs.host.idleMs / 1000),
      networkCapture: s.network !== undefined,
      networkSetup: s.network?.setup ?? null,
      next:
        (s.network?.routeNotes().map((note) => `Warning: ${note}. `).join('') ?? '') +
        (s.network?.setup?.mode === 'wifi-proxy'
          ? 'Ask the user to set the iPhone\'s Wi-Fi proxy and trust the certificate (networkSetup.steps) before the app\'s requests can be listed; after the session, to turn the proxy off (networkSetup.undo). '
          : '') +
        (s.appIds.length
          ? `Call observe_device with session "${s.id}"; act_on_device with action {type: "launch_app", appId: "${s.appIds[0]}"} starts the app.`
          : `Call observe_device with session "${s.id}". No app id (the user's opt-in allows a session without one): launch_app is refused.`),
    };
  },
});

export const releaseDeviceTool = defineTool({
  name: 'release_device',
  title: 'Release the host session\'s device',
  description: 'End a host session and give its device back (a call still running on it is cancelled). Idempotent.',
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
    const { deviceId, alreadyEnded, reminder } = await ctx.runs.host.release(input.session, undefined, ctx.progress);
    return { session: input.session, device: deviceId, alreadyEnded, ...(reminder ? { reminder } : {}) };
  },
});

/** How a point is aimed: the one sentence observe_device and act_on_device both say. */
export const SCREEN_UNITS =
  'Points and element bounds are in `screen` units, not screenshot pixels: multiply a position read off the screenshot by screenshot.scale.';

export const observeDeviceTool = defineTool({
  name: 'observe_device',
  title: 'Observe the device screen',
  description:
    'The session device\'s screen once it is stable: the foreground app, `screen` (its size) and the element list, one line per ' +
    'element: `[index] Role "text" id="..." @(x,y,width,height)` and flags. act_on_device takes an element by its [index] in the ' +
    'latest observation. The screenshot comes as an image when it helps (see includeScreenshot); `screenshot` says whether it was sent and ' +
    `why, with its pixel size. ${SCREEN_UNITS} A known secret value on the screen is masked, and its screenshot is not sent. ` +
    `${appContent('the element list and the screenshot')}`,
  input: z.object({
    session: SessionArg,
    includeScreenshot: z
      .boolean()
      .optional()
      .describe(
        'true: always send the screenshot; false: never. Left out: send it on the session\'s first observation, when the foreground app ' +
          'changed since the last screenshot, and when the element list is sparse (few elements with a text or label, as on a canvas, a ' +
          'game or a map); otherwise the list alone, and screenshot.note says so',
      ),
    changes: z
      .boolean()
      .optional()
      .describe(
        'Compare with the session\'s previous observation (whichever tool took it): elements lists only the added elements ' +
          '(changes.added) and those whose [index] changed (changes.moved: use the new index), changes.removed the gone ones; every ' +
          'other element keeps its index. The whole list, with changes.full, when there was none or most of the screen changed',
      ),
  }),
  output: z.object({ session: z.string(), observation: HostObservation, screenshot: HostScreenshot, changes: ObservationChanges.optional() }),
  // Not idempotent: `changes` reads against the session's previous observation, which every call replaces.
  hints: { readOnlyHint: true, destructiveHint: false, idempotentHint: false, openWorldHint: false },
  async run(input, ctx) {
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const result = await host.observe(session, input.includeScreenshot, hostContext(ctx), input.changes ?? false);
    return { session: session.id, ...result };
  },
});

export const actOnDeviceTool = defineTool({
  name: 'act_on_device',
  title: 'Perform actions on the device',
  description:
    'Perform one action on the session\'s device. `action` is one flat object: its `type` picks the action, and only the fields that ' +
    `type uses may be given. A target is an element, {index} from the latest observation, or a point, {x, y}. ${SCREEN_UNITS} A ` +
    'refused call performs nothing and says why and what to do instead. Returns what was performed, any device error and a fresh ' +
    `observation (its screenshot only with includeScreenshot). actions runs up to ${MAX_ACT_BATCH} in one call, each on the screen the ` +
    'one before left; stops at the first error or refusal (later points must hit the same element). ' +
    `${appContent('the observation it returns')}`,
  input: z.object({
    session: SessionArg,
    action: HostActionArg.optional(),
    // Items are checked by hostAction like action: repeating action's schema here would double act's size.
    actions: z
      .array(z.record(z.string(), z.unknown()))
      .min(1)
      .max(MAX_ACT_BATCH)
      .optional()
      .describe('Instead of action: action objects to perform in order'),
    includeScreenshot: z.boolean().optional().describe('Also send the screenshot after the action (default false)'),
  }),
  output: z.object({
    session: z.string(),
    action: z.string(),
    /** The device actions performed, in order. */
    performed: z.array(z.string()),
    /** The device's error, or why a device action after the first was refused on the screen observed again; the rest of the action was not performed. */
    error: z.string().nullable(),
    /** With actions: how many ran without an error. */
    completed: z.number().int().optional(),
    /** Where the call's time went, in ms: observing before acting, the device actions, the stable observation after each action. */
    timings: z.object({ observeMs: z.number(), performMs: z.number(), settleMs: z.number() }),
    observation: HostObservation,
    screenshot: HostScreenshot,
  }),
  hints: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  async run(input, ctx) {
    // The actions are checked against their types' rules before the session is looked at: an invalid call is the caller's to fix either way.
    if ((input.action === undefined) === (input.actions === undefined)) {
      throw new ToolError('invalid', `act_on_device: pass either action or actions (a list of up to ${MAX_ACT_BATCH}), not both and not neither`);
    }
    const action = input.action !== undefined ? hostAction(input.action, input.session) : input.actions!.map((a) => hostAction(a));
    const host = ctx.runs.host;
    const session = host.get(input.session);
    const result = await host.act(session, action, input.includeScreenshot === true, hostContext(ctx));
    return { session: session.id, ...result };
  },
});
