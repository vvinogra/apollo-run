/**
 * Host-agent mode: the host's own model drives a device through `observe` and `act`, with no model
 * configured here (no provider key, no budget). One `HostSessions` per server process, owned by the
 * RunService: a session leases its device from the same pool the runs use, so a run and a host
 * session never hold one device at once. One session at a time; it ends on `release_device`, after
 * HOST_IDLE_TIMEOUT_MS without a call, or at server shutdown.
 *
 * What the agent's live loop does with a planner action, `act` does with the host's: the action is
 * the planner's schema (`ACTION_VARIANTS`) with targets named by index or point instead of a
 * description, checked by the planner's ActionPolicy (`policyViolation`; the session's app ids, and
 * the user's `mcp.allow` opt-ins), turned into device actions by `intentToAction`. An index names an
 * element of the session's last observation and is checked against a fresh one first
 * (`validateTarget`, as pro does), so an index from a screen that changed is refused, never tapped.
 *
 * The host agent never picks its own boundary. A session is for one of the workspace envs' apps; a
 * session with no app needs the user's `mcp.allow.other_apps` or `leave_app`, one for any other app
 * `other_apps`, and system apps and browsers (SYSTEM_APP_IDS) are never a session's app without
 * `other_apps`, even when an env names them. Before it performs anything, `act` takes a fresh
 * observation and judges it: once the foreground is outside the session's app only `back` or
 * `launch_app` of that app may follow (the live loop's rule); on a system dialog only tap and back
 * (on a permission prompt only back, without the `set_permissions` opt-in); and no point of the
 * action may lie in the status or navigation bar (`checkSystemBars`). On Android the driver's
 * device commands are locked to the app too. Secrets are typed only while the session's app is in
 * front, never into what looks like a URL bar or search field; once one was typed on a device,
 * observations of it hide what may show it and send no screenshot, in later sessions and after a
 * server restart too (`SecretMarks`), until a `launch_app` with clearState of the app wipes it.
 */
import { randomBytes } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  ACTION_VARIANTS,
  ActionIntent,
  formatNode,
  formatObservation,
  intentToAction,
  NORMALIZED_MAX,
  policyViolation,
  screenSize,
  secretsForStep,
  toGrounding,
  untilAborted,
  validateTarget,
  type ActionPolicy,
  type StepAction,
  type StepSecrets,
  type TargetGrounding,
} from '@appolo/agent';
import type { DeviceFilter, DeviceInfo, Driver, DriverAction, Observation, Platform, Point, UiNode } from '@appolo/devices';
import type { Env } from '@appolo/providers';
import { assertRealWithin, listEnvNames, loadEnvFile, resolveEnv, secretPlaceholder, type LoadedEnv, type Workspace } from '@appolo/spec';
import { z } from 'zod';
import type { InflightCalls, ToolImage } from './registry.js';
import { HOST_ALLOW_KEYS, OTHER_APPS_KEY, type HostAllow, type LoadedRunLimits } from './run-config.js';
import type { McpPool } from './runs.js';
import { SecretMarks } from './secret-marks.js';

/** A session ends after this long without an observe or act call (10 min). */
export const HOST_IDLE_TIMEOUT_MS = 10 * 60 * 1000;
/** Longest acquire_device waits for a device and its driver to start. */
export const HOST_ACQUIRE_TIMEOUT_MS = 180_000;
/** Largest screenshot sent inline (1.5 MiB, as inspect_trace); a bigger one is not sent. */
export const MAX_HOST_SCREENSHOT_BYTES = 1.5 * 1024 * 1024;
/** Session ids: `hs-` and 8 hex digits. */
export const HOST_SESSION_ID = /^hs-[0-9a-f]{8}$/;
/** Ended sessions remembered, so a call on one says why it ended. */
export const MAX_ENDED_SESSIONS = 20;
/** App ids a session may name: Android package names and iOS bundle ids. */
export const APP_ID = /^[A-Za-z][A-Za-z0-9_-]*(\.[A-Za-z0-9_-]+)+$/;
/** Longest one observe or act call may run (60 s); then it is cancelled and the session is free again. */
export const HOST_CALL_TIMEOUT_MS = 60_000;
/**
 * How long a call waits for a device call that an earlier observe or act left running when it was
 * cut short (5 s): the driver may not have returned yet. Still running then, the call is refused.
 */
export const HOST_PENDING_WAIT_MS = 5_000;
/**
 * Top share of the screen height taken as the status bar when the observation does not show it:
 * a drag from there opens the notification shade and quick settings (iOS: Notification and Control
 * Center). An iPhone's status bar is 54-62 of 852 pt (7.3%), Android's 24 dp (5.8% of a landscape
 * phone's 411 dp).
 */
export const STATUS_BAR_BAND = 0.08;
/**
 * Bottom share of the screen height taken as the navigation bar or home indicator when the
 * observation does not show it: a touch or swipe there goes home or to the app switcher.
 */
export const NAV_BAR_BAND = 0.08;
/**
 * Android in landscape: share of the width at each side taken as the navigation bar (a phone's
 * 3-button bar moves to the side, 48 dp of 800 dp) when the observation does not show it.
 */
export const SIDE_NAV_BAR_BAND = 0.06;
/** The least an estimated band is, in screen units (pixels on Android, points on iOS). */
export const MIN_BAR_BAND = 60;
/**
 * Permission prompts. Without the user's `set_permissions` opt-in only `back` (which dismisses the
 * prompt, denying the permission) is performed on them: a tap might grant it.
 */
export const PERMISSION_PACKAGES: readonly string[] = ['com.android.permissioncontroller', 'com.google.android.permissioncontroller'];
/**
 * Packages that may be in the foreground without the session having left its app: permission and
 * install prompts and system dialogs (`android`: app not responding, ...). Only tap and back are
 * performed while one is in front (PERMISSION_PACKAGES: see there). The live loop has no such list
 * (it treats any other package as outside the app). A keyboard is not a foreground app.
 */
export const HOST_SYSTEM_PACKAGES: readonly string[] = [
  'android',
  ...PERMISSION_PACKAGES,
  'com.android.packageinstaller',
  'com.google.android.packageinstaller',
];
/** What `act` performs while one of HOST_SYSTEM_PACKAGES is in front (without the user's leave_app opt-in). */
export const SYSTEM_DIALOG_ACTIONS: readonly string[] = ['tap', 'back'];
/**
 * App ids that are never a session's app without the user's `mcp.allow.other_apps`, even when a
 * workspace env names them (env files come with the workspace, which a pull request can change):
 * Android's system UI, settings, launchers, stores, phone and shell, permission and install
 * prompts, Google Play services, browsers, and Apple's own apps (`com.apple.*`: Settings, Safari,
 * SpringBoard, ...).
 */
export const SYSTEM_APP_IDS: readonly RegExp[] = [
  /^android$/,
  /^com\.android\.(settings|systemui|vending|shell|phone|dialer|contacts|mms|browser|chrome|launcher\d*|packageinstaller|permissioncontroller|providers\.[\w.]+)$/,
  /^com\.google\.android\.(gms|gsf|packageinstaller|permissioncontroller|googlequicksearchbox|apps\.[\w.]*launcher[\w.]*)$/i,
  /^com\.chrome\.(beta|dev|canary)$/,
  /^org\.mozilla\./,
  /^com\.(sec\.android\.app\.(launcher|sbrowser)|microsoft\.emmx|brave\.browser|opera\.[\w.]+|duckduckgo\.mobile\.android|vivaldi\.browser|UCMobile\.intl)$/,
  /^com\.apple\./,
];
/** Text shown instead of what may hold a secret, in an observation of a device a secret was typed on. */
export const HIDDEN_TEXT = '[hidden: may hold a secret]';

/** Whether `id` is a system app or browser (SYSTEM_APP_IDS). */
export function isSystemApp(id: string): boolean {
  return SYSTEM_APP_IDS.some((re) => re.test(id));
}

/**
 * Whether `n` is a field that takes typed text: flagged editable, a text or search field, an
 * Android EditText or AutoCompleteTextView (subclasses too), or an iOS text view.
 */
export function isTextEntry(n: UiNode, platform: Platform): boolean {
  if (n.editable || /^(text_field|secure_text_field|search_field)$/.test(n.role)) return true;
  return platform === 'ios' ? n.role === 'text_view' : /(^|_)(edit_text|auto_complete_text_view)$/.test(n.role);
}

/**
 * A field a typed secret would leave the app from as a deep link's would (history, suggestions,
 * server logs): a browser's or WebView's URL bar, or a search field. A heuristic on what the
 * hierarchy shows: an id with url, omnibox, address or location bar, or search in it; a search or
 * URL role; or a hint or label naming a URL, a web address or search.
 */
export function looksLikeUrlBar(n: UiNode): boolean {
  return /url|omnibox|address_?bar|location_?bar|search/i.test(n.id ?? '') ||
    /search|url/.test(n.role) ||
    /\burl\b|search|web address|address bar/i.test(`${n.hint ?? ''}\n${n.label ?? ''}`);
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A target as the host names it: an element of the last observation, or a point on the screen. */
export const HostTarget = z.union([
  z.strictObject({
    index: z.number().int().min(0).max(1_000_000).describe('The element\'s [index] in the last observation (from observe, or act\'s fresh one)'),
  }),
  z
    .strictObject({ x: z.number().min(0).max(100_000), y: z.number().min(0).max(100_000) })
    .describe('A point in screen coordinates, the units of the observation\'s Screen line and @(x,y,width,height) bounds'),
]);
export type HostTarget = z.output<typeof HostTarget>;

/** set_permissions entries, strict (the planner's are plain objects). */
const PermissionEntries = z
  .array(z.strictObject({ permission: z.string().min(1).max(200), state: z.enum(['grant', 'deny', 'unset']) }))
  .min(1)
  .max(50);

/** One planner action variant with host targets: same fields and checks, strict. */
function hostVariant(variant: (typeof ACTION_VARIANTS)[number]): z.ZodObject {
  const shape: Record<string, z.ZodType> = {};
  for (const [key, field] of Object.entries(variant.shape) as [string, z.ZodType][]) {
    // An optional target (input_text, swipe, pinch) accepts undefined; a required one does not.
    if (key === 'target' || key === 'to') shape[key] = field.safeParse(undefined).success ? HostTarget.nullable().optional() : HostTarget;
    else if (key === 'permissions') shape[key] = PermissionEntries;
    else shape[key] = field;
  }
  return z.strictObject(shape).describe(variant.description ?? variant.shape.type.value);
}

/**
 * What `act` takes: the planner's action schema (ACTION_VARIANTS, so a new action reaches the host
 * too) with each `target` / `to` an element index or a point, and every object strict.
 */
export const HostAction = z.discriminatedUnion('type', ACTION_VARIANTS.map(hostVariant) as unknown as [z.ZodObject, ...z.ZodObject[]]);
/** A validated host action, before it becomes an ActionIntent. */
export type HostAction = { type: string; target?: HostTarget | null; to?: HostTarget } & Record<string, unknown>;

/** What observe and act return about a screen. */
export const HostObservation = z.object({
  /** Increases with every observation of the session; indices refer to the latest one. */
  seq: z.number().int(),
  foregroundApp: z.string(),
  screen: z.object({ width: z.number(), height: z.number() }).nullable(),
  /** The agent's compact element list: `[12] Button "Sign in" id="login" @(40,900,1000,120)`. */
  elements: z.string(),
  listed: z.number().int(),
  omitted: z.number().int(),
  /**
   * Set when the foreground is outside the session's app (and the user did not allow leaving it):
   * why, and that only `back` or `launch_app` of the session's app is allowed until it is back.
   */
  leftApp: z.string().nullable(),
});
export type HostObservation = z.input<typeof HostObservation>;

/** Whether the screenshot was sent as an image block, and if not why. Null when it was not asked for. */
export const HostScreenshot = z
  .object({ sent: z.boolean(), mimeType: z.string().nullable(), bytes: z.number().int(), note: z.string().nullable() })
  .nullable();
export type HostScreenshot = z.input<typeof HostScreenshot>;

/** What a tool call gives the session manager. */
export interface HostCallContext {
  signal: AbortSignal;
  /** The server's redactor (`ctx.redact`). */
  redact(text: string): string;
  addSecret(value: string): void;
  attachImage(image: ToolImage): void;
  workspace(): Promise<Workspace>;
}

export interface HostSessionsDeps {
  /** The RunService's pool, created on first need; throws once it was released at shutdown. */
  pool(): McpPool;
  /** The user's limits and `mcp.allow` opt-ins (RunService.limits). */
  limits(workspace: Workspace | undefined): Promise<LoadedRunLimits>;
  /** Where the env files' secrets are read from. */
  env: Env;
  inflight: InflightCalls;
  log(line: string): void;
  /** Default HOST_IDLE_TIMEOUT_MS. */
  idleMs?: number;
  /** Default HOST_ACQUIRE_TIMEOUT_MS. */
  acquireTimeoutMs?: number;
  /** `driver.waitForStable` settings for every observation (tests shorten them). */
  stable?: { pollMs?: number; capMs?: number };
  /** Default HOST_CALL_TIMEOUT_MS. */
  callTimeoutMs?: number;
  /** Default HOST_PENDING_WAIT_MS. */
  pendingWaitMs?: number;
  /**
   * Where the devices a secret was typed on are remembered across server restarts
   * (`secretMarksPath`); undefined: in memory only, for the server's life.
   */
  secretMarksFile?: string;
}

export interface AcquireRequest {
  platform?: Platform;
  deviceId?: string;
  app?: string;
  env?: string;
}

interface LastObservation {
  seq: number;
  obs: Observation;
  /** The listed elements by index: what an `index` target may name. */
  listed: ReadonlyMap<number, UiNode>;
}

/** One leased device driven by the host. */
export class HostSession {
  readonly controller = new AbortController();
  last: LastObservation | undefined;
  seq = 0;
  /**
   * A secret was typed on this device, in this session or an earlier one (SecretMarks), and no
   * launch with clearState has wiped it since: observations hide what may show it and send no
   * screenshot (a field may still hold part of it after erase_text; pixels cannot be masked).
   */
  secretOnDevice = false;
  /** Why the foreground is outside the session's app, as the latest observation showed it (see HostObservation.leftApp). */
  leftApp: string | undefined;
  /** A call was cut short (cancelled or over its time limit): the device is reset when it is given back. */
  interrupted = false;
  /** The user allowed any app for a session (`mcp.allow.other_apps`), not only the envs' apps. */
  otherApps = false;
  /** Android: the app the driver's device commands are locked to, and the deep link schemes the lock admits. */
  locked: { appId: string; schemes: Set<string> } | undefined;
  /** The observe or act call running now; one at a time. */
  busy: Promise<unknown> | undefined;
  /** What `busy` is (`act tap`), for messages. */
  calling: string | undefined;
  /**
   * The latest driver call, until it settles: a call cut short stops waiting for its driver call,
   * which may still run. The next call waits for it (HOST_PENDING_WAIT_MS) or is refused.
   */
  pending: { what: string; settled: Promise<void> } | undefined;
  timer: NodeJS.Timeout | undefined;

  constructor(
    readonly id: string,
    /** The pool the driver was leased from; it goes back there. */
    readonly pool: McpPool,
    readonly driver: Driver,
    readonly device: DeviceInfo,
    readonly appIds: readonly string[],
    readonly policy: ActionPolicy,
    readonly env: LoadedEnv | undefined,
    /** Types and scrubs the env's secrets; undefined without an env. */
    readonly secrets: StepSecrets | undefined,
    /** Secret names a `${secrets.name}` placeholder may use. */
    readonly secretNames: readonly string[],
  ) {}

  /** Masks the env's secret values (to their placeholders) in device-side text. */
  scrub(text: string): string {
    return this.secrets ? this.secrets.scrub(text) : text;
  }
}

/** Why `act` did nothing: the call is a tool error. */
export class HostRefusal extends Error {
  override readonly name = 'HostRefusal';
}

/** Host-agent sessions of one server process. See the top of this file. */
export class HostSessions {
  readonly #deps: HostSessionsDeps;
  #session: HostSession | undefined;
  /** Set while an acquire_device call is leasing, so a second one is refused. */
  #acquiring = false;
  #closed = false;
  readonly #ended = new Map<string, string>();
  /**
   * Devices a secret was typed on, by id, with the apps it may be held in (the session's apps), in
   * `secretMarksFile` so a restart does not forget them: later sessions on the device hide what may
   * show it and send no screenshot until a launch with clearState of each of those apps succeeds.
   */
  readonly #marks: SecretMarks;

  constructor(deps: HostSessionsDeps) {
    this.#deps = deps;
    this.#marks = new SecretMarks(deps.secretMarksFile, deps.log);
  }

  get idleMs(): number {
    return this.#deps.idleMs ?? HOST_IDLE_TIMEOUT_MS;
  }

  /** The active session, if any. */
  get active(): HostSession | undefined {
    return this.#session;
  }

  /**
   * Lease a device for the host and start its driver. Refused while a session is active (one at a
   * time), at shutdown, and when every matching device is leased by a run of this server.
   */
  async acquire(req: AcquireRequest, ctx: HostCallContext): Promise<HostSession> {
    if (this.#closed) throw new HostRefusal('the server is shutting down; no device is leased');
    if (this.#session) {
      throw new HostRefusal(
        `host session ${this.#session.id} already holds device ${this.#session.device.id}: one session at a time; ` +
          `use it, or call release_device with session "${this.#session.id}" first`,
      );
    }
    if (this.#acquiring) throw new HostRefusal('another acquire_device call is leasing a device; wait for it');
    this.#acquiring = true;
    try {
      return await this.#acquire(req, ctx);
    } finally {
      this.#acquiring = false;
    }
  }

  async #acquire(req: AcquireRequest, ctx: HostCallContext): Promise<HostSession> {
    if (req.app !== undefined && !APP_ID.test(req.app)) throw new HostRefusal(`app "${req.app}" is not a package name or bundle id`);
    let workspace: Workspace | undefined;
    try {
      workspace = await ctx.workspace();
    } catch (err) {
      if (req.env !== undefined) throw new Error(`env ${req.env}: no workspace: ${messageOf(err)}`);
    }
    const env = await this.#loadEnv(workspace, req.env);
    const { allow, allowOtherApps, source } = await this.#deps.limits(workspace);
    // A session with no app would have no boundary (no app to stay in, nothing locked): only the user's opt-in allows one.
    const appless = allowOtherApps || allow.allowLeaveApp;
    // The platforms the session's app is for; undefined when any device may be leased (the user's opt-in).
    let appPlatforms: Platform[] | undefined;
    if (req.app !== undefined) {
      if (!allowOtherApps) {
        if (isSystemApp(req.app)) throw new HostRefusal(systemAppRefusal(req.app));
        appPlatforms = await this.#appPlatforms(workspace, env, req.app, req.platform);
      }
    } else if (!appless) {
      appPlatforms = envAppPlatforms(env, req.platform);
    }
    const pool = this.#deps.pool();
    const filter = await this.#pick(pool, req, ctx.signal, appPlatforms);
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(this.#deps.acquireTimeoutMs ?? HOST_ACQUIRE_TIMEOUT_MS)]);
    let driver: Driver;
    try {
      driver = await pool.acquire(filter, signal);
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      if (signal.aborted) throw new Error(`no device was leased within ${Math.round((this.#deps.acquireTimeoutMs ?? HOST_ACQUIRE_TIMEOUT_MS) / 1000)} s: ${messageOf(err)}`);
      throw err;
    }
    // The device is leased: whatever goes wrong from here (the call was cancelled meanwhile, the
    // server is closing, a secret cannot be registered), it is given back.
    try {
      ctx.signal.throwIfAborted();
      if (this.#closed) throw new HostRefusal('the server is shutting down; the device was given back');
      const device = driver.device;
      if (appPlatforms && !appPlatforms.includes(device.platform)) {
        const what = req.app !== undefined ? `app "${req.app}" is not the ${device.platform} app of any env of this workspace` : `the session's env names no ${device.platform} app`;
        throw new HostRefusal(`${what}, and the leased device ${device.id} is ${device.platform}; the device was given back`);
      }
      const envApp = env?.app[device.platform];
      const appIds = req.app !== undefined ? [req.app] : envApp && APP_ID.test(envApp) ? [envApp] : [];
      if (appIds.length === 0 && !appless) throw new HostRefusal(`${noAppRefusal(env, device.platform)}; the device was given back`);
      const system = allowOtherApps ? undefined : appIds.find(isSystemApp);
      if (system !== undefined) throw new HostRefusal(`${systemAppRefusal(system)}; the device was given back`);
      let secrets: StepSecrets | undefined;
      const secretNames: string[] = [];
      if (env) {
        for (const name of env.vault.names) {
          let value: string;
          try {
            value = env.vault.resolve(secretPlaceholder(name));
          } catch {
            continue; // Unset: a placeholder for it is refused when it is typed.
          }
          // The server's redactor masks the value everywhere (as for a run) before the name is usable.
          ctx.addSecret(value);
          secretNames.push(name);
        }
        secrets = secretsForStep(env.vault, secretNames);
      }
      const id = `hs-${randomBytes(4).toString('hex')}`;
      const session = new HostSession(id, pool, driver, device, appIds, hostPolicy(appIds, allow), env, secrets, secretNames.sort());
      session.secretOnDevice = (await this.#marks.get(device.id)) !== undefined;
      session.otherApps = allowOtherApps;
      ctx.signal.throwIfAborted();
      if (this.#closed) throw new HostRefusal('the server is shutting down; the device was given back');
      if (appIds[0] !== undefined && device.platform === 'android' && driver.setLockedPackage) {
        // adb commands (launch, stop, clear, permissions, deep links) stay inside the app for the lease.
        driver.setLockedPackage(appIds[0]);
        session.locked = { appId: appIds[0], schemes: new Set() };
      }
      this.#session = session;
      this.#arm(session);
      this.#deps.log(
        `host session ${id} leased ${device.id} (${device.platform}; apps: ${appIds.join(', ') || 'none'}; opt-ins from ${source}` +
          `${session.secretOnDevice ? '; a secret was typed on it earlier' : ''})`,
      );
      return session;
    } catch (err) {
      await pool.release(driver).catch((releaseErr: unknown) => this.#deps.log(`host: giving back ${driver.device.id} failed: ${messageOf(releaseErr)}`));
      throw err;
    }
  }

  /**
   * The platforms whose app some env of the workspace names `app` as: what a session for `app` may
   * lease without the user's `mcp.allow.other_apps`. Refused when no env names it (for `platform`).
   */
  async #appPlatforms(workspace: Workspace | undefined, env: LoadedEnv | undefined, app: string, platform: Platform | undefined): Promise<Platform[]> {
    const apps = await this.#envApps(workspace, env);
    const platforms = (['android', 'ios'] as const).filter((p) => apps[p].has(app));
    const optIn = `a session for any other app needs the user's opt-in, mcp.allow.${OTHER_APPS_KEY} in the user-level config`;
    if (platforms.length === 0) {
      const known = [...new Set([...apps.android, ...apps.ios])];
      throw new HostRefusal(
        `app "${app}" is not the app of any env of this workspace (${known.length ? `their apps: ${known.join(', ')}` : 'no env names an app'}); ` +
          `leave app out for the env's app; ${optIn}`,
      );
    }
    if (platform && !platforms.includes(platform)) {
      throw new HostRefusal(`app "${app}" is not the ${platform} app of any env of this workspace (it is their ${platforms.join(' and ')} app); ${optIn}`);
    }
    return platform ? [platform] : platforms;
  }

  /** The `app:` ids of every env file of the workspace (and of the session's env), per platform. */
  async #envApps(workspace: Workspace | undefined, env: LoadedEnv | undefined): Promise<Record<Platform, Set<string>>> {
    const apps: Record<Platform, Set<string>> = { android: new Set(), ios: new Set() };
    const add = (app: LoadedEnv['app']): void => {
      for (const p of ['android', 'ios'] as const) {
        const id = app[p];
        if (id !== undefined && APP_ID.test(id)) apps[p].add(id);
      }
    };
    if (env) add(env.app);
    if (!workspace) return apps;
    let files: { name: string; file: string }[] = [];
    try {
      files = await listEnvNames(workspace);
    } catch (err) {
      this.#deps.log(`host session: env files not listed: ${messageOf(err)}`);
    }
    for (const { name, file } of files) {
      try {
        await assertRealWithin(workspace.envDir, file, 'env file');
        // Only `app:` is used: no secret is read (processEnv is empty).
        add((await loadEnvFile(file, { name, processEnv: {}, cwd: workspace.root })).app);
      } catch (err) {
        this.#deps.log(`host session: env ${name} not read for its app: ${messageOf(err)}`);
      }
    }
    return apps;
  }

  /** The env whose secrets act may type: the one named, else the workspace's default when there is one. */
  async #loadEnv(workspace: Workspace | undefined, name: string | undefined): Promise<LoadedEnv | undefined> {
    if (!workspace) return undefined;
    try {
      const env = await resolveEnv(workspace, name, { processEnv: this.#deps.env, cwd: workspace.root });
      return env.name === 'none' ? undefined : env;
    } catch (err) {
      // A named env must load; without a name the session simply has no env (placeholders refused).
      if (name !== undefined) throw err;
      this.#deps.log(`host session: no env loaded: ${messageOf(err)}`);
      return undefined;
    }
  }

  /**
   * The pool filter for this request: a matching device that no run of this server leases, by id
   * (when one is ready), so the acquire does not queue behind a run. Refused when every matching
   * device is leased by a run. Devices locked by another process are not visible here: the
   * acquire then waits for them, bounded by HOST_ACQUIRE_TIMEOUT_MS. With `appPlatforms`, only
   * devices of those platforms match (the platforms the session's app is for).
   */
  async #pick(pool: McpPool, req: AcquireRequest, signal: AbortSignal, appPlatforms?: readonly Platform[]): Promise<DeviceFilter> {
    const platform = req.platform ?? (appPlatforms?.length === 1 ? appPlatforms[0] : undefined);
    const filter: DeviceFilter = { ...(platform ? { platform } : {}), ...(req.deviceId ? { id: req.deviceId } : {}) };
    const devices = await untilAborted(pool.list(), signal);
    const named = devices.filter((d) => (!req.platform || d.platform === req.platform) && (!req.deviceId || d.id === req.deviceId));
    const matching = named.filter((d) => !appPlatforms || appPlatforms.includes(d.platform));
    if (matching.length === 0) {
      if (named.length > 0 && appPlatforms) {
        const what = req.app !== undefined
          ? `app "${req.app}" is the ${appPlatforms.join(' and ')} app of this workspace's envs`
          : `the session's env names only ${appPlatforms.length === 1 ? `an ${appPlatforms[0]}` : 'an android and an ios'} app (its app:)`;
        throw new HostRefusal(
          `${what}, and ${req.deviceId ? `device ${req.deviceId} is ${named[0]!.platform}` : `no ${appPlatforms.join(' or ')} device is connected`}`,
        );
      }
      throw new HostRefusal(
        req.deviceId
          ? `device ${req.deviceId} is not connected${req.platform ? ` as an ${req.platform} device` : ''}; list_devices shows the devices`
          : `no ${platform ?? ''}${platform ? ' ' : ''}device is connected; start an emulator or simulator, or plug one in (diagnose says what is missing)`,
      );
    }
    const leased = new Set(pool.leased?.() ?? []);
    const free = matching.filter((d) => !leased.has(d.id));
    if (free.length === 0) {
      const which = matching.length === 1 ? `device ${matching[0]!.id} is` : `every matching device (${matching.map((d) => d.id).join(', ')}) is`;
      throw new HostRefusal(`${which} in use by a run of this server; wait for the run to end (get_run) or stop it (stop_run), then acquire again`);
    }
    const ready = free.find((d) => (d.state ?? 'ready') === 'ready');
    // None ready: the pool waits for a booting one, or says why none can be used.
    return ready ? { ...filter, id: ready.id } : filter;
  }

  /** The session `id`, or a refusal saying it ended and why. */
  get(id: string): HostSession {
    const session = this.#session;
    if (session && session.id === id) return session;
    const ended = this.#ended.get(id);
    if (ended !== undefined) throw new HostRefusal(`host session ${id} has ended (${ended}); call acquire_device for a new one`);
    throw new HostRefusal(`no host session ${id}; call acquire_device first`);
  }

  /** Release the session's device. Resolves once the device is given back; idempotent for a known session. */
  async release(id: string, reason = 'released by release_device'): Promise<{ deviceId: string | null; alreadyEnded: string | null }> {
    const session = this.#session;
    if (!session || session.id !== id) {
      const ended = this.#ended.get(id);
      if (ended !== undefined) return { deviceId: null, alreadyEnded: ended };
      throw new HostRefusal(`no host session ${id}`);
    }
    await this.#end(session, reason);
    return { deviceId: session.device.id, alreadyEnded: null };
  }

  /**
   * Shutdown: end the session (its call in flight is aborted first) and give its device back.
   * Tracked in `inflight`; resolves when done, never rejects. Later acquires are refused.
   */
  close(reason: string): Promise<void> {
    this.#closed = true;
    const session = this.#session;
    if (!session) return Promise.resolve();
    return this.#deps.inflight.track(this.#end(session, reason));
  }

  /** Take an observation, with the screenshot unless `includeScreenshot` is false. */
  observe(session: HostSession, includeScreenshot: boolean, ctx: HostCallContext): Promise<{ observation: HostObservation; screenshot: HostScreenshot }> {
    return this.#call(session, ctx, 'observe', async (signal) => {
      const obs = await this.#stable(session, signal);
      const { observation, masked } = this.#record(session, obs, ctx.redact);
      return { observation, screenshot: includeScreenshot ? this.#screenshot(session, obs, masked, ctx) : null };
    });
  }

  /**
   * Perform one action. Refused (HostRefusal, nothing performed) when the action is invalid, the
   * policy refuses it, or an index is not in the last observation; then, judged on a fresh
   * observation taken first: when the foreground is outside the session's app and the action is
   * not `back` or `launch_app` of the app, a system dialog is in front and the action is not one
   * it allows, an index is no longer on the screen, a point of the action lies in the system bars,
   * or a placeholder cannot be typed (not set, no env, the app not in front, a URL bar). A device
   * error stops the action's remaining device actions and is reported in `error`. Either way a
   * fresh observation follows.
   */
  act(
    session: HostSession,
    action: HostAction,
    includeScreenshot: boolean,
    ctx: HostCallContext,
  ): Promise<{ action: string; performed: string[]; error: string | null; observation: HostObservation; screenshot: HostScreenshot }> {
    return this.#call(session, ctx, `act ${action.type}`, async (signal) => {
      const { intent, targets } = toIntent(action);
      const platform = session.device.platform;
      // Wiping the session's own app is how a secret's mark goes: allowed without the clear_state opt-in once one was typed.
      const wipe = session.secretOnDevice && intent.type === 'launch_app' && intent.clearState === true && session.appIds.includes(intent.appId);
      const violation = policyViolation(intent, wipe ? { ...session.policy, allowClearState: true } : session.policy);
      if (violation !== undefined) {
        throw new HostRefusal(
          `refused by policy: ${violation} (this session's apps: ${session.appIds.join(', ') || 'none'}; ` +
            `actions beyond them need the user's opt-in under mcp.allow in the user-level config: ${Object.keys(HOST_ALLOW_KEYS).join(', ')})`,
        );
      }
      const last = listedIn(session, targets);
      // Everything from here is judged on the screen as it is now, before anything is performed:
      // the last observation may be stale, or there may be none yet.
      const actOn = await this.#device(session, (s) => session.driver.observe(s), signal);
      session.leftApp = outsideApp(session, actOn);
      if (session.leftApp !== undefined && intent.type !== 'back' && !(intent.type === 'launch_app' && session.appIds.includes(intent.appId))) {
        throw new HostRefusal(`${session.scrub(session.leftApp)}; ${intent.type} was not performed (staying outside the app needs the user's opt-in, mcp.allow.leave_app)`);
      }
      const dialog = systemDialogRefusal(session, intent.type, actOn.foregroundApp);
      if (dialog !== undefined) throw new HostRefusal(dialog);
      const bars = session.policy.allowLeaveApp ? undefined : systemBars(actOn, platform);
      const groundings = groundTargets(session, targets, last, actOn, bars);
      let steps: StepAction[];
      try {
        steps = intentToAction(intent, groundings, actOn);
      } catch (err) {
        throw new HostRefusal(session.scrub(messageOf(err)));
      }
      checkSystemBars(steps, actOn, session.policy, platform);
      // Resolve every placeholder before anything reaches the device: one that cannot be typed is a refusal.
      const field = intent.type === 'input_text' ? fieldOf(groundings[0], actOn, platform) : undefined;
      const sends = steps.map((step) => (step.type === 'wait' ? { send: step, secret: false } : this.#resolve(session, step, actOn, field)));
      const performed: string[] = [];
      let error: string | null = null;
      for (const [i, { send, secret }] of sends.entries()) {
        try {
          signal.throwIfAborted();
          if (send.type === 'wait') await sleep(send.ms, undefined, { signal });
          else {
            if (secret) {
              // A device action before it (the tap that focuses the field) may have brought another app to the front.
              const front = i > 0 ? (await this.#device(session, (s) => session.driver.observe(s), signal)).foregroundApp : actOn.foregroundApp;
              if (!session.appIds.includes(front)) {
                const now = front ? JSON.stringify(front) : 'an unknown app';
                error = ctx.redact(session.scrub(`the secret was not typed: ${now} came to the foreground after ${performed.at(-1) ?? 'the observation'}, and secrets are typed only into the session's app`));
                break;
              }
              // Marked before it is typed (in the marks file too): a crash right after cannot forget it.
              await this.#marks.add(session.device.id, session.appIds);
              session.secretOnDevice = true;
            }
            if (send.type === 'deep_link') admitScheme(session, send.url);
            await this.#device(session, (s) => session.driver.perform(send, s), signal);
            if (send.type === 'launch_app' && send.clearState) await this.#wiped(session, send.appId);
          }
          performed.push(describeAction(steps[i]!));
        } catch (err) {
          if (signal.aborted) throw err;
          // A driver error may echo what it was sent: the env's secrets are masked, then the server's.
          error = ctx.redact(session.scrub(messageOf(err)));
          break;
        }
      }
      const obs = await this.#stable(session, signal);
      const { observation, masked } = this.#record(session, obs, ctx.redact);
      return { action: intent.type, performed, error, observation, screenshot: includeScreenshot ? this.#screenshot(session, obs, masked, ctx) : null };
    });
  }

  /**
   * Run one observe or act call: one at a time per session, the idle timer paused meanwhile, cut
   * short after `callTimeoutMs` (HOST_CALL_TIMEOUT_MS) so a device that stops answering frees the
   * session. A call cut short marks the session interrupted: its device is reset when given back.
   * The driver call it was waiting for may still run: the next call waits for it first (#settle).
   */
  async #call<T>(session: HostSession, ctx: HostCallContext, what: string, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (session.busy) throw new HostRefusal(`host session ${session.id} is busy with another observe or act call; wait for it`);
    const limitMs = this.#deps.callTimeoutMs ?? HOST_CALL_TIMEOUT_MS;
    const timeout = AbortSignal.timeout(limitMs);
    const signal = AbortSignal.any([ctx.signal, session.controller.signal, timeout]);
    clearTimeout(session.timer);
    session.calling = what;
    const call = this.#settle(session, signal).then(() => fn(signal));
    session.busy = call;
    try {
      return await call;
    } catch (err) {
      if (signal.aborted) session.interrupted = true;
      if (timeout.aborted && !ctx.signal.aborted && !session.controller.signal.aborted) {
        const limit = limitMs < 1000 ? `${limitMs} ms` : `${Math.round(limitMs / 1000)} s`;
        throw new Error(
          `${what} did not finish within ${limit} and was cancelled (the device or its driver is not answering); ` +
            `the session can be used again (observe) once the device answers, or release_device gives the device back and resets it`,
        );
      }
      throw err;
    } finally {
      session.busy = undefined;
      session.calling = undefined;
      if (this.#session === session) this.#arm(session);
    }
  }

  /**
   * Wait, at most `pendingWaitMs` (HOST_PENDING_WAIT_MS), for a driver call an earlier call left
   * running when it was cut short. Refused when it still runs: the device is still doing it.
   */
  async #settle(session: HostSession, signal: AbortSignal): Promise<void> {
    const pending = session.pending;
    if (!pending) return;
    const stop = new AbortController();
    let settled: boolean;
    try {
      settled = await Promise.race([
        pending.settled.then(() => true),
        sleep(this.#deps.pendingWaitMs ?? HOST_PENDING_WAIT_MS, false, { signal: AbortSignal.any([signal, stop.signal]) }),
      ]);
    } finally {
      stop.abort();
    }
    if (!settled && session.pending === pending) {
      throw new HostRefusal(
        `the previous action is still running on the device (${pending.what} was cut short, but its driver call has not returned); ` +
          'nothing was done: try again in a moment, or release_device gives the device back and resets it',
      );
    }
  }

  /** A driver call of the session's call, tracked in `session.pending` until it settles (it may outlive the call). */
  #device<T>(session: HostSession, run: (signal: AbortSignal) => Promise<T>, signal: AbortSignal): Promise<T> {
    signal.throwIfAborted();
    let call: Promise<T>;
    try {
      call = run(signal);
    } catch (err) {
      return Promise.reject(err);
    }
    const pending = { what: session.calling ?? 'a call', settled: call.then(() => undefined, () => undefined) };
    session.pending = pending;
    void pending.settled.then(() => {
      if (session.pending === pending) session.pending = undefined;
    });
    return untilAborted(call, signal);
  }

  #arm(session: HostSession): void {
    clearTimeout(session.timer);
    session.timer = setTimeout(() => {
      if (this.#session !== session || session.busy) return;
      const minutes = this.idleMs / 60_000;
      void this.#deps.inflight.track(this.#end(session, `idle for ${minutes >= 1 ? `${Math.round(minutes)} min` : `${this.idleMs} ms`}`));
    }, this.idleMs);
    session.timer.unref();
  }

  /**
   * End `session`: abort its call, wait for it, give the device back. It is reset (the session's
   * apps stopped, the home screen) when a call was cut short (its driver call may still run) or a
   * secret is still on it.
   */
  async #end(session: HostSession, reason: string): Promise<void> {
    if (this.#session === session) this.#session = undefined;
    if (this.#ended.has(session.id)) return;
    this.#ended.set(session.id, reason);
    while (this.#ended.size > MAX_ENDED_SESSIONS) this.#ended.delete(this.#ended.keys().next().value!);
    clearTimeout(session.timer);
    const interrupted = session.busy !== undefined || session.interrupted || session.pending !== undefined;
    session.controller.abort(new Error(`host session ended: ${reason}`));
    await session.busy?.catch(() => undefined);
    const reset = interrupted || session.secretOnDevice;
    try {
      await session.pool.release(session.driver, reset ? { reset: true } : undefined);
      this.#deps.log(`host session ${session.id} released ${session.device.id}${reset ? ' (reset)' : ''}: ${reason}`);
    } catch (err) {
      this.#deps.log(`host session ${session.id}: releasing ${session.device.id} failed: ${messageOf(err)}`);
    }
  }

  #stable(session: HostSession, signal: AbortSignal): Promise<Observation> {
    return this.#device(session, (s) => session.driver.waitForStable({ ...this.#deps.stable, signal: s }), signal);
  }

  /**
   * Format `obs` as the agent's element list and make it the session's last observation. On a
   * device a secret was typed on, what may show it is HIDDEN_TEXT (hideText; the list's indices
   * still name the real nodes). Also judges whether the session has left its app.
   */
  #record(session: HostSession, obs: Observation, redact: (text: string) => string): { observation: HostObservation; masked: boolean } {
    let masked = false;
    const scrub = (text: string): string => {
      const out = redact(session.scrub(text));
      if (out !== text) masked = true;
      return out;
    };
    const platform = session.device.platform;
    const shown = session.secretOnDevice ? { ...obs, hierarchy: obs.hierarchy.map((n) => hideText(n, platform)) } : obs;
    const formatted = formatObservation(shown, { mode: 'grounder', scrub, platform });
    const byIndex = new Map(obs.hierarchy.map((n) => [n.index, n]));
    const listed = new Map([...formatted.listed.keys()].flatMap((i) => (byIndex.has(i) ? [[i, byIndex.get(i)!] as const] : [])));
    const seq = ++session.seq;
    session.last = { seq, obs, listed };
    session.leftApp = outsideApp(session, obs);
    const screen = screenSize(obs);
    return {
      observation: {
        seq,
        foregroundApp: scrub(obs.foregroundApp),
        screen: screen ? { width: screen.width, height: screen.height } : null,
        elements: formatted.text,
        listed: listed.size,
        omitted: formatted.omitted,
        leftApp: session.leftApp === undefined ? null : scrub(session.leftApp),
      },
      masked,
    };
  }

  /** Attach the screenshot unless a secret may be on it, or it is too big or not an image. */
  #screenshot(session: HostSession, obs: Observation, masked: boolean, ctx: HostCallContext): HostScreenshot {
    const bytes = obs.screenshot.byteLength;
    const mimeType = imageType(obs.screenshot);
    const withheld = (note: string): HostScreenshot => ({ sent: false, mimeType: mimeType ?? null, bytes, note });
    if (session.secretOnDevice) {
      return withheld(
        'a secret was typed on this device (in this session or an earlier one), so no screenshot is sent until launch_app with clearState ' +
          'of the session\'s app wipes it (pixels cannot be masked)',
      );
    }
    if (masked) return withheld('the screen shows a secret value (masked in the element list), so its screenshot is not sent');
    if (!mimeType) return withheld('the screenshot is not a PNG or JPEG');
    if (bytes > MAX_HOST_SCREENSHOT_BYTES) return withheld(`the screenshot is ${bytes} bytes, over the ${MAX_HOST_SCREENSHOT_BYTES} byte limit`);
    ctx.attachImage({ data: obs.screenshot, mimeType });
    return { sent: true, mimeType, bytes, note: null };
  }

  /**
   * The action as the driver gets it: `${secrets.x}` placeholders in typed text resolved from the
   * session's env vault, as the runner does (secretsForStep), and whether it carries a secret.
   * Refused: a placeholder in a deep link (a url leaves the app: the browser, server logs), and one
   * typed without an env, for a secret that is not set, while the foreground (`actOn`) is not the
   * session's app, or into a field that looks like a URL bar or search field (`field`, see
   * looksLikeUrlBar: what is typed there leaves the app like a deep link).
   */
  #resolve(session: HostSession, action: DriverAction, actOn: Observation, field: UiNode | undefined): { send: DriverAction; secret: boolean } {
    if (action.type === 'deep_link' && action.url.includes('${secrets.')) {
      throw new HostRefusal(
        'a deep_link url may not hold ${secrets.*} placeholders in host-agent mode (a url leaves the app: the browser, history, server logs); ' +
          'type the secret into the app\'s field with input_text instead',
      );
    }
    if (action.type !== 'input_text' || !action.text.includes('${secrets.')) return { send: action, secret: false };
    if (!session.secrets) {
      throw new HostRefusal(
        'this session has no env, so ${secrets.*} placeholders cannot be typed: acquire_device with env set (the workspace env whose secrets to use)',
      );
    }
    const front = actOn.foregroundApp;
    if (!session.appIds.includes(front)) {
      throw new HostRefusal(
        `\${secrets.*} placeholders are typed only while the session's app (${session.appIds.join(' or ') || 'none'}) is in the foreground, ` +
          `and ${front ? session.scrub(JSON.stringify(front)) : 'an unknown app'} is; nothing was typed`,
      );
    }
    if (field && looksLikeUrlBar(field)) {
      const shown = session.secretOnDevice ? hideText(field, session.device.platform) : field;
      throw new HostRefusal(
        `\${secrets.*} placeholders are not typed into ${session.scrub(formatNode(shown, 'grounder', (s) => s))}: it looks like a URL bar or search ` +
          'field, where a secret leaves the app as in a deep link (history, suggestions, server logs); nothing was typed',
      );
    }
    let resolved: string;
    try {
      resolved = session.secrets.resolve(action.text);
    } catch (err) {
      throw new HostRefusal(`${session.scrub(messageOf(err))} (secrets of env ${session.env?.name ?? '?'}: ${session.secretNames.join(', ') || 'none set'})`);
    }
    return { send: { ...action, text: resolved }, secret: resolved !== action.text };
  }

  /** A launch of `appId` with clearState succeeded: once every app the secret may be in was wiped, the device's mark goes. */
  async #wiped(session: HostSession, appId: string): Promise<void> {
    if (await this.#marks.wiped(session.device.id, appId)) return;
    if (!session.secretOnDevice) return;
    session.secretOnDevice = false;
    this.#deps.log(`host session ${session.id}: launch_app with clearState wiped ${appId}; ${session.device.id} no longer holds a typed secret`);
  }
}

/**
 * `n` as an observation of a device a secret was typed on shows it. A field that takes typed text
 * shows HIDDEN_TEXT for its text, label and hint (it may hold part of the secret after
 * erase_text), and so does any node whose text or label is 1 or 2 characters for both (a PIN or
 * one-time-code box shows a digit each, a password reveal a character).
 */
export function hideText(n: UiNode, platform: Platform): UiNode {
  const entry = isTextEntry(n, platform);
  const short = (s: string | undefined): boolean => s !== undefined && [...s].length <= 2;
  if (!entry && !short(n.text) && !short(n.label)) return n;
  return {
    ...n,
    ...(n.text ? { text: HIDDEN_TEXT } : {}),
    ...(n.label ? { label: HIDDEN_TEXT } : {}),
    ...(entry && n.hint ? { hint: HIDDEN_TEXT } : {}),
  };
}

/**
 * The session's last observation, when a target names an element of it: each index must be listed
 * there. Refused when there is none yet, or an index is not listed.
 */
function listedIn(session: HostSession, targets: readonly HostTarget[]): LastObservation | undefined {
  const last = session.last;
  if (!targets.some((t) => 'index' in t)) return last;
  if (!last) throw new HostRefusal('no observation yet: call observe, then name an element by its [index]');
  for (const t of targets) {
    if ('index' in t && !last.listed.has(t.index)) {
      throw new HostRefusal(`element [${t.index}] is not listed in the last observation (#${last.seq}); use an index it lists, a point, or observe again`);
    }
  }
  return last;
}

/**
 * Groundings for the action's targets, in targetsOf order, on `actOn` (the fresh observation). An
 * index (listed in `last`) is checked on it (validateTarget): found in place or moved, the action
 * uses where it is now; gone or ambiguous, it is refused. With `bars`, an element whose tap point
 * is in a system bar but that reaches out of it is acted on in its part outside the bars.
 */
function groundTargets(
  session: HostSession,
  targets: readonly HostTarget[],
  last: LastObservation | undefined,
  actOn: Observation,
  bars: SystemBars | undefined,
): TargetGrounding[] {
  const screen = screenSize(actOn);
  return targets.map((t): TargetGrounding => {
    if ('index' in t) {
      const node = last!.listed.get(t.index)!;
      const v = validateTarget(node, last!.obs, actOn);
      if (v.status === 'missing') {
        const shown = session.secretOnDevice ? hideText(node, session.device.platform) : node;
        throw new HostRefusal(
          `element ${session.scrub(formatNode(shown, 'grounder', (s) => s))} is no longer on the screen as observation #${last!.seq} showed it ` +
            `(${session.scrub(v.reason)}); nothing was done: observe again`,
        );
      }
      try {
        const g = toGrounding({ reason: 'host index', result: { status: 'index', index: v.node.index } }, actOn, new Map([[v.node.index, v.node]]));
        if (g.kind !== 'element') throw new Error(`element [${t.index}] could not be resolved`);
        return { kind: 'planner-index', point: bars ? intoSafeArea(g.point, g.node.bounds, bars) : g.point, index: g.index, node: g.node };
      } catch (err) {
        throw new HostRefusal(session.scrub(messageOf(err)));
      }
    }
    if (screen && (t.x >= screen.width || t.y >= screen.height)) {
      throw new HostRefusal(`point (${t.x}, ${t.y}) is outside the ${screen.width}x${screen.height} screen`);
    }
    const normalized = screen
      ? { x: Math.round((t.x / screen.width) * NORMALIZED_MAX), y: Math.round((t.y / screen.height) * NORMALIZED_MAX) }
      : { x: 0, y: 0 };
    return { kind: 'point', point: { x: t.x, y: t.y }, normalized, reason: 'host point' };
  });
}

const inside = (p: Point, b: UiNode['bounds']): boolean => p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;

/**
 * The field input_text types into, as far as `obs` shows it: the element its target names, the
 * deepest field under its target point, or, without a target, the focused field.
 */
function fieldOf(g: TargetGrounding | undefined, obs: Observation, platform: Platform): UiNode | undefined {
  if (g && (g.kind === 'planner-index' || g.kind === 'element')) return g.node;
  const fields = obs.hierarchy.filter((n) => isTextEntry(n, platform));
  if (g?.kind === 'point') return fields.filter((n) => inside(g.point, n.bounds)).pop();
  return fields.find((n) => n.focused);
}

/** Why `type` is not performed while a system dialog (HOST_SYSTEM_PACKAGES) is in front, or undefined. */
function systemDialogRefusal(session: HostSession, type: string, front: string): string | undefined {
  if (!HOST_SYSTEM_PACKAGES.includes(front) || session.appIds.includes(front)) return undefined;
  if (PERMISSION_PACKAGES.includes(front) && !session.policy.allowSetPermissions && type !== 'back') {
    return (
      `a permission prompt (${front}) is in the foreground: without the user's opt-in, mcp.allow.set_permissions, only back (which dismisses ` +
      `it, denying the permission) is performed on it; ${type} was not performed`
    );
  }
  if (!session.policy.allowLeaveApp && !SYSTEM_DIALOG_ACTIONS.includes(type)) {
    return `a system dialog (${front}) is in the foreground: only ${SYSTEM_DIALOG_ACTIONS.join(' and ')} are performed on it; ${type} was not performed`;
  }
  return undefined;
}

/**
 * Why `obs` is outside the session's app, or undefined when it is not (or it is not judged: the
 * user allowed leaving the app, or the session has no app, which only their opt-in allows). The
 * session's apps and HOST_SYSTEM_PACKAGES (permission and install prompts, system dialogs) are inside.
 */
function outsideApp(session: HostSession, obs: Observation): string | undefined {
  if (session.policy.allowLeaveApp || session.appIds.length === 0) return undefined;
  const front = obs.foregroundApp;
  if (front && (session.appIds.includes(front) || HOST_SYSTEM_PACKAGES.includes(front))) return undefined;
  const apps = session.appIds.join(' or ');
  const what = front ? `${JSON.stringify(front)} is in the foreground` : 'the foreground app is unknown (the home screen, or an app this driver did not launch)';
  return `the session has left its app: ${what}, not ${apps}; only back, or launch_app of ${apps}, may follow until it is back`;
}

/** Without `app`, the session's app is its env's: the platforms the env names a (non-system) app for, or a refusal. */
function envAppPlatforms(env: LoadedEnv | undefined, platform: Platform | undefined): Platform[] {
  const apps = env?.app ?? {};
  const named = (['android', 'ios'] as const).filter((p) => (platform === undefined || p === platform) && apps[p] !== undefined && APP_ID.test(apps[p]));
  if (named.length === 0) throw new HostRefusal(noAppRefusal(env, platform));
  const usable = named.filter((p) => !isSystemApp(apps[p]!));
  if (usable.length === 0) throw new HostRefusal(systemAppRefusal(apps[named[0]!]!));
  return usable;
}

/** Why a session without `app` has no app. */
function noAppRefusal(env: LoadedEnv | undefined, platform: Platform | undefined): string {
  const which = platform ?? 'android or ios';
  const why = env
    ? `env ${env.name} names no ${which} app (app: in its env file)`
    : 'no env of this workspace was loaded, so none names the app';
  return (
    `acquire_device needs the app the session is for, and ${why}; name it with app (one of the workspace envs' app: ids), or set env to an ` +
    `env that names one; a session with no app has nothing to stay in, so it needs the user's opt-in, mcp.allow.${OTHER_APPS_KEY} or ` +
    'mcp.allow.leave_app in the user-level config'
  );
}

/** Why a system app or browser is not a session's app. */
function systemAppRefusal(app: string): string {
  return (
    `app "${app}" is a system app or browser: it is never a session's app without the user's opt-in, mcp.allow.${OTHER_APPS_KEY} ` +
    'in the user-level config, even when a workspace env names it (env files come with the workspace)'
  );
}

type Edge = 'top' | 'bottom' | 'left' | 'right';

/** Where the system bars are on a screen: points past a band's line are in that bar. */
export interface SystemBars {
  /** Points with y below this are in the status bar. */
  top: number;
  /** Points with y at or past this are in the navigation bar or home indicator. */
  bottom: number;
  /** Android in landscape: points with x below `left`, or at or past `right`, are in a side navigation bar; else 0 and the width. */
  left: number;
  right: number;
  /** How each line was found, for messages. */
  how: Record<Edge, string>;
}

/** Android resource ids (package part removed) of the status and navigation bar views an app's window or System UI shows. */
const STATUS_BAR_ID = /^(statusBarBackground|status_bar|status_bar_container)$/;
const NAV_BAR_ID = /^(navigationBarBackground|navigation_bar|navigation_bar_frame|navigation_bar_view)$/;
/** iOS: XCUIElementTypeStatusBar (25), as the hierarchy parser names an unmapped type. */
const IOS_STATUS_BAR_ROLE = /^(status_bar|element_25)$/;

/**
 * The system bars of `obs`'s screen, or undefined when its size is unknown. Each bar the
 * observation shows is taken from it: Android's status bar and navigation bar views
 * (`statusBarBackground`, `navigationBarBackground`, System UI's `status_bar`, ...) and iOS's
 * status bar element. A bar it does not show is estimated: STATUS_BAR_BAND of the height at the top,
 * NAV_BAR_BAND at the bottom, and on Android in landscape (width over height) SIDE_NAV_BAR_BAND of
 * the width at each side, each at least MIN_BAR_BAND and at most a quarter of the screen.
 */
export function systemBars(obs: Observation, platform: Platform): SystemBars | undefined {
  const screen = screenSize(obs);
  if (!screen) return undefined;
  const { width, height } = screen;
  const band = (share: number, size: number): number => Math.round(Math.min(size / 4, Math.max(share * size, MIN_BAR_BAND)));
  const estimated = (share: number, of: string): string => `${share * 100}% of the screen ${of}, at least ${MIN_BAR_BAND}: the observation shows no such bar`;
  const shown = obs.hierarchy.filter((n) => n.bounds.width > 0 && n.bounds.height > 0 && n.visibleToUser !== false);
  const named = (n: UiNode): string => (n.id ? `"${n.id}"` : n.role);
  const bars: SystemBars = {
    top: band(STATUS_BAR_BAND, height),
    bottom: height - band(NAV_BAR_BAND, height),
    left: 0,
    right: width,
    how: { top: estimated(STATUS_BAR_BAND, 'height'), bottom: estimated(NAV_BAR_BAND, 'height'), left: '', right: '' },
  };
  const status = shown.filter((n) => (platform === 'ios' ? IOS_STATUS_BAR_ROLE.test(n.role) : STATUS_BAR_ID.test(n.id ?? '')) && n.bounds.y <= 1 && n.bounds.width >= width / 2);
  if (status.length) {
    const n = status.reduce((a, b) => (b.bounds.y + b.bounds.height > a.bounds.y + a.bounds.height ? b : a));
    bars.top = n.bounds.y + n.bounds.height;
    bars.how.top = `the status bar ${named(n)} the observation shows`;
  }
  if (platform !== 'android') return bars;
  const nav = shown.filter((n) => NAV_BAR_ID.test(n.id ?? ''));
  const atBottom = nav.filter((n) => n.bounds.y + n.bounds.height >= height - 1 && n.bounds.width >= width / 2);
  if (atBottom.length) {
    const n = atBottom.reduce((a, b) => (b.bounds.y < a.bounds.y ? b : a));
    bars.bottom = n.bounds.y;
    bars.how.bottom = `the navigation bar ${named(n)} the observation shows`;
  }
  if (width <= height) return bars;
  const atRight = nav.filter((n) => n.bounds.x + n.bounds.width >= width - 1 && n.bounds.height >= height / 2 && n.bounds.x > width / 2);
  const atLeft = nav.filter((n) => n.bounds.x <= 1 && n.bounds.height >= height / 2 && n.bounds.x + n.bounds.width < width / 2);
  if (atRight.length || atLeft.length) {
    for (const n of atRight) {
      bars.right = Math.min(bars.right, n.bounds.x);
      bars.how.right = `the navigation bar ${named(n)} the observation shows`;
    }
    for (const n of atLeft) {
      bars.left = Math.max(bars.left, n.bounds.x + n.bounds.width);
      bars.how.left = `the navigation bar ${named(n)} the observation shows`;
    }
  } else if (!atBottom.length) {
    // Landscape, and no navigation bar shown: a phone's 3-button bar may be at either side.
    bars.left = band(SIDE_NAV_BAR_BAND, width);
    bars.right = width - bars.left;
    bars.how.left = bars.how.right = `${SIDE_NAV_BAR_BAND * 100}% of the screen width (landscape), at least ${MIN_BAR_BAND}: the observation shows no navigation bar`;
  }
  return bars;
}

/** The bar `p` is in, or undefined. */
function barAt(p: Point, bars: SystemBars): Edge | undefined {
  if (p.y < bars.top) return 'top';
  if (p.y >= bars.bottom) return 'bottom';
  if (p.x < bars.left) return 'left';
  if (p.x >= bars.right) return 'right';
  return undefined;
}

/**
 * `p` moved into the part of `bounds` outside the system bars, when it is in a bar and that part is
 * at least 4 units each way (the middle of the part, on each axis `p` is outside it); else `p`.
 */
export function intoSafeArea(p: Point, bounds: UiNode['bounds'], bars: SystemBars): Point {
  if (barAt(p, bars) === undefined) return p;
  const x0 = Math.max(bounds.x, bars.left);
  const x1 = Math.min(bounds.x + bounds.width, bars.right);
  const y0 = Math.max(bounds.y, bars.top);
  const y1 = Math.min(bounds.y + bounds.height, bars.bottom);
  if (x1 - x0 < 4 || y1 - y0 < 4) return p;
  return { x: p.x >= x0 && p.x < x1 ? p.x : Math.round((x0 + x1) / 2), y: p.y >= y0 && p.y < y1 ? p.y : Math.round((y0 + y1) / 2) };
}

/**
 * Where a pinch's two fingers go: on a horizontal line through the centre, up to 90% of the way to
 * the nearest edge (at least 20 units), as the Android driver places them. (XCUITest pinches the
 * element under the centre, inside it.)
 */
function pinchFingers(center: Point, screen: { width: number; height: number }): Point[] {
  const r = Math.max(20, 0.9 * Math.min(center.x, screen.width - center.x - 1, center.y, screen.height - center.y - 1));
  return [{ x: center.x - r, y: center.y }, { x: center.x + r, y: center.y }];
}

/** Every point a device action touches first: a tap's or long press's, a swipe's or drag's start, a pinch's centre and fingers. */
function touchPoints(step: StepAction, screen: { width: number; height: number }): { what: string; point: Point }[] {
  switch (step.type) {
    case 'tap': return [{ what: (step.repeat ?? 1) > 1 ? `a tap (x${step.repeat})` : 'a tap', point: step.target }];
    case 'long_press': return [{ what: 'a long press', point: step.target }];
    case 'swipe': case 'drag': return [{ what: `a ${step.type} starting`, point: step.from }];
    case 'pinch': return [{ what: 'a pinch centred', point: step.center }, ...pinchFingers(step.center, screen).map((point) => ({ what: 'a pinch finger', point }))];
    default: return [];
  }
}

/**
 * Refuse an action any of whose touch points (touchPoints: taps, long presses, the start of a
 * swipe or drag, a pinch's centre and fingers; input_text's tap on its field) lies in the system
 * bars (systemBars): from there the system opens the notification shade or quick settings, or goes
 * home or to the app switcher, outside the app. Allowed with the user's leave_app opt-in.
 */
export function checkSystemBars(steps: readonly StepAction[], obs: Observation, policy: ActionPolicy, platform: Platform): void {
  if (policy.allowLeaveApp) return;
  const touches = steps.flatMap((s) => touchPoints(s, screenSize(obs) ?? { width: 0, height: 0 }));
  if (touches.length === 0) return;
  const bars = systemBars(obs, platform);
  if (!bars) throw new HostRefusal(`the screen size is unknown, so ${touches[0]!.what} cannot be checked against the system bars; observe again`);
  const optIn = 'nothing was done; act inside the app\'s content (leaving the app needs the user\'s opt-in, mcp.allow.leave_app)';
  for (const { what, point } of touches) {
    const edge = barAt(point, bars);
    if (edge === undefined) continue;
    const at = `${what} at (${Math.round(point.x)}, ${Math.round(point.y)})`;
    const where =
      edge === 'top' ? `the status bar (above y=${bars.top}: ${bars.how.top}), where a drag opens the notification shade or quick settings`
      : edge === 'bottom' ? `the navigation bar or home indicator (from y=${bars.bottom}: ${bars.how.bottom}), where a touch goes home or to the app switcher`
      : edge === 'left' ? `the navigation bar (left of x=${bars.left}: ${bars.how.left}), where a touch goes home or to the app switcher`
      : `the navigation bar (from x=${bars.right}: ${bars.how.right}), where a touch goes home or to the app switcher`;
    throw new HostRefusal(`${at} is in ${where}; ${optIn}`);
  }
}

/**
 * Android: let the driver's app lock admit this deep link's scheme (http and https always are),
 * so a deep link the policy allowed still opens in the session's app only (`-p`). A scheme that
 * leaves the app (intent:, market:, tel:, ...) cannot be admitted: the device action fails.
 */
function admitScheme(session: HostSession, url: string): void {
  const locked = session.locked;
  const scheme = /^([A-Za-z][A-Za-z0-9+.-]*):/.exec(url)?.[1]?.toLowerCase();
  if (!locked || !scheme || scheme === 'http' || scheme === 'https' || locked.schemes.has(scheme)) return;
  session.driver.setLockedPackage?.(locked.appId, { allowedSchemes: [...locked.schemes, scheme] });
  locked.schemes.add(scheme);
}

/** The ActionPolicy of a session: the planner's default (flashPolicy) with the user's opt-ins. */
export function hostPolicy(appIds: readonly string[], allow: HostAllow): ActionPolicy {
  return { ...allow, appIds: [...appIds] };
}

/**
 * The host action as the planner's ActionIntent (validated by its schema), and its host targets in
 * targetsOf order. An index target becomes `{ description: 'element [i]', index: i }`, a point
 * `{ description: 'point (x, y)', index: null }`.
 */
export function toIntent(action: HostAction): { intent: ActionIntent; targets: HostTarget[] } {
  const raw: Record<string, unknown> = { ...action };
  for (const key of ['target', 'to'] as const) {
    const t = action[key];
    if (t === undefined || t === null) continue;
    raw[key] = 'index' in t ? { description: `element [${t.index}]`, index: t.index } : { description: `point (${t.x}, ${t.y})`, index: null };
  }
  const parsed = ActionIntent.safeParse(raw);
  if (!parsed.success) throw new HostRefusal(`invalid action: ${z.prettifyError(parsed.error)}`);
  const intent = parsed.data;
  const targets = intent.type === 'drag' ? [action.target!, action.to!] : action.target ? [action.target] : [];
  return { intent, targets };
}

/** One line for a performed device action: its type and fields, points rounded. */
export function describeAction(action: StepAction): string {
  const { type, ...rest } = action;
  const fields = Object.entries(rest).map(([key, value]) => `${key}=${JSON.stringify(roundPoints(value))}`);
  return fields.length ? `${type} ${fields.join(' ')}` : type;
}

function roundPoints(value: unknown): unknown {
  if (typeof value === 'number') return Math.round(value * 100) / 100;
  if (Array.isArray(value)) return value.map(roundPoints);
  if (value && typeof value === 'object') return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, roundPoints(v)]));
  return value;
}

function imageType(data: Uint8Array): ToolImage['mimeType'] | undefined {
  if (data.length >= 4 && data[0] === 0x89 && data[1] === 0x50 && data[2] === 0x4e && data[3] === 0x47) return 'image/png';
  if (data.length >= 3 && data[0] === 0xff && data[1] === 0xd8 && data[2] === 0xff) return 'image/jpeg';
  return undefined;
}
