/**
 * Mailosaur (https://mailosaur.com), a hosted test inbox. `POST /api/messages/await?server=<id>`
 * with the search criteria in the body waits server-side for a match (HTTP 204 when none arrives
 * in `timeout` ms). The API key is the Basic auth username with an empty password.
 */
import {
  basicAuth,
  checkWaitOptions,
  codeFromBodies,
  inboxFetch,
  OtpInboxError,
  OtpTimeoutError,
  parseBaseUrl,
  type InboxClock,
  type InboxCode,
  type InboxProvider,
  type WaitForCodeOptions,
} from './inbox.js';

export interface MailosaurOptions extends Pick<InboxClock, 'now'> {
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
  received?: unknown;
  text?: MailosaurBody;
  html?: MailosaurBody;
}

/** Extra time the client allows past the server-side timeout before giving up on the request. */
const CLIENT_GRACE_MS = 10_000;

function firstCode(part: MailosaurBody | undefined): string | undefined {
  const codes = part?.codes;
  if (!Array.isArray(codes)) return undefined;
  const v = (codes[0] as { value?: unknown } | undefined)?.value;
  return typeof v === 'string' && v ? v : undefined;
}

export class MailosaurInbox implements InboxProvider {
  readonly label: string;
  readonly #base: string;
  readonly #serverId: string;
  readonly #auth: string;
  readonly #fetch: typeof fetch;
  readonly #now: () => number;

  constructor(options: MailosaurOptions) {
    if (typeof options.apiKey !== 'string' || !options.apiKey) throw new Error('mailosaur: an API key is required');
    if (typeof options.serverId !== 'string' || !/^[A-Za-z0-9_-]+$/.test(options.serverId)) {
      throw new Error('mailosaur: server must be a Mailosaur server id (letters, digits, - and _)');
    }
    this.#base = parseBaseUrl(options.baseUrl ?? 'https://mailosaur.com', 'mailosaur url');
    this.#serverId = options.serverId;
    this.#auth = basicAuth(options.apiKey, '');
    this.#fetch = options.fetch ?? fetch;
    this.#now = options.now ?? Date.now;
    this.label = `mailosaur server ${options.name ? `"${options.name}" (${options.serverId})` : options.serverId}`;
  }

  /**
   * Waits server-side. A message whose body holds no code moves the search window past it and
   * waits again while time is left. With a `pattern`, the pattern decides; otherwise Mailosaur's
   * own detected code (`text.codes[0]`, then `html.codes[0]`) wins over the default pattern.
   */
  async waitForCode(options: WaitForCodeOptions): Promise<InboxCode> {
    checkWaitOptions(options);
    const deadline = this.#now() + options.timeoutMs;
    let receivedAfter = options.since;
    for (;;) {
      options.signal?.throwIfAborted();
      const left = Math.ceil(deadline - this.#now());
      if (left <= 0) throw new OtpTimeoutError(this.label, options.timeoutMs);
      const url = new URL(`${this.#base}/api/messages/await`);
      url.searchParams.set('server', this.#serverId);
      url.searchParams.set('receivedAfter', receivedAfter.toISOString());
      url.searchParams.set('timeout', String(left));
      const body: Record<string, string> = {};
      if (options.to !== undefined) body.sentTo = options.to;
      if (options.subject !== undefined) body.subject = options.subject;
      const timeout = AbortSignal.timeout(left + CLIENT_GRACE_MS);
      const signal = options.signal ? AbortSignal.any([options.signal, timeout]) : timeout;
      let res: Response;
      try {
        res = await inboxFetch(this.#fetch, this.label, url.href, {
          method: 'POST',
          headers: { authorization: this.#auth, 'content-type': 'application/json', accept: 'application/json' },
          body: JSON.stringify(body),
          signal,
        });
      } catch (err) {
        if (!options.signal?.aborted && timeout.aborted) throw new OtpTimeoutError(this.label, options.timeoutMs);
        throw err;
      }
      if (res.status === 204) throw new OtpTimeoutError(this.label, options.timeoutMs);
      if (!res.ok) {
        await res.body?.cancel().catch(() => {});
        throw new OtpInboxError(this.label, `HTTP ${res.status}${res.status === 401 ? ' (check the API key)' : ''}`, res.status);
      }
      let msg: MailosaurMessage;
      try {
        msg = (await res.json()) as MailosaurMessage;
      } catch {
        throw new OtpInboxError(this.label, 'response is not JSON', res.status);
      }
      const id = typeof msg?.id === 'string' ? msg.id : '';
      const text = typeof msg?.text?.body === 'string' ? msg.text.body : undefined;
      const html = typeof msg?.html?.body === 'string' ? msg.html.body : undefined;
      const code = options.pattern
        ? codeFromBodies(text, html, options.pattern)
        : (firstCode(msg?.text) ?? firstCode(msg?.html) ?? codeFromBodies(text, html));
      if (code) return { code, messageId: id };
      const received = typeof msg?.received === 'string' ? Date.parse(msg.received) : NaN;
      if (!Number.isFinite(received)) throw new OtpInboxError(this.label, 'matching message has no code and no received time');
      receivedAfter = new Date(Math.max(received + 1, receivedAfter.getTime() + 1));
    }
  }
}
