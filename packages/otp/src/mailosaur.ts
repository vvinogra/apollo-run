/**
 * Mailosaur (https://mailosaur.com), a hosted test inbox, polled the way its official SDK does:
 * `POST /api/messages/search?server=<id>&receivedAfter=<since>&page=0&itemsPerPage=N` with the
 * criteria (`sentTo`, `subject`, `match: "ALL"`) in the body lists matching summaries newest first.
 * While nothing new matches, wait the delay the server names in the `x-ms-delay` response header
 * (comma-separated ms, one per poll, the last repeating) before searching again. A match is read in
 * full with `GET /api/messages/{id}`. The API key is the Basic auth username with an empty password.
 */
import { MAILPIT_SKEW_MS } from './mailpit.js';
import {
  basicAuth,
  checkWaitOptions,
  DEFAULT_POLL_MS,
  codeFromBodies,
  inboxJson,
  parseBaseUrl,
  pollForCode,
  type InboxClock,
  type InboxCode,
  type InboxProvider,
  type WaitForCodeOptions,
} from './inbox.js';

export interface MailosaurOptions extends InboxClock {
  apiKey: string;
  serverId: string;
  baseUrl?: string;
  /** Name shown in messages (the env file's inbox key). */
  name?: string;
  fetch?: typeof fetch;
}

interface MailosaurBody {
  body?: unknown;
  codes?: unknown;
}

interface MailosaurMessage {
  id?: unknown;
  text?: MailosaurBody;
  html?: MailosaurBody;
}

/** Summaries asked for per search. */
export const MAILOSAUR_PAGE_SIZE = 50;

function firstCode(part: MailosaurBody | undefined): string | undefined {
  const codes = part?.codes;
  if (!Array.isArray(codes)) return undefined;
  const v = (codes[0] as { value?: unknown } | undefined)?.value;
  return typeof v === 'string' && v ? v : undefined;
}

/**
 * The delay `x-ms-delay` asks for on poll number `pollCount` (from 0): its entries are
 * comma-separated ms and the last one repeats. Missing or malformed entries give `fallback`.
 */
export function mailosaurDelay(header: string | null, pollCount: number, fallback: number): number {
  if (!header) return fallback;
  const delays = header.split(',').map((e) => {
    const t = e.trim();
    const n = Number(t);
    return /^\d+$/.test(t) && Number.isSafeInteger(n) ? n : fallback;
  });
  return delays[Math.min(pollCount, delays.length - 1)]!;
}

export class MailosaurInbox implements InboxProvider {
  readonly label: string;
  readonly #base: string;
  readonly #serverId: string;
  readonly #auth: string;
  readonly #fetch: typeof fetch;
  readonly #clock: InboxClock;
  /** Messages whose code this inbox already returned: never returned again. */
  readonly #returned = new Set<string>();

  constructor(options: MailosaurOptions) {
    if (typeof options.apiKey !== 'string' || !options.apiKey) throw new Error('mailosaur: an API key is required');
    if (typeof options.serverId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(options.serverId)) {
      throw new Error('mailosaur: server must be a Mailosaur server id (letters, digits, - and _)');
    }
    this.#base = parseBaseUrl(options.baseUrl ?? 'https://mailosaur.com', 'mailosaur url');
    this.#serverId = options.serverId;
    this.#auth = basicAuth(options.apiKey, '');
    this.#fetch = options.fetch ?? fetch;
    this.#clock = { now: options.now, sleep: options.sleep };
    this.label = `mailosaur server ${options.name ? `"${options.name}" (${options.serverId})` : options.serverId}`;
  }

  /**
   * Searches until an unseen match holds a code. A match without one is remembered and skipped.
   * With a `pattern`, the pattern decides; otherwise Mailosaur's own detected code
   * (`text.codes[0]`, then `html.codes[0]`) wins over the default pattern.
   */
  async waitForCode(options: WaitForCodeOptions): Promise<InboxCode> {
    checkWaitOptions(options);
    const criteria: Record<string, string> = { match: 'ALL' };
    if (options.to !== undefined) criteria.sentTo = options.to;
    if (options.subject !== undefined) criteria.subject = options.subject;
    const search = new URL(`${this.#base}/api/messages/search`);
    search.searchParams.set('server', this.#serverId);
    // Mailosaur filters by its own receipt clock; allow the same skew as Mailpit (ids already returned stay taken).
    search.searchParams.set('receivedAfter', new Date(options.since.getTime() - MAILPIT_SKEW_MS).toISOString());
    search.searchParams.set('page', '0');
    search.searchParams.set('itemsPerPage', String(MAILOSAUR_PAGE_SIZE));
    const body = JSON.stringify(criteria);
    /** Matches already read in this wait that held no code: not fetched again. */
    const seen = new Set<string>();
    let polls = 0;
    return pollForCode(this.label, options, this.#clock, async (left) => {
      const res = await inboxJson(
        this.#fetch,
        this.label,
        search.href,
        { method: 'POST', headers: this.#headers({ 'content-type': 'application/json' }), body },
        this.#req(options, left()),
      );
      const list = res.body as { items?: unknown } | null;
      const ids = (Array.isArray(list?.items) ? (list.items as Array<{ id?: unknown }>) : [])
        .map((m) => (typeof m?.id === 'string' ? m.id : ''))
        .filter((id) => id && !seen.has(id) && !this.#returned.has(id));
      for (const id of ids) {
        const got = await inboxJson(
          this.#fetch,
          this.label,
          `${this.#base}/api/messages/${encodeURIComponent(id)}`,
          { method: 'GET', headers: this.#headers({}) },
          this.#req(options, left()),
        );
        const msg = got.body as MailosaurMessage | null;
        const text = typeof msg?.text?.body === 'string' ? msg.text.body : undefined;
        const html = typeof msg?.html?.body === 'string' ? msg.html.body : undefined;
        const code = options.pattern
          ? codeFromBodies(text, html, options.pattern)
          : (firstCode(msg?.text) ?? firstCode(msg?.html) ?? codeFromBodies(text, html));
        if (code) {
          this.#returned.add(id);
          return { code, messageId: id };
        }
        seen.add(id);
      }
      return { delayMs: mailosaurDelay(res.headers.get('x-ms-delay'), polls++, options.pollMs ?? DEFAULT_POLL_MS) };
    });
  }

  #headers(extra: Record<string, string>): Record<string, string> {
    return { authorization: this.#auth, accept: 'application/json', ...extra };
  }

  #req(options: WaitForCodeOptions, remainingMs: number) {
    return { signal: options.signal, remainingMs, timeoutMs: options.timeoutMs, authHint: 'check the API key' };
  }
}
