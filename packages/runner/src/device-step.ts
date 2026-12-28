import path from 'node:path';
import { DriverActionError, type Driver, type DriverAction, type NetworkDelayPreset, type NetworkSpeedPreset } from '@apollo-run/devices';
import { createInbox, freshTotp, OtpTimeoutError, type InboxConfig, type InboxProvider, type Sleep } from '@apollo-run/otp';
import { secretPlaceholder, type DeviceStepAction, type Platform, type SecretVault } from '@apollo-run/spec';
import type { Clock } from './budget.js';

/** Where a `device:` step runs and what it may use. */
export interface DeviceStepContext {
  driver: Driver;
  platform?: Platform;
  /** App ids of the step's device; `push` goes to the first. */
  appIds?: readonly string[];
  /** The test's runtime-scoped vault (`forTest(test.secrets, { runtime })`); `save_as` codes are stored in it. */
  runtimeVault?: SecretVault;
  /** The vault push text is typed with (the test's scope); undefined without an environment. */
  typingVault?: () => SecretVault | undefined;
  /** Resolves a TOTP seed or inbox credential (`test.deviceSecrets`), outside the typing scope. */
  deviceSecret?: (name: string) => string;
  /** `inboxes:` of the env file, by name. */
  inboxes?: Readonly<Record<string, InboxConfig>>;
  /** Inbox clients of this attempt, by name; reused so a returned code is never returned again. */
  inboxClients?: Map<string, InboxProvider>;
  /** For inbox HTTP calls (tests pass a fake). */
  fetch?: typeof fetch;
  clock: Clock;
  signal: AbortSignal;
  /** Only messages received at or after this time count for an email code. */
  since: Date;
}

export interface DeviceStepOutcome {
  status: 'passed' | 'failed' | 'error';
  /** Never holds a secret or a code. */
  message: string;
  /** Why a step that passed may not have done what the test reads like. */
  warning?: string;
}

/** Fill `${secrets.x}` in text bound for the device, with the test's scope; without a vault, placeholders are an error. */
function resolveText(text: string, ctx: DeviceStepContext): string {
  if (!text.includes('${secrets.')) return text;
  const vault = ctx.typingVault?.();
  if (!vault) throw new Error('this step uses a secret but the run has no environment');
  return vault.resolve(text);
}

/**
 * Run one compiled `device:` action without the model. A driver refusal, an expired wait for an
 * email or an unsupported device fails the step (like a failed assertion); a configuration
 * problem (no app id, no environment, unknown inbox) is an error. The message names what ran,
 * never a secret value or a code.
 */
export async function runDeviceStep(action: DeviceStepAction, ctx: DeviceStepContext): Promise<DeviceStepOutcome> {
  try {
    switch (action.type) {
      case 'biometric':
        await perform(ctx, { type: 'biometric', result: action.result });
        return { status: 'passed', message: `biometric ${action.result}` };
      case 'network': {
        await perform(ctx, {
          type: 'set_network',
          ...(action.mode ? { mode: action.mode } : {}),
          ...(action.speed ? { speed: action.speed as NetworkSpeedPreset } : {}),
          ...(action.delay ? { delay: action.delay as NetworkDelayPreset } : {}),
        });
        const parts = [action.mode, action.speed && `speed ${action.speed}`, action.delay && `delay ${action.delay}`].filter(Boolean);
        return { status: 'passed', message: `network ${parts.join(', ')}` };
      }
      case 'push': {
        const appId = ctx.appIds?.[0];
        if (!appId) return { status: 'error', message: `push needs the app id: set app.${ctx.platform ?? '<platform>'} in the env file` };
        const data = action.data && Object.fromEntries(Object.entries(action.data).map(([k, v]) => [k, resolveText(v, ctx)]));
        await perform(ctx, {
          type: 'send_push',
          appId,
          title: resolveText(action.title, ctx),
          body: resolveText(action.body, ctx),
          ...(data ? { data } : {}),
          ...(action.androidAction ? { androidAction: resolveText(action.androidAction, ctx) } : {}),
        });
        // Without android_action an Android push is a notification the shell posts, which never reaches the app.
        const byShell = !action.androidAction && (ctx.platform ?? ctx.driver.device?.platform) === 'android';
        if (!byShell) return { status: 'passed', message: `push notification sent to ${appId}` };
        return {
          status: 'passed',
          message: `push notification posted by the shell, not delivered to ${appId} (set android_action to send it to the app)`,
          warning: `a push step passed, but ${appId} never received the push: the shell only posted a notification (set android_action to send it to the app)`,
        };
      }
      case 'image':
        await perform(ctx, { type: 'inject_image', path: action.file, to: action.to });
        return { status: 'passed', message: `image injected into the ${action.to}` };
      case 'totp': {
        const vault = needVault(ctx, action.saveAs);
        const seed = needSecret(ctx)(action.secret);
        const periodMs = (action.period ?? 30) * 1000;
        const code = await freshTotp(seed, {
          // A code with at least 5 s left (half the period for very short ones).
          minRemainingMs: Math.min(5000, Math.floor(periodMs / 2)),
          ...(action.digits ? { digits: action.digits } : {}),
          ...(action.period ? { period: action.period } : {}),
          ...(action.algorithm ? { algorithm: action.algorithm } : {}),
          ...clockHooks(ctx.clock),
          signal: ctx.signal,
        });
        vault.setRuntime(action.saveAs, code);
        return { status: 'passed', message: `one-time code from ${secretPlaceholder(action.secret)} saved as ${secretPlaceholder(action.saveAs)}` };
      }
      case 'email_otp': {
        const vault = needVault(ctx, action.saveAs);
        const config = ctx.inboxes?.[action.inbox];
        if (!config) return { status: 'error', message: `unknown inbox "${action.inbox}": declare it under inboxes: in the env file` };
        let inbox = ctx.inboxClients?.get(action.inbox);
        if (!inbox) {
          inbox = createInbox(config, needSecret(ctx), {
            name: action.inbox,
            ...(ctx.fetch ? { fetch: ctx.fetch } : {}),
            ...clockHooks(ctx.clock),
          });
          ctx.inboxClients?.set(action.inbox, inbox);
        }
        const timeoutS = action.timeoutS ?? 60;
        const { code } = await inbox.waitForCode({
          ...(action.to ? { to: resolveText(action.to, ctx) } : {}),
          ...(action.subject ? { subject: resolveText(action.subject, ctx) } : {}),
          ...(action.pattern ? { pattern: new RegExp(action.pattern) } : {}),
          since: ctx.since,
          timeoutMs: timeoutS * 1000,
          signal: ctx.signal,
        });
        vault.setRuntime(action.saveAs, code);
        return { status: 'passed', message: `one-time code from inbox "${action.inbox}" saved as ${secretPlaceholder(action.saveAs)}` };
      }
    }
  } catch (err) {
    if (ctx.signal.aborted) throw err;
    const message = err instanceof Error ? err.message : String(err);
    const failed = err instanceof DriverActionError || err instanceof OtpTimeoutError;
    return { status: failed ? 'failed' : 'error', message: `device ${action.type}: ${message}` };
  }
}

async function perform(ctx: DeviceStepContext, action: DriverAction): Promise<void> {
  await ctx.driver.perform(action, ctx.signal);
}

function needVault(ctx: DeviceStepContext, saveAs: string): SecretVault {
  if (!ctx.runtimeVault) throw new Error(`saving ${secretPlaceholder(saveAs)} needs an environment`);
  return ctx.runtimeVault;
}

function needSecret(ctx: DeviceStepContext): (name: string) => string {
  if (!ctx.deviceSecret) throw new Error('this step needs an environment for its secrets');
  return ctx.deviceSecret;
}

/** A fake clock drives the waits in tests; a real one leaves the otp package on wall time. */
function clockHooks(clock: Clock): { now?: () => number; sleep?: Sleep } {
  if (clock.real) return {};
  const sleep: Sleep = (ms, signal) => new Promise<void>((resolve, reject) => {
    if (signal?.aborted) { reject(signal.reason); return; }
    const onAbort = (): void => { clock.clearTimeout(handle); reject(signal!.reason); };
    const handle = clock.setTimeout(() => { signal?.removeEventListener('abort', onAbort); resolve(); }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
  return { now: () => clock.now(), sleep };
}

/** The text a `device:` step shows in events and reports: no absolute paths, no secret values. */
export function describeDeviceStep(action: DeviceStepAction): string {
  if (action.type === 'image') return `device ${JSON.stringify({ type: 'image', file: path.basename(action.file), to: action.to })}`;
  return `device ${JSON.stringify(action)}`;
}
