import type { SecretVault } from '@appolo/spec';
import type { FlashEvent } from './flash.js';
import type { Scrub } from './observation.js';

/** What a step needs to type secrets and keep them out of everything else (see FlashStepInput). */
export interface StepSecrets {
  /** Resolves `${secrets.x}` for the device. Throws for any secret the test did not declare. */
  resolve: (text: string) => string;
  /** Replaces every secret value in the vault (and its encoded forms) with its placeholder. */
  scrub: Scrub;
}

/** The env vault and the secrets a compiled test references (`CompiledTest.secrets`). */
export interface StepSecretsSource {
  vault: SecretVault;
  testSecrets: Iterable<string>;
}

/** A `${secrets.x}` token in scrubbed text, capturing the name. */
const SECRET_TOKEN = /\$\{secrets\.([A-Za-z0-9_-]+)\}/g;

/**
 * `resolve` and `scrub` for a step, from the env vault and the test's declared secrets.
 *
 * `resolve` uses `vault.forTest(testSecrets)`: only the secrets the test declared can be typed, so
 * a prompt-injected `${secrets.other}` throws instead of typing another test's secret. It also
 * throws when the text holds the literal value (or an encoded form) of a vault secret the test did
 * not declare, so a planner that read another test's secret off the screen cannot type it either;
 * inside runFlashStep either throw is a failed action and nothing is typed. This call throws at once
 * when a declared secret is unknown or has no value.
 *
 * `scrub` masks every value in the vault, not only the test's: a secret of another test (or a
 * shared account) that shows up on screen or in a driver error must not reach a prompt, log or
 * report either, and masking more never types anything. Values shorter than
 * MIN_SCRUBBABLE_SECRET_LENGTH (only possible with `allowShortSecrets`) are masked neither by the
 * vault nor by the step's SecretRedactor. Placeholder tokens are kept as they are.
 */
export function secretsForStep(vault: SecretVault, testSecrets: Iterable<string>): StepSecrets {
  const declared = new Set(testSecrets);
  const scoped = vault.forTest(declared);
  return {
    resolve: (text) => {
      // Placeholders first: an undeclared `${secrets.x}` gets the scoped vault's own error.
      const out = scoped.resolve(text);
      for (const [, name] of vault.scrub(text).matchAll(SECRET_TOKEN)) {
        if (!declared.has(name!)) {
          throw new Error(`the text holds the value of secret "${name}", which this test does not declare; not typed`);
        }
      }
      return out;
    },
    scrub: (text) => vault.scrub(text),
  };
}

export interface ScrubEventsOptions {
  /**
   * Screenshots are pixels: a secret typed into a field that does not mask its input, or shown on
   * screen, cannot be scrubbed from them. By default they are passed through (the same bytes), so a
   * report sink that keeps them must treat them as sensitive. `true` replaces every observation's
   * screenshot with an empty array (its `hash` is kept).
   */
  dropScreenshots?: boolean;
}

/**
 * Wrap an event sink (log, report) so every FlashEvent reaches it deep-scrubbed: every string value
 * in it, at any depth, goes through `scrub`. That covers the raw observations of `observe` events
 * (each node's text, label, hint, id and role, and the foreground app), the raw nodes in `ground`
 * and `validate` groundings, planner decisions, actions, errors and reasons. Object keys are field
 * names and stay as they are, except the keys of the record-typed fields `args` and `permissions`
 * (launch_app, set_permissions), which are data. A `type` field is a discriminant and is never
 * scrubbed, so a secret whose value is `observe` or `type` cannot change an event's shape.
 * Binary data (screenshots) is not scrubbed; see ScrubEventsOptions. The sink gets a copy: the event
 * the loop emitted is never changed. With no sink, returns undefined.
 */
export function scrubEvents(onEvent: ((event: FlashEvent) => void) | undefined, scrub: Scrub, options: ScrubEventsOptions = {}): ((event: FlashEvent) => void) | undefined {
  if (!onEvent) return undefined;
  return (event) => {
    const out = scrubEventValue(event, scrub) as FlashEvent;
    // Judged on the event the loop emitted, not on the copy.
    if (options.dropScreenshots && event.type === 'observe' && out.type === 'observe') {
      out.observation = { ...out.observation, screenshot: new Uint8Array(0) };
    }
    onEvent(out);
  };
}

/** Fields whose values are records keyed by data (launch_app args, permission maps): their keys are scrubbed too. */
const RECORD_FIELDS = new Set(['args', 'permissions']);

/**
 * Deep-scrub a value with a string scrub. It handles what `SecretVault.scrubDeep` handles (arrays,
 * plain objects, Maps, Sets, Errors with message, stack, cause and own fields, Dates, binary data,
 * cycles), but is not that function: `scrubDeep` needs the vault and rewrites every key and every
 * byte, and events need their field names, `type` discriminants and screenshot bytes kept. Binary
 * data and Dates are returned as they are (never mutated here, so sharing them is safe). Map keys
 * and Set items are data and are scrubbed.
 */
function scrubEventValue(value: unknown, scrub: Scrub): unknown {
  return scrubValue(value, scrub, new WeakMap(), false);
}

function scrubValue(value: unknown, scrub: Scrub, seen: WeakMap<object, unknown>, dataKeys: boolean): unknown {
  if (typeof value === 'string') return scrub(value);
  if (value === null || typeof value !== 'object') return value;
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer || value instanceof Date) return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) out.push(scrubValue(item, scrub, seen, false));
    return out;
  }
  if (value instanceof Map) {
    const out = new Map<unknown, unknown>();
    seen.set(value, out);
    for (const [k, v] of value) out.set(scrubValue(k, scrub, seen, false), scrubValue(v, scrub, seen, false));
    return out;
  }
  if (value instanceof Set) {
    const out = new Set<unknown>();
    seen.set(value, out);
    for (const item of value) out.add(scrubValue(item, scrub, seen, false));
    return out;
  }
  if (value instanceof Error) {
    const out = Object.create(Object.getPrototypeOf(value) as object) as Error;
    seen.set(value, out);
    const hidden = (key: string, v: unknown): void => {
      Object.defineProperty(out, key, { value: v, writable: true, configurable: true, enumerable: false });
    };
    hidden('message', scrub(value.message));
    if (value.stack !== undefined) hidden('stack', scrub(value.stack));
    if ('cause' in value) hidden('cause', scrubValue(value.cause, scrub, seen, false));
    copyFields(value, out as unknown as Record<string, unknown>, scrub, seen, false);
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  copyFields(value, out, scrub, seen, dataKeys);
  return out;
}

function copyFields(from: object, to: Record<string, unknown>, scrub: Scrub, seen: WeakMap<object, unknown>, dataKeys: boolean): void {
  for (const [k, v] of Object.entries(from)) {
    if (dataKeys) to[scrub(k)] = scrubValue(v, scrub, seen, false);
    // A discriminant: never scrubbed (a secret valued `observe` must not turn an event into another shape).
    else if (k === 'type' && typeof v === 'string') to[k] = v;
    else to[k] = scrubValue(v, scrub, seen, RECORD_FIELDS.has(k));
  }
}
