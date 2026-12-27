/**
 * Build an inbox provider from an env file's `inboxes:` entry. Credentials must be
 * `${secrets.<name>}` references and are read only through the caller's `resolveSecret`, so the
 * env file never holds a key and this module never reads the environment.
 */
import type { InboxClock, InboxProvider } from './inbox.js';
import { MailosaurInbox } from './mailosaur.js';
import { MailpitInbox } from './mailpit.js';

export interface InboxConfig {
  provider: 'mailpit' | 'mailosaur';
  /** Mailpit: required. Mailosaur: optional API root (default https://mailosaur.com). */
  url?: string;
  /** Mailosaur server id. */
  server?: string;
  /** Mailosaur API key: `${secrets.x}`. */
  api_key?: string;
  /** Mailpit Basic auth user (literal or `${secrets.x}`). */
  username?: string;
  /** Mailpit Basic auth password: `${secrets.x}`. */
  password?: string;
}

export type ResolveSecret = (name: string) => string;

export interface CreateInboxOptions extends InboxClock {
  /** The inbox's key in the env file, used in messages. */
  name?: string;
  fetch?: typeof fetch;
}

const REF = /^\$\{secrets\.([A-Za-z0-9_-]+)\}$/;

function where(name: string | undefined): string {
  return name ? `inbox "${name}"` : 'inbox';
}

/** Resolve a required `${secrets.x}` reference. A literal value is refused without echoing it. */
function secretRef(value: unknown, field: string, name: string | undefined, resolve: ResolveSecret): string {
  if (typeof value !== 'string') throw new Error(`${where(name)}: ${field} is required`);
  const m = REF.exec(value.trim());
  if (!m) throw new Error(`${where(name)}: ${field} must be a \${secrets.<name>} reference, not a literal value`);
  const out = resolve(m[1]!);
  if (typeof out !== 'string' || !out) throw new Error(`${where(name)}: secret "${m[1]}" for ${field} has no value`);
  return out;
}

function optionalString(value: unknown, field: string, name: string | undefined): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !value) throw new Error(`${where(name)}: ${field} must be a non-empty string`);
  return value;
}

/**
 * Why `config` cannot make an inbox, or undefined. The rules are `createInbox`'s, with a stand-in
 * for every secret, so a wrong setting is reported when a test is loaded and needs no value.
 */
export function inboxConfigProblem(config: InboxConfig, name: string): string | undefined {
  try {
    createInbox(config, () => 'placeholder', { name });
    return undefined;
  } catch (err) {
    const message = err instanceof Error ? err.message : String(err);
    return message.startsWith(where(name)) ? message : `${where(name)}: ${message}`;
  }
}

export function createInbox(config: InboxConfig, resolveSecret: ResolveSecret, options: CreateInboxOptions = {}): InboxProvider {
  const name = options.name;
  if (!config || typeof config !== 'object') throw new Error(`${where(name)}: config must be an object`);
  const known = new Set(['provider', 'url', 'server', 'api_key', 'username', 'password']);
  const extra = Object.keys(config).filter((k) => !known.has(k));
  if (extra.length) throw new Error(`${where(name)}: unknown setting${extra.length > 1 ? 's' : ''} ${extra.join(', ')}`);
  const url = optionalString(config.url, 'url', name);
  // Env files are read as written: anything else in ${...} would be used literally.
  if (url?.includes('${')) throw new Error(`${where(name)}: url is used as written and cannot hold a \${...} reference`);
  switch (config.provider) {
    case 'mailpit': {
      if (!url) throw new Error(`${where(name)}: mailpit needs url`);
      if (config.server !== undefined || config.api_key !== undefined) throw new Error(`${where(name)}: server and api_key are Mailosaur settings`);
      let username = optionalString(config.username, 'username', name);
      if (username !== undefined && REF.test(username.trim())) username = secretRef(username, 'username', name, resolveSecret);
      else if (username?.includes('${')) throw new Error(`${where(name)}: username must be literal text or a \${secrets.<name>} reference`);
      const password = config.password !== undefined ? secretRef(config.password, 'password', name, resolveSecret) : undefined;
      if ((username === undefined) !== (password === undefined)) throw new Error(`${where(name)}: username and password must be given together`);
      return new MailpitInbox({ baseUrl: url, username, password, name, fetch: options.fetch, now: options.now, sleep: options.sleep });
    }
    case 'mailosaur': {
      if (config.username !== undefined || config.password !== undefined) throw new Error(`${where(name)}: username and password are Mailpit settings`);
      const server = optionalString(config.server, 'server', name);
      if (!server) throw new Error(`${where(name)}: mailosaur needs server`);
      if (server.includes('${')) throw new Error(`${where(name)}: server is used as written and cannot hold a \${...} reference`);
      const apiKey = secretRef(config.api_key, 'api_key', name, resolveSecret);
      return new MailosaurInbox({ apiKey, serverId: server, baseUrl: url, name, fetch: options.fetch, now: options.now, sleep: options.sleep });
    }
    default:
      throw new Error(`${where(name)}: provider must be mailpit or mailosaur`);
  }
}
