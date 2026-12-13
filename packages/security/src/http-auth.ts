/**
 * Auth for local HTTP surfaces (report viewer, MCP over HTTP, any console).
 *
 * artemis served `/api/run`, `POST /credentials` and adb endpoints on an
 * unauthenticated port with Host/Origin checks only, so any local process
 * (or a DNS-rebinding page) could drive devices or rewrite API keys. Here
 * every request needs a random per-session token, Host/Origin must name the
 * loopback server itself, and the server may only bind to loopback.
 */
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';

export interface LocalAuthOptions {
  /** Defaults to 32 random bytes, base64url. */
  token?: string;
  /**
   * Port the server listens on. When listening on port 0, leave it out and let
   * `listenLocal` (or `setPort`) set the real port: until a port is known every
   * request is refused, since Host/Origin cannot be checked against it and any
   * other local port would pass.
   */
  port?: number;
  /** Extra Host names to accept besides 127.0.0.1, localhost and ::1. */
  allowedHosts?: string[];
  /**
   * Allow browser sessions: `?token=` on a GET is exchanged for a session
   * cookie (default true). Set false for API-only servers, which then accept
   * the Bearer header only.
   */
  browserSessions?: boolean;
}

export type AuthDecision =
  | { ok: true; setCookie?: string; redirectTo?: string }
  | { ok: false; status: 401 | 403; reason: string };

export interface LocalAuth {
  readonly token: string;
  readonly cookieName: string;
  setPort(port: number): void;
  /** Decide without writing a response. */
  check(req: IncomingMessage): AuthDecision;
  /**
   * Returns true when the request may proceed. Otherwise it has already
   * answered (401, 403, or a redirect that sets the session cookie).
   */
  guard(req: IncomingMessage, res: ServerResponse): boolean;
  /** The URL to open in a browser: `<base>/?token=...`. */
  urlFor(base: string, pathname?: string): string;
}

const LOOPBACK_NAMES = ['127.0.0.1', 'localhost', '::1'];
/** Browser sessions kept per server; the oldest is dropped beyond this. */
const MAX_SESSIONS = 64;

function digest(s: string): Buffer {
  return createHash('sha256').update(s, 'utf8').digest();
}

function safeEqual(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}

/** Parse a Host header (`name`, `name:port`, `[v6]:port`). */
function parseHost(h: string): { name: string; port?: number } | undefined {
  const m = /^(?:\[([0-9a-fA-F:.]+)\]|([^:[\]]+))(?::(\d{1,5}))?$/.exec(h.trim());
  if (!m) return undefined;
  return { name: (m[1] ?? m[2]!).toLowerCase(), port: m[3] !== undefined ? Number(m[3]) : undefined };
}

function readCookie(header: string | undefined, name: string): string | undefined {
  if (!header) return undefined;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return undefined;
}

export function createLocalAuth(opts: LocalAuthOptions = {}): LocalAuth {
  const token = opts.token ?? randomBytes(32).toString('base64url');
  if (token.length < 16 || /[^A-Za-z0-9_-]/.test(token)) throw new Error('local auth token must be >= 16 url-safe characters');
  const checkPort = (p: number): number => {
    if (!Number.isInteger(p) || p < 1 || p > 65535) throw new Error(`local auth port must be 1-65535, got ${p}`);
    return p;
  };
  let port = opts.port === undefined ? undefined : checkPort(opts.port);
  const browserSessions = opts.browserSessions !== false;
  // Cookie values are separate random session ids, never the master token:
  // a cookie is sent to every port on localhost, so another local server the
  // browser visits would otherwise receive the token itself.
  const sessions = new Set<string>();
  const newSession = (): string => {
    const id = randomBytes(32).toString('base64url');
    sessions.add(id);
    if (sessions.size > MAX_SESSIONS) sessions.delete(sessions.values().next().value as string);
    return id;
  };
  const hasSession = (id: string): boolean => {
    let ok = false;
    for (const s of sessions) if (safeEqual(id, s)) ok = true;
    return ok;
  };
  const names = new Set([...LOOPBACK_NAMES, ...(opts.allowedHosts ?? []).map((h) => h.toLowerCase())]);

  const hostOk = (name: string, p: number | undefined): boolean =>
    port !== undefined && names.has(name) && (p ?? 80) === port;

  const auth: LocalAuth = {
    token,
    get cookieName() { return `appolo_session${port ? `_${port}` : ''}`; },
    setPort(p: number) { port = checkPort(p); },
    urlFor(base: string, pathname = '/') {
      const u = new URL(pathname, base);
      u.searchParams.set('token', token);
      return u.toString();
    },
    check(req: IncomingMessage): AuthDecision {
      // Without the real port, Host/Origin would accept any localhost port.
      if (port === undefined) return { ok: false, status: 403, reason: 'server port not set (use listenLocal or setPort)' };
      // DNS rebinding: a hostile page resolves its own name to 127.0.0.1, so
      // the Host header names that page, not us.
      const host = parseHost(req.headers.host ?? '');
      if (!host || !hostOk(host.name, host.port)) return { ok: false, status: 403, reason: 'bad host' };
      const origin = req.headers.origin;
      if (origin !== undefined) {
        let o: URL;
        try { o = new URL(origin); } catch { return { ok: false, status: 403, reason: 'bad origin' }; }
        const oname = o.hostname.replace(/^\[|\]$/g, '').toLowerCase();
        const oport = o.port ? Number(o.port) : o.protocol === 'https:' ? 443 : 80;
        if (o.protocol !== 'http:' || !hostOk(oname, oport)) return { ok: false, status: 403, reason: 'bad origin' };
      }
      // Fetch metadata: only our own origin or a typed/bookmarked navigation.
      // `same-site` is another port on localhost, i.e. another local server.
      const site = req.headers['sec-fetch-site'];
      if (site !== undefined && site !== 'same-origin' && site !== 'none') {
        return { ok: false, status: 403, reason: `${String(site)} request` };
      }

      const authz = req.headers.authorization;
      if (authz !== undefined) {
        // Bearer is for API clients; browsers cannot attach it cross-origin
        // without a CORS preflight, which this server never approves.
        const m = /^Bearer\s+(\S+)$/i.exec(authz);
        return m && safeEqual(m[1]!, token) ? { ok: true } : { ok: false, status: 401, reason: 'bad token' };
      }
      if (!browserSessions) return { ok: false, status: 401, reason: 'missing token' };
      const safeMethod = req.method === 'GET' || req.method === 'HEAD';
      const cookie = readCookie(req.headers.cookie, auth.cookieName);
      if (cookie !== undefined && hasSession(cookie)) {
        // Cookies ride along on requests other local pages trigger, so a
        // state-changing request must also prove it comes from our own page.
        if (!safeMethod && origin === undefined) return { ok: false, status: 403, reason: 'missing origin' };
        return { ok: true };
      }

      const url = new URL(req.url ?? '/', 'http://localhost');
      const q = url.searchParams.get('token');
      if (q !== null && safeMethod && safeEqual(q, token)) {
        url.searchParams.delete('token');
        return {
          ok: true,
          setCookie: `${auth.cookieName}=${newSession()}; HttpOnly; SameSite=Strict; Path=/`,
          // Strip the token from the address bar, history and Referer. Collapse
          // leading slashes so `//evil.test/` cannot become a protocol-relative
          // redirect off this server.
          redirectTo: url.pathname.replace(/^[/\\]+/, '/') + url.search,
        };
      }
      return { ok: false, status: 401, reason: q !== null || cookie !== undefined ? 'bad token' : 'missing token' };
    },
    guard(req: IncomingMessage, res: ServerResponse): boolean {
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.setHeader('Referrer-Policy', 'no-referrer');
      res.setHeader('X-Frame-Options', 'DENY');
      res.setHeader('Cache-Control', 'no-store');
      const d = auth.check(req);
      if (!d.ok) {
        res.statusCode = d.status;
        if (d.status === 401) res.setHeader('WWW-Authenticate', 'Bearer');
        res.setHeader('Content-Type', 'text/plain; charset=utf-8');
        res.end(d.status === 401 ? 'unauthorized\n' : 'forbidden\n');
        return false;
      }
      if (d.setCookie) res.setHeader('Set-Cookie', d.setCookie);
      if (d.redirectTo !== undefined) {
        res.statusCode = 302;
        res.setHeader('Location', d.redirectTo);
        res.end();
        return false;
      }
      return true;
    },
  };
  return auth;
}

export interface BindOptions {
  /** Allow a non-loopback bind address (e.g. 0.0.0.0 in a container). Logs a warning. */
  allowRemote?: boolean;
  warn?: (message: string) => void;
}

/** 127.x.y.z with every octet a decimal 0-255 without leading zeros. */
function isLoopbackV4(h: string): boolean {
  const parts = h.split('.');
  return parts.length === 4 && parts[0] === '127'
    && parts.every((p) => /^(0|[1-9]\d{0,2})$/.test(p) && Number(p) <= 255);
}

function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  if (h === 'localhost' || h === '::1') return true;
  if (h.startsWith('::ffff:')) return isLoopbackV4(h.slice('::ffff:'.length));
  return isLoopbackV4(h);
}

/**
 * Returns the address to bind. Loopback only unless `allowRemote` is set,
 * in which case a warning is emitted. `localhost` maps to 127.0.0.1 so the
 * bind does not depend on resolver order.
 */
export function assertLoopbackBind(host = '127.0.0.1', opts: BindOptions = {}): string {
  if (isLoopback(host)) return host.toLowerCase() === 'localhost' ? '127.0.0.1' : host;
  if (!opts.allowRemote) {
    throw new Error(`refusing to bind ${host}: local servers bind 127.0.0.1 or ::1 only (pass allowRemote to override)`);
  }
  const msg = `binding ${host} exposes this server beyond this machine; every request still needs the session token`;
  if (opts.warn) opts.warn(msg); else process.emitWarning(msg, { code: 'APPOLO_REMOTE_BIND' });
  return host;
}

export interface ListenLocalOptions extends BindOptions {
  host?: string;
  port?: number;
  auth?: LocalAuth;
}

/** Listen on a checked address; tells `auth` the real port. */
export async function listenLocal(server: Server, opts: ListenLocalOptions = {}): Promise<{ host: string; port: number; url: string }> {
  const host = assertLoopbackBind(opts.host, opts);
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(opts.port ?? 0, host, () => { server.off('error', reject); resolve(); });
  });
  const port = (server.address() as AddressInfo).port;
  opts.auth?.setPort(port);
  const urlHost = host.includes(':') ? `[${host}]` : host;
  return { host, port, url: `http://${urlHost}:${port}/` };
}
