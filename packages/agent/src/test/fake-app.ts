import { createHash } from 'node:crypto';
import type { DeviceInfo, Driver, DriverAction, Observation, Point, StableObservation, UiNode } from '@appolo/devices';

/**
 * A stateful fake app behind the Driver interface, for end-to-end tests of the agent loop. Each
 * screen renders a node tree from the app state; taps hit-test the rendered nodes (deepest node
 * under the point that reacts to a tap) and run its handler, `input_text` fills the focused field,
 * swipes scroll the container under the finger, and the screenshot is a hash of what is rendered,
 * so it changes exactly when the screen does. No timers: `takenAt` comes from a counter.
 */

export type Bounds = UiNode['bounds'];

export interface NodeSpec {
  /** Stable handle for tests (`app.find(key)`); also the resource id unless `id` is given. */
  key: string;
  role: string;
  id?: string;
  text?: string;
  label?: string;
  hint?: string;
  bounds: Bounds;
  /** An editable field bound to `app.fields[field]`; a tap focuses it. */
  field?: string;
  /** A password field: shows one bullet per typed character. */
  secure?: boolean;
  enabled?: boolean;
  /** A scroll container: a swipe inside it changes `app.scrollOf(key)` by the finger's travel, clamped to [0, maxScroll]. */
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
  /** Default 1080 x 2400. */
  size?: { width: number; height: number };
}

export interface FakeAppHooks {
  /** Before `observe()` returns (the loop calls it only for pro's fresh observation); `n` counts from 1. */
  onObserve?: (app: FakeApp, n: number) => void;
  /** Before an action takes effect (after it was recorded). */
  beforePerform?: (app: FakeApp, action: DriverAction) => void;
  /** After an action took effect. */
  afterPerform?: (app: FakeApp, action: DriverAction) => void;
}

interface Rendered { hierarchy: UiNode[]; byKey: Map<string, UiNode>; specs: Map<number, NodeSpec> }

const inside = (p: Point, b: Bounds): boolean => p.x >= b.x && p.x < b.x + b.width && p.y >= b.y && p.y < b.y + b.height;

export class FakeApp implements Driver {
  readonly device: DeviceInfo = { id: 'fake-1', platform: 'android', kind: 'emulator', name: 'Fake Pixel', osVersion: '14' };
  /** Every action as the driver received it (placeholders already resolved by the loop). */
  readonly performed: DriverAction[] = [];
  /** Screens entered, in order, the start screen first. */
  readonly visited: string[];
  readonly fields: Record<string, string> = {};
  /** Free-form app state for the screens' logic (a cart, an error banner...). */
  readonly data: Record<string, unknown> = {};
  focused: string | undefined;
  screen: string;
  /** The app in the foreground: the app under test until something else is launched. */
  foreground: string;
  observes = 0;
  stableCalls = 0;
  private readonly stack: string[] = [];
  private readonly scroll = new Map<string, number>();
  private clock = 0;

  constructor(readonly spec: FakeAppSpec, readonly hooks: FakeAppHooks = {}) {
    this.screen = spec.start;
    this.visited = [spec.start];
    this.foreground = spec.appId;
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

  /** The rendered node for `key` on the current screen, with its index and bounds. */
  find(key: string): UiNode {
    const n = this.render().byKey.get(key);
    if (!n) throw new Error(`fake app: ${key} is not on screen ${this.screen}`);
    return n;
  }

  has(key: string): boolean { return this.render().byKey.has(key); }

  /** The centre of a node, where a tap on it lands. */
  centre(key: string): Point {
    const b = this.find(key).bounds;
    return { x: Math.round(b.x + b.width / 2), y: Math.round(b.y + b.height / 2) };
  }

  snapshot(): Observation {
    const { hierarchy } = this.render();
    const digest = createHash('sha256').update(JSON.stringify([this.foreground, this.screen, hierarchy])).digest();
    return {
      screenshot: new Uint8Array([0x89, 0x50, 0x4e, 0x47, ...digest.subarray(0, 8)]),
      hierarchy,
      foregroundApp: this.foreground,
      takenAt: ++this.clock,
      screen: { ...this.size },
    };
  }

  async observe(signal?: AbortSignal): Promise<Observation> {
    signal?.throwIfAborted();
    this.observes++;
    this.hooks.onObserve?.(this, this.observes);
    return this.snapshot();
  }

  async waitForStable(opts?: { signal?: AbortSignal }): Promise<StableObservation> {
    opts?.signal?.throwIfAborted();
    this.stableCalls++;
    return { ...this.snapshot(), stable: true, waitedMs: 0, polls: 1 };
  }

  async perform(action: DriverAction, signal?: AbortSignal): Promise<void> {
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
      case 'tap':
        for (let i = 0; i < (action.repeat ?? 1); i++) this.tap(action.target);
        return;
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
        if (action.appId === this.spec.appId) this.foreground = this.spec.appId;
        else this.foreground = action.appId;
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
    const hit = hierarchy.filter((n) => inside(p, n.bounds) && n.enabled && (specs.get(n.index)!.onTap || specs.get(n.index)!.field)).pop();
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

  private render(): Rendered {
    const hierarchy: UiNode[] = [];
    const byKey = new Map<string, UiNode>();
    const specs = new Map<number, NodeSpec>();
    const add = (spec: NodeSpec): number => {
      const index = hierarchy.length;
      const value = spec.field !== undefined ? this.fields[spec.field] ?? '' : undefined;
      const text = value !== undefined ? (spec.secure ? '•'.repeat(value.length) : value) : spec.text;
      const node: UiNode = {
        index,
        role: spec.role,
        id: spec.id ?? spec.key,
        bounds: { ...spec.bounds },
        enabled: spec.enabled ?? true,
        children: [],
        ...(text ? { text } : {}),
        ...(spec.label ? { label: spec.label } : {}),
        ...(spec.hint ? { hint: spec.hint } : {}),
        ...(spec.field !== undefined ? { editable: true, focused: this.focused === spec.field } : {}),
        ...(spec.scrollable ? { scrollable: true } : {}),
      };
      hierarchy.push(node);
      byKey.set(spec.key, node);
      specs.set(index, spec);
      for (const child of spec.children ?? []) node.children.push(add(child));
      return index;
    };
    if (this.foreground === this.spec.appId) for (const root of this.spec.screens[this.screen]!.render(this)) add(root);
    else add({ key: 'other-app', role: 'android.widget.FrameLayout', text: this.foreground, bounds: { x: 0, y: 0, ...this.size } });
    return { hierarchy, byKey, specs };
  }
}

// ---------------------------------------------------------------------------------------------
// Apps used by the end-to-end tests.

export const SHOP_APP = 'com.example.shop';

const W = 1080;

/**
 * Sign in, then Home. Log in does nothing while a field is empty; with `serverDown` it shows an
 * error banner and stays on the sign-in screen; with the right credentials it opens Home.
 */
export function loginApp(credentials: { email: string; password: string }, opts: { serverDown?: boolean } = {}): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'login',
    screens: {
      login: {
        render: (app) => [
          { key: 'title', role: 'android.widget.TextView', text: 'Sign in to Shop', bounds: { x: 0, y: 200, width: W, height: 120 } },
          { key: 'email', role: 'android.widget.EditText', hint: 'Email', field: 'email', bounds: { x: 60, y: 500, width: 960, height: 140 } },
          { key: 'password', role: 'android.widget.EditText', hint: 'Password', field: 'password', secure: true, bounds: { x: 60, y: 700, width: 960, height: 140 } },
          {
            key: 'login', role: 'android.widget.Button', text: 'Log in', bounds: { x: 60, y: 900, width: 960, height: 140 },
            onTap: (a) => {
              if (!a.fields.email || !a.fields.password) return;
              if (opts.serverDown) a.data.error = 'Error: could not reach the server';
              else if (a.fields.email === credentials.email && a.fields.password === credentials.password) a.goTo('home');
              else a.data.error = 'Wrong email or password';
            },
          },
          ...(app.data.error ? [{ key: 'error', role: 'android.widget.TextView', text: String(app.data.error), bounds: { x: 60, y: 1100, width: 960, height: 100 } }] : []),
        ],
      },
      home: {
        render: (app) => [
          { key: 'welcome', role: 'android.widget.TextView', text: `Welcome, ${app.fields.email}`, bounds: { x: 0, y: 200, width: W, height: 120 } },
          { key: 'shop', role: 'android.widget.Button', text: 'Start shopping', bounds: { x: 60, y: 600, width: 960, height: 140 } },
        ],
      },
    },
  };
}

export const SHOP_ITEMS = ['Bread', 'Butter', 'Cheese', 'Eggs', 'Milk', 'Tea', 'Coffee', 'Rice', 'Pasta', 'Beans', 'Apples', 'Pears'];
/** The list viewport: rows of ROW_HEIGHT fully inside it are rendered. */
export const LIST_TOP = 300;
export const LIST_BOTTOM = 2100;
export const ROW_HEIGHT = 200;

/**
 * A product list (a scroll container of rows: a title button that opens the product and a per-row
 * Add to cart button that is identical in every row), a product screen, and a cart line.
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
            if (y < LIST_TOP || y + ROW_HEIGHT > LIST_BOTTOM) return;
            rows.push({
              key: `row:${name}`, role: 'android.view.ViewGroup', bounds: { x: 0, y, width: W, height: ROW_HEIGHT },
              children: [
                { key: `item:${name}`, role: 'android.widget.Button', id: 'item_title', text: name, bounds: { x: 0, y, width: 720, height: ROW_HEIGHT }, onTap: (a) => { a.data.item = name; a.goTo('product'); } },
                { key: `add:${name}`, role: 'android.widget.ImageButton', id: 'add', label: 'Add to cart', bounds: { x: 760, y: y + 40, width: 280, height: 120 }, onTap: (a) => { a.data.cart = [...((a.data.cart as string[]) ?? []), name]; } },
              ],
            });
          });
          const cart = (app.data.cart as string[] | undefined) ?? [];
          return [
            { key: 'cart', role: 'android.widget.Button', text: `Cart (${cart.length})`, bounds: { x: 700, y: 100, width: 340, height: 120 } },
            { key: 'list', role: 'androidx.recyclerview.widget.RecyclerView', scrollable: { maxScroll }, bounds: { x: 0, y: LIST_TOP, width: W, height: LIST_BOTTOM - LIST_TOP }, children: rows },
          ];
        },
      },
      product: {
        render: (app) => [
          { key: 'product-title', role: 'android.widget.TextView', text: `${String(app.data.item)} details`, bounds: { x: 0, y: 200, width: W, height: 120 } },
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
            { key: 'note', role: 'android.widget.EditText', hint: 'New note', field: 'note', bounds: { x: 0, y: 150, width: 800, height: 120 } },
            {
              key: 'add', role: 'android.widget.Button', text: 'Add', bounds: { x: 820, y: 150, width: 240, height: 120 },
              onTap: (a) => { a.data.notes = [...notes, a.fields.note ?? '']; a.fields.note = ''; a.focused = 'note'; },
            },
            ...notes.map((text, i) => ({ key: `n${i}`, role: 'android.widget.TextView', text, bounds: { x: 0, y: 300 + i * 60, width: W, height: 60 } })),
          ];
        },
      },
    },
  };
}
