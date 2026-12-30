/**
 * One driver contract for every platform. Android and iOS adapters implement it
 * over the gRPC protocol in `proto/apollo/driver.proto`. The agent imports only
 * these types, never platform code.
 */
export type Platform = 'android' | 'ios';

export interface DeviceInfo {
  id: string;
  platform: Platform;
  kind: 'emulator' | 'simulator' | 'physical';
  name: string;
  osVersion: string;
  /**
   * Discovery state; only `ready` devices are handed out by the pool.
   * `unsupported`: the device can never run tests as it is (e.g. its OS is
   * older than the driver needs). `needs_action`: a person must do something
   * first (plug in a cable, turn on Developer Mode). Neither is waited for;
   * `stateReason` says why.
   */
  state?: 'ready' | 'offline' | 'unauthorized' | 'booting' | 'shutdown' | 'unsupported' | 'needs_action';
  /** Why the device is not ready, in words a user can act on. */
  stateReason?: string;
  /**
   * Android: the other computer its adb server counts as being on (`Adb.remoteHost`), where the
   * driver's port opens. The pool still leases the device: that name may reach this computer.
   */
  remoteAdbHost?: string;
  /**
   * Android: its adb server counts as local, yet opens its forwards elsewhere (a tunnel), so no
   * driver can be reached. Set only by a listing that asked (`ListOptions.checkTunnel`).
   */
  adbTunneled?: boolean;
}

export interface ListOptions {
  /**
   * For telling a user of the devices: also find out whether a local adb server is tunneled
   * (`DeviceInfo.adbTunneled`), which makes a forward on one device and removes it again.
   */
  checkTunnel?: boolean;
}

export interface Point { x: number; y: number }

/** Accessibility node, normalised across platforms. */
export interface UiNode {
  index: number;
  id?: string;
  text?: string;
  label?: string;
  role: string;
  bounds: { x: number; y: number; width: number; height: number };
  enabled: boolean;
  checked?: boolean;
  focused?: boolean;
  /** Extra flags the grounder can use; absent means false. */
  scrollable?: boolean;
  editable?: boolean;
  selected?: boolean;
  /** An Android password field (`is_password`); iOS says it in the role, `secure_text_field`. */
  password?: boolean;
  /**
   * The element reacts to a tap (Android `is_clickable` or `is_long_clickable`). Absent means not
   * reported: iOS snapshots carry no such flag, so iOS leaves it out.
   */
  clickable?: boolean;
  /** Android `is_visible_to_user`, kept only when the driver reports it. */
  visibleToUser?: boolean;
  hint?: string;
  /**
   * Android: the package of the window the node is in (the driver's `package`; its hierarchy holds
   * every window: the app's, System UI's bars and heads-up notifications, the keyboard, overlays).
   * iOS snapshots carry none.
   */
  package?: string;
  /**
   * The node only repeats its parent (same role, names, bounds and state); parsing empties its
   * names, and element lists leave it out. React Native's new architecture on iOS does this for
   * every `<Text>`.
   */
  echo?: true;
  children: number[];
}

export interface Observation {
  /**
   * The whole screen as a JPEG (PNG from some fakes), at a pixel size the driver chooses: it is
   * not `screen`, nor a fixed multiple of it. Android sends 0.7 of the screen's pixels; iOS sends
   * at most 1568 pixels on the long edge (723 x 1568 for a 393 x 852 point iPhone 16). A position
   * on the image maps to the screen per axis: `x * screen.width / imageWidth`.
   */
  screenshot: Uint8Array;
  hierarchy: UiNode[];
  foregroundApp: string;
  takenAt: number;
  /** The hierarchy holds only part of the screen: an element not in it may still be on it. */
  hierarchyTruncated?: boolean;
  /** Logical screen size in the same coordinate space as `UiNode.bounds` and taps. */
  screen?: { width: number; height: number };
}

/** Result of `waitForStable`: the last observation plus which way the wait ended. */
export interface StableObservation extends Observation {
  /** true when two consecutive frames matched (exact hashes, or the driver's tolerant compare); false when the cap was hit. */
  stable: boolean;
  /** Time spent waiting for the screen to settle. */
  waitedMs: number;
  polls: number;
  /** Time spent on the observation after the screen settled (screenshot and hierarchy). Drivers that report timings set it. */
  observeMs?: number;
  /** The whole waitForStable call, settle and observation. Drivers that report timings set it. */
  totalMs?: number;
}

/**
 * `grant` and `deny` set the permission; `unset` returns it to "never asked", so the app's next
 * request shows the system prompt again (Android 11+ / API 30+, and the iOS simulator).
 * On Android `deny` is a plain revoke: it sets no "don't ask again" flag, so the app may still
 * prompt. `deny` and `unset` differ there only once the user has denied the permission themselves
 * (`unset` also clears the user-set and user-fixed flags).
 */
export type PermissionState = 'grant' | 'deny' | 'unset';

export type DriverAction =
  | { type: 'tap'; target: Point; repeat?: number }
  | { type: 'long_press'; target: Point; durationMs?: number }
  | { type: 'input_text'; text: string; clear?: boolean }
  | { type: 'erase_text'; count?: number }
  | { type: 'swipe'; from: Point; to: Point; durationMs?: number }
  | { type: 'drag'; from: Point; to: Point; durationMs?: number }
  | { type: 'pinch'; center: Point; scale: number }
  | { type: 'back' }
  | { type: 'home' }
  | { type: 'hide_keyboard' }
  | { type: 'press_key'; key: string }
  | { type: 'rotate'; orientation: 'portrait' | 'landscape' }
  | { type: 'deep_link'; url: string }
  | { type: 'launch_app'; appId: string; clearState?: boolean; permissions?: Record<string, PermissionState>; args?: Record<string, string> }
  | { type: 'kill_app'; appId: string }
  | { type: 'set_location'; lat: number; lon: number }
  | { type: 'set_appearance'; mode: 'light' | 'dark' }
  | { type: 'set_locale'; locale: string }
  | { type: 'set_permissions'; appId: string; permissions: Record<string, PermissionState> }
  /**
   * Simulated biometrics (emulator / simulator only): `match` and `no_match` answer the prompt on
   * screen; `enroll` makes sure a finger or face is enrolled (iOS simulator; on an Android emulator
   * it only checks, since enrollment needs the Settings app).
   */
  | { type: 'biometric'; result: BiometricResult }
  /**
   * Network conditions (Android): `mode` turns wifi and mobile data off or on; `speed` and `delay`
   * are emulator link presets. The iOS simulator shares the host's network: unsupported there.
   */
  | { type: 'set_network'; mode?: 'online' | 'offline'; speed?: NetworkSpeedPreset; delay?: NetworkDelayPreset }
  /**
   * Put a PNG/JPEG in front of the camera or into the photo library (test-author only). `camera`:
   * the Android emulator's virtual scene (AVD back camera set to `virtualscene`); the iOS simulator
   * has no camera. `gallery`: the photo library on both platforms. `path` is absolute on this host.
   */
  | { type: 'inject_image'; path: string; to: 'camera' | 'gallery' }
  /**
   * A push notification for `appId` (test-author only, never chosen by the model). iOS simulator:
   * delivered to the app with `simctl push`. Android: with `androidAction`, a broadcast with
   * `title`, `body` and `data` extras to the app's own exported (debug) receiver, which must exist;
   * without it, a notification posted by the shell (API 29+): it is attributed to Shell, tapping it
   * does not open the app, and `data` is refused.
   */
  | { type: 'send_push'; appId: string; title: string; body: string; data?: Record<string, string>; androidAction?: string };

export type BiometricResult = 'enroll' | 'match' | 'no_match';
/** Emulator console `network speed` presets. */
export type NetworkSpeedPreset = 'gsm' | 'hscsd' | 'gprs' | 'edge' | 'umts' | 'hsdpa' | 'lte' | 'evdo' | 'full';
/** Emulator console `network delay` presets. */
export type NetworkDelayPreset = 'gprs' | 'edge' | 'umts' | 'none';

export interface WaitForStableOptions {
  /** Poll interval. Default 300 ms. */
  pollMs?: number;
  /** Give up after this long and return `stable: false`. Default 5000 ms. */
  capMs?: number;
  signal?: AbortSignal;
}

export interface InstallAppOptions {
  /** Refuse the file unless its app id (bundle id / package name) is exactly this. */
  expectedAppId?: string;
  signal?: AbortSignal;
}

/** What `installApp` installed, read from the app file itself. */
export interface InstalledApp {
  appId: string;
  version?: string;
  build?: string;
}

/** What `stopRecording` may report about the recording it stopped. */
export interface RecordingStop {
  /**
   * When the recorder was first told to stop (sent SIGINT), epoch ms (`Date.now()`). Earlier than
   * the stopRecording call when dispose or a signal's cleanup stopped the recorder first (one
   * Ctrl-C does): the video's last frame is at or just after it.
   */
  stopSentAt?: number;
}

/** One entry of an app's data directory (`Driver.listAppData`). */
export interface AppDataEntry {
  name: string;
  type: 'file' | 'dir' | 'link' | 'other';
  /** Bytes; null when the listing does not say (directories on some devices). */
  size: number | null;
  /** Last change as the device lists it (`2024-05-01 12:00`), or null. */
  modified: string | null;
}

/** Bytes of one file of an app's data (`Driver.readAppData`). */
export interface AppDataRead {
  data: Uint8Array;
  /** The file holds more than `maxBytes`: only the first `maxBytes` were read. */
  truncated: boolean;
}

/**
 * Why an app's data cannot be read: `not_debuggable` (Android `run-as` needs a debuggable build),
 * `not_found` (no such app or path), `not_a_file` (a directory where a file was asked for).
 */
export class AppDataError extends Error {
  override readonly name = 'AppDataError';
  constructor(readonly reason: 'not_debuggable' | 'not_found' | 'not_a_file', message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** Android frame statistics (`dumpsys gfxinfo <pkg>`), since the app started or the last reset. */
export interface FrameStats {
  totalFrames: number;
  jankyFrames: number;
  /** Share of janky frames, in percent (as gfxinfo prints it). */
  jankyPercent: number;
  p50Ms: number | null;
  p90Ms: number | null;
  p95Ms: number | null;
  p99Ms: number | null;
  /** gfxinfo's `Stats since` (monotonic ns): changes on a reset or a new app process. */
  statsSince: string | null;
}

/** What `Driver.appPerf` measured; a part the platform cannot measure is null, and `note` says why. */
export interface AppPerf {
  frames: FrameStats | null;
  /**
   * Kilobytes: Android total PSS (and RSS when listed); the iOS simulator the app process's RSS
   * and, when vmmap can read it, its physical footprint.
   */
  memory: { totalPssKb: number | null; rssKb: number | null; footprintKb?: number | null } | null;
  notes: string[];
}

/** What a caller should know about an action that went through, such as an effect that does not show yet. */
export interface PerformResult {
  note?: string;
  /**
   * The action went through, but nothing was seen to take its keys (`note` says so), so it may
   * have had no effect: a caller that judges no screen itself cannot count it as done.
   */
  unseen?: boolean;
}

/** How long the on-device driver took to answer its first real hierarchy read. */
export interface DriverReadiness {
  /** From the first launch of the driver to that read, restarts included; installing it is not counted. */
  ms: number;
  /** How much of `ms` the system took to bring up the process that answered. Absent: not measured. */
  launchMs?: number | undefined;
  /** Launches it took: 1, or 2 after a restart (3 on an iOS simulator whose SpringBoard was restarted and refused the second). */
  attempts: number;
}

export interface Driver {
  readonly device: DeviceInfo;
  /** Set once the driver has started. Absent: the adapter does not measure it. */
  readonly readiness?: DriverReadiness | undefined;
  observe(signal?: AbortSignal): Promise<Observation>;
  /**
   * One observation whose screenshot is taken at JPEG `quality` (1 to 100) instead of the driver's
   * default: for a caller with a size limit, which asks again at a lower one. The hierarchy comes
   * with it, as in `observe` (the screen may have changed since the caller's last look). Optional:
   * the gRPC drivers implement it (the on-device drivers take a quality with every screenshot request).
   */
  observeAtQuality?(quality: number, signal?: AbortSignal): Promise<Observation>;
  /** Wait until consecutive screenshots stop changing, or the cap is hit. */
  waitForStable(opts?: WaitForStableOptions): Promise<StableObservation>;
  perform(action: DriverAction, signal?: AbortSignal): Promise<PerformResult | void>;
  /**
   * Name apps that may come to the front, for a driver that sees only the apps it is told about (a
   * real iPhone, where a store install or a system app is in no list it can read). Optional.
   */
  expectApps?(appIds: readonly string[], signal?: AbortSignal): Promise<void>;
  /**
   * Which of the actions the agent can choose `perform` always refuses on this device (an iOS
   * simulator cannot change the network, say), so that the agent is not offered them. Absent: none.
   */
  readonly unsupportedActions?: readonly DriverAction['type'][];
  /**
   * Network capture: route the device's HTTP(S) traffic through a proxy listening on this host's
   * loopback `port`. Android: `adb reverse tcp:<port>` and `http_proxy 127.0.0.1:<port>` (a stale
   * loopback proxy from a crashed run is cleared first); `caCertPath` is not installed (that needs
   * root or a person at the device), so the proxy must pass TLS through. iOS simulator: `caCertPath` becomes a
   * trusted root; the simulator uses the host's network and proxy settings, so its traffic is
   * captured only when the host routes it through the proxy. Android's changes are undone by
   * `detachProxy` and on dispose; the iOS root certificate stays in the simulator's keychain.
   * Optional: drivers that cannot do it omit it.
   */
  attachProxy?(opts: { port: number; caCertPath?: string }, signal?: AbortSignal): Promise<void>;
  /** Undo `attachProxy`; does nothing when no proxy is attached. */
  detachProxy?(): Promise<void>;
  /**
   * The device ports that lead to this computer (Android `adb reverse`), device port to computer
   * port. Network capture connects straight to them: the app's `localhost` goes through its proxy.
   * Optional: drivers without it omit it.
   */
  reversedPorts?(signal?: AbortSignal): Promise<ReadonlyMap<number, number>>;
  /**
   * Android: adb's server runs on another computer, where `adb reverse` and `adb forward` open. A
   * capture through it cannot reach the device's own loopback, and warns. Absent otherwise.
   */
  readonly remoteAdbServer?: boolean;
  /**
   * A new port of this computer that leads to the device's `devicePort` (Android `adb forward`), so
   * that network capture reaches a server on the device. Only while a proxy is attached;
   * `detachProxy` and dispose remove it. Absent where this computer could not reach such a port.
   */
  forwardToDevice?(devicePort: number): Promise<number>;
  startRecording(path: string): Promise<void>;
  /** Stop the recording. Resolves once its file is final; a driver may say when its recorder was told to stop. */
  stopRecording(): Promise<RecordingStop | void>;
  /** Stream device logs (logcat / simulator log) to a file. Optional for fakes. */
  startLogCapture?(path: string): Promise<void>;
  stopLogCapture?(): Promise<void>;
  /**
   * The process ids an app runs as now (Android `pidof`; empty when it is not running), so a log
   * reader can keep the app's lines. Optional; Android implements it.
   */
  appProcessIds?(appId: string, signal?: AbortSignal): Promise<number[]>;
  /**
   * List a path of `appId`'s own data directory (`.` for the directory itself; a file lists as one
   * entry). The path is relative, without `..`; it never leaves the app's data. Android: `run-as`
   * (a debuggable build only, else AppDataError `not_debuggable`); iOS simulator: the app's data
   * container. Read-only. Optional; real iOS devices do not implement it.
   */
  listAppData?(appId: string, path: string, signal?: AbortSignal): Promise<AppDataEntry[]>;
  /** The bytes of one file of `appId`'s data (see listAppData), at most `maxBytes`. Read-only. */
  readAppData?(appId: string, path: string, opts: { maxBytes: number; signal?: AbortSignal }): Promise<AppDataRead>;
  /**
   * `appId`'s frame statistics and memory now. With `reset`, the frame statistics are cleared first
   * and the result is the fresh baseline. Android: dumpsys gfxinfo and meminfo; iOS simulator:
   * memory only. Optional.
   */
  appPerf?(appId: string, opts?: { reset?: boolean; signal?: AbortSignal }): Promise<AppPerf>;
  /**
   * Keep device commands inside one app (the app under test) for the rest of
   * this lease: package operands and deep links outside it are refused.
   * `undefined` lifts the lock. Optional; Android implements it.
   */
  setLockedPackage?(appId: string | undefined, opts?: { allowedSchemes?: readonly string[] }): void;
  /**
   * Install the app under test from a file after checking its metadata against
   * this device (platform, simulator vs device build, minimum OS, expected id).
   * A file that does not fit is refused before any device command runs.
   * Optional; the iOS and Android adapters implement it.
   */
  installApp?(path: string, opts?: InstallAppOptions): Promise<InstalledApp>;
  /**
   * Take over an install that another driver of this device made earlier in the run (pools create
   * a driver per lease), as if this driver had installed `app` from `path` itself: on a real iOS
   * device, `launch_app` with `clearState` then reinstalls from `path`. No device command runs; the
   * caller vouches that the app is still the one installed from `path` (nothing reinstalled it
   * since). Optional; drivers that keep no record of their installs need not implement it.
   */
  adoptInstalledApp?(app: InstalledApp & { path: string }): void;
  /**
   * Stop the on-device driver and release every host resource. With `reset`, afterwards also stop
   * the apps this session launched and bring the device back to its home screen, so a driver call
   * that was still running cannot leave state for the next test (appolo-gmd.2). A failed reset
   * rejects; the device is then not clean.
   */
  dispose(opts?: DisposeOptions): Promise<void>;
}

export interface DisposeOptions {
  /** Reset the device after the driver stops (see `Driver.dispose`). */
  reset?: boolean;
}

/** Options for giving a leased device back to the pool. */
export interface ReleaseOptions {
  /**
   * A driver call may still be running, or the test left the device in an unknown state: reset
   * the device before it is leased again. If the reset fails, the pool does not lease the device
   * again (it is quarantined for the pool's lifetime) and `release` rejects with `DeviceResetError`.
   */
  reset?: boolean;
}

export interface DeviceFilter {
  platform?: Platform;
  /** This device only. */
  id?: string;
  /** One of these devices (`--device a --device b`); with `id` too, both must hold. */
  ids?: readonly string[];
}

export interface AcquireOptions {
  /**
   * Called once the pool holds a device for this acquire, before it creates the driver (which can
   * take minutes). What it returns bounds that creation instead of the acquire's `signal`, which
   * then bounds only the wait for a device.
   */
  startSignal?(device: DeviceInfo): AbortSignal;
}

/** Hands out drivers; one lease per device at a time. */
export interface DevicePool {
  /**
   * The devices discovery finds, in every state (only `leasable` ones can be leased or waited
   * for). `signal` cancels the listing: an abort rejects instead of waiting out the tools' timeouts.
   */
  list(signal?: AbortSignal, opts?: ListOptions): Promise<DeviceInfo[]>;
  acquire(filter: DeviceFilter, signal?: AbortSignal, opts?: AcquireOptions): Promise<Driver>;
  /** Lease one device per filter, all or none, in filter order (multi-device tests). */
  acquireMany?(filters: readonly DeviceFilter[], signal?: AbortSignal): Promise<Driver[]>;
  release(driver: Driver, opts?: ReleaseOptions): Promise<void>;
  /**
   * Devices this pool will not lease again because their reset failed, with why (LocalDevicePool).
   * A long-lived pool (the MCP server's) keeps them for its lifetime: none is a usable device
   * (`usableDevices`), however ready discovery lists it.
   */
  quarantinedDevices?(): ReadonlyMap<string, string>;
}

/** Why a driver failed to become ready. Always part of the error so reports can name it. */
export type ReadinessCause =
  | 'grpc_unreachable'
  | 'hierarchy_unavailable'
  | 'process_exited'
  | 'install_failed'
  | 'aborted'
  | 'timeout'
  /** The port reaches a driver of another session or device (token rejected or wrong device id). */
  | 'identity_mismatch';

export class DriverNotReadyError extends Error {
  override readonly name = 'DriverNotReadyError';
  constructor(readonly reason: ReadinessCause, message: string, options?: { cause?: unknown }) {
    super(`driver not ready (${reason}): ${message}`, options);
  }
}

/** A driver RPC or host command reported failure. Never swallowed into a fake success. */
export class DriverActionError extends Error {
  override readonly name = 'DriverActionError';
  constructor(readonly action: string, message: string, options?: { cause?: unknown }) {
    super(`${action} failed: ${message}`, options);
  }
}

/**
 * The on-device driver (Android instrumentation, iOS XCTest runner) could not be confirmed stopped
 * when the driver was disposed: a call it was running may still land on the device. A dispose
 * asked to reset turns it into DeviceResetError (no reset can be trusted then, so the pool
 * quarantines the device); without a reset it is one of the cleanup errors.
 */
export class DriverStopError extends Error {
  override readonly name = 'DriverStopError';
  constructor(readonly deviceId: string, message: string, options?: { cause?: unknown }) {
    super(message, options);
  }
}

/** Resetting a device after a test failed; the pool will not lease that device again. */
export class DeviceResetError extends Error {
  override readonly name = 'DeviceResetError';
  /** Why the reset failed, without the `reset of <id> failed: ` prefix. */
  readonly reason: string;
  constructor(readonly deviceId: string, message: string, options?: { cause?: unknown }) {
    super(`reset of ${deviceId} failed: ${message}`, options);
    this.reason = message;
  }
}
