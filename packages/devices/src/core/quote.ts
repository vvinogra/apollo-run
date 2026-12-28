import { assertDeepLink } from '@apollo-run/security';
import { DriverActionError } from '../types.js';
/**
 * `adb shell a b c` joins its arguments with spaces and hands the result to
 * the device's `sh -c`. Passing an argument array on the host is therefore not
 * enough: a package name or URL containing `;` would still run on the device.
 * Every device-shell argument goes through `quoteDeviceArg`,
 * and identifiers are validated before use.
 */
const SAFE = /^[A-Za-z0-9_@%+=:,./-]+$/;

export function quoteDeviceArg(arg: string): string {
  if (arg.includes('\0') || arg.includes('\n')) throw new TypeError(`device argument contains a control character: ${JSON.stringify(arg)}`);
  if (arg.length > 0 && SAFE.test(arg)) return arg;
  return `'${arg.replace(/'/g, `'\\''`)}'`;
}

const APP_ID = /^[A-Za-z][A-Za-z0-9_]*(\.[A-Za-z0-9_-]+)+$/;
export function isAppId(appId: string): boolean {
  return APP_ID.test(appId) && appId.length <= 255;
}

export function assertAppId(appId: string): string {
  if (!isAppId(appId)) throw new TypeError(`invalid app id: ${JSON.stringify(appId)}`);
  return appId;
}

const LOCALE = /^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$/;
export function assertLocale(locale: string): string {
  if (!LOCALE.test(locale)) throw new TypeError(`invalid locale: ${JSON.stringify(locale)}`);
  return locale;
}

/**
 * Deep links go through @apollo-run/security's `assertDeepLink`: a scheme, no
 * whitespace, quotes or shell metacharacters, and never `file:`, `content:`,
 * `javascript:` or `data:`.
 */
export function assertUrl(url: string): string {
  return assertDeepLink(url);
}

export function assertFinite(name: string, ...values: number[]): void {
  for (const v of values) if (!Number.isFinite(v)) throw new TypeError(`${name} must be a finite number, got ${v}`);
}

/** set_location coordinates: finite, latitude within ±90 and longitude within ±180. */
export function assertCoordinates(lat: number, lon: number): void {
  assertFinite('set_location', lat, lon);
  if (Math.abs(lat) > 90 || Math.abs(lon) > 180) throw new DriverActionError('set_location', `coordinates out of range: ${lat},${lon}`);
}
