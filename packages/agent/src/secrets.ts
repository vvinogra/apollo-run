import { secretPlaceholder, type SecretVault } from '@apollo-run/spec';
import type { FlashEvent } from './flash.js';
import type { Scrub } from './observation.js';

/** What a step needs to type secrets and keep them out of everything else (see FlashStepInput). */
export interface StepSecrets {
  /** Resolves `${secrets.x}` for the device. Throws for any secret the test did not declare. */
  resolve: (text: string) => string;
  /**
   * Names (never values) of the undeclared vault secrets whose value, or an encoded form of it,
   * appears in `text` without making `resolve` refuse it (see secretsForStep). A value that a
   * declared secret also has is not listed. runFlashStep emits a `secret-literal` event for each.
   */
  literals: (text: string) => string[];
  /** Replaces every secret value in the vault (and its encoded forms) with its placeholder. */
  scrub: Scrub;
}

/** The env vault and the secrets a compiled test references (`CompiledTest.secrets`). */
export interface StepSecretsSource {
  vault: SecretVault;
  testSecrets: Iterable<string>;
  /**
   * The test's own scoped vault, when it has one (a test that saves one-time codes:
   * `vault.forTest(testSecrets, { runtime })`). It types and scrubs; `vault` stays the env vault.
   */
  scoped?: SecretVault;
}

/** A `${secrets.x}` token in scrubbed text, capturing the name. */
const SECRET_TOKEN = /\$\{secrets\.([A-Za-z0-9_-]+)\}/g;

/**
 * Shortest raw value of an undeclared secret that `resolve` refuses to type. Shorter values (a
 * user name `admin`, a PIN `1234`) collide with ordinary text: refusing them would block typing
 * `administrator` or `call 555-1234`.
 */
export const MIN_REFUSED_LITERAL_LENGTH = 8;

/** A `\w` neither before nor after: the value is a whole token of the text (or the whole text). */
const wholeToken = (value: string): RegExp => new RegExp(`(?<!\\w)${value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(?!\\w)`);

/**
 * `resolve`, `literals` and `scrub` for a step, from the env vault and the test's declared secrets.
 *
 * `resolve` uses `vault.forTest(testSecrets)`: only the secrets the test declared can be typed, so
 * a prompt-injected `${secrets.other}` throws instead of typing another test's secret. It also
 * throws when the text holds, as a whole token (bounded by non-word characters or the ends of the
 * text), the raw value of a vault secret the test did not declare that is at least
 * MIN_REFUSED_LITERAL_LENGTH characters long, so a planner that read another test's password off
 * the screen cannot type it. Encoded forms are not checked, nor values that a declared secret
 * also has. Any other appearance of an undeclared value (inside a word, a short value, an encoded
 * form) is typed: `literals` names those secrets so the step can warn. Inside runFlashStep either
 * throw is a failed action and nothing is typed. This call throws at once when a declared secret
 * is unknown or has no value.
 *
 * `scrub` masks every value in the vault, not only the test's: a secret of another test (or a
 * shared account) that shows up on screen or in a driver error must not reach a prompt, log or
 * report either, and masking more never types anything. Values shorter than
 * MIN_SCRUBBABLE_SECRET_LENGTH (only possible with `allowShortSecrets`) are masked neither by the
 * vault nor by the step's SecretRedactor. Placeholder tokens are kept as they are.
 */
export function secretsForStep(vault: SecretVault, testSecrets: Iterable<string>, scopedVault?: SecretVault): StepSecrets {
  const declared = new Set(testSecrets);
  // With the test's own scoped vault (runtime one-time codes), it types and scrubs; the env vault
  // still lists every secret, so an undeclared one typed literally is refused as before.
  const scoped = scopedVault ?? vault.forTest(declared);
  const scrubber = scopedVault ?? vault;
  /** Raw values by name. A scoped vault passed in resolves only its own scope: the rest are skipped. */
  const values = new Map<string, string>();
  for (const name of vault.names) {
    try {
      values.set(name, vault.resolve(secretPlaceholder(name)));
    } catch {
      // Outside the given vault's scope: it cannot be typed through this vault either.
    }
  }
  const declaredValues = new Set([...declared].map((n) => values.get(n)).filter((v): v is string => v !== undefined));
  /** Undeclared secrets refused as whole tokens: long enough, and not shared with a declared secret. */
  const refused = [...values]
    .filter(([name, value]) => !declared.has(name) && value.length >= MIN_REFUSED_LITERAL_LENGTH && !declaredValues.has(value))
    .map(([name, value]) => ({ name, pattern: wholeToken(value) }));
  return {
    resolve: (text) => {
      // Placeholders first: an undeclared `${secrets.x}` gets the scoped vault's own error.
      const out = scoped.resolve(text);
      for (const { name, pattern } of refused) {
        if (pattern.test(text)) {
          throw new Error(`the text holds the value of secret "${name}", which this test does not declare; not typed`);
        }
      }
      return out;
    },
    literals: (text) => {
      const names = new Set<string>();
      for (const [, name] of scrubber.scrub(text).matchAll(SECRET_TOKEN)) {
        const value = values.get(name!);
        if (!declared.has(name!) && value !== undefined && !declaredValues.has(value)) names.add(name!);
      }
      return [...names].sort();
    },
    scrub: (text) => scrubber.scrub(text),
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
 * scrubbed, so a secret whose value is `observe` or `type` cannot change an event's shape. The
 * `secret` name of `secret-literal` and `secret-too-short` events is a name, not a value, and is kept.
 * Binary data (screenshots) is not scrubbed; see ScrubEventsOptions. The sink gets a copy: the event
 * the loop emitted is never changed. With no sink, returns undefined.
 */
export function scrubEvents(onEvent: ((event: FlashEvent) => void) | undefined, scrub: Scrub, options: ScrubEventsOptions = {}): ((event: FlashEvent) => void) | undefined {
  if (!onEvent) return undefined;
  return (event) => {
    const out = scrubEventValue(event, scrub) as FlashEvent;
    // A secret's name is not its value: kept, or a value inside the name (`admin` in `adminUser`) would garble it.
    if ((event.type === 'secret-literal' || event.type === 'secret-too-short') && out.type === event.type && event.secret !== undefined) {
      out.secret = event.secret;
    }
    // A fixed discriminant like `type`, not data: kept, so a secret equal to `driver` cannot garble it.
    if (event.type === 'action-failed' && out.type === 'action-failed') out.cause = event.cause;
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
