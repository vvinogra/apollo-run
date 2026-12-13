// No-progress detection for the agent loop: a screen fingerprint that ignores volatile content, and a
// guard that trips when device actions stop changing the screen or the same action keeps repeating.
import { createHash } from 'node:crypto';
import type { Observation, UiNode } from '@appolo/devices';
import type { StepAction } from './index.js';

/** Defaults for the guard: the spec scenario is four taps at the same point with no change. */
export const DEFAULT_MAX_NO_CHANGE = 4;
export const DEFAULT_MAX_REPEATS = 4;

/** Clock times such as `9:41`, `09:41:05`, `9:41 PM`. */
const CLOCK = /\b\d{1,2}:\d{2}(?::\d{2})?(?:\s?[AaPp]\.?[Mm]\.?)?/g;
/** Roles of progress indicators (Android ProgressBar/SeekBar is not included: a seek bar is user input). */
const PROGRESS_ROLE = /progress|activityindicator|spinner/i;

const normalize = (t: string | undefined): string | undefined => (t === undefined ? undefined : t.replace(CLOCK, '<time>'));

/** The parts of a node that identify the screen, volatile content left out. */
function stableNode(n: UiNode): unknown[] {
  const progress = PROGRESS_ROLE.test(n.role);
  const b = n.bounds;
  return [
    n.role,
    n.id ?? null,
    // A progress indicator's text and label (a percentage, "Loading 40%") change while the screen does not.
    progress ? null : normalize(n.text) ?? null,
    progress ? null : normalize(n.label) ?? null,
    normalize(n.hint) ?? null,
    [b.x, b.y, b.width, b.height],
    n.enabled,
    n.checked ?? false,
    n.focused ?? false,
    n.selected ?? false,
    n.children,
  ];
}

/**
 * A stable hash of what is on screen, for telling whether an action changed anything.
 *
 * It hashes the foreground app, the screen size and the hierarchy (role, id, text, label, hint,
 * bounds, enabled/checked/focused/selected and children of every node), not the screenshot, which
 * changes with every blinking cursor, animation and status bar tick. Volatile content is left out:
 * - clock times (`9:41`, `09:41:05`, `9:41 PM`) in text, label and hint become `<time>`;
 * - the text and label of progress indicators (role containing `progress`, `ActivityIndicator` or
 *   `spinner`), so a moving percentage is not progress.
 * Anything else that changes (a counter, a toast) counts as a change: the guard errs towards
 * letting the step continue, and `maxActions` still bounds it.
 *
 * With an empty hierarchy (a driver that reports none, a canvas-only screen) there is nothing to
 * compare, so the screenshot is hashed instead.
 */
export function screenFingerprint(obs: Observation): string {
  const h = createHash('sha256');
  if (obs.hierarchy.length === 0) return h.update('screenshot:').update(obs.screenshot).digest('hex');
  h.update(JSON.stringify([obs.foregroundApp, obs.screen ? [obs.screen.width, obs.screen.height] : null, obs.hierarchy.map(stableNode)]));
  return h.digest('hex');
}

/** What makes two actions identical: the whole action (type, points, text, key...) and the selector of its target. */
const actionKey = (action: StepAction, selector?: unknown): string => JSON.stringify([action, selector ?? null]);

export interface ProgressOptions {
  /** Consecutive device actions (waits included) after which an unchanged screen is `stuck`. Default 4. */
  maxNoChange?: number;
  /** Identical consecutive actions (waits excluded) on an unchanged screen that are `stuck`. Default 4. */
  maxRepeats?: number;
}

export interface Stuck {
  reason: string;
  noChange: number;
  repeats: number;
}

function threshold(name: string, value: number | undefined, fallback: number): number {
  const v = value ?? fallback;
  if (!Number.isInteger(v) || v < 1) throw new RangeError(`progress.${name} must be a positive integer, got ${value}`);
  return v;
}

/**
 * Counts actions that made no progress. Fed once per loop turn with the actions performed and the
 * fingerprints of the screen before and after them; a changed fingerprint resets both counts.
 *
 * - no change: every action performed while the screen stayed the same counts, waits included (a
 *   wait that changes nothing is no progress either).
 * - repeats: consecutive identical actions while the screen stayed the same. Waits do not count
 *   and do not break the run (`tap, wait, tap` is two identical taps).
 *
 * When one turn performs several actions (the tap that focuses a field, then the typing) only the
 * screen after the last one is seen: if it is unchanged, each of them counts as no change.
 */
export class NoProgressGuard {
  readonly maxNoChange: number;
  readonly maxRepeats: number;
  private noChange = 0;
  private repeats = 0;
  private lastKey: string | undefined;
  private lastAction: StepAction | undefined;

  constructor(opts: ProgressOptions = {}) {
    this.maxNoChange = threshold('maxNoChange', opts.maxNoChange, DEFAULT_MAX_NO_CHANGE);
    this.maxRepeats = threshold('maxRepeats', opts.maxRepeats, DEFAULT_MAX_REPEATS);
  }

  /** Record one turn. Returns why the step is stuck, or undefined while it is not. */
  record(performed: readonly { action: StepAction; selector?: unknown }[], before: string, after: string): Stuck | undefined {
    if (before !== after) {
      this.reset();
      return undefined;
    }
    for (const { action, selector } of performed) {
      this.noChange++;
      if (action.type !== 'wait') {
        const key = actionKey(action, selector);
        if (key === this.lastKey) this.repeats++;
        else {
          this.lastKey = key;
          this.repeats = 1;
        }
        this.lastAction = action;
      }
      // Repeats first: "the same tap 4 times" says more than "4 actions changed nothing".
      if (this.repeats >= this.maxRepeats) {
        return { reason: `stuck: ${describe(this.lastAction!)} repeated ${this.repeats} times with no screen change`, noChange: this.noChange, repeats: this.repeats };
      }
      if (this.noChange >= this.maxNoChange) {
        return { reason: `stuck: ${this.noChange} actions in a row with no screen change`, noChange: this.noChange, repeats: this.repeats };
      }
    }
    return undefined;
  }

  reset(): void {
    this.noChange = 0;
    this.repeats = 0;
    this.lastKey = undefined;
    this.lastAction = undefined;
  }
}

function describe(a: StepAction): string {
  switch (a.type) {
    case 'tap': case 'long_press': return `${a.type} at (${a.target.x}, ${a.target.y})`;
    case 'swipe': case 'drag': return `${a.type} from (${a.from.x}, ${a.from.y}) to (${a.to.x}, ${a.to.y})`;
    default: return a.type;
  }
}
