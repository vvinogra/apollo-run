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

/**
 * `resolve` and `scrub` for a step, from the env vault and the test's declared secrets.
 *
 * `resolve` uses `vault.forTest(testSecrets)`: only the secrets the test declared can be typed, so
 * a prompt-injected `${secrets.other}` throws instead of typing another test's secret. This call
 * throws at once when a declared secret is unknown or has no value.
 *
 * `scrub` masks every value in the vault, not only the test's: a secret of another test (or a
 * shared account) that shows up on screen or in a driver error must not reach a prompt, log or
 * report either, and masking more never types anything. Values shorter than
 * MIN_SCRUBBABLE_SECRET_LENGTH (only possible with `allowShortSecrets`) are not masked by the vault;
 * inside runFlashStep the step's SecretRedactor still masks whatever resolve typed, after this scrub.
 * Placeholder tokens are kept as they are.
 */
export function secretsForStep(vault: SecretVault, testSecrets: Iterable<string>): StepSecrets {
  const scoped = vault.forTest(testSecrets);
  return {
    resolve: (text) => scoped.resolve(text),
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
 * Wrap an event sink (log, report) so every FlashEvent reaches it deep-scrubbed: every string in it,
 * at any depth, goes through `scrub`. That covers the raw observations of `observe` events (each
 * node's text, label, hint, id and role, and the foreground app), the raw nodes in `ground` and
 * `validate` groundings, planner decisions, actions, errors and reasons. Binary data (screenshots)
 * is not scrubbed; see ScrubEventsOptions. The sink gets a copy: the event the loop emitted is
 * never changed. With no sink, returns undefined.
 */
export function scrubEvents(onEvent: ((event: FlashEvent) => void) | undefined, scrub: Scrub, options: ScrubEventsOptions = {}): ((event: FlashEvent) => void) | undefined {
  if (!onEvent) return undefined;
  return (event) => {
    const out = scrubValue(event, scrub, new WeakMap()) as FlashEvent;
    if (options.dropScreenshots && out.type === 'observe') out.observation.screenshot = new Uint8Array(0);
    onEvent(out);
  };
}

function scrubValue(value: unknown, scrub: Scrub, seen: WeakMap<object, unknown>): unknown {
  if (typeof value === 'string') return scrub(value);
  if (value === null || typeof value !== 'object') return value;
  // Binary data (screenshots) is kept as it is: it is never mutated here, so sharing it is safe.
  if (ArrayBuffer.isView(value) || value instanceof ArrayBuffer) return value;
  if (seen.has(value)) return seen.get(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    seen.set(value, out);
    for (const item of value) out.push(scrubValue(item, scrub, seen));
    return out;
  }
  const out: Record<string, unknown> = {};
  seen.set(value, out);
  for (const [k, v] of Object.entries(value)) out[scrub(k)] = scrubValue(v, scrub, seen);
  return out;
}
