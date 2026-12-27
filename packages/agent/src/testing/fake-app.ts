import { createHash } from 'node:crypto';
import { parseHierarchy, type DeviceInfo, type Driver, type DriverAction, type Observation, type PerformResult, type Point, type StableObservation, type UiNode } from '@apollo-run/devices';

/**
 * A stateful fake app behind the Driver interface, for end-to-end tests of the agent loop. Each
 * screen renders a view tree from the app state. The tree is serialised to the payload the Android
 * driver sends (a flat array of AccNode JSON objects: uuid/parent_uuid/children, `class`, a
 * `pkg:id/name` resource id, content_desc, `is_*` flags, left/top/right/bottom bounds clipped to the
 * parent like getBoundsInScreen, zero-area nodes left out) under a DecorView root window, and parsed
 * with the real `parseHierarchy(payload, 'android')`, so roles, ids, bounds and indices are what the
 * loop gets from a device. Taps are rounded like the gRPC driver does and hit-test the rendered views
 * (the deepest enabled view under the point that reacts to a tap) and run its handler; `input_text`
 * fills the focused field (replacing it with `clear`); swipes scroll the container under the finger;
 * the screenshot is a hash of what is rendered, so it changes exactly when the screen does.
 * `waitForStable` takes its observation through `observe`, like the real drivers. No timers:
 * `takenAt` is epoch ms from a fake clock that advances per frame.
 */

export type Bounds = UiNode['bounds'];

export interface NodeSpec {
  /** Stable handle for tests (`app.find(key)`); never sent to the loop. */
  key: string;
  /** The Android view class, e.g. `android.widget.EditText`. */
  className: string;
  /** The view's resource id name (`email` for `com.example.shop:id/email`), or a full `pkg:id/name`: only where a real app would have one. */
  id?: string;
  text?: string;
  /** content-description. */
  label?: string;
  /** A field's placeholder, reported as `hint_text`; an empty field has no text (as on API 26+). */
  hint?: string;
  /** Unclipped bounds in screen pixels. */
  bounds: Bounds;
  /** An editable field bound to `app.fields[field]`; a tap focuses it. */
  field?: string;
  /** A password field: shows one bullet per typed character. */
  secure?: boolean;
  enabled?: boolean;
  /** A scroll container: a swipe inside it changes `app.scrollOf(key)` by the finger's travel, clamped to [0, maxScroll]. Clips its children. */
  scrollable?: { maxScroll: number };
  onTap?: (app: FakeApp) => void;
  children?: NodeSpec[];
}

export interface ScreenSpec {
  render(app: FakeApp): NodeSpec[];
}

export interface FakeAppSpec {
  appId: string;
  start: string;
  screens: Record<string, ScreenSpec>;
  /** Field values when the app starts (autofill, a remembered account). */
  fields?: Record<string, string>;
  /** Default 1080 x 2400. */
  size?: { width: number; height: number };
}

export interface FakeAppHooks {
  /** Before a direct `observe()` returns (the loop calls it only for pro's fresh observation); `n` counts those from 1. */
  onObserve?: (app: FakeApp, n: number) => void;
  /** When `waitForStable` starts, before it observes; `n` counts from 1. Lets the screen change between two stable frames. */
  onStable?: (app: FakeApp, n: number) => void;
  /** Before an action takes effect (after it was recorded). */
  beforePerform?: (app: FakeApp, action: DriverAction) => void;
  /** After an action took effect. */
  afterPerform?: (app: FakeApp, action: DriverAction) => void;
}

interface Rendered { hierarchy: UiNode[]; payload: string; byKey: Map<string, UiNode>; specs: Map<number, NodeSpec> }

/** 2026-03-02T09:41:00Z: the fake clock's start. */
export const FAKE_EPOCH_MS = Date.UTC(2026, 2, 2, 9, 41);
/** What one observation costs on the fake clock (screenshot and hierarchy dump). */
export const FRAME_MS = 180;

const inside = (p: Point, b: Bounds): boolean => p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;

/** `a` clipped to `b` (left, top, right, bottom), as getBoundsInScreen clips a view to its parents. */
function clip(a: Bounds, b: { l: number; t: number; r: number; b: number }) {
  return { l: Math.max(a.x, b.l), t: Math.max(a.y, b.t), r: Math.min(a.x + a.width, b.r), b: Math.min(a.y + a.height, b.b) };
}

export class FakeApp implements Driver {
  readonly device: DeviceInfo = { id: 'fake-1', platform: 'android', kind: 'emulator', name: 'Fake Pixel', osVersion: '14' };
  /** Every action as the driver received it (placeholders already resolved by the loop). */
  readonly performed: DriverAction[] = [];
  /** Screens entered, in order, the start screen first. */
  readonly visited: string[];
  readonly fields: Record<string, string>;
  /** Free-form app state for the screens' logic (a cart, an error banner...). */
  readonly data: Record<string, unknown> = {};
  focused: string | undefined;
  screen: string;
  /** The app in the foreground: the app under test until something else is launched. */
  foreground: string;
  /** Direct `observe()` calls (pro's fresh observations); those `waitForStable` makes are not counted. */
  observes = 0;
  stableCalls = 0;
  /** The fake clock, epoch ms. */
  now = FAKE_EPOCH_MS;
  private readonly stack: string[] = [];
  private readonly scroll = new Map<string, number>();
  private inStable = false;

  constructor(readonly spec: FakeAppSpec, readonly hooks: FakeAppHooks = {}) {
    this.screen = spec.start;
    this.visited = [spec.start];
    this.foreground = spec.appId;
    this.fields = { ...spec.fields };
  }

  get size() { return this.spec.size ?? { width: 1080, height: 2400 }; }

  goTo(screen: string): void {
    if (!this.spec.screens[screen]) throw new Error(`fake app: no screen ${screen}`);
    this.stack.push(this.screen);
    this.screen = screen;
    this.focused = undefined;
    this.visited.push(screen);
  }

  scrollOf(key: string): number { return this.scroll.get(key) ?? 0; }
  scrollBy(key: string, dy: number): void {
    const spec = this.findSpec(key);
    const max = spec?.scrollable?.maxScroll ?? Infinity;
    this.scroll.set(key, Math.min(max, Math.max(0, this.scrollOf(key) + dy)));
  }

  /** The parsed node for `key` on the current screen, with its index and (visible) bounds. */
  find(key: string): UiNode {
    const n = this.render().byKey.get(key);
    if (!n) throw new Error(`fake app: ${key} is not on screen ${this.screen}`);
    return n;
  }

  has(key: string): boolean { return this.render().byKey.has(key); }

  /** The centre of a node's visible bounds, where a tap on it lands. */
  centre(key: string): Point {
    const b = this.find(key).bounds;
    return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
  }

  /** The driver's hierarchy JSON for the current screen. */
  payload(): string { return this.render().payload; }

  snapshot(): Observation {
    const { hierarchy } = this.render();
    const digest = createHash('sha256').update(JSON.stringify([this.foreground, this.screen, hierarchy])).digest();
    this.now += FRAME_MS;
    return {
      screenshot: new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...digest.subarray(0, 8)]),
      hierarchy,
      foregroundApp: this.foreground,
      takenAt: this.now,
      screen: { ...this.size },
    };
  }

  async observe(signal?: AbortSignal): Promise<Observation> {
    signal?.throwIfAborted();
    if (!this.inStable) {
      this.observes++;
      this.hooks.onObserve?.(this, this.observes);
    }
    return this.snapshot();
  }

  /** The screen never animates: stable at the first poll, then observed like the gRPC drivers do. */
  async waitForStable(opts?: { signal?: AbortSignal }): Promise<StableObservation> {
    opts?.signal?.throwIfAborted();
    this.stableCalls++;
    this.hooks.onStable?.(this, this.stableCalls);
    this.inStable = true;
    try {
      const obs = await this.observe(opts?.signal);
      return { ...obs, stable: true, waitedMs: 0, polls: 1 };
    } finally {
      this.inStable = false;
    }
  }

  async perform(action: DriverAction, signal?: AbortSignal): Promise<PerformResult | void> {
    signal?.throwIfAborted();
    this.performed.push(action);
    this.hooks.beforePerform?.(this, action);
    this.apply(action);
    this.hooks.afterPerform?.(this, action);
  }

  async startRecording(): Promise<void> {}
  async stopRecording(): Promise<void> {}
  async dispose(): Promise<void> {}

  private apply(action: DriverAction): void {
    switch (action.type) {
      case 'tap': {
        // The gRPC driver sends whole pixels.
        const p = { x: Math.round(action.target.x), y: Math.round(action.target.y) };
        for (let i = 0; i < (action.repeat ?? 1); i++) this.tap(p);
        return;
      }
      case 'input_text': {
        if (!this.focused) return;
        this.fields[this.focused] = (action.clear ? '' : this.fields[this.focused] ?? '') + action.text;
        return;
      }
      case 'erase_text': {
        if (!this.focused) return;
        const v = this.fields[this.focused] ?? '';
        this.fields[this.focused] = v.slice(0, Math.max(0, v.length - (action.count ?? v.length)));
        return;
      }
      case 'swipe': {
        const { specs, hierarchy } = this.render();
        const under = hierarchy.filter((n) => inside(action.from, n.bounds) && specs.get(n.index)?.scrollable).pop();
        if (under) this.scrollBy(specs.get(under.index)!.key, action.from.y - action.to.y);
        return;
      }
      case 'back': {
        const prev = this.stack.pop();
        if (prev) { this.screen = prev; this.focused = undefined; this.visited.push(prev); }
        return;
      }
      case 'launch_app':
        this.foreground = action.appId;
        return;
      case 'home':
        this.foreground = 'com.android.launcher';
        return;
      default:
        // Keys, rotation, locale and the rest change nothing in this app.
        return;
    }
  }

  private tap(p: Point): void {
    const { hierarchy, specs } = this.render();
    // Preorder: a later node under the point is deeper or drawn on top.
    const hit = hierarchy.filter((n) => {
      const s = specs.get(n.index);
      return s && inside(p, n.bounds) && n.enabled && (s.onTap || s.field);
    }).pop();
    if (!hit) return;
    const spec = specs.get(hit.index)!;
    if (spec.field) this.focused = spec.field;
    spec.onTap?.(this);
  }

  private findSpec(key: string): NodeSpec | undefined {
    const walk = (nodes: NodeSpec[]): NodeSpec | undefined => {
      for (const n of nodes) {
        if (n.key === key) return n;
        const c = walk(n.children ?? []);
        if (c) return c;
      }
      return undefined;
    };
    return walk(this.spec.screens[this.screen]!.render(this));
  }

  /** The screen as the Android driver's payload, parsed back by the real parser. */
  private render(): Rendered {
    const pkg = this.foreground;
    const flat: Record<string, unknown>[] = [];
    const specOf = new Map<number, NodeSpec>();
    const { width, height } = this.size;
    const add = (spec: NodeSpec, parent: Record<string, unknown> | undefined, area: { l: number; t: number; r: number; b: number }): void => {
      const box = clip(spec.bounds, area);
      // The driver leaves out views with no visible area (scrolled off, clipped away).
      if (box.r <= box.l || box.b <= box.t) return;
      const value = spec.field !== undefined ? this.fields[spec.field] ?? '' : undefined;
      const text = value === undefined ? spec.text : value === '' ? undefined : spec.secure ? '\u2022'.repeat(value.length) : value;
      const uuid = `n${flat.length}`;
      const resource = spec.id && (spec.id.includes(':id/') ? spec.id : `${pkg}:id/${spec.id}`);
      const json: Record<string, unknown> = {
        ...(resource ? { id: resource, resPkgName: resource.split(':id/')[0] } : {}),
        ...(parent ? { parent_uuid: parent['uuid'] } : {}),
        uuid,
        ...(spec.label ? { content_desc: spec.label } : {}),
        ...(text ? { text } : {}),
        ...(spec.hint ? { hint_text: spec.hint } : {}),
        package: pkg,
        class: spec.className,
        is_selected: false,
        is_focused: spec.field !== undefined && this.focused === spec.field,
        is_focusable: spec.field !== undefined,
        is_enabled: spec.enabled ?? true,
        // Like the driver: no checked state on nodes that are not checkable.
        is_checkable: false,
        is_editable: spec.field !== undefined,
        is_clickable: Boolean(spec.onTap || spec.field),
        is_long_clickable: false,
        is_visible_to_user: true,
        is_dismissible: false,
        is_password: spec.secure ?? false,
        is_scrollable: Boolean(spec.scrollable),
        input_type: spec.field !== undefined ? (spec.secure ? 0x81 : 0x21) : 0,
        max_text_length: -1,
        node_index: 0,
        children: [] as string[],
        bounds: { left: box.l, top: box.t, right: box.r, bottom: box.b },
      };
      if (parent) (parent['children'] as string[]).push(uuid);
      specOf.set(flat.length, spec);
      flat.push(json);
      const inner = spec.scrollable ? box : area;
      for (const child of spec.children ?? []) add(child, json, inner);
    };
    const screen = { l: 0, t: 0, r: width, b: height };
    const window: NodeSpec = { key: 'decor', className: 'android.widget.FrameLayout', bounds: { x: 0, y: 0, width, height } };
    const content: NodeSpec = { key: 'content', className: 'android.widget.FrameLayout', id: 'android:id/content', bounds: { x: 0, y: 0, width, height } };
    if (this.foreground === this.spec.appId) {
      content.children = this.spec.screens[this.screen]!.render(this);
    } else {
      content.children = [{ key: 'other-app', className: 'android.widget.TextView', text: this.foreground, bounds: { x: 0, y: 0, width, height } }];
    }
    window.children = [content];
    add(window, undefined, screen);
    const payload = JSON.stringify(flat);
    const hierarchy = parseHierarchy(payload, 'android');
    const byKey = new Map<string, UiNode>();
    const specs = new Map<number, NodeSpec>();
    for (const [i, spec] of specOf) { byKey.set(spec.key, hierarchy[i]!); specs.set(i, spec); }
    return { hierarchy, payload, byKey, specs };
  }
}

// ---------------------------------------------------------------------------------------------
// Apps used by the end-to-end tests.

export const SHOP_APP = 'com.example.shop';

const W = 1080;

export interface LoginOptions {
  /**
   * Log in never reaches the server: it shows "Signing in…" and stays on the sign-in screen. The
   * error banner is left to the test (`app.data.error`), e.g. from an `onStable` hook, so it can
   * appear frames later.
   */
  serverDown?: boolean;
  /** Home shows "API token: <value>" (a value the test must never see in clear). */
  apiToken?: string;
  /** The Email field starts filled with this (a remembered account). */
  prefillEmail?: string;
}

/**
 * Sign in, then Home. Log in does nothing while a field is empty; with the right credentials it
 * opens Home, with wrong ones it shows an error banner (see LoginOptions for the rest).
 */
export function loginApp(credentials: { email: string; password: string }, opts: LoginOptions = {}): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'login',
    ...(opts.prefillEmail !== undefined ? { fields: { email: opts.prefillEmail } } : {}),
    screens: {
      login: {
        render: (app) => [
          { key: 'title', className: 'android.widget.TextView', text: 'Sign in to Shop', bounds: { x: 0, y: 200, width: W, height: 120 } },
          { key: 'email', className: 'android.widget.EditText', id: 'email', hint: 'Email', field: 'email', bounds: { x: 60, y: 500, width: 960, height: 140 } },
          { key: 'password', className: 'android.widget.EditText', id: 'password', hint: 'Password', field: 'password', secure: true, bounds: { x: 60, y: 700, width: 960, height: 140 } },
          {
            key: 'login', className: 'android.widget.Button', id: 'login', text: 'Log in', bounds: { x: 60, y: 900, width: 960, height: 140 },
            onTap: (a) => {
              if (!a.fields.email || !a.fields.password) return;
              if (opts.serverDown) a.data.pending = true;
              else if (a.fields.email === credentials.email && a.fields.password === credentials.password) a.goTo('home');
              else a.data.error = 'Wrong email or password';
            },
          },
          ...(app.data.pending && !app.data.error ? [{ key: 'progress', className: 'android.widget.TextView', text: 'Signing in…', bounds: { x: 60, y: 1100, width: 960, height: 100 } }] : []),
          ...(app.data.error ? [{ key: 'error', className: 'android.widget.TextView', id: 'error_banner', text: String(app.data.error), bounds: { x: 60, y: 1100, width: 960, height: 100 } }] : []),
        ],
      },
      home: {
        render: (app) => [
          { key: 'welcome', className: 'android.widget.TextView', id: 'welcome', text: `Welcome, ${app.fields.email}`, bounds: { x: 0, y: 200, width: W, height: 120 } },
          ...(opts.apiToken !== undefined ? [{ key: 'token', className: 'android.widget.TextView', text: `API token: ${opts.apiToken}`, bounds: { x: 60, y: 400, width: 960, height: 100 } }] : []),
          { key: 'shop', className: 'android.widget.Button', id: 'start_shopping', text: 'Start shopping', bounds: { x: 60, y: 600, width: 960, height: 140 } },
        ],
      },
    },
  };
}

export const SHOP_ITEMS = ['Bread', 'Butter', 'Cheese', 'Eggs', 'Milk', 'Tea', 'Coffee', 'Rice', 'Pasta', 'Beans', 'Apples', 'Pears'];
/** The list viewport. 8.5 rows fit: the row across LIST_BOTTOM is partly visible (clipped bounds). */
export const LIST_TOP = 300;
export const LIST_BOTTOM = 2000;
export const ROW_HEIGHT = 200;

/**
 * A product list (a RecyclerView of rows: a title button that opens the product and a per-row
 * Add to cart button that is identical in every row, both with the same resource id in every row),
 * a product screen, and a cart button.
 */
export function shopApp(): FakeAppSpec {
  const maxScroll = SHOP_ITEMS.length * ROW_HEIGHT - (LIST_BOTTOM - LIST_TOP);
  return {
    appId: SHOP_APP,
    start: 'list',
    screens: {
      list: {
        render: (app) => {
          const offset = app.scrollOf('list');
          const rows: NodeSpec[] = [];
          SHOP_ITEMS.forEach((name, i) => {
            const y = LIST_TOP + i * ROW_HEIGHT - offset;
            // Rows laid out by the RecyclerView: any that reach into the viewport (the parent clips them).
            if (y + ROW_HEIGHT <= LIST_TOP || y >= LIST_BOTTOM) return;
            rows.push({
              key: `row:${name}`, className: 'android.view.ViewGroup', bounds: { x: 0, y, width: W, height: ROW_HEIGHT },
              children: [
                { key: `item:${name}`, className: 'android.widget.Button', id: 'item_title', text: name, bounds: { x: 0, y, width: 720, height: ROW_HEIGHT }, onTap: (a) => { a.data.item = name; a.goTo('product'); } },
                { key: `add:${name}`, className: 'android.widget.ImageButton', id: 'add_to_cart', label: 'Add to cart', bounds: { x: 760, y: y + 40, width: 280, height: 120 }, onTap: (a) => { a.data.cart = [...((a.data.cart as string[]) ?? []), name]; } },
              ],
            });
          });
          const cart = (app.data.cart as string[] | undefined) ?? [];
          return [
            { key: 'cart', className: 'android.widget.Button', id: 'cart', text: `Cart (${cart.length})`, bounds: { x: 700, y: 100, width: 340, height: 120 } },
            { key: 'list', className: 'androidx.recyclerview.widget.RecyclerView', id: 'product_list', scrollable: { maxScroll }, bounds: { x: 0, y: LIST_TOP, width: W, height: LIST_BOTTOM - LIST_TOP }, children: rows },
          ];
        },
      },
      product: {
        render: (app) => [
          { key: 'product-title', className: 'android.widget.TextView', id: 'product_title', text: `${String(app.data.item)} details`, bounds: { x: 0, y: 200, width: W, height: 120 } },
        ],
      },
    },
  };
}

/** One focused field, an Add button that appends the field's text as a note and clears it, and the notes. */
export function notesApp(): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'notes',
    screens: {
      notes: {
        render: (app) => {
          const notes = (app.data.notes as string[] | undefined) ?? [];
          return [
            { key: 'note', className: 'android.widget.EditText', id: 'new_note', hint: 'New note', field: 'note', bounds: { x: 0, y: 150, width: 800, height: 120 } },
            {
              key: 'add', className: 'android.widget.Button', id: 'add', text: 'Add', bounds: { x: 820, y: 150, width: 240, height: 120 },
              onTap: (a) => { a.data.notes = [...notes, a.fields.note ?? '']; a.fields.note = ''; a.focused = 'note'; },
            },
            ...notes.map((text, i) => ({ key: `n${i}`, className: 'android.widget.TextView', text, bounds: { x: 0, y: 300 + i * 60, width: W, height: 60 } })),
          ];
        },
      },
    },
  };
}
