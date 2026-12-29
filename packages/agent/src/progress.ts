// No-progress detection for the agent loop: a screen fingerprint that ignores volatile content, and a
// guard that trips when device actions stop changing the screen or the same action keeps repeating.
import { createHash } from 'node:crypto';
import type { Observation, UiNode } from '@apollo-run/devices';
import type { StepAction } from './index.js';

/** Defaults for the guard: the spec scenario is four taps at the same point with no change. */
export const DEFAULT_MAX_NO_CHANGE = 4;
export const DEFAULT_MAX_REPEATS = 4;

/** Device actions one step action stands for: each tap of a repeat counts. */
export const deviceActionCount = (a: StepAction): number => (a.type === 'tap' ? Math.max(1, a.repeat ?? 1) : 1);

/**
 * What `action` costs against `maxActions` when `prev` was the step's action before it: typing right
 * after a single tap counts with that tap, so tapping a field and typing into it is one action (as
 * AndroidWorld counts its own agents' steps); any other action costs its deviceActionCount.
 */
export const actionCost = (action: StepAction, prev: StepAction | undefined): number =>
  action.type === 'input_text' && prev?.type === 'tap' && (prev.repeat ?? 1) <= 1 ? 0 : deviceActionCount(action);

/** What `actions`, in order after `prev`, cost against `maxActions` (actionCost). */
export function actionsCost(actions: readonly StepAction[], prev?: StepAction): number {
  let cost = 0;
  for (const action of actions) {
    cost += actionCost(action, prev);
    prev = action;
  }
  return cost;
}

/**
 * Roles of progress indicators, as the hierarchy parser normalises them (`progress_bar`, iOS
 * `progress` and `activity_indicator`). Android `spinner` is a dropdown, not a progress indicator,
 * and `seek_bar` is user input: neither is included.
 */
export const PROGRESS_ROLE = /progress|activity_?indicator/i;

/**
 * A clock-like token: `9:41`, `09:41:05`, `09:41:05.123`, `9:41 PM`, `9:41 a.m.`. Whether it is
 * the clock is decided by where it is (the status bar band) or by `isWallClock`, not by the shape
 * alone (a time picker looks the same).
 */
const TIME_TOKEN = /\b(\d{1,2}):(\d{2})(?::(\d{2})(?:[.,]\d+)?)?(?:\s?([AaPp])\.?[Mm]\.?)?(?![\d:])/g;
/** How far from the observation time a token may be and still be the clock (a tick, a slow observe). */
const CLOCK_TOLERANCE_MIN = 2;
const DAY_MIN = 24 * 60;
/**
 * Fraction of the screen's longer side, from the top, that is the status bar band. The longer
 * side, so the band keeps its size in landscape (5% of 2400 px either way).
 */
export const STATUS_BAR_FRACTION = 0.05;

/** Minutes of the day the token can stand for: 24h, or both halves of the day for a 12h token without AM/PM. */
function tokenMinutes(h: number, m: number, ampm: string | undefined): number[] {
  if (m > 59) return [];
  if (ampm) {
    if (h < 1 || h > 12) return [];
    return [((h % 12) + (/p/i.test(ampm) ? 12 : 0)) * 60 + m];
  }
  if (h > 23) return [];
  return h >= 1 && h <= 12 ? [(h % 12) * 60 + m, ((h % 12) + 12) * 60 + m] : [h * 60 + m];
}

/** True when the token is the wall-clock time at `at` (host local time) within ±2 minutes. */
function isWallClock(h: number, m: number, ampm: string | undefined, at: Date): boolean {
  const now = at.getHours() * 60 + at.getMinutes();
  return tokenMinutes(h, m, ampm).some((t) => {
    const d = Math.abs(t - now) % DAY_MIN;
    return Math.min(d, DAY_MIN - d) <= CLOCK_TOLERANCE_MIN;
  });
}

/**
 * Replaces clock tokens with `<clock>`. With no `at`, every valid time token is the clock (the
 * status bar band, where the device clock lives whatever its time zone); with `at`, only tokens
 * that equal the host's wall-clock time are.
 */
export const normalizeClock = (t: string | undefined, at?: Date): string | undefined =>
  t?.replace(TIME_TOKEN, (token, h: string, m: string, _s: string | undefined, ampm: string | undefined) => {
    const clock = at ? isWallClock(Number(h), Number(m), ampm, at) : tokenMinutes(Number(h), Number(m), ampm).length > 0;
    return clock ? '<clock>' : token;
  });

/** Roles that only lay out other nodes: an id or label on them says nothing about the content. */
const CONTAINER_ROLE = /^(\w*_layout|\w*view_group|view|other|group|window|application|\w*scroll_view|recycler_view|\w*compose_view|decor_view|content_frame|table|collection)$/i;
/** Roles that draw their own pixels; childless, the hierarchy cannot see what they show. */
const SURFACE_ROLE = /^(surface_view|texture_view|web_view|flutter_view|player_view|video|video_view|map|map_view)$/i;
/** Surfaces that keep small overlays as children (a map's Legal link and logo, a WebView's scroll handle). */
const OVERLAID_SURFACE_ROLE = /^(web_view|map|map_view)$/i;
/** A surface smaller than this fraction of the screen (an ad, a thumbnail, a hidden 0x0 view) does not count. */
const SURFACE_MIN_AREA = 0.1;
/** Children of a map or WebView smaller than this fraction of the screen are overlays, not content. */
const OVERLAY_MAX_AREA = 0.05;
/** A childless node without text or label covering at least this fraction of the screen is a canvas. */
const CANVAS_MIN_AREA = 0.5;

/** Screen size: the reported one, or the hierarchy's extent where it is missing or 0. */
export function screenSize(hierarchy: readonly UiNode[], screen?: { width: number; height: number }): { width: number; height: number } {
  return {
    width: screen?.width || Math.max(0, ...hierarchy.map((n) => n.bounds.x + n.bounds.width)),
    height: screen?.height || Math.max(0, ...hierarchy.map((n) => n.bounds.y + n.bounds.height)),
  };
}

/** Bottom of the status bar band: `STATUS_BAR_FRACTION` of the screen's longer side. */
export const statusBarBottom = (size: { width: number; height: number }): number =>
  STATUS_BAR_FRACTION * Math.max(size.width, size.height);

const area = (n: UiNode): number => Math.max(0, n.bounds.width) * Math.max(0, n.bounds.height);
/** Whether the node lies entirely inside the status bar band ending at `bottom`. */
export const inBand = (n: UiNode, bottom: number): boolean => n.bounds.y + n.bounds.height <= bottom;

/**
 * Whether the hierarchy cannot see what is on screen, so the screenshot must be compared too:
 * - some visible surface (surface_view, texture_view, web_view, flutter_view, a map, a video or
 *   player view; the role matched whole, so `heat_map` is not one) covers at least 10% of the
 *   screen and has no children, or, for a map or WebView, only small ones (each under 5% of the
 *   screen: the Legal link and logo of an iOS map): a map pan, a video frame or a WebView without
 *   accessibility changes only pixels;
 * - some visible childless node that is not a container covers at least 50% of the screen with no
 *   text or label (a drawing view, a game canvas), even if it has an id; or
 * - no node other than a container has a text, label or id, nodes in the status bar band left out
 *   (a canvas, a game, a Flutter or React Native screen without semantics, under a status-bar clock).
 *
 * `screen` is the logical screen size; missing or 0, the hierarchy's extent stands for it.
 */
export function isOpaqueHierarchy(hierarchy: readonly UiNode[], screen?: { width: number; height: number }): boolean {
  if (hierarchy.length === 0) return true;
  const size = screenSize(hierarchy, screen);
  const screenArea = size.width * size.height;
  const byIndex = new Map(hierarchy.map((n) => [n.index, n]));
  const visible = (n: UiNode) => n.visibleToUser !== false;
  const opaqueSurface = (n: UiNode): boolean => {
    if (!visible(n) || !SURFACE_ROLE.test(n.role) || area(n) < SURFACE_MIN_AREA * screenArea) return false;
    if (n.children.length === 0) return true;
    if (!OVERLAID_SURFACE_ROLE.test(n.role)) return false;
    return n.children.every((i) => {
      const child = byIndex.get(i);
      return !child || area(child) < OVERLAY_MAX_AREA * screenArea;
    });
  };
  if (hierarchy.some(opaqueSurface)) return true;
  const canvas = (n: UiNode): boolean =>
    visible(n) && n.children.length === 0 && !CONTAINER_ROLE.test(n.role) && !n.text && !n.label &&
    area(n) >= CANVAS_MIN_AREA * screenArea;
  if (screenArea > 0 && hierarchy.some(canvas)) return true;
  const bottom = statusBarBottom(size);
  return !hierarchy.some((n) => !CONTAINER_ROLE.test(n.role) && !inBand(n, bottom) && Boolean(n.text || n.label || n.id));
}

/**
 * Actions whose effect is only visual on most screens (the hierarchy of a dark-mode screen is the
 * hierarchy of the light one): after them the screenshot is compared as well.
 */
export const changesOnlyPixels = (a: StepAction): boolean => a.type === 'set_appearance';

/** The parts of a node that identify the screen, volatile content left out. */
function stableNode(n: UiNode, clockAt: Date | undefined, bandBottom: number): unknown[] {
  const progress = PROGRESS_ROLE.test(n.role);
  const b = n.bounds;
  // In the status bar band any time is the device clock (whatever its time zone). Elsewhere a time
  // is content, unless the foreground app is unknown (`clockAt` set): then it is the clock when it
  // is the host's wall-clock time.
  const norm = (t: string | undefined) => (inBand(n, bandBottom) ? normalizeClock(t) : clockAt ? normalizeClock(t, clockAt) : t);
  return [
    n.role,
    n.id ?? null,
    // A progress indicator's text and label (a percentage, "Loading 40%") change while the screen does not.
    progress ? null : norm(n.text) ?? null,
    progress ? null : norm(n.label) ?? null,
    norm(n.hint) ?? null,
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
 * bounds, enabled/checked/focused/selected and children of every node). Volatile content is left out:
 * - the clock: any time token (`9:41`, `21:41`, `09:41:05.2`, `9:41 PM`) in a node inside the
 *   status bar band (the top 5% of the screen's longer side), with no comparison to the host's
 *   clock, since the device's time zone may differ. `UiNode` carries no package, so "outside the
 *   app" is approximated by that band. Times elsewhere are content (a time picker, a media
 *   position) and count, except when the foreground app is unknown: then a token anywhere that
 *   equals the wall-clock time at `obs.takenAt` (now when it is missing), in host local time,
 *   within ±2 minutes, is the clock too.
 * - the text and label of progress indicators (normalised role matching
 *   `progress|activity_?indicator`), so a moving percentage alone is not progress.
 *
 * The screenshot: JPEG bytes from the drivers, which this package cannot decode without a new
 * dependency, so there is no tolerant pixel comparison. Instead, when the hierarchy is opaque (see
 * `isOpaqueHierarchy`: a canvas, game, map, video, WebView or Flutter screen) a hash of the
 * screenshot bytes is part of the fingerprint, so either the hierarchy or the image changing
 * counts as a change. On such screens a blinking cursor or a status-bar tick also counts: the
 * guard errs towards letting the step continue, and `maxActions` still bounds it. Otherwise the
 * screenshot is left out (it changes with every cursor blink and clock tick).
 */
export function screenFingerprint(obs: Observation): string {
  const h = elementsHash(obs);
  if (isOpaqueHierarchy(obs.hierarchy, obs.screen)) h.update('\0screenshot:').update(obs.screenshot);
  return h.digest('hex');
}

/** screenFingerprint without the screenshot an opaque screen adds: whether two element lists say the same. */
export const elementFingerprint = (obs: Observation): string => elementsHash(obs).digest('hex');

function elementsHash(obs: Observation): ReturnType<typeof createHash> {
  const h = createHash('sha256');
  const takenAt = Number.isFinite(obs.takenAt) && obs.takenAt > 0 ? obs.takenAt : Date.now();
  const bandBottom = statusBarBottom(screenSize(obs.hierarchy, obs.screen));
  const clockAt = obs.foregroundApp ? undefined : new Date(takenAt);
  h.update(JSON.stringify([
    obs.foregroundApp,
    obs.screen ? [obs.screen.width, obs.screen.height] : null,
    obs.hierarchy.map((n) => stableNode(n, clockAt, bandBottom)),
  ]));
  return h;
}

/** What makes two actions identical: the whole action (type, points, text, key...) and the selector of its target. */
const actionKey = (action: StepAction, selector?: unknown): string => JSON.stringify([action, selector ?? null]);

export interface ProgressOptions {
  /**
   * Device actions in a row with no screen change after which the step is stuck. Each device
   * action counts (a tap with `repeat: 3` counts 3, typing after a tap counts too); waits do not
   * count. Default 4.
   */
  maxNoChange?: number;
  /**
   * Identical consecutive actions (waits excluded) on an unchanged screen after which the step is
   * stuck. Default 4, or `maxNoChange` when that is lower. Giving both with `maxRepeats` above
   * `maxNoChange` is a RangeError; given alone above the default `maxNoChange`, it never trips
   * before `maxNoChange` does.
   */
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
 * Counts actions that made no progress. Fed once per loop turn with the actions attempted and
 * whether the screen changed (see `screenFingerprint`); a change resets both counts.
 *
 * - no change: device actions attempted while the screen stayed the same (deviceActionCount:
 *   each tap of a `repeat`). Waits do not count: a wait is how a step lets a slow
 *   screen load, and `maxActions` bounds them.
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
    this.maxRepeats = threshold('maxRepeats', opts.maxRepeats, Math.min(DEFAULT_MAX_REPEATS, this.maxNoChange));
    if (opts.maxNoChange !== undefined && opts.maxRepeats !== undefined && this.maxRepeats > this.maxNoChange) {
      throw new RangeError(`progress.maxRepeats (${this.maxRepeats}) must not exceed progress.maxNoChange (${this.maxNoChange})`);
    }
  }

  /** Record one turn. Returns why the step is stuck, or undefined while it is not. */
  record(attempted: readonly { action: StepAction; selector?: unknown }[], changed: boolean): Stuck | undefined {
    if (changed) {
      this.reset();
      return undefined;
    }
    for (const { action, selector } of attempted) {
      if (action.type === 'wait') continue;
      this.noChange += deviceActionCount(action);
      const key = actionKey(action, selector);
      if (key === this.lastKey) this.repeats++;
      else {
        this.lastKey = key;
        this.repeats = 1;
      }
      this.lastAction = action;
      // Repeats first: "the same tap 4 times" says more than "4 actions changed nothing".
      if (this.repeats >= this.maxRepeats) {
        return { reason: `stuck: ${describe(action)} repeated ${this.repeats} times with no screen change`, noChange: this.noChange, repeats: this.repeats };
      }
      if (this.noChange >= this.maxNoChange) {
        return { reason: `stuck: ${this.noChange} actions in a row with no screen change`, noChange: this.noChange, repeats: this.repeats };
      }
    }
    return undefined;
  }

  /**
   * How close the guard is to tripping, for the planner's history: the count nearer its limit,
   * e.g. `3 of 4 actions before stuck`, or undefined while nothing has counted.
   */
  status(): string | undefined {
    if (this.noChange === 0) return undefined;
    const repeatsLeft = this.maxRepeats - this.repeats;
    const noChangeLeft = this.maxNoChange - this.noChange;
    if (this.lastAction && this.repeats > 1 && repeatsLeft <= noChangeLeft) {
      return `same ${this.lastAction.type} ${this.repeats} of ${this.maxRepeats} times before stuck`;
    }
    return `${this.noChange} of ${this.maxNoChange} actions before stuck`;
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
