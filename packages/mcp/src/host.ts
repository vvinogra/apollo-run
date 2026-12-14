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
import type { DeviceFilter, DeviceInfo, Driver, DriverAction, Observation, Platform, UiNode } from '@appolo/devices';
import type { Env } from '@appolo/providers';
import { resolveEnv, secretPlaceholder, type LoadedEnv, type Workspace } from '@appolo/spec';
import { z } from 'zod';
import type { InflightCalls, ToolImage } from './registry.js';
import { HOST_ALLOW_KEYS, type HostAllow, type LoadedRunLimits } from './run-config.js';
import type { McpPool } from './runs.js';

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
  /** A secret was typed: no screenshot is sent for the rest of the session (pixels cannot be masked). */
  secretTyped = false;
  /** The observe or act call running now; one at a time. */
  busy: Promise<unknown> | undefined;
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

  constructor(deps: HostSessionsDeps) {
    this.#deps = deps;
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
    const { allow, source } = await this.#deps.limits(workspace);
    const pool = this.#deps.pool();
    const filter = await this.#pick(pool, req, ctx.signal);
    const signal = AbortSignal.any([ctx.signal, AbortSignal.timeout(this.#deps.acquireTimeoutMs ?? HOST_ACQUIRE_TIMEOUT_MS)]);
    let driver: Driver;
    try {
      driver = await pool.acquire(filter, signal);
    } catch (err) {
      if (ctx.signal.aborted) throw err;
      if (signal.aborted) throw new Error(`no device was leased within ${Math.round((this.#deps.acquireTimeoutMs ?? HOST_ACQUIRE_TIMEOUT_MS) / 1000)} s: ${messageOf(err)}`);
      throw err;
    }
    if (this.#closed) {
      await pool.release(driver).catch(() => undefined);
      throw new HostRefusal('the server is shutting down; the device was given back');
    }
    const device = driver.device;
    const envApp = env?.app[device.platform];
    const appIds = req.app !== undefined ? [req.app] : envApp && APP_ID.test(envApp) ? [envApp] : [];
    let secrets: StepSecrets | undefined;
    const secretNames: string[] = [];
    if (env) {
      // The values the vault scrubs, so the server's redactor also masks them everywhere (as a run does).
      for (const name of env.vault.names) {
        try {
          const value = env.vault.resolve(secretPlaceholder(name));
          secretNames.push(name);
          ctx.addSecret(value);
        } catch {
          // Unset: a placeholder for it is refused when it is typed.
        }
      }
      secrets = secretsForStep(env.vault, secretNames);
    }
    const id = `hs-${randomBytes(4).toString('hex')}`;
    const session = new HostSession(id, pool, driver, device, appIds, hostPolicy(appIds, allow), env, secrets, secretNames.sort());
    this.#session = session;
    this.#arm(session);
    this.#deps.log(`host session ${id} leased ${device.id} (${device.platform}; apps: ${appIds.join(', ') || 'none'}; opt-ins from ${source})`);
    return session;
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
   * acquire then waits for them, bounded by HOST_ACQUIRE_TIMEOUT_MS.
   */
  async #pick(pool: McpPool, req: AcquireRequest, signal: AbortSignal): Promise<DeviceFilter> {
    const filter: DeviceFilter = { ...(req.platform ? { platform: req.platform } : {}), ...(req.deviceId ? { id: req.deviceId } : {}) };
    const devices = await untilAborted(pool.list(), signal);
    const matching = devices.filter((d) => (!req.platform || d.platform === req.platform) && (!req.deviceId || d.id === req.deviceId));
    if (matching.length === 0) {
      throw new HostRefusal(
        req.deviceId
          ? `device ${req.deviceId} is not connected${req.platform ? ` as an ${req.platform} device` : ''}; list_devices shows the devices`
          : `no ${req.platform ?? ''}${req.platform ? ' ' : ''}device is connected; start an emulator or simulator, or plug one in (diagnose says what is missing)`,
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
    return this.#call(session, ctx, async (signal) => {
      const obs = await this.#stable(session, signal);
      const { observation, masked } = this.#record(session, obs, ctx.redact);
      return { observation, screenshot: includeScreenshot ? this.#screenshot(session, obs, masked, ctx) : null };
    });
  }

  /**
   * Perform one action. Refused (HostRefusal, nothing performed) when the action is invalid, the
   * policy refuses it, an index is not in the last observation or no longer on the screen, or a
   * placeholder cannot be typed. A device error stops the action's remaining device actions and is
   * reported in `error`. Either way a fresh observation follows.
   */
  act(
    session: HostSession,
    action: HostAction,
    includeScreenshot: boolean,
    ctx: HostCallContext,
  ): Promise<{ action: string; performed: string[]; error: string | null; observation: HostObservation; screenshot: HostScreenshot }> {
    return this.#call(session, ctx, async (signal) => {
      const { intent, targets } = toIntent(action);
      const violation = policyViolation(intent, session.policy);
      if (violation !== undefined) {
        throw new HostRefusal(
          `refused by policy: ${violation} (this session's apps: ${session.appIds.join(', ') || 'none'}; ` +
            `actions beyond them need the user's opt-in under mcp.allow in the user-level config: ${Object.keys(HOST_ALLOW_KEYS).join(', ')})`,
        );
      }
      const { groundings, actOn } = await this.#ground(session, targets, signal);
      let steps: StepAction[];
      try {
        steps = intentToAction(intent, groundings, actOn);
      } catch (err) {
        throw new HostRefusal(session.scrub(messageOf(err)));
      }
      // Resolve every placeholder before anything reaches the device: one that cannot be typed is a refusal.
      const sends = steps.map((step) => (step.type === 'wait' ? step : this.#resolve(session, step)));
      const performed: string[] = [];
      let error: string | null = null;
      for (const [i, send] of sends.entries()) {
        try {
          signal.throwIfAborted();
          if (send.type === 'wait') await sleep(send.ms, undefined, { signal });
          else await untilAborted(session.driver.perform(send, signal), signal);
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

  /** Run one observe or act call: one at a time per session, the idle timer paused meanwhile. */
  async #call<T>(session: HostSession, ctx: HostCallContext, fn: (signal: AbortSignal) => Promise<T>): Promise<T> {
    if (session.busy) throw new HostRefusal(`host session ${session.id} is busy with another observe or act call; wait for it`);
    const signal = AbortSignal.any([ctx.signal, session.controller.signal]);
    clearTimeout(session.timer);
    const call = fn(signal);
    session.busy = call;
    try {
      return await call;
    } finally {
      session.busy = undefined;
      if (this.#session === session) this.#arm(session);
    }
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

  /** End `session`: abort its call, wait for it, give the device back (reset when a call was cut short). */
  async #end(session: HostSession, reason: string): Promise<void> {
    if (this.#session === session) this.#session = undefined;
    if (this.#ended.has(session.id)) return;
    this.#ended.set(session.id, reason);
    while (this.#ended.size > MAX_ENDED_SESSIONS) this.#ended.delete(this.#ended.keys().next().value!);
    clearTimeout(session.timer);
    const interrupted = session.busy !== undefined;
    session.controller.abort(new Error(`host session ended: ${reason}`));
    await session.busy?.catch(() => undefined);
    try {
      await session.pool.release(session.driver, interrupted ? { reset: true } : undefined);
      this.#deps.log(`host session ${session.id} released ${session.device.id}: ${reason}`);
    } catch (err) {
      this.#deps.log(`host session ${session.id}: releasing ${session.device.id} failed: ${messageOf(err)}`);
    }
  }

  #stable(session: HostSession, signal: AbortSignal): Promise<Observation> {
    signal.throwIfAborted();
    return untilAborted(session.driver.waitForStable({ ...this.#deps.stable, signal }), signal);
  }

  /** Format `obs` as the agent's element list and make it the session's last observation. */
  #record(session: HostSession, obs: Observation, redact: (text: string) => string): { observation: HostObservation; masked: boolean } {
    let masked = false;
    const scrub = (text: string): string => {
      const out = redact(session.scrub(text));
      if (out !== text) masked = true;
      return out;
    };
    const formatted = formatObservation(obs, { mode: 'grounder', scrub, platform: session.device.platform });
    const seq = ++session.seq;
    session.last = { seq, obs, listed: formatted.listed };
    const screen = screenSize(obs);
    return {
      observation: {
        seq,
        foregroundApp: scrub(obs.foregroundApp),
        screen: screen ? { width: screen.width, height: screen.height } : null,
        elements: formatted.text,
        listed: formatted.listed.size,
        omitted: formatted.omitted,
      },
      masked,
    };
  }

  /** Attach the screenshot unless a secret may be on it, or it is too big or not an image. */
  #screenshot(session: HostSession, obs: Observation, masked: boolean, ctx: HostCallContext): HostScreenshot {
    const bytes = obs.screenshot.byteLength;
    const mimeType = imageType(obs.screenshot);
    const withheld = (note: string): HostScreenshot => ({ sent: false, mimeType: mimeType ?? null, bytes, note });
    if (session.secretTyped) return withheld('a secret was typed in this session, so no screenshot is sent for the rest of it (pixels cannot be masked)');
    if (masked) return withheld('the screen shows a secret value (masked in the element list), so its screenshot is not sent');
    if (!mimeType) return withheld('the screenshot is not a PNG or JPEG');
    if (bytes > MAX_HOST_SCREENSHOT_BYTES) return withheld(`the screenshot is ${bytes} bytes, over the ${MAX_HOST_SCREENSHOT_BYTES} byte limit`);
    ctx.attachImage({ data: obs.screenshot, mimeType });
    return { sent: true, mimeType, bytes, note: null };
  }

  /**
   * Groundings for the action's targets, in targetsOf order, and the observation they are on. An
   * index must be listed in the last observation and is checked on a fresh one (validateTarget):
   * found in place or moved, the action uses where it is now; gone or ambiguous, it is refused.
   */
  async #ground(session: HostSession, targets: readonly HostTarget[], signal: AbortSignal): Promise<{ groundings: TargetGrounding[]; actOn: Observation }> {
    const last = session.last;
    const indexed = targets.some((t) => 'index' in t);
    if (indexed && !last) throw new HostRefusal('no observation yet: call observe, then name an element by its [index]');
    for (const t of targets) {
      if ('index' in t && !last!.listed.has(t.index)) {
        throw new HostRefusal(`element [${t.index}] is not listed in the last observation (#${last!.seq}); use an index it lists, a point, or observe again`);
      }
    }
    signal.throwIfAborted();
    const actOn = indexed || !last ? await untilAborted(session.driver.observe(signal), signal) : last.obs;
    const screen = screenSize(actOn);
    const groundings = targets.map((t): TargetGrounding => {
      if ('index' in t) {
        const node = last!.listed.get(t.index)!;
        const v = validateTarget(node, last!.obs, actOn);
        if (v.status === 'missing') {
          throw new HostRefusal(
            `element ${session.scrub(formatNode(node, 'grounder', (s) => s))} is no longer on the screen as observation #${last!.seq} showed it ` +
              `(${session.scrub(v.reason)}); nothing was done: observe again`,
          );
        }
        try {
          const g = toGrounding({ reason: 'host index', result: { status: 'index', index: v.node.index } }, actOn, new Map([[v.node.index, v.node]]));
          if (g.kind !== 'element') throw new Error(`element [${t.index}] could not be resolved`);
          return { kind: 'planner-index', point: g.point, index: g.index, node: g.node };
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
    return { groundings, actOn };
  }

  /**
   * The action as the driver gets it: `${secrets.x}` placeholders in typed text or a deep link
   * resolved from the session's env vault, as the runner does (secretsForStep). Without an env, or
   * for a secret that is not set, a placeholder is refused. Once one is typed, the session sends
   * no more screenshots.
   */
  #resolve(session: HostSession, action: DriverAction): DriverAction {
    const text = action.type === 'input_text' ? action.text : action.type === 'deep_link' ? action.url : undefined;
    if (text === undefined || !text.includes('${secrets.')) return action;
    if (!session.secrets) {
      throw new HostRefusal(
        'this session has no env, so ${secrets.*} placeholders cannot be typed: acquire_device with env set (the workspace env whose secrets to use)',
      );
    }
    let resolved: string;
    try {
      resolved = session.secrets.resolve(text);
    } catch (err) {
      throw new HostRefusal(`${session.scrub(messageOf(err))} (secrets of env ${session.env?.name ?? '?'}: ${session.secretNames.join(', ') || 'none set'})`);
    }
    if (resolved !== text) session.secretTyped = true;
    return action.type === 'input_text' ? { ...action, text: resolved } : { ...action, url: resolved } as DriverAction;
  }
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
