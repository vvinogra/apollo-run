/**
 * Device-side command allowlist for `adb shell`.
 *
 * `adb shell a b c` joins its arguments with spaces and hands the result to the
 * device's `sh`, so an argument array on the host does not protect the device
 * side (artemis #55: `monkey -p {package_name}`). Every device command goes
 * through `assertAllowedAdbShell`, which only admits a fixed set of command
 * shapes with strictly validated operands, and `adbShellArgs`, which also
 * single-quotes each operand for the device shell. Anything else throws
 * `CommandNotAllowed`, so the model can never run raw `adb shell` (artemis #259).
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
const PERMISSION_RE = /^[a-zA-Z]\w*(\.[a-zA-Z_]\w*)+$/;
const EXTRA_KEY_RE = /^[a-zA-Z_][\w.]{0,127}$/;
const PROP_RE = /^[a-zA-Z0-9_.-]{1,128}$/;
const KEYCODE_RE = /^(KEYCODE_[A-Z0-9_]{1,40}|\d{1,3})$/;
const INT_RE = /^-?\d{1,6}$/;
const UINT_RE = /^\d{1,6}$/;
const DECIMAL_RE = /^\d{1,2}(\.\d{1,3})?$/;
const LOCALE_LIST_RE = /^[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,3}(,[a-zA-Z]{2,3}(-[a-zA-Z0-9]{2,8}){0,3}){0,7}$/;
/**
 * Shell metacharacters, quotes and whitespace never appear in a deep link.
 * `&` is allowed because query strings need it; `adbShellArgs` quotes it.
 */
// eslint-disable-next-line no-control-regex -- matching control characters is the point
const URL_FORBIDDEN_RE = /[\s"'`$;|<>(){}\\^\x00-\x1f\x7f]/;
const URL_SCHEME_RE = /^[a-zA-Z][a-zA-Z0-9+.-]{0,31}:/;
const BLOCKED_SCHEMES = new Set(['file', 'javascript', 'data', 'content']);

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
  },
};

export interface AdbShellPolicyOptions {
  /**
   * When set, every package operand must be this app (artemis #259: keep the
   * agent inside the app under test). Listing packages stays allowed.
   */
  lockedPackage?: string;
}

/** A validated command; `pkgs` are the package operands, checked against the lock. */
interface Match { pkgs: string[] }

export class AdbShellPolicy {
  readonly lockedPackage?: string;

  constructor(opts: AdbShellPolicyOptions = {}) {
    if (opts.lockedPackage !== undefined) this.lockedPackage = assertPackageName(opts.lockedPackage);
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
      for (const p of m.pkgs) {
        if (p !== this.lockedPackage) throw new CommandNotAllowed(`package ${p} is outside the locked app ${this.lockedPackage}`, args);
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
      if (sub === 'start') return matchAmStart(a.slice(2));
      if (sub === 'broadcast' && n === 7 && a[2] === '-a' && a[3] === 'android.intent.action.AIRPLANE_MODE'
        && a[4] === '--ez' && a[5] === 'state' && oneOf('true', 'false')(a[6]!)) return { pkgs: [] };
      return null;
    case 'pm':
      if ((sub === 'grant' || sub === 'revoke') && n === 4 && isPackageName(a[2]!) && PERMISSION_RE.test(a[3]!)) return { pkgs: [a[2]!] };
      if ((sub === 'clear' || sub === 'path') && n === 3 && isPackageName(a[2]!)) return { pkgs: [a[2]!] };
      if (sub === 'list' && a[2] === 'packages' && a.slice(3).every(oneOf('-3', '-s', '-f', '-e', '-d')) && n <= 6) return { pkgs: [] };
      return null;
    case 'input':
      if (sub === 'keyevent' && n === 3 && KEYCODE_RE.test(a[2]!)) return { pkgs: [] };
      if (sub === 'text' && n === 3 && isTypedText(a[2]!)) return { pkgs: [] };
      if (sub === 'tap' && n === 4 && a.slice(2).every(re(UINT_RE))) return { pkgs: [] };
      if (sub === 'swipe' && (n === 6 || n === 7) && a.slice(2).every(re(UINT_RE))) return { pkgs: [] };
      return null;
    case 'settings': {
      const table = SETTINGS[a[2] ?? ''];
      const valid = table && Object.hasOwn(table, a[3] ?? '') ? table[a[3]!] : undefined;
      if (!valid) return null;
      if (sub === 'get' && n === 4) return { pkgs: [] };
      if (sub === 'put' && n === 5 && valid(a[4]!)) return { pkgs: [] };
      return null;
    }
    case 'wm':
      if (sub === 'size' && (n === 2 || (n === 3 && (a[2] === 'reset' || /^\d{2,5}x\d{2,5}$/.test(a[2]!))))) return { pkgs: [] };
      if (sub === 'density' && (n === 2 || (n === 3 && (a[2] === 'reset' || UINT_RE.test(a[2]!))))) return { pkgs: [] };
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
      if (sub === 'deviceidle' && n === 4 && a[2] === 'whitelist' && /^[+-]/.test(a[3]!) && isPackageName(a[3]!.slice(1))) return { pkgs: [a[3]!.slice(1)] };
      return null;
    case 'screencap':
      if (n === 2 && sub === '-p') return { pkgs: [] };
      return null;
    case 'cmd':
      if (sub === 'uimode' && n === 4 && a[2] === 'night' && oneOf('yes', 'no')(a[3]!)) return { pkgs: [] };
      if (sub === 'connectivity' && n === 4 && a[2] === 'airplane-mode' && oneOf('enable', 'disable')(a[3]!)) return { pkgs: [] };
      if (sub === 'package' && n === 7 && a[2] === 'resolve-activity' && a[3] === '--brief' && isPackageName(a[4]!)
        && a[5] === '-c' && a[6] === 'android.intent.category.LAUNCHER') return { pkgs: [a[4]!] };
      return null;
    case 'svc':
      if ((sub === 'wifi' || sub === 'data') && n === 3 && oneOf('enable', 'disable')(a[2]!)) return { pkgs: [] };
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
function matchAmStart(o: readonly string[]): Match | null {
  const pkgs: string[] = [];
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
        target = true; break;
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
  return target ? { pkgs } : null;
}
