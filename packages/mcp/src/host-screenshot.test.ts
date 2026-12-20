// Host-mode screenshots (openspec lean-mcp-device-tools: "Screenshot size and scale", "A smaller
// screenshot instead of none", "Automatic screenshot in observe").
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { FakeApp, shopApp, SHOP_APP, type FakeAppSpec, type NodeSpec } from '@apollo-run/agent/testing';
import type { Observation, UiNode } from '@apollo-run/devices';
import { autoScreenshot, describedElements, HOST_SMALLER_SCREENSHOT_QUALITY, MAX_HOST_SCREENSHOT_BYTES, MIN_DESCRIBED_ELEMENTS } from './host.js';
import { acquire, call, images, OTHER_APP, world, type Acted, type CallResult, type Observed, type World } from './test-support/host-world.js';
import { BASELINE_JPEG, jpegSaying, jpegWithoutFrame, PROGRESSIVE_JPEG, png } from './test-support/images.js';
import { SCREEN_UNITS } from './tools/host.js';

type Waited = Observed & { matched: boolean };

/** What the fake device's camera returns: `image` for a plain observation, and `retake` (when set) for one asked at a quality. */
interface Camera {
  image: Uint8Array;
  /** The lower-quality screenshot; undefined: the driver has no observeAtQuality. */
  retake?: Uint8Array | Error;
  /** Runs before a lower-quality observation is taken (the screen changed meanwhile). */
  beforeRetake?: (app: FakeApp) => void;
  /** The qualities observeAtQuality was asked for, in order. */
  qualities: number[];
  decorate(app: FakeApp): void;
}

function camera(image: Uint8Array, retake?: Uint8Array | Error): Camera {
  const cam: Camera = {
    image,
    ...(retake !== undefined ? { retake } : {}),
    qualities: [],
    decorate: (app) => {
      const snapshot = app.snapshot.bind(app);
      app.snapshot = () => ({ ...snapshot(), screenshot: cam.image });
      if (cam.retake === undefined) return;
      Object.assign(app, {
        observeAtQuality: async (quality: number): Promise<Observation> => {
          cam.qualities.push(quality);
          cam.beforeRetake?.(app);
          if (cam.retake instanceof Error) throw cam.retake;
          return { ...snapshot(), screenshot: cam.retake! };
        },
      });
    },
  };
  return cam;
}

/** The one image of a result, as bytes. */
function sentImage(result: CallResult): { bytes: Uint8Array; mimeType: string } {
  const all = images(result);
  assert.equal(all.length, 1, 'one image attached');
  const image = all[0] as { data: string; mimeType: string };
  return { bytes: new Uint8Array(Buffer.from(image.data, 'base64')), mimeType: image.mimeType };
}

/** An app whose one screen shows `app.data.texts` text views and `app.data.plain` views with an id and nothing to read. */
function labelsApp(texts: number, plain = 0): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: (app): NodeSpec[] => [
          ...Array.from({ length: Number(app.data.texts ?? texts) }, (_, i) => ({ key: `t${i}`, className: 'android.widget.TextView', text: `Line ${i + 1}`, bounds: { x: 0, y: 200 + i * 100, width: 1080, height: 90 } })),
          ...Array.from({ length: plain }, (_, i) => ({ key: `p${i}`, className: 'android.widget.ImageView', id: `tile_${i}`, bounds: { x: i * 100, y: 1800, width: 90, height: 90 } })),
        ],
      },
    },
  };
}

// 800 x 700 x 3 bytes of noise: a PNG over the 1.5 MiB limit, built once.
const HUGE_PNG = png(800, 700, { noise: true });
/** A real JPEG whose header says half the fake screen (1080 x 2400). */
const HALF_JPEG = jpegSaying(BASELINE_JPEG, 540, 1200);

test('a sent screenshot says its pixel size and the factor that turns its pixels into screen units, for PNG and JPEG, in observe_device, act_on_device and wait_for_condition', async (t) => {
  const cam = camera(png(540, 1200));
  const w = await world(t, {}, { driver: cam.decorate });
  const session = await acquire(w);

  // observe and act say in one sentence which units a point is in, and how to get there from the image.
  const { tools } = await w.client.listTools();
  assert.match(SCREEN_UNITS, /^Points and element bounds are in `screen` units, not screenshot pixels: multiply a position read off the screenshot by screenshot\.scale\.$/);
  for (const name of ['observe_device', 'act_on_device']) {
    const description = tools.find((tool) => tool.name === name)?.description ?? '';
    assert.equal(description.split(SCREEN_UNITS).length, 2, `${name} says it once`);
  }

  // PNG, half the 1080 x 2400 screen: one image pixel is two screen units.
  const first = await call<Observed>(w, 'observe_device', { session, includeScreenshot: true });
  assert.deepEqual(first.out.observation.screen, { width: 1080, height: 2400 });
  assert.deepEqual(first.out.screenshot, { sent: true, mimeType: 'image/png', bytes: cam.image.byteLength, width: 540, height: 1200, scale: 2, quality: null, note: null });
  assert.deepEqual(sentImage(first.result), { bytes: cam.image, mimeType: 'image/png' });

  // A baseline JPEG the size of the screen: scale 1.
  cam.image = jpegSaying(BASELINE_JPEG, 1080, 2400);
  const jpeg = await call<Observed>(w, 'observe_device', { session, includeScreenshot: true });
  assert.deepEqual(jpeg.out.screenshot, { sent: true, mimeType: 'image/jpeg', bytes: cam.image.byteLength, width: 1080, height: 2400, scale: 1, quality: null, note: null });
  assert.equal(sentImage(jpeg.result).mimeType, 'image/jpeg');

  // A progressive JPEG at 70% of the screen, in act's result: the factor is not a round number, and never a constant of the code.
  cam.image = jpegSaying(PROGRESSIVE_JPEG, 756, 1680);
  const acted = await call<Acted>(w, 'act_on_device', { session, action: { type: 'hide_keyboard' }, includeScreenshot: true });
  assert.deepEqual(acted.out.screenshot, { sent: true, mimeType: 'image/jpeg', bytes: cam.image.byteLength, width: 756, height: 1680, scale: 1.4286, quality: null, note: null });

  // wait_for_condition attaches the same.
  cam.image = png(360, 800);
  const waited = await call<Waited>(w, 'wait_for_condition', { session, gone: 'Never on this screen', timeoutS: 5, includeScreenshot: true });
  assert.equal(waited.out.matched, true);
  assert.deepEqual(waited.out.screenshot, { sent: true, mimeType: 'image/png', bytes: cam.image.byteLength, width: 360, height: 800, scale: 3, quality: null, note: null });

  // An image of another shape than the screen (48 x 80 against 1080 x 2400): its size is said, no factor is guessed.
  cam.image = BASELINE_JPEG;
  const odd = await call<Observed>(w, 'observe_device', { session, includeScreenshot: true });
  assert.deepEqual(odd.out.screenshot, { sent: true, mimeType: 'image/jpeg', bytes: cam.image.byteLength, width: 48, height: 80, scale: null, quality: null, note: null });

  // A JPEG whose frame header cannot be found is still sent: without a size or a factor.
  cam.image = jpegWithoutFrame(BASELINE_JPEG);
  const unread = await call<Observed>(w, 'observe_device', { session, includeScreenshot: true });
  assert.deepEqual(unread.out.screenshot, { sent: true, mimeType: 'image/jpeg', bytes: cam.image.byteLength, width: null, height: null, scale: null, quality: null, note: null });
  assert.equal(images(unread.result).length, 1);
});

test('observe_device without includeScreenshot sends the image on the first observation and when the foreground app changed; otherwise it sends the element list alone and says how to get the image', async (t) => {
  const cam = camera(png(540, 1200));
  const w = await world(t, {}, { app: shopApp, driver: cam.decorate });
  const session = await acquire(w);
  const app = w.drivers[0]!;

  const first = await call<Observed>(w, 'observe_device', { session });
  assert.equal(first.out.screenshot?.sent, true);
  assert.match(first.out.screenshot?.note ?? '', /^sent as the session's first screenshot; later ones come when the foreground app changes or the element list is sparse \(includeScreenshot: true always sends it, false never\)$/);
  assert.deepEqual([first.out.screenshot?.width, first.out.screenshot?.height, first.out.screenshot?.scale], [540, 1200, 2]);
  assert.equal(images(first.result).length, 1);

  // The same app, a list that describes the screen: no image, and the result says why and how to get one.
  const second = await call<Observed>(w, 'observe_device', { session });
  assert.ok(second.out.observation.listed >= MIN_DESCRIBED_ELEMENTS);
  assert.deepEqual(second.out.screenshot, {
    sent: false,
    mimeType: 'image/png',
    bytes: cam.image.byteLength,
    width: null,
    height: null,
    scale: null,
    quality: null,
    note: second.out.screenshot?.note ?? null,
  });
  assert.match(
    second.out.screenshot?.note ?? '',
    /^not sent: the element list describes this screen \(\d+ elements with a text or label, and the app is the one the last screenshot showed\); pass includeScreenshot: true to get the image$/,
  );
  assert.equal(images(second.result).length, 0);

  // true always sends it (and says nothing about why); false never, and says nothing at all.
  const asked = await call<Observed>(w, 'observe_device', { session, includeScreenshot: true });
  assert.equal(asked.out.screenshot?.sent, true);
  assert.equal(asked.out.screenshot?.note, null);
  assert.equal(images(asked.result).length, 1);
  const never = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  assert.equal(never.out.screenshot, null);
  assert.equal(images(never.result).length, 0);

  // Another app comes to the front. A call that observes without a screenshot in between does not use the change up.
  app.foreground = OTHER_APP;
  const between = await call<Waited>(w, 'wait_for_condition', { session, gone: 'Never on this screen', timeoutS: 5 });
  assert.equal(between.out.observation.foregroundApp, OTHER_APP);
  assert.equal(between.out.screenshot, null);
  const other = await call<Observed>(w, 'observe_device', { session });
  assert.equal(other.out.screenshot?.sent, true);
  assert.equal(other.out.screenshot?.note, `sent because the foreground app changed since the last screenshot ("${SHOP_APP}" then)`);
  assert.equal(images(other.result).length, 1);

  // Back in the session's app: sent again once, then the list alone.
  app.foreground = SHOP_APP;
  const back = await call<Observed>(w, 'observe_device', { session });
  assert.equal(back.out.screenshot?.note, `sent because the foreground app changed since the last screenshot ("${OTHER_APP}" then)`);
  const settled = await call<Observed>(w, 'observe_device', { session });
  assert.equal(settled.out.screenshot?.sent, false);
  assert.equal(images(settled.result).length, 0);
});

test('a screenshot another call sent counts: after act_on_device showed the screen, observe_device does not send the same app again', async (t) => {
  const w = await world(t, {}, { app: shopApp, driver: camera(png(540, 1200)).decorate });
  const session = await acquire(w);
  const acted = await call<Acted>(w, 'act_on_device', { session, action: { type: 'hide_keyboard' }, includeScreenshot: true });
  assert.equal(acted.out.screenshot?.sent, true);
  assert.equal(acted.out.screenshot?.note, null, 'an image that was asked for carries no reason');
  const { out, result } = await call<Observed>(w, 'observe_device', { session });
  assert.equal(out.screenshot?.sent, false);
  assert.match(out.screenshot?.note ?? '', /^not sent: the element list describes this screen/);
  assert.equal(images(result).length, 0);

  // act, wait_for_condition and observe { includeScreenshot: false } send none unless asked.
  const quiet = await call<Acted>(w, 'act_on_device', { session, action: { type: 'hide_keyboard' } });
  assert.equal(quiet.out.screenshot, null);
  assert.equal(images(quiet.result).length, 0);
});

test('a sparse element list sends the screenshot every time: under 5 elements with a text or label, whatever else is listed', async (t) => {
  // Four lines of text and twelve image tiles that have an id and nothing to read.
  const w = await world(t, {}, { app: () => labelsApp(4, 12), driver: camera(png(540, 1200)).decorate });
  const session = await acquire(w);
  const app = w.drivers[0]!;
  await call<Observed>(w, 'observe_device', { session });

  const sparse = await call<Observed>(w, 'observe_device', { session });
  assert.ok(sparse.out.observation.listed >= 16, `the tiles are listed (${sparse.out.observation.listed} elements)`);
  assert.equal(sparse.out.screenshot?.sent, true);
  assert.equal(
    sparse.out.screenshot?.note,
    "sent because the element list is sparse (4 elements with a text or label in the app's window, under 5): aim by the image where the list names nothing, multiplying its pixels by scale",
  );
  assert.equal(images(sparse.result).length, 1);

  // A fifth line: the list describes the screen.
  app.data.texts = 5;
  const enough = await call<Observed>(w, 'observe_device', { session });
  assert.equal(enough.out.screenshot?.sent, false);
  assert.match(enough.out.screenshot?.note ?? '', /^not sent: the element list describes this screen \(5 elements with a text or label/);

  // A canvas: nothing to read at all.
  app.data.texts = 0;
  const canvas = await call<Observed>(w, 'observe_device', { session });
  assert.equal(canvas.out.screenshot?.sent, true);
  assert.match(canvas.out.screenshot?.note ?? '', /^sent because the element list is sparse \(0 elements with a text or label/);
  app.data.texts = 1;
  const one = await call<Observed>(w, 'observe_device', { session });
  assert.match(one.out.screenshot?.note ?? '', /^sent because the element list is sparse \(1 element with a text or label/);
});

const node = (index: number, over: Partial<UiNode>): UiNode => ({ index, role: 'text', bounds: { x: 0, y: 100 + index * 50, width: 300, height: 40 }, enabled: true, children: [], ...over });
const observation = (hierarchy: UiNode[], foregroundApp = SHOP_APP): Observation => ({ screenshot: new Uint8Array(), hierarchy, foregroundApp, takenAt: 0, screen: { width: 393, height: 852 } });
const all = (obs: Observation): Map<number, UiNode> => new Map(obs.hierarchy.map((n) => [n.index, n]));

test('describedElements counts the listed elements with a text, label or hint in the app\'s own window: not an id alone, not System UI, not the iOS status bar', () => {
  const android = observation([
    node(0, { text: 'Orders', package: SHOP_APP }),
    node(1, { label: 'Open cart', role: 'button', package: SHOP_APP }),
    node(2, { hint: 'Search', role: 'textfield', package: SHOP_APP }),
    node(3, { id: 'com.example.shop:id/content', role: 'frame', package: SHOP_APP }), // an id alone names nothing
    node(4, { role: 'button', clickable: true, package: SHOP_APP }), // nor does a role alone
    node(5, { text: '9:41', package: 'com.android.systemui' }), // System UI's clock
    node(6, { label: 'Back', role: 'button', package: 'com.android.systemui' }),
    node(7, { text: 'q', role: 'key', package: 'com.google.android.inputmethod.latin' }), // a keyboard key
    node(8, { text: 'Total' }), // no package reported: counted
  ]);
  assert.equal(describedElements(android, all(android), 'android'), 4);
  // Only what the list shows counts: an element the list left out describes nothing to the agent.
  assert.equal(describedElements(android, new Map([[0, android.hierarchy[0]!], [5, android.hierarchy[5]!]]), 'android'), 1);

  const ios = observation([
    node(0, { role: 'status_bar', bounds: { x: 0, y: 0, width: 393, height: 54 } }),
    node(1, { label: '9:41', bounds: { x: 20, y: 10, width: 60, height: 20 } }), // inside the status bar
    node(2, { label: '100% battery power', bounds: { x: 330, y: 10, width: 40, height: 20 } }),
    node(3, { label: 'Log in', role: 'button', bounds: { x: 20, y: 600, width: 353, height: 50 } }),
    node(4, { text: 'Shop', bounds: { x: 20, y: 80, width: 353, height: 40 } }),
  ]);
  assert.equal(describedElements(ios, all(ios), 'ios'), 2);
  // The same nodes on Android, where the role means nothing: all four count.
  assert.equal(describedElements(ios, all(ios), 'android'), 4);
});

test('autoScreenshot: first, app changed, sparse, and listed, in that order of precedence', () => {
  const texts = (n: number, app = SHOP_APP) => observation(Array.from({ length: n }, (_, i) => node(i, { text: `Line ${i}`, package: app })), app);
  const full = texts(MIN_DESCRIBED_ELEMENTS);
  const sparse = texts(MIN_DESCRIBED_ELEMENTS - 1);
  assert.equal(MIN_DESCRIBED_ELEMENTS, 5);
  // No screenshot sent yet: the first one goes whatever the list says.
  assert.deepEqual([autoScreenshot(undefined, full, all(full), 'android').send, autoScreenshot(undefined, full, all(full), 'android').why], [true, 'first']);
  assert.equal(autoScreenshot(undefined, sparse, all(sparse), 'android').why, 'first');
  // Another app than the last screenshot showed, though its list is full.
  const other = texts(8, OTHER_APP);
  assert.deepEqual([autoScreenshot(SHOP_APP, other, all(other), 'android').send, autoScreenshot(SHOP_APP, other, all(other), 'android').why], [true, 'app']);
  // The same app: by the list.
  assert.deepEqual([autoScreenshot(SHOP_APP, sparse, all(sparse), 'android').send, autoScreenshot(SHOP_APP, sparse, all(sparse), 'android').why], [true, 'sparse']);
  assert.deepEqual([autoScreenshot(SHOP_APP, full, all(full), 'android').send, autoScreenshot(SHOP_APP, full, all(full), 'android').why], [false, 'listed']);
  assert.match(autoScreenshot(SHOP_APP, full, all(full), 'android').note, /pass includeScreenshot: true to get the image$/);
});

async function hugeWorld(t: Parameters<typeof world>[0], cam: Camera, files: Record<string, string> = {}, env: Record<string, string> = {}): Promise<{ w: World; session: string }> {
  assert.ok(HUGE_PNG.byteLength > MAX_HOST_SCREENSHOT_BYTES, `the test image is over the limit (${HUGE_PNG.byteLength} bytes)`);
  const w = await world(t, files, { app: shopApp, driver: cam.decorate, env });
  return { w, session: await acquire(w, Object.keys(files).length ? { env: 'dev' } : undefined) };
}

test('a screenshot over the limit is taken once more at a lower JPEG quality and sent, and the result says which quality', async (t) => {
  const cam = camera(HUGE_PNG, HALF_JPEG);
  const { w, session } = await hugeWorld(t, cam);

  const { out, result } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: true });
  assert.deepEqual(cam.qualities, [HOST_SMALLER_SCREENSHOT_QUALITY]);
  assert.equal(HOST_SMALLER_SCREENSHOT_QUALITY, 40);
  assert.deepEqual(out.screenshot, {
    sent: true,
    mimeType: 'image/jpeg',
    bytes: HALF_JPEG.byteLength,
    width: 540,
    height: 1200,
    scale: 2,
    quality: 40,
    note: `the first screenshot was ${HUGE_PNG.byteLength} bytes, over the ${MAX_HOST_SCREENSHOT_BYTES} byte limit: this one was taken again at JPEG quality 40`,
  });
  assert.deepEqual(sentImage(result), { bytes: HALF_JPEG, mimeType: 'image/jpeg' });

  // act's screenshot too; and an automatic one says both why it was sent and that it was retaken.
  const acted = await call<Acted>(w, 'act_on_device', { session, action: { type: 'hide_keyboard' }, includeScreenshot: true });
  assert.equal(acted.out.screenshot?.quality, 40);
  w.drivers[0]!.foreground = OTHER_APP;
  const auto = await call<Observed>(w, 'observe_device', { session });
  assert.equal(auto.out.screenshot?.quality, 40);
  assert.match(auto.out.screenshot?.note ?? '', /^sent because the foreground app changed since the last screenshot \("com\.example\.shop" then\); the first screenshot was \d+ bytes, over the \d+ byte limit: this one was taken again at JPEG quality 40$/);
  assert.equal(cam.qualities.length, 3);

  // A screenshot observe decides not to send is not taken again.
  w.drivers[0]!.foreground = SHOP_APP;
  await call<Observed>(w, 'observe_device', { session });
  const before = cam.qualities.length;
  const listed = await call<Observed>(w, 'observe_device', { session });
  assert.equal(listed.out.screenshot?.sent, false);
  assert.equal(cam.qualities.length, before);
});

test('a screenshot over the limit is not sent when it cannot be made smaller: no lower-quality call in the driver, still too big, a failed retake', async (t) => {
  // A driver without observeAtQuality.
  const plain = camera(HUGE_PNG);
  const a = await hugeWorld(t, plain);
  const none = await call<Observed>(a.w, 'observe_device', { session: a.session, includeScreenshot: true });
  assert.deepEqual(none.out.screenshot, {
    sent: false,
    mimeType: 'image/png',
    bytes: HUGE_PNG.byteLength,
    width: null,
    height: null,
    scale: null,
    quality: null,
    note: `the screenshot is ${HUGE_PNG.byteLength} bytes, over the ${MAX_HOST_SCREENSHOT_BYTES} byte limit, and this driver cannot take it at a lower quality, so it is not sent; the element list and get_ui_tree describe the screen`,
  });
  assert.equal(images(none.result).length, 0);

  // The lower-quality one is still over the limit.
  const big = camera(HUGE_PNG, HUGE_PNG);
  const b = await hugeWorld(t, big);
  const still = await call<Observed>(b.w, 'observe_device', { session: b.session, includeScreenshot: true });
  assert.deepEqual(big.qualities, [40], 'asked once, not in a loop');
  assert.equal(still.out.screenshot?.sent, false);
  assert.equal(
    still.out.screenshot?.note,
    `the screenshot is ${HUGE_PNG.byteLength} bytes, over the ${MAX_HOST_SCREENSHOT_BYTES} byte limit, and still ${HUGE_PNG.byteLength} bytes when taken again at JPEG quality 40, so it is not sent; the element list and get_ui_tree describe the screen`,
  );
  assert.equal(images(still.result).length, 0);

  // The retake fails: the observation is still returned, without the image.
  const broken = camera(HUGE_PNG, new Error('screencap exited 1'));
  const c = await hugeWorld(t, broken);
  const failed = await call<Observed>(c.w, 'observe_device', { session: c.session, includeScreenshot: true });
  assert.equal(failed.out.screenshot?.sent, false);
  assert.match(failed.out.screenshot?.note ?? '', /over the \d+ byte limit, and taking it again at JPEG quality 40 failed \(.*screencap exited 1.*\), so it is not sent; the element list and get_ui_tree describe the screen$/);
  assert.match(failed.out.observation.elements, /Add to cart/);
  assert.equal(images(failed.result).length, 0);
});

test('a lower-quality retake that shows a secret value is not sent', async (t) => {
  const PIN = '482913';
  const cam = camera(HUGE_PNG, HALF_JPEG);
  // Between the two observations the screen comes to show a secret of the env.
  cam.beforeRetake = (app) => {
    app.data.item = PIN;
    app.goTo('product');
  };
  const files = { '.apollo/env/dev.yaml': 'app:\n  android: com.example.shop\nsecrets:\n  pin: ${APP_PIN}\n' };
  const { w, session } = await hugeWorld(t, cam, files, { APP_PIN: PIN });
  const { out, result } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: true });
  assert.deepEqual(cam.qualities, [40]);
  assert.equal(out.screenshot?.sent, false);
  assert.match(out.screenshot?.note ?? '', /and when it was taken again the screen showed a secret value, so it is not sent/);
  assert.equal(images(result).length, 0);
  assert.ok(!JSON.stringify(result).includes(PIN));
});
