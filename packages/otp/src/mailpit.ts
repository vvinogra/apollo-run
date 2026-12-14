/**
 * Mailpit (https://mailpit.axllent.org), a self-hosted SMTP sink with an HTTP API:
 * `GET /api/v1/search?query=...` lists matching messages newest first (ID, Created, Subject, To),
 * (`GET /api/v1/messages` when there are no terms), `GET /api/v1/message/{ID}` returns one with its Text and HTML bodies.
 */
import {
  basicAuth,
  checkWaitOptions,
  codeFromBodies,
  inboxJson,
  parseBaseUrl,
  pollForCode,
  type InboxClock,
  type InboxCode,
  type InboxProvider,
  type WaitForCodeOptions,
} from './inbox.js';

export interface MailpitOptions extends InboxClock {
  /** Mailpit's web/API root, e.g. `http://localhost:8025` (with Mailpit's webroot path if set). */
  baseUrl: string;
  /** HTTP Basic auth, when Mailpit runs with `--ui-auth`. */
  username?: string;
  password?: string;
  /** Name shown in messages (the env file's inbox key). */
  name?: string;
  fetch?: typeof fetch;
}

/**
 * Messages created up to this long before `since` still count: the device, the mail server and this
 * runner can disagree about the time. A message already returned by this inbox is never taken again.
 */
export const MAILPIT_SKEW_MS = 2000;

interface MailpitSummary {
  ID?: unknown;
  Created?: unknown;
}

/** Search terms for Mailpit's query language. Quotes cannot be escaped there, so they are dropped. */
export function mailpitQuery(to: string | undefined, subject: string | undefined): string {
  const parts: string[] = [];
  if (to !== undefined) {
    if (!/^[^\s"]+$/.test(to)) throw new Error('mailpit: "to" must be an address without spaces or quotes');
    parts.push(`to:${to}`);
  }
  if (subject !== undefined) {
    const s = subject.replace(/"/g, ' ').replace(/\s+/g, ' ').trim();
    if (s) parts.push(`subject:"${s}"`);
  }
  return parts.join(' ');
}

export class MailpitInbox implements InboxProvider {
  readonly label: string;
  readonly #base: string;
  readonly #auth: string | undefined;
  readonly #fetch: typeof fetch;
  readonly #clock: InboxClock;
  /** Messages whose code this inbox already returned: never returned again. */
  readonly #returned = new Set<string>();

  constructor(options: MailpitOptions) {
    this.#base = parseBaseUrl(options.baseUrl, 'mailpit url');
    if ((options.username === undefined) !== (options.password === undefined)) {
      throw new Error('mailpit: username and password must be given together');
    }
    this.#auth = options.username !== undefined ? basicAuth(options.username, options.password!) : undefined;
    this.#fetch = options.fetch ?? fetch;
    this.#clock = { now: options.now, sleep: options.sleep };
    this.label = `mailpit inbox ${options.name ? `"${options.name}" ` : ''}at ${this.#base}`;
  }

  /**
   * Polls the search for messages created at or after `since` minus MAILPIT_SKEW_MS, newest first,
   * skipping messages already read in this wait (no code) or returned by an earlier wait.
   */
  async waitForCode(options: WaitForCodeOptions): Promise<InboxCode> {
    checkWaitOptions(options);
    const query = mailpitQuery(options.to, options.subject);
    const since = options.since.getTime() - MAILPIT_SKEW_MS;
    /** Messages already read in this wait that held no code: not fetched again. */
    const seen = new Set<string>();
    return pollForCode(this.label, options, this.#clock, async (left) => {
      // With no search terms, list the newest messages instead (search needs a query).
      const search = new URL(`${this.#base}/api/v1/${query ? 'search' : 'messages'}`);
      if (query) search.searchParams.set('query', query);
      search.searchParams.set('limit', '50');
      const list = (await this.#get(search.href, options, left())) as { messages?: unknown };
      const messages = (Array.isArray(list?.messages) ? (list.messages as MailpitSummary[]) : [])
        .map((m) => ({ id: typeof m?.ID === 'string' ? m.ID : '', created: typeof m?.Created === 'string' ? Date.parse(m.Created) : NaN }))
        .filter((m) => m.id && !seen.has(m.id) && !this.#returned.has(m.id) && m.created >= since)
        .sort((a, b) => b.created - a.created);
      for (const { id } of messages) {
        const msg = (await this.#get(`${this.#base}/api/v1/message/${encodeURIComponent(id)}`, options, left())) as { Text?: unknown; HTML?: unknown };
        const code = codeFromBodies(
          typeof msg?.Text === 'string' ? msg.Text : undefined,
          typeof msg?.HTML === 'string' ? msg.HTML : undefined,
          options.pattern,
        );
        if (code) {
          this.#returned.add(id);
          return { code, messageId: id };
        }
        seen.add(id);
      }
      return undefined;
    });
  }

  async #get(url: string, options: WaitForCodeOptions, remainingMs: number): Promise<unknown> {
    const headers: Record<string, string> = { accept: 'application/json' };
    if (this.#auth) headers.authorization = this.#auth;
    const res = await inboxJson(this.#fetch, this.label, url, { method: 'GET', headers }, {
      signal: options.signal,
      remainingMs,
      timeoutMs: options.timeoutMs,
      authHint: 'check username and password',
    });
    return res.body;
  }
}
