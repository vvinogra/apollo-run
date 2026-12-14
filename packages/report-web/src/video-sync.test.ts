// The recording and the steps: the model's offsets (a step's `at` against the video's start, the
// step being played, where a seek goes) and VideoSync with a fake video element and fake timers:
// the seek target, the screenshot over the video until the seek has a frame (finalrun #107), and
// the step being played on `timeupdate`.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import {
  MAX_VIDEOS,
  SEEK_AFTER_START_S,
  SEEK_END_MARGIN_S,
  buildTimeline,
  seekTarget,
  stepAtTime,
  stepOffset,
  videoForStep,
  videoMarks,
} from './app/model.js';
import { FRAME_FALLBACK_MS, FRAME_TIMEOUT_MS, HAVE_CURRENT_DATA, HAVE_METADATA, VideoSync, type VideoLike } from './app/video-sync.js';

const T0 = 1_765_000_000_000;
const start = (index: number, atMs: number, device?: string): unknown => ({ type: 'step-start', index, kind: 'action', text: `step ${index}`, ...(device ? { device } : {}), at: T0 + atMs });
const end = (index: number, device?: string): unknown => ({ type: 'step-end', step: { index, kind: 'action', text: `step ${index}`, status: 'passed', message: 'ok', durationMs: 1, ...(device ? { device } : {}) } });

test('buildTimeline: step start times, videos and recording warnings', () => {
  const t = buildTimeline([
    start(0, 1000), end(0), start(1, 4500), end(1),
    { type: 'step-start', index: 2, kind: 'action', text: 'x', at: 'soon' },
    { type: 'video', file: 'video.mp4', startedAt: T0 + 400, stoppedAt: T0 + 9000 },
    { type: 'recording', phase: 'start', message: `screen recording did not start on SIM-1: ${'x'.repeat(1000)}` },
  ]);
  assert.deepEqual(t.steps.map((s) => s.startedAt), [T0 + 1000, T0 + 4500, undefined]);
  assert.deepEqual(t.videos, [{ file: 'video.mp4', startedAt: T0 + 400 }]);
  assert.equal(t.recordingWarnings!.length, 1);
  assert.ok(t.recordingWarnings![0]!.message.length <= 300);
  // An attempt without them has neither field.
  const plain = buildTimeline([start(0, 0), end(0)]);
  assert.equal('videos' in plain, false);
  assert.equal('recordingWarnings' in plain, false);
});

test('buildTimeline: only video files runTest names, each with its own role; omitted ones kept as omitted', () => {
  const t = buildTimeline([
    { type: 'video', file: 'video-alice.mp4', device: 'alice', startedAt: 1 },
    { type: 'video', file: 'video-bob.mp4', startedAt: 1 },
    { type: 'video', file: 'video-bob.mp4', device: 'alice', startedAt: 1 },
    { type: 'video', file: 'video.mp4', device: 'bob', startedAt: 1 },
    { type: 'video', file: '../video.mp4', startedAt: 1 },
    { type: 'video', file: 'video.mp4/../../x.mp4', startedAt: 1 },
    { type: 'video', file: 'video.webm', startedAt: 1 },
    { type: 'video', file: 'video.mp4' },
    { type: 'video', file: 'video.mp4', startedAt: Number.NaN },
    { type: 'video', omitted: 'secret', device: 'bob' },
    { type: 'video', file: `video-${'a'.repeat(300)}.mp4`, device: 'a'.repeat(300), startedAt: 1 },
  ]);
  assert.deepEqual(t.videos, [{ file: 'video-alice.mp4', device: 'alice', startedAt: 1 }, { omitted: true, device: 'bob' }]);
  const many = buildTimeline(Array.from({ length: 40 }, () => ({ type: 'video', file: 'video.mp4', startedAt: 1 })));
  assert.equal(many.videos!.length, MAX_VIDEOS);
});

test('offsets: a step\'s start in the video, the step playing at a time, the video of a step\'s role', () => {
  const t = buildTimeline([
    start(0, 1000, 'alice'), end(0, 'alice'), start(1, 4500, 'bob'), end(1, 'bob'), start(2, 4500, 'alice'), end(2, 'alice'), start(3, 9000, 'bob'),
    { type: 'video', file: 'video-alice.mp4', device: 'alice', startedAt: T0 + 400 },
    { type: 'video', file: 'video-bob.mp4', device: 'bob', startedAt: T0 + 1500 },
  ]);
  const alice = t.videos![0]!;
  const bob = t.videos![1]!;
  assert.equal(videoForStep(t, t.steps[1]), bob);
  assert.equal(videoForStep(t, t.steps[0]), alice);
  assert.equal(videoForStep(t, undefined), alice, 'the first one when no step is chosen');
  assert.equal(videoForStep({ steps: [] }, undefined), undefined);
  assert.equal(stepOffset(t.steps[0]!, alice), 0.6);
  assert.equal(stepOffset(t.steps[0]!, bob), 0, 'a step before the recording started: its start');
  assert.equal(stepOffset({}, alice), undefined);
  assert.equal(stepOffset(t.steps[0]!, { omitted: true }), undefined);
  const marks = videoMarks(t, bob);
  assert.deepEqual(marks, [{ index: 0, at: 0 }, { index: 1, at: 3 }, { index: 2, at: 3 }, { index: 3, at: 7.5 }]);
  assert.equal(stepAtTime(marks, 2.99), 0);
  assert.equal(stepAtTime(marks, 3), 2, 'two steps at once: the later one');
  assert.equal(stepAtTime(marks, 100), 3);
  assert.equal(stepAtTime(videoMarks(t, alice), 0.1), undefined, 'before the first step');
});

test('seekTarget: just after the start, within [0, duration - margin]', () => {
  assert.equal(seekTarget(3, 60), 3 + SEEK_AFTER_START_S);
  assert.equal(seekTarget(0, 60), SEEK_AFTER_START_S);
  assert.equal(seekTarget(59.99, 60), 60 - SEEK_END_MARGIN_S);
  assert.equal(seekTarget(120, 60), 60 - SEEK_END_MARGIN_S);
  assert.equal(seekTarget(5, Number.NaN), 5 + SEEK_AFTER_START_S, 'duration not known yet');
  assert.equal(seekTarget(5, Infinity), 5 + SEEK_AFTER_START_S);
  assert.equal(seekTarget(5, 0.02), 0, 'a video shorter than the margin');
  assert.equal(seekTarget(-4, 60), 0);
  assert.equal(seekTarget(Number.NaN, 60), 0);
});

/** A video element: listeners by type, a settable position, readyState and duration set by the test. */
class FakeVideo implements VideoLike {
  readyState = 0;
  duration = Number.NaN;
  readonly seeks: number[] = [];
  private time = 0;
  readonly listeners = new Map<string, Set<() => void>>();
  frameCallbacks: (() => void)[] | undefined;

  get currentTime(): number { return this.time; }
  set currentTime(t: number) {
    this.time = t;
    this.seeks.push(t);
  }

  addEventListener(type: string, fn: () => void): void {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set());
    this.listeners.get(type)!.add(fn);
  }
  removeEventListener(type: string, fn: () => void): void {
    this.listeners.get(type)?.delete(fn);
  }
  fire(type: string): void {
    for (const fn of [...(this.listeners.get(type) ?? [])]) fn();
  }
  /** Play on to `t`: the browser moves currentTime itself, without a seek. */
  playTo(t: number): void {
    this.time = t;
    this.fire('timeupdate');
  }
  get count(): number {
    return [...this.listeners.values()].reduce((n, s) => n + s.size, 0);
  }
}

/** A video that has requestVideoFrameCallback: callbacks run on `frame()`. */
class FrameVideo extends FakeVideo {
  override frameCallbacks: (() => void)[] = [];
  requestVideoFrameCallback(cb: () => void): number {
    this.frameCallbacks.push(cb);
    return this.frameCallbacks.length;
  }
  frame(): void {
    const cbs = this.frameCallbacks;
    this.frameCallbacks = [];
    for (const cb of cbs) cb();
  }
}

class Timers {
  now = 0;
  private next = 1;
  readonly timers = new Map<number, { at: number; fn: () => void }>();
  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = this.next++;
    this.timers.set(id, { at: this.now + ms, fn });
    return id;
  };
  clearTimeout = (id: unknown): void => void this.timers.delete(id as number);
  tick(ms: number): void {
    const end = this.now + ms;
    for (;;) {
      const due = [...this.timers.entries()].filter(([, t]) => t.at <= end).sort((x, y) => x[1].at - y[1].at)[0];
      if (!due) break;
      this.timers.delete(due[0]);
      this.now = due[1].at;
      due[1].fn();
    }
    this.now = end;
  }
}

const MARKS = [{ index: 0, at: 0 }, { index: 1, at: 3 }, { index: 2, at: 7.5 }];

function setup(video: FakeVideo, offset = 3) {
  const overlay = { hidden: true };
  const timers = new Timers();
  const steps: (number | undefined)[] = [];
  const sync = new VideoSync(video, overlay, timers, { offset, marks: MARKS, onStep: (i) => steps.push(i) });
  return { overlay, timers, steps, sync };
}

test('VideoSync: seeks once the metadata is there, just after the step, and keeps the screenshot until a frame is presented', () => {
  const video = new FrameVideo();
  const s = setup(video);
  assert.equal(s.overlay.hidden, false, 'the screenshot is shown at once');
  assert.deepEqual(video.seeks, [], 'no seek before the metadata');
  video.readyState = HAVE_METADATA;
  video.duration = 12;
  video.fire('loadedmetadata');
  assert.deepEqual(video.seeks, [3 + SEEK_AFTER_START_S]);
  assert.equal(s.sync.target, 3 + SEEK_AFTER_START_S);
  video.fire('loadedmetadata');
  assert.equal(video.seeks.length, 1, 'one seek');
  // The seek ended, but no frame is painted yet: still the screenshot.
  video.fire('seeked');
  assert.equal(s.overlay.hidden, false);
  assert.equal(video.frameCallbacks.length, 1);
  video.readyState = HAVE_CURRENT_DATA;
  s.timers.tick(FRAME_TIMEOUT_MS - 1);
  assert.equal(s.overlay.hidden, false);
  video.frame();
  assert.equal(s.overlay.hidden, true, 'the decoded frame replaces the screenshot');
  assert.equal(s.timers.timers.size, 0);
});

test('VideoSync: the seek is kept inside the video; metadata already there seeks at once', () => {
  const video = new FrameVideo();
  video.readyState = HAVE_METADATA;
  video.duration = 2;
  setup(video, 30);
  assert.deepEqual(video.seeks, [2 - SEEK_END_MARGIN_S]);
  const at0 = new FrameVideo();
  at0.readyState = HAVE_METADATA;
  at0.duration = 10;
  setup(at0, 0);
  assert.deepEqual(at0.seeks, [SEEK_AFTER_START_S], 'the first step: just after the start, past the first keyframe');
});

test('VideoSync without requestVideoFrameCallback: canplay (or data already there), then a short delay', () => {
  const video = new FakeVideo();
  video.readyState = HAVE_METADATA;
  video.duration = 12;
  const s = setup(video);
  video.fire('seeked');
  assert.equal(s.overlay.hidden, false);
  s.timers.tick(10 * FRAME_FALLBACK_MS);
  assert.equal(s.overlay.hidden, false, 'no data for the position yet');
  video.readyState = HAVE_CURRENT_DATA;
  video.fire('canplay');
  s.timers.tick(FRAME_FALLBACK_MS - 1);
  assert.equal(s.overlay.hidden, false);
  s.timers.tick(1);
  assert.equal(s.overlay.hidden, true);

  const ready = new FakeVideo();
  ready.readyState = HAVE_METADATA;
  ready.duration = 12;
  const r = setup(ready);
  ready.readyState = HAVE_CURRENT_DATA;
  ready.fire('seeked');
  r.timers.tick(FRAME_FALLBACK_MS);
  assert.equal(r.overlay.hidden, true);
});

test('VideoSync: a frame callback that never comes; playing; a seek of the user\'s own', () => {
  // With data for the position, the screenshot goes after FRAME_TIMEOUT_MS anyway.
  const video = new FrameVideo();
  video.readyState = HAVE_METADATA;
  video.duration = 12;
  const s = setup(video);
  video.fire('seeked');
  video.readyState = HAVE_CURRENT_DATA;
  s.timers.tick(FRAME_TIMEOUT_MS);
  assert.equal(s.overlay.hidden, true);

  // Playing frames: the screenshot goes, whatever the seek.
  const playing = new FrameVideo();
  const p = setup(playing);
  playing.fire('playing');
  assert.equal(p.overlay.hidden, true);
  playing.readyState = HAVE_METADATA;
  playing.duration = 12;
  playing.fire('loadedmetadata');
  assert.deepEqual(playing.seeks, [], 'no jump once the user plays');

  // A seek the user makes later needs nothing from VideoSync.
  const user = new FrameVideo();
  user.readyState = HAVE_METADATA;
  user.duration = 12;
  const u = setup(user);
  user.fire('seeked');
  user.frame();
  user.fire('seeked');
  assert.equal(user.frameCallbacks.length, 0);
  assert.equal(u.overlay.hidden, true);
});

test('VideoSync: the step being played follows timeupdate; announce reports it again; dispose lets go', () => {
  const video = new FrameVideo();
  video.readyState = HAVE_METADATA;
  video.duration = 12;
  const s = setup(video);
  s.sync.announce();
  assert.deepEqual(s.steps, [], 'nothing to report before the first timeupdate');
  video.fire('timeupdate');
  assert.deepEqual(s.steps, [1], 'the seek lands in the selected step');
  video.playTo(5);
  assert.deepEqual(s.steps, [1], 'reported once per step');
  video.playTo(7.5);
  video.playTo(11);
  assert.deepEqual(s.steps, [1, 2]);
  video.playTo(0);
  assert.deepEqual(s.steps, [1, 2, 0]);
  s.sync.announce();
  assert.deepEqual(s.steps, [1, 2, 0, 0]);
  s.sync.dispose();
  assert.equal(video.count, 0, 'no listener left');
  video.playTo(5);
  assert.deepEqual(s.steps, [1, 2, 0, 0]);
});
