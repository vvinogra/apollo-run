/**
 * Allowlist for emulator console commands sent with `adb -s emulator-<port> emu ...`.
 *
 * `adb emu` forwards its arguments to the emulator console, which splits them on spaces and runs
 * any console command (including `kill` and `avd snapshot` ones). Only these shapes are allowed:
 *
 * - `finger touch <1-10>`, `finger remove`: fingerprint sensor;
 * - `network speed <preset>`, `network delay <preset>`, `network status`: link shaping;
 * - `virtualscene-image wall|table <absolute png/jpeg path>`: an image on the virtual scene camera.
 *   `virtualscene-image wall`, with no path: the default image again.
 *
 * Operands are validated strictly: a console word can never contain whitespace, so it cannot add
 * another command or argument.
 */
import { CommandNotAllowed } from './adb-policy.js';

export const EMULATOR_SPEED_PRESETS = ['gsm', 'hscsd', 'gprs', 'edge', 'umts', 'hsdpa', 'lte', 'evdo', 'full'] as const;
export type EmulatorSpeedPreset = (typeof EMULATOR_SPEED_PRESETS)[number];
export const EMULATOR_DELAY_PRESETS = ['gprs', 'edge', 'umts', 'none'] as const;
export type EmulatorDelayPreset = (typeof EMULATOR_DELAY_PRESETS)[number];

/** adb serials of emulators: the console commands only exist there. */
const EMULATOR_SERIAL_RE = /^emulator-\d{2,5}$/;
/** Absolute POSIX or Windows path to a PNG/JPEG with no whitespace, quotes or shell/console metacharacters. */
const IMAGE_PATH_RE = /^(\/|[A-Za-z]:[\\/])[A-Za-z0-9_./\\-]{1,1000}\.(png|jpe?g)$/i;

export function isEmulatorSerial(serial: string): boolean {
  return typeof serial === 'string' && EMULATOR_SERIAL_RE.test(serial);
}

/** Throws unless `path` may be handed to `virtualscene-image`. */
export function assertVirtualSceneImagePath(path: string): string {
  // A leading `//` or `\\` is a UNC path on Windows hosts (the emulator would open an SMB share).
  if (typeof path !== 'string' || !IMAGE_PATH_RE.test(path) || /^.?.?[\\/]{2}/.test(path.replace(/^[A-Za-z]:/, ''))
    || /[\\/]{2}/.test(path) || path.split(/[\\/]/).includes('..')) {
    throw new CommandNotAllowed(`invalid virtual scene image path ${JSON.stringify(path)}: absolute .png/.jpg path without spaces or special characters`, [String(path)]);
  }
  return path;
}

function matches(a: readonly string[]): boolean {
  const [cmd, sub, arg] = a;
  switch (cmd) {
    case 'finger':
      if (sub === 'touch' && a.length === 3 && /^([1-9]|10)$/.test(arg!)) return true;
      return sub === 'remove' && a.length === 2;
    case 'network':
      if (sub === 'status' && a.length === 2) return true;
      if (a.length !== 3) return false;
      if (sub === 'speed') return (EMULATOR_SPEED_PRESETS as readonly string[]).includes(arg!);
      if (sub === 'delay') return (EMULATOR_DELAY_PRESETS as readonly string[]).includes(arg!);
      return false;
    case 'virtualscene-image':
      if (sub === 'wall' && a.length === 2) return true;
      if (a.length !== 3 || (sub !== 'wall' && sub !== 'table')) return false;
      try { assertVirtualSceneImagePath(arg!); return true; } catch { return false; }
    default:
      return false;
  }
}

/** Returns `['emu', ...args]` for `adb -s <serial>`, or throws CommandNotAllowed. */
export function emuConsoleArgs(serial: string, args: readonly string[]): string[] {
  if (!isEmulatorSerial(serial)) throw new CommandNotAllowed(`emulator console commands need an emulator, not ${JSON.stringify(serial)}`, args);
  if (!Array.isArray(args) || args.length === 0 || args.some((x) => typeof x !== 'string')) throw new CommandNotAllowed('empty or non-string console command', args ?? []);
  if (!matches(args)) throw new CommandNotAllowed(`emu ${args.slice(0, 2).join(' ')}`, args);
  return ['emu', ...args];
}
