/**
 * Device-side command allowlist for `adb shell`.
 *
 * `adb shell a b c` joins its arguments with spaces and hands the result to the
 * device's `sh`, so an argument array on the host does not protect the device
 * side (`monkey -p {package_name}`). Every device command goes
 * through `assertAllowedAdbShell`, which only admits a fixed set of command
 * shapes with strictly validated operands, and `adbShellArgs`, which also
 * single-quotes each operand for the device shell. Anything else throws
 * `CommandNotAllowed`, so the model can never run raw `adb shell`.
 */

export class CommandNotAllowed extends Error {
  readonly args: readonly string[];
  constructor(message: string, args: readonly string[]) {
    super(`command not allowed: ${message}`);
    this.name = 'CommandNotAllowed';
    this.args = [...args];
  }
}

export const PACKAGE_NAME_RE = /^[a-zA-Z]\w*(\.[a-zA-Z]\w*)+$/;
const ACTIVITY_RE = /^\.?[a-zA-Z]\w*(\.[a-zA-Z_$][\w$]*)*$/;
const INTENT_NAME_RE = /^[a-zA-Z]\w*(\.[a-zA-Z_]\w*)+$/;
const EXTRA_KEY_RE = /^[a-zA-Z_][\w.]{0,127}$/;
const PROP_RE = /^[a-zA-Z0-9_.-]{1,128}$/;
const KEYCODE_RE = /^(KEYCODE_[A-Z0-9_]{1,40}|\d{1,3})$/;
const INT_RE = /^-?\d{1,6}$/;
const UINT_RE = /^\d{1,6}$/;
const DECIMAL_RE = /^\d{1,2}(\.\d{1,3})?$/;
const HTTP_PROXY_RE = /^(127\.0\.0\.1:([1-9]\d{0,3}|[1-5]\d{4}|6[0-4]\d{3}|65[0-4]\d{2}|655[0-2]\d|6553[0-5])|:0)$/;
/** Images pushed for the photo library live in one apollo-owned folder. */
export const ANDROID_MEDIA_DIR = '/sdcard/Pictures/apollo';
const MEDIA_FILE_RE = /^[A-Za-z0-9_-][A-Za-z0-9._-]{0,99}\.(png|jpe?g)$/i;
/** The name ImageStage gives every image apollo pushes: the only media files the policy lets it delete. */
const PUSHED_MEDIA_RE = /^apollo-[0-9a-f]{16}\.(png|jpg)$/;
/** The modes `appops set` takes. */
const APPOPS_MODES: readonly string[] = ['allow', 'deny', 'ignore', 'default', 'foreground'];
/** The media provider package: its own name before API 30, the mainline module after. */
const MEDIA_PROVIDERS = ['com.android.providers.media', 'com.android.providers.media.module'];
/** Notification text posted by `cmd notification post`: one line, bounded. */
const NOTIFICATION_TEXT_MAX = 1024;
/** The tag every apollo-posted notification carries. */
export const APOLLO_NOTIFICATION_TAG = 'apollo';
const LOCALE_LIST_RE = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,3}(,[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,3}){0,7}$/;
/**
 * Shell metacharacters, quotes and whitespace never appear in a deep link.
 * `&` is allowed because query strings need it; `adbShellArgs` quotes it.
 */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const URL_FORBIDDEN_RE = /[\s"'`$;|<>(){}\\^\x00-\x1f\x7f]/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]{0,31}:/;
const BLOCKED_SCHEMES = new Set(['file', 'javascript', 'data', 'content']);
/** Schemes that leave the locked app (other apps, the dialer, the store) and are never allowed under a lock. */
const LOCK_BLOCKED_SCHEMES = new Set(['intent', 'android-app', 'market', 'tel', 'sms', 'smsto', 'mms', 'mmsto', 'mailto', 'geo']);
/** Schemes a locked policy admits by default; the app's own custom schemes are added with `allowedSchemes`. */
const LOCK_DEFAULT_SCHEMES = ['http', 'https'];
const SCHEME_RE = /^[a-z][a-z0-9+.-]{0,31}$/;
/** Session token passed to the on-device driver (hex). */
const TOKEN_RE = /^[0-9a-f]{32,128}$/;
/** adb serial or simulator udid echoed back by the driver. */
const SERIAL_RE = /^[A-Za-z0-9._:-]{1,128}$/;
/** The only instrumentation apollo-run starts: its own driver, never an arbitrary runner. */
export const APOLLO_INSTRUMENTATION_CLASS = 'app.apollo.android.ApolloDriverTest#testDriver';
export const APOLLO_INSTRUMENTATION_RUNNER = 'app.apollo.android.test/androidx.test.runner.AndroidJUnitRunner';

/**
 * A path inside an app's data directory, as `run-as <pkg>` sees it (relative to that directory):
 * `.` for the directory itself, else `/`-separated names of a safe character set, no `.` or `..`
 * segment, no leading `-` (an option to `ls` or `cat`), at most 512 characters.
 */
const APP_DATA_SEGMENT_RE = /^[A-Za-z0-9._@+][A-Za-z0-9._@+-]{0,127}$/;

export function isAppDataPath(v: string): boolean {
  if (typeof v !== 'string' || v.length === 0 || v.length > 512) return false;
  if (v === '.') return true;
  return v.split('/').every((seg) => seg !== '.' && seg !== '..' && APP_DATA_SEGMENT_RE.test(seg));
}

/** `v` if it is an app data path (isAppDataPath), else CommandNotAllowed. */
export function assertAppDataPath(v: string): string {
  if (!isAppDataPath(v)) {
    throw new CommandNotAllowed(`invalid app data path ${JSON.stringify(v)} (relative to the app's data directory, no .. or leading -, letters, digits and ._@+- only)`, [String(v)]);
  }
  return v;
}

export function isPackageName(v: string): boolean {
  return typeof v === 'string' && v.length <= 255 && PACKAGE_NAME_RE.test(v);
}

export function assertPackageName(v: string): string {
  if (!isPackageName(v)) throw new CommandNotAllowed(`invalid package name ${JSON.stringify(v)}`, [v]);
  return v;
}

/** Deep links: a URI with a scheme, no whitespace, quotes or shell metacharacters. */
export function assertDeepLink(v: string): string {
  if (typeof v !== 'string' || v.length === 0 || v.length > 2048 || URL_FORBIDDEN_RE.test(v) || !URL_SCHEME_RE.test(v)) {
    throw new CommandNotAllowed(`invalid deep link ${JSON.stringify(v)}`, [v]);
  }
  const scheme = v.slice(0, v.indexOf(':')).toLowerCase();
  if (BLOCKED_SCHEMES.has(scheme)) throw new CommandNotAllowed(`deep link scheme ${scheme}: is not allowed`, [v]);
  return v;
}

/** Text typed with `input text`: no control characters (newlines would end the command). */
function isTypedText(v: string): boolean {
  // eslint-disable-next-line no-control-regex -- matching control characters is the point
  return v.length > 0 && v.length <= 4096 && !/[\x00-\x1f\x7f]/.test(v);
}

type Check = (v: string) => boolean;
const re = (r: RegExp): Check => (v) => r.test(v);
const oneOf = (...xs: string[]): Check => (v) => xs.includes(v);

/** Settings the runner may touch: locale, appearance, animation scales, rotation, airplane mode. */
const SETTINGS: Record<string, Record<string, Check>> = {
  system: {
    system_locales: re(LOCALE_LIST_RE),
    font_scale: re(DECIMAL_RE),
    accelerometer_rotation: oneOf('0', '1'),
    user_rotation: oneOf('0', '1', '2', '3'),
  },
  secure: {
    ui_night_mode: oneOf('0', '1', '2'),
  },
  global: {
    window_animation_scale: re(DECIMAL_RE),
    transition_animation_scale: re(DECIMAL_RE),
    animator_duration_scale: re(DECIMAL_RE),
    airplane_mode_on: oneOf('0', '1'),
    /** Network capture: only the loopback proxy behind `adb reverse`, or `:0` to clear it. */
    http_proxy: re(HTTP_PROXY_RE),
  },
};

export interface AdbShellPolicyOptions {
  /**
   * When set, every package operand must be this app (keep the
   * agent inside the app under test). Listing packages stays allowed.
   */
  lockedPackage?: string;
  /**
   * apollo-run's own helper packages (the driver and its test APK). Commands on
   * them stay allowed under a lock; they are never the app under test.
   */
  helperPackages?: readonly string[];
  /**
   * Deep-link schemes allowed while locked, besides http and https: the app's
   * own custom schemes from config. `intent:`, `market:`, `tel:`, `sms:` and
   * similar schemes that leave the app are refused even when listed here.
   */
  allowedSchemes?: readonly string[];
}

/**
 * A validated command; `pkgs` are the package operands, checked against the
 * lock, and `uris` the deep links it opens.
 */
interface Match { pkgs: string[]; uris?: string[] }

export class AdbShellPolicy {
  readonly lockedPackage?: string;
  readonly helperPackages: readonly string[];
  readonly allowedSchemes: readonly string[];

  constructor(opts: AdbShellPolicyOptions = {}) {
    if (opts.lockedPackage !== undefined) this.lockedPackage = assertPackageName(opts.lockedPackage);
    this.helperPackages = (opts.helperPackages ?? []).map((p) => assertPackageName(p));
    this.allowedSchemes = [...LOCK_DEFAULT_SCHEMES, ...(opts.allowedSchemes ?? []).map((raw) => {
      const scheme = String(raw).toLowerCase().replace(/:$/, '');
      if (!SCHEME_RE.test(scheme) || BLOCKED_SCHEMES.has(scheme) || LOCK_BLOCKED_SCHEMES.has(scheme)) {
        throw new CommandNotAllowed(`deep link scheme ${JSON.stringify(raw)} cannot be allowed`, [String(raw)]);
      }
      return scheme;
    })];
  }

  /** The same policy with another lock (or none); helpers and schemes are kept unless given. */
  withLock(lockedPackage: string | undefined, allowedSchemes?: readonly string[]): AdbShellPolicy {
    return new AdbShellPolicy({
      lockedPackage,
      helperPackages: this.helperPackages,
      allowedSchemes: allowedSchemes ?? this.allowedSchemes.filter((s) => !LOCK_DEFAULT_SCHEMES.includes(s)),
    });
  }

  /** Returns the arguments unchanged if allowed; throws CommandNotAllowed otherwise. */
  check(args: readonly string[]): readonly string[] {
    if (!Array.isArray(args) || args.length === 0) throw new CommandNotAllowed('empty command', args ?? []);
    for (const a of args) {
      if (typeof a !== 'string' || a.includes('\0')) throw new CommandNotAllowed('non-string or NUL argument', args);
    }
    const m = match(args);
    if (!m) throw new CommandNotAllowed(args.slice(0, 3).join(' '), args);
    if (this.lockedPackage) {
      const locked = this.lockedPackage;
      for (const p of m.pkgs) {
        if (p !== locked && !this.helperPackages.includes(p)) throw new CommandNotAllowed(`package ${p} is outside the locked app ${locked}`, args);
      }
      const uris = m.uris ?? [];
      if (uris.length > 0) {
        // A bare `-d` lets the system pick any handler (another app, the browser,
        // the dialer). Under a lock the intent must be pinned to the locked app.
        if (!m.pkgs.includes(locked) || m.pkgs.some((p) => p !== locked)) {
          throw new CommandNotAllowed(`deep link must target the locked app ${locked} with -p or -n`, args);
        }
        for (const u of uris) {
          const scheme = u.slice(0, u.indexOf(':')).toLowerCase();
          if (LOCK_BLOCKED_SCHEMES.has(scheme) || !this.allowedSchemes.includes(scheme)) {
            throw new CommandNotAllowed(`deep link scheme ${scheme}: is not allowed for the locked app ${locked}`, args);
          }
        }
      }
    }
    return args;
  }

  /** Arguments for the host `adb` process: `['shell', ...quoted]` after `check`. */
  shellArgs(args: readonly string[]): string[] {
    this.check(args);
    return ['shell', ...args.map(quoteForDeviceShell)];
  }
}

const defaultPolicy = new AdbShellPolicy();

/** Throws CommandNotAllowed unless `args` (the words after `adb shell`) are on the allowlist. */
export function assertAllowedAdbShell(args: readonly string[], policy: AdbShellPolicy = defaultPolicy): readonly string[] {
  return policy.check(args);
}

/** `['shell', ...]` for `adb -s <serial>`, validated and quoted for the device shell. */
export function adbShellArgs(args: readonly string[], policy: AdbShellPolicy = defaultPolicy): string[] {
  return policy.shellArgs(args);
}

/** POSIX single-quote one word so the device `sh` sees it literally. */
export function quoteForDeviceShell(v: string): string {
  if (/^[A-Za-z0-9_./:=,@%+-]+$/.test(v)) return v;
  return `'${v.replace(/'/g, `'\\''`)}'`;
}

function match(a: readonly string[]): Match | null {
  const [cmd, sub] = a;
  const n = a.length;
  switch (cmd) {
    case 'am':
      if (sub === 'force-stop' && n === 3 && isPackageName(a[2]!)) return { pkgs: [a[2]!] };
      if (sub === 'get-current-user' && n === 2) return { pkgs: [] };
      if (sub === 'instrument') return matchInstrument(a);
      if (sub === 'start') return matchAmStart(a.slice(2));
      if (sub === 'broadcast' && n === 7 && a[2] === '-a' && a[3] === 'android.intent.action.AIRPLANE_MODE'
        && a[4] === '--ez' && a[5] === 'state' && oneOf('true', 'false')(a[6]!)) return { pkgs: [] };
      // Pinned to the media provider, so no other app's receiver sees the path (API < 29).
      if (sub === 'broadcast' && n === 8 && a[2] === '-a' && a[3] === 'android.intent.action.MEDIA_SCANNER_SCAN_FILE'
        && a[4] === '-d' && isMediaFileUri(a[5]!) && a[6] === '-p' && MEDIA_PROVIDERS.includes(a[7]!)) return { pkgs: [] };
      if (sub === 'broadcast') return matchAppBroadcast(a.slice(2));
      return null;
    case 'pm':
      // No pm grant/revoke: permissions go through the driver's SetPermissions RPC, which verifies them.
      if ((sub === 'clear' || sub === 'path') && n === 3 && isPackageName(a[2]!)) return { pkgs: [a[2]!] };
      if (sub === 'list' && a[2] === 'packages' && a.slice(3).every(oneOf('-3', '-s', '-f', '-e', '-d')) && n <= 6) return { pkgs: [] };
      return null;
    case 'input':
      if (sub === 'keyevent' && n === 3 && KEYCODE_RE.test(a[2]!)) return { pkgs: [] };
      if (sub === 'text' && n === 3 && isTypedText(a[2]!)) {
        // Text is passed as `input text` expects it: callers encode spaces as %s
        // themselves (the host never types through adb; the driver does).
        // `input` may parse a leading '-' as an option ("-5", "--help"), and
        // `--` is not honoured on every Android release. Such text must go
        // through the driver's EnterText RPC, which pastes it.
        if (a[2]!.startsWith('-')) {
          throw new CommandNotAllowed(`input text cannot type text starting with '-' (${JSON.stringify(a[2])}); use the driver's EnterText`, a);
        }
        return { pkgs: [] };
      }
      if (sub === 'tap' && n === 4 && a.slice(2).every(re(UINT_RE))) return { pkgs: [] };
      if (sub === 'swipe' && (n === 6 || n === 7) && a.slice(2).every(re(UINT_RE))) return { pkgs: [] };
      return null;
    case 'settings': {
      const table = SETTINGS[a[2] ?? ''];
      const valid = table && Object.hasOwn(table, a[3] ?? '') ? table[a[3]!] : undefined;
      if (!valid) return null;
      if (sub === 'get' && n === 4) return { pkgs: [] };
      if (sub === 'put' && n === 5 && valid(a[4]!)) return { pkgs: [] };
      // Putting back a rotation setting that had no value before the session.
      if (sub === 'delete' && n === 4 && a[2] === 'system' && oneOf('accelerometer_rotation', 'user_rotation')(a[3]!)) return { pkgs: [] };
      return null;
    }
    case 'wm':
      if (sub === 'size' && (n === 2 || (n === 3 && (a[2] === 'reset' || /^\d{2,5}x\d{2,5}$/.test(a[2]!))))) return { pkgs: [] };
      if (sub === 'density' && (n === 2 || (n === 3 && (a[2] === 'reset' || UINT_RE.test(a[2]!))))) return { pkgs: [] };
      return null;
    case 'appops':
      // Mock locations for the driver's SetLocation (set, read back, and put back afterwards); nothing else in appops.
      if (sub === 'set' && n === 5 && isPackageName(a[2]!) && a[3] === 'android:mock_location' && APPOPS_MODES.includes(a[4]!)) return { pkgs: [a[2]!] };
      if (sub === 'get' && n === 4 && isPackageName(a[2]!) && a[3] === 'android:mock_location') return { pkgs: [a[2]!] };
      return null;
    case 'getprop':
      if (n === 1 || (n === 2 && PROP_RE.test(a[1]!))) return { pkgs: [] };
      return null;
    case 'pidof':
      if (n === 2 && isPackageName(a[1]!)) return { pkgs: [a[1]!] };
      return null;
    case 'dumpsys':
      if (sub === 'window' && (n === 2 || (n === 3 && oneOf('windows', 'displays', 'policy')(a[2]!)))) return { pkgs: [] };
      if (sub === 'activity' && (n === 2 || (n === 3 && oneOf('activities', 'top', 'recents')(a[2]!)))) return { pkgs: [] };
      if (sub === 'package' && n === 3 && isPackageName(a[2]!)) return { pkgs: [a[2]!] };
      if (sub === 'input_method' && n === 2) return { pkgs: [] };
      if (sub === 'fingerprint' && n === 2) return { pkgs: [] };
      // Frame statistics and memory of one app (the host tool get_app_performance); `reset` clears the frame statistics.
      if (sub === 'gfxinfo' && (n === 3 || (n === 4 && a[3] === 'reset')) && isPackageName(a[2]!)) return { pkgs: [a[2]!] };
      if (sub === 'meminfo' && n === 3 && isPackageName(a[2]!)) return { pkgs: [a[2]!] };
      if (sub === 'deviceidle' && n === 4 && a[2] === 'whitelist' && /^[+-]/.test(a[3]!) && isPackageName(a[3]!.slice(1))) return { pkgs: [a[3]!.slice(1)] };
      return null;
    case 'screencap':
      if (n === 2 && sub === '-p') return { pkgs: [] };
      return null;
    case 'cmd':
      // Without a mode it reports the current one; the other modes are for putting it back.
      if (sub === 'uimode' && a[2] === 'night' && (n === 3 || (n === 4 && oneOf('yes', 'no', 'auto', 'custom_schedule', 'custom_bedtime', 'custom')(a[3]!)))) return { pkgs: [] };
      if (sub === 'connectivity' && n === 4 && a[2] === 'airplane-mode' && oneOf('enable', 'disable')(a[3]!)) return { pkgs: [] };
      // The receivers an app-targeted push broadcast would reach (checked before sending it).
      if (sub === 'package' && n === 7 && a[2] === 'query-receivers' && a[3] === '-a' && INTENT_NAME_RE.test(a[4]!)
        && a[5] === '-p' && isPackageName(a[6]!)) return { pkgs: [a[6]!] };
      // A notification posted by the shell: `cmd notification post -t <title> apollo <text>`.
      if (sub === 'notification' && n === 7 && a[2] === 'post' && a[3] === '-t' && isNotificationText(a[4]!)
        && a[5] === APOLLO_NOTIFICATION_TAG && isNotificationText(a[6]!)) return { pkgs: [] };
      if (sub === 'package' && n === 7 && a[2] === 'resolve-activity' && a[3] === '--brief' && isPackageName(a[4]!)
        && a[5] === '-c' && a[6] === 'android.intent.category.LAUNCHER') return { pkgs: [a[4]!] };
      return null;
    case 'content':
      // MediaProvider rescan of shared storage (API 29+), so pushed images show up in the gallery.
      if (n === 8 && sub === 'call' && a[2] === '--uri' && a[3] === 'content://media' && a[4] === '--method' && a[5] === 'scan_volume'
        && a[6] === '--arg' && a[7] === 'external_primary') return { pkgs: [] };
      // Did the scan index an image apollo pushed? Only its own content-hash media names.
      if (n === 8 && sub === 'query' && a[2] === '--uri' && a[3] === 'content://media/external/images/media'
        && a[4] === '--projection' && a[5] === '_display_name' && a[6] === '--where') {
        const m = /^_display_name='([^']*)'$/.exec(a[7]!);
        if (m && MEDIA_FILE_RE.test(m[1]!)) return { pkgs: [] };
      }
      // Take an image apollo pushed out of the library again: by its content-hash name only.
      if (n === 6 && sub === 'delete' && a[2] === '--uri' && a[3] === 'content://media/external/images/media' && a[4] === '--where') {
        const m = /^_display_name='([^']*)'$/.exec(a[5]!);
        if (m && PUSHED_MEDIA_RE.test(m[1]!)) return { pkgs: [] };
      }
      return null;
    case 'rm':
      // The file of an image apollo pushed, also one the media provider never indexed; nothing else.
      if (n === 3 && sub === '-f' && a[2]!.startsWith(`${ANDROID_MEDIA_DIR}/`) && PUSHED_MEDIA_RE.test(a[2]!.slice(ANDROID_MEDIA_DIR.length + 1))) return { pkgs: [] };
      return null;
    case 'svc':
      if ((sub === 'wifi' || sub === 'data') && n === 3 && oneOf('enable', 'disable')(a[2]!)) return { pkgs: [] };
      return null;
    case 'run-as':
      // Read-only access to a debuggable app's own data (the host tool get_app_state): list a path, or print a file.
      if (n === 5 && isPackageName(a[1]!) && a[2] === 'ls' && a[3] === '-la' && isAppDataPath(a[4]!)) return { pkgs: [a[1]!] };
      // `-lad`: the path itself, not a directory's children (get_app_state checks a file before reading it).
      if (n === 5 && isPackageName(a[1]!) && a[2] === 'ls' && a[3] === '-lad' && isAppDataPath(a[4]!) && a[4] !== '.') return { pkgs: [a[1]!] };
      if (n === 4 && isPackageName(a[1]!) && a[2] === 'cat' && isAppDataPath(a[3]!) && a[3] !== '.') return { pkgs: [a[1]!] };
      return null;
    case 'monkey':
      if (n === 6 && sub === '-p' && isPackageName(a[2]!) && a[3] === '-c' && a[4] === 'android.intent.category.LAUNCHER' && a[5] === '1') return { pkgs: [a[2]!] };
      return null;
    default:
      return null;
  }
}

/**
 * `am start` options: `-W`, `-S`, `-n pkg/activity`, `-a action`, `-d uri`,
 * `-c category`, `-p pkg`, `-e|--es key value`, `--ez key true|false`,
 * `--ei key int`. A start must name a component, a package or a URI.
 */
/**
 * The one instrumentation shape apollo-run uses:
 * `am instrument -w -e port <n> -e token <hex> -e deviceId <serial> -e class <driver test> <driver runner>`.
 */
function matchInstrument(a: readonly string[]): Match | null {
  const ok = a.length === 16 && a[2] === '-w'
    && a[3] === '-e' && a[4] === 'port' && UINT_RE.test(a[5]!) && Number(a[5]) > 0 && Number(a[5]) <= 65535
    && a[6] === '-e' && a[7] === 'token' && TOKEN_RE.test(a[8]!)
    && a[9] === '-e' && a[10] === 'deviceId' && SERIAL_RE.test(a[11]!)
    && a[12] === '-e' && a[13] === 'class' && a[14] === APOLLO_INSTRUMENTATION_CLASS
    && a[15] === APOLLO_INSTRUMENTATION_RUNNER;
  return ok ? { pkgs: [] } : null;
}

function isNotificationText(v: string): boolean {
  // `cmd` parses a leading '-' as an option, like `input text`.
  // No C1 controls or line/paragraph separators either: the notification shows one line each.
  return isTypedText(v) && v.length <= NOTIFICATION_TEXT_MAX && !v.startsWith('-') && !/[\u0080-\u009f\u2028\u2029]/.test(v);
}

function isMediaFileUri(v: string): boolean {
  const prefix = `file://${ANDROID_MEDIA_DIR}/`;
  return v.startsWith(prefix) && MEDIA_FILE_RE.test(v.slice(prefix.length));
}

/** Device path for an image pushed to the photo library, or CommandNotAllowed. */
export function androidMediaPath(fileName: string): string {
  if (!MEDIA_FILE_RE.test(fileName)) throw new CommandNotAllowed(`invalid media file name ${JSON.stringify(fileName)}`, [fileName]);
  return `${ANDROID_MEDIA_DIR}/${fileName}`;
}

/**
 * A broadcast to one app's receiver (a debug push hook): `am broadcast -p <pkg> -a <action>`
 * followed by `--es key value` extras (at most 32). The package is checked against the lock.
 */
function matchAppBroadcast(o: readonly string[]): Match | null {
  if (o.length < 4 || o[0] !== '-p' || !isPackageName(o[1]!) || o[2] !== '-a' || !INTENT_NAME_RE.test(o[3]!)) return null;
  const extras = o.slice(4);
  if (extras.length % 3 !== 0 || extras.length / 3 > 32) return null;
  for (let i = 0; i < extras.length; i += 3) {
    if (extras[i] !== '--es' || !EXTRA_KEY_RE.test(extras[i + 1]!)) return null;
    const val = extras[i + 2]!;
    // Empty values are fine for data; no control characters (they would end the command).
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    if (val.length > 4096 || /[\x00-\x1f\x7f]/.test(val)) return null;
  }
  return { pkgs: [o[1]!] };
}

function matchAmStart(o: readonly string[]): Match | null {
  const pkgs: string[] = [];
  const uris: string[] = [];
  let target = false;
  for (let i = 0; i < o.length; i++) {
    const flag = o[i]!;
    const next = (): string | undefined => o[++i];
    if (flag === '-W' || flag === '-S') continue;
    const v = next();
    if (v === undefined) return null;
    switch (flag) {
      case '-n': {
        const slash = v.indexOf('/');
        if (slash < 0) return null;
        const pkg = v.slice(0, slash);
        if (!isPackageName(pkg) || !ACTIVITY_RE.test(v.slice(slash + 1))) return null;
        pkgs.push(pkg); target = true; break;
      }
      case '-p': if (!isPackageName(v)) return null; pkgs.push(v); target = true; break;
      case '-a': case '-c': if (!INTENT_NAME_RE.test(v)) return null; break;
      case '-d':
        try { assertDeepLink(v); } catch { return null; }
        uris.push(v); target = true; break;
      case '-e': case '--es': case '--ez': case '--ei': {
        const val = next();
        if (val === undefined || !EXTRA_KEY_RE.test(v)) return null;
        if (flag === '--ez' && !oneOf('true', 'false')(val)) return null;
        if (flag === '--ei' && !INT_RE.test(val)) return null;
        if ((flag === '-e' || flag === '--es') && !isTypedText(val)) return null;
        break;
      }
      default: return null;
    }
  }
  return target ? { pkgs, uris } : null;
}
