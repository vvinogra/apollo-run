/**
 * RFC 4226 (HOTP) and RFC 6238 (TOTP) one-time passwords from a base32 seed.
 *
 * Error messages never contain the seed or a code: they name the problem and, for a bad base32
 * character, only its position.
 */
import { createHmac } from 'node:crypto';
import { abortableSleep, type Sleep } from './clock.js';

export type TotpAlgorithm = 'SHA1' | 'SHA256' | 'SHA512';

export interface TotpOptions {
  /** Code length, 6 to 8. Default 6. */
  digits?: number;
  /** Time step in seconds. Default 30. */
  period?: number;
  /** HMAC hash. Default SHA1 (what authenticator apps use). */
  algorithm?: TotpAlgorithm;
  /** Current time in ms since the epoch. Default `Date.now`. */
  now?: () => number;
}

export interface FreshTotpOptions extends TotpOptions {
  /** When fewer ms than this are left in the current period, wait for the next one. Default 5000. */
  minRemainingMs?: number;
  /** Injectable sleep (tests). Default: a real timer that honours `signal`. */
  sleep?: Sleep;
  signal?: AbortSignal;
}

/** Sleeps freshTotp allows before giving up on a clock that does not move. */
const MAX_FRESH_WAITS = 5;
const BASE32 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ234567';
const ALGORITHMS: Record<TotpAlgorithm, string> = { SHA1: 'sha1', SHA256: 'sha256', SHA512: 'sha512' };

/**
 * Decode RFC 4648 base32. Spaces (and other whitespace) are ignored, letters are case-insensitive
 * and `=` padding is optional but must only appear at the end. Any other character, or a length
 * that no byte string encodes to, throws.
 */
export function base32Decode(input: string): Buffer {
  if (typeof input !== 'string') throw new TypeError('base32 input must be a string');
  const compact = input.replace(/\s+/g, '').toUpperCase();
  const pad = compact.indexOf('=');
  const body = pad === -1 ? compact : compact.slice(0, pad);
  if (pad !== -1 && !/^=+$/.test(compact.slice(pad))) {
    throw new Error('invalid base32: padding "=" may only appear at the end');
  }
  // A base32 group of 8 characters ends in 0, 2, 4, 5 or 7 data characters; 1, 3 and 6 are impossible.
  if ([1, 3, 6].includes(body.length % 8)) throw new Error('invalid base32: impossible length');
  const out: number[] = [];
  let bits = 0;
  let acc = 0;
  for (let i = 0; i < body.length; i++) {
    const v = BASE32.indexOf(body[i]!);
    if (v === -1) throw new Error(`invalid base32: unexpected character at position ${i + 1}`);
    acc = (acc << 5) | v;
    bits += 5;
    if (bits >= 8) {
      bits -= 8;
      out.push((acc >>> bits) & 0xff);
    }
    acc &= (1 << bits) - 1;
  }
  return Buffer.from(out);
}

function checkDigits(digits: number): void {
  if (!Number.isInteger(digits) || digits < 6 || digits > 8) throw new RangeError('digits must be an integer from 6 to 8');
}

/** RFC 4226 HOTP for a raw key and counter. */
export function hotp(key: Uint8Array, counter: number | bigint, options: { digits?: number; algorithm?: TotpAlgorithm } = {}): string {
  const digits = options.digits ?? 6;
  const algorithm = options.algorithm ?? 'SHA1';
  checkDigits(digits);
  const hash = ALGORITHMS[algorithm];
  if (!hash) throw new RangeError('algorithm must be SHA1, SHA256 or SHA512');
  const c = BigInt(counter);
  if (c < 0n || c > 0xffff_ffff_ffff_ffffn) throw new RangeError('counter out of range');
  const msg = Buffer.alloc(8);
  msg.writeBigUInt64BE(c);
  const mac = createHmac(hash, key).update(msg).digest();
  const offset = mac[mac.length - 1]! & 0x0f;
  const bin = ((mac[offset]! & 0x7f) << 24) | (mac[offset + 1]! << 16) | (mac[offset + 2]! << 8) | mac[offset + 3]!;
  return String(bin % 10 ** digits).padStart(digits, '0');
}

function seedKey(seedBase32: string): Buffer {
  const key = base32Decode(seedBase32);
  if (key.length === 0) throw new Error('TOTP seed is empty');
  return key;
}

function periodMs(options: TotpOptions): number {
  const period = options.period ?? 30;
  if (!Number.isInteger(period) || period <= 0) throw new RangeError('period must be a positive integer of seconds');
  return period * 1000;
}

/** The RFC 6238 code for `now` (default: the current time). */
export function totp(seedBase32: string, options: TotpOptions = {}): string {
  const key = seedKey(seedBase32);
  const step = periodMs(options);
  return hotp(key, Math.floor(currentTime(options) / step), options);
}

function currentTime(options: Pick<TotpOptions, 'now'>): number {
  const now = (options.now ?? Date.now)();
  if (!Number.isFinite(now) || now < 0) throw new RangeError('now must be a non-negative time in ms');
  return now;
}

/** Milliseconds left before the current TOTP period ends. */
export function totpRemainingMs(options: Pick<TotpOptions, 'period' | 'now'> = {}): number {
  const step = periodMs(options);
  return step - (currentTime(options) % step);
}

/**
 * A code that stays valid for at least `minRemainingMs` (default 5 s): when the current period is
 * about to end, wait for the next one first so the code is not stale by the time it is typed.
 */
export async function freshTotp(seedBase32: string, options: FreshTotpOptions = {}): Promise<string> {
  seedKey(seedBase32); // fail on a bad seed before waiting
  const step = periodMs(options);
  const min = options.minRemainingMs ?? 5000;
  if (!Number.isFinite(min) || min < 0 || min >= step) throw new RangeError('minRemainingMs must be at least 0 and less than the period');
  const sleep = options.sleep ?? abortableSleep;
  // Re-check after each sleep: a timer can fire a little early and leave us in the old period.
  for (let i = 0; i < MAX_FRESH_WAITS; i++) {
    options.signal?.throwIfAborted();
    const remaining = totpRemainingMs(options);
    if (remaining >= min) return totp(seedBase32, options);
    await sleep(remaining, options.signal);
  }
  throw new Error('the clock did not reach the next TOTP period');
}
