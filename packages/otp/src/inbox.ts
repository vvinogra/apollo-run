/**
 * The email inbox contract and the helpers shared by its providers: code extraction, URL and auth
 * checks, polling with an injectable clock, and errors that never carry a key, password or code.
 */
import { abortableSleep, type Sleep } from './clock.js';

export interface WaitForCodeOptions {
  /** Recipient address to match. */
  to?: string;
  /** Subject text to match (substring, as the provider searches it). */
  subject?: string;
  /** Where the code is in the body. Group 1 if the pattern has groups, else the whole match. Default DEFAULT_CODE_PATTERN. */
  pattern?: RegExp;
  /** Only messages received at or after this time count. */
  since: Date;
  timeoutMs: number;
  /** Delay between polls for providers that poll. Default 1000. */
  pollMs?: number;
  signal?: AbortSignal;
}

export interface InboxCode {
  code: string;
  messageId: string;
}

export interface InboxProvider {
  /** Names the provider and inbox for messages; never holds a credential. */
  readonly label: string;
  waitForCode(options: WaitForCodeOptions): Promise<InboxCode>;
}

/** Clock hooks for tests; real time by default. */
export interface InboxClock {
  now?: () => number;
  sleep?: Sleep;
}

/** The first run of 4 to 8 digits. */
export const DEFAULT_CODE_PATTERN = /\b(\d{4,8})\b/;
export const DEFAULT_POLL_MS = 1000;

/** No matching email with a code arrived in time. The message names the inbox, never a key or code. */
export class OtpTimeoutError extends Error {
  readonly inbox: string;
  constructor(inbox: string, timeoutMs: number) {
    super(`no email with a one-time code arrived in ${inbox} within ${timeoutMs} ms`);
    this.name = 'OtpTimeoutError';
    this.inbox = inbox;
  }
}

/** A request to the inbox failed. Carries the HTTP status, never the response body or credentials. */
export class OtpInboxError extends Error {
  readonly inbox: string;
  readonly status: number | undefined;
  constructor(inbox: string, what: string, status?: number) {
    super(`${inbox}: ${what}`);
    this.name = 'OtpInboxError';
    this.inbox = inbox;
    this.status = status;
  }
}

/** A copy without the global/sticky flags, so `exec` always starts at 0. */
function oneShot(pattern: RegExp): RegExp {
  return new RegExp(pattern.source, pattern.flags.replace(/[gy]/g, ''));
}

/** The code in `text`: group 1 when the pattern captures, else the whole match. Empty matches do not count. */
export function extractCode(text: string | undefined, pattern: RegExp = DEFAULT_CODE_PATTERN): string | undefined {
  if (!text) return undefined;
  const m = oneShot(pattern).exec(text);
  if (!m) return undefined;
  const code = m.length > 1 ? m[1] : m[0];
  return code ? code : undefined;
}

const ENTITIES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ' };

/** Visible text of an HTML body: drops script/style/head and tags, decodes common entities. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(script|style|head)\b[^>]*>[\s\S]*?<\/\1\s*>/gi, ' ')
    .replace(/<!--[\s\S]*?-->/g, ' ')
    .replace(/<br\s*\/?>|<\/(p|div|tr|li|h\d)>/gi, '\n')
    .replace(/<[^>]*>/g, ' ')
    .replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
      if (e[0] === '#') {
        const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
        return Number.isFinite(n) && n >= 0 && n <= 0x10ffff ? String.fromCodePoint(n) : m;
      }
      return ENTITIES[e.toLowerCase()] ?? m;
    });
}

/** The code from a text body, falling back to the HTML body with tags removed. */
export function codeFromBodies(text: string | undefined, html: string | undefined, pattern?: RegExp): string | undefined {
  return extractCode(text, pattern) ?? (html ? extractCode(htmlToText(html), pattern) : undefined);
}

/** Parse an inbox base URL: http or https, no credentials, query or fragment. Trailing slashes dropped. */
export function parseBaseUrl(value: string, what: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new Error(`${what} is not a valid URL`);
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') throw new Error(`${what} must be an http or https URL`);
  if (url.username || url.password) throw new Error(`${what} must not hold credentials; use the username/password or api_key settings`);
  if (url.search || url.hash) throw new Error(`${what} must not have a query or fragment`);
  return `${url.origin}${url.pathname.replace(/\/+$/, '')}`;
}

export function basicAuth(username: string, password: string): string {
  return `Basic ${Buffer.from(`${username}:${password}`, 'utf8').toString('base64')}`;
}

export function checkWaitOptions(options: WaitForCodeOptions): void {
  if (!(options.since instanceof Date) || Number.isNaN(options.since.getTime())) throw new TypeError('since must be a valid Date');
  if (!Number.isFinite(options.timeoutMs) || options.timeoutMs <= 0) throw new RangeError('timeoutMs must be a positive number');
  if (options.pollMs !== undefined && (!Number.isFinite(options.pollMs) || options.pollMs <= 0)) throw new RangeError('pollMs must be a positive number');
  if (options.pattern !== undefined && !(options.pattern instanceof RegExp)) throw new TypeError('pattern must be a RegExp');
}

/** What one poll found: a code, nothing, or nothing plus the delay the provider asks for. */
export type PollResult = InboxCode | { delayMs: number } | undefined;

/**
 * Call `attempt` until it returns a code, sleeping between attempts: the delay the attempt asked
 * for, else `pollMs`, capped at the time left. `left()` gives the ms left before the deadline, for
 * bounding each request. Throws OtpTimeoutError once `timeoutMs` has passed, or the signal's
 * reason on abort.
 */
export async function pollForCode(
  inbox: string,
  options: WaitForCodeOptions,
  clock: InboxClock,
  attempt: (left: () => number) => Promise<PollResult>,
): Promise<InboxCode> {
  const now = clock.now ?? Date.now;
  const sleep = clock.sleep ?? abortableSleep;
  const pollMs = options.pollMs ?? DEFAULT_POLL_MS;
  const deadline = now() + options.timeoutMs;
  const left = (): number => deadline - now();
  for (;;) {
    options.signal?.throwIfAborted();
    if (left() <= 0) throw new OtpTimeoutError(inbox, options.timeoutMs);
    const hit = await attempt(left);
    if (hit && 'code' in hit) return hit;
    const rest = left();
    if (rest <= 0) throw new OtpTimeoutError(inbox, options.timeoutMs);
    await sleep(Math.min(hit?.delayMs ?? pollMs, rest), options.signal);
  }
}

export interface InboxRequest {
  /** The caller's signal: its abort reason is rethrown as is. */
  signal?: AbortSignal;
  /** Time left before the wait's deadline; bounds this request, headers and body. */
  remainingMs: number;
  /** The wait's whole timeout, for the OtpTimeoutError message. */
  timeoutMs: number;
  /** Added to the message for HTTP 401. */
  authHint?: string;
}

export interface InboxJson {
  status: number;
  headers: Headers;
  body: unknown;
}

/**
 * One JSON request to an inbox, bounded by the time left in the wait. A caller abort rethrows the
 * signal's reason; running out of time (while connecting or reading the body) is OtpTimeoutError;
 * network failures, non-2xx statuses and bad JSON are OtpInboxError without the underlying message
 * or body (either can echo the URL or a credential).
 */
export async function inboxJson(fetchImpl: typeof fetch, inbox: string, url: string, init: RequestInit, req: InboxRequest): Promise<InboxJson> {
  const outer = req.signal;
  outer?.throwIfAborted();
  if (!(req.remainingMs > 0)) throw new OtpTimeoutError(inbox, req.timeoutMs);
  const timer = AbortSignal.timeout(Math.max(1, Math.ceil(req.remainingMs)));
  const signal = outer ? AbortSignal.any([outer, timer]) : timer;
  const stopped = (): unknown => {
    if (outer?.aborted) return outer.reason;
    if (timer.aborted) return new OtpTimeoutError(inbox, req.timeoutMs);
    return undefined;
  };
  let res: Response;
  try {
    res = await fetchImpl(url, { ...init, signal });
  } catch (err) {
    throw stopped() ?? new OtpInboxError(inbox, `request failed (${(err as Error)?.name ?? 'Error'})`);
  }
  if (!res.ok) {
    await res.body?.cancel().catch(() => {});
    throw new OtpInboxError(inbox, `HTTP ${res.status}${res.status === 401 && req.authHint ? ` (${req.authHint})` : ''}`, res.status);
  }
  try {
    return { status: res.status, headers: res.headers, body: await res.json() };
  } catch {
    throw stopped() ?? new OtpInboxError(inbox, 'response is not JSON', res.status);
  }
}
