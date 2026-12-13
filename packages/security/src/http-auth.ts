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
  /** Port the server listens on; set later with `setPort` when listening on port 0. */
  port?: number;
  /** Extra Host names to accept besides 127.0.0.1, localhost and ::1. */
  allowedHosts?: string[];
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
  let port = opts.port;
  const names = new Set([...LOOPBACK_NAMES, ...(opts.allowedHosts ?? []).map((h) => h.toLowerCase())]);

  const hostOk = (name: string, p: number | undefined): boolean =>
    names.has(name) && (port === undefined || (p ?? 80) === port);

  const auth: LocalAuth = {
    token,
    get cookieName() { return `appolo_session${port ? `_${port}` : ''}`; },
    setPort(p: number) { port = p; },
    urlFor(base: string, pathname = '/') {
      const u = new URL(pathname, base);
      u.searchParams.set('token', token);
      return u.toString();
    },
    check(req: IncomingMessage): AuthDecision {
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
      if (req.headers['sec-fetch-site'] === 'cross-site') return { ok: false, status: 403, reason: 'cross-site request' };

      const authz = req.headers.authorization;
      if (authz !== undefined) {
        const m = /^Bearer\s+(\S+)$/i.exec(authz);
        return m && safeEqual(m[1]!, token) ? { ok: true } : { ok: false, status: 401, reason: 'bad token' };
      }
      const cookie = readCookie(req.headers.cookie, auth.cookieName);
      if (cookie !== undefined && safeEqual(cookie, token)) return { ok: true };

      const url = new URL(req.url ?? '/', 'http://localhost');
      const q = url.searchParams.get('token');
      if (q !== null && (req.method === 'GET' || req.method === 'HEAD') && safeEqual(q, token)) {
        url.searchParams.delete('token');
        return {
          ok: true,
          setCookie: `${auth.cookieName}=${token}; HttpOnly; SameSite=Strict; Path=/`,
          // Strip the token from the address bar, history and Referer.
          redirectTo: url.pathname + url.search,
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

function isLoopback(host: string): boolean {
  const h = host.replace(/^\[|\]$/g, '').toLowerCase();
  return h === 'localhost' || h === '::1' || /^127(\.\d{1,3}){3}$/.test(h) || /^::ffff:127(\.\d{1,3}){3}$/.test(h);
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
