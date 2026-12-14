// The video panel's player, apart from the DOM so it can be tested in Node with fakes: it seeks to
// the selected step once the video's metadata is there, SEEK_AFTER_START_S past the step's start
// and within the video (seekTarget). Where a step is in the video is known only then: the video's
// start is its stop request less its duration (videoStartAt, when that fits the start's times), so
// the steps' places are worked out from the duration, not from when the recorder's start answered
// (which can be before or after the first frame). It keeps the step's screenshot over the video until the seek
// has a decoded frame (requestVideoFrameCallback where there is one, else `canplay` or data for the
// position plus FRAME_FALLBACK_MS) or the video plays, so a seek never shows a black frame (the
// problem of finalrun issue #107). While the video plays or is moved, it reports the step being
// played (`timeupdate`). main.ts wires it to the rendered view.
import { offsetIn, seekTarget, stepAtTime, videoMarks, type VideoMark, type VideoTiming } from './model.js';

/** HTMLMediaElement.readyState values. */
export const HAVE_METADATA = 1;
export const HAVE_CURRENT_DATA = 2;
/** Without requestVideoFrameCallback: how long after `seeked` (with data for the position) the frame is taken to be painted. */
export const FRAME_FALLBACK_MS = 150;
/** With requestVideoFrameCallback: show the video anyway this long after `seeked` when it has data for the position but no frame was reported (a callback some browsers skip, as in a background tab). */
export const FRAME_TIMEOUT_MS = 1500;

/** What VideoSync uses of an HTMLVideoElement. */
export interface VideoLike {
  currentTime: number;
  readonly duration: number;
  readonly readyState: number;
  addEventListener(type: string, listener: () => void): void;
  removeEventListener(type: string, listener: () => void): void;
  requestVideoFrameCallback?(callback: () => void): number;
}

/** The screenshot over the video, hidden once the video shows the step's frame. */
export interface OverlayLike {
  hidden: boolean;
}

export interface VideoSyncDeps {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export interface VideoSyncOptions {
  /** The recording's times (its `video` event), on the steps' clock. */
  timing: VideoTiming;
  /** When the selected step started (ms, the steps' clock); undefined: not known, the video plays from its start. */
  stepAt: number | undefined;
  /** When each step started (ms, the steps' clock). */
  steps: readonly { index: number; startedAt: number }[];
  /** The step being played changed: its index, or undefined before the first step. */
  onStep(index: number | undefined): void;
}

/**
 * Seeks `video` to the selected step once its metadata is there, keeps `overlay` (the step's
 * screenshot) shown until the video has the frame there, and reports the step being played as
 * the video plays or is moved.
 */
export class VideoSync {
  /** The seek this controller made and is waiting for (`seeked`). */
  private seeking = false;
  private revealed = false;
  private timer: unknown;
  private current: number | undefined;
  private reported = false;
  /** videoMarks for the duration they were worked out with. */
  private marksFor: { duration: number; marks: readonly VideoMark[] } | undefined;

  constructor(
    private readonly video: VideoLike,
    private readonly overlay: OverlayLike,
    private readonly deps: VideoSyncDeps,
    private readonly opts: VideoSyncOptions,
  ) {
    overlay.hidden = false;
    video.addEventListener('loadedmetadata', this.onMetadata);
    video.addEventListener('seeked', this.onSeeked);
    video.addEventListener('timeupdate', this.onTime);
    video.addEventListener('playing', this.reveal);
    if (video.readyState >= HAVE_METADATA) this.seek();
  }

  /** Where the selected step starts in the video (seconds), as far as its duration is known now. */
  get offset(): number {
    return this.opts.stepAt === undefined ? 0 : offsetIn(this.opts.timing, this.opts.stepAt, this.video.duration);
  }

  /** Where the seek goes now: just after the selected step's start, within the video. */
  get target(): number {
    return seekTarget(this.offset, this.video.duration);
  }

  /** Every step's start in the video (seconds), in time order, as far as its duration is known now. */
  get marks(): readonly VideoMark[] {
    const duration = this.video.duration;
    if (!this.marksFor || !Object.is(this.marksFor.duration, duration)) {
      this.marksFor = { duration, marks: videoMarks(this.opts, this.opts.timing, duration) };
    }
    return this.marksFor.marks;
  }

  /** Report the step being played again (to a view rendered anew around the same video). */
  announce(): void {
    if (this.reported) this.opts.onStep(this.current);
  }

  dispose(): void {
    this.video.removeEventListener('loadedmetadata', this.onMetadata);
    this.video.removeEventListener('seeked', this.onSeeked);
    this.video.removeEventListener('timeupdate', this.onTime);
    this.video.removeEventListener('playing', this.reveal);
    this.video.removeEventListener('canplay', this.onCanPlay);
    this.clearTimer();
  }

  private readonly onMetadata = (): void => {
    if (!this.seeking && !this.revealed) this.seek();
  };

  private seek(): void {
    this.seeking = true;
    this.video.currentTime = this.target;
  }

  private readonly onSeeked = (): void => {
    // A seek the user made (the controls) needs nothing: the overlay is gone by then.
    if (!this.seeking) return;
    this.seeking = false;
    if (this.revealed) return;
    if (typeof this.video.requestVideoFrameCallback === 'function') {
      this.video.requestVideoFrameCallback(this.reveal);
      this.later(FRAME_TIMEOUT_MS);
    } else if (this.video.readyState >= HAVE_CURRENT_DATA) {
      this.later(FRAME_FALLBACK_MS);
    } else {
      this.video.addEventListener('canplay', this.onCanPlay);
    }
  };

  private readonly onCanPlay = (): void => {
    this.video.removeEventListener('canplay', this.onCanPlay);
    this.later(FRAME_FALLBACK_MS);
  };

  /** Reveal after `ms`, if the video then has data for its position. */
  private later(ms: number): void {
    this.clearTimer();
    this.timer = this.deps.setTimeout(() => {
      this.timer = undefined;
      if (this.video.readyState >= HAVE_CURRENT_DATA) this.reveal();
    }, ms);
  }

  private clearTimer(): void {
    if (this.timer !== undefined) this.deps.clearTimeout(this.timer);
    this.timer = undefined;
  }

  private readonly reveal = (): void => {
    if (this.revealed) return;
    this.revealed = true;
    this.overlay.hidden = true;
    this.clearTimer();
    this.video.removeEventListener('canplay', this.onCanPlay);
  };

  private readonly onTime = (): void => {
    const step = stepAtTime(this.marks, this.video.currentTime);
    if (this.reported && step === this.current) return;
    this.reported = true;
    this.current = step;
    this.opts.onStep(step);
  };
}
