/**
 * Fault rules for a capture's mitmdump (the MCP server's `set_network_faults` tool): the rules are
 * validated here and written to a JSON file that the host capture's mitmdump addon
 * `addons/apollo_host.py` re-reads whenever it changes, so new rules apply to the next request
 * without a restart. The same addon writes the live flows file (live-flows.ts), ties mitmdump's
 * life to the server's (stdin), and on a LAN proxy serves one client only (hostAddonArgs).
 */
import { createHash } from 'node:crypto';
import { chmodSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** The host capture addon, shipped next to dist/ (and next to the npm bundle's dist/, scripts/pack-npm.mjs). */
export const HOST_ADDON = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'addons', 'apollo_host.py');
/** The header a faulted request or its response carries (the rule's number, from 1). */
export const FAULT_MARK_HEADER = 'x-apollo-fault';
export const MAX_FAULT_RULES = 20;
export const MAX_FAULT_DELAY_MS = 60_000;
export const MAX_FAULT_BODY_BYTES = 64 * 1024;
export const MAX_FAULT_MATCH_CHARS = 500;

export interface FaultRule {
  /**
   * The server and path (`api.example.com/checkout`: that host or a subdomain, its scheme and port
   * when given, a path prefix), or plain text the request URL holds when it names no server (a path
   * such as `/checkout`). The addon's parse_match tells them apart.
   */
  match: string;
  /** Only requests with this method. */
  method?: string;
  /** Answer with this status (100-599) without contacting the server. */
  status?: number;
  /** Wait this long first (at most MAX_FAULT_DELAY_MS); alone, the request then goes through. */
  delayMs?: number;
  /** Drop the connection: the app gets no response. */
  drop?: boolean;
  /** Answer with this body (status 200 unless `status`) without contacting the server. */
  body?: string;
  contentType?: string;
}

const METHOD = /^[A-Za-z]{1,16}$/;
const CONTENT_TYPE = /^[\x21-\x7e][\x20-\x7e]{0,199}$/;

/** Why `rule` (the `n`th) is invalid, or undefined. */
function ruleProblem(rule: FaultRule, n: number): string | undefined {
  const at = `rule ${n}`;
  if (typeof rule.match !== 'string' || rule.match.length === 0 || rule.match.length > MAX_FAULT_MATCH_CHARS) return `${at}: match must be 1-${MAX_FAULT_MATCH_CHARS} characters of the URL`;
  if (rule.method !== undefined && !METHOD.test(rule.method)) return `${at}: method must be an HTTP method such as POST`;
  if (rule.status !== undefined && (!Number.isInteger(rule.status) || rule.status < 100 || rule.status > 599)) return `${at}: status must be 100-599`;
  if (rule.delayMs !== undefined && (!Number.isInteger(rule.delayMs) || rule.delayMs < 0 || rule.delayMs > MAX_FAULT_DELAY_MS)) return `${at}: delayMs must be 0-${MAX_FAULT_DELAY_MS}`;
  if (rule.drop !== undefined && rule.drop !== true) return `${at}: drop must be true or left out`;
  if (rule.body !== undefined && (typeof rule.body !== 'string' || Buffer.byteLength(rule.body) > MAX_FAULT_BODY_BYTES)) return `${at}: body must be at most ${MAX_FAULT_BODY_BYTES / 1024} KiB`;
  if (rule.contentType !== undefined && (rule.body === undefined || !CONTENT_TYPE.test(rule.contentType))) return `${at}: contentType goes with body and must be a media type`;
  if (rule.drop && (rule.status !== undefined || rule.body !== undefined)) return `${at}: drop cannot go with status or body (a dropped connection has no response)`;
  if (!rule.drop && rule.status === undefined && rule.body === undefined && !rule.delayMs) return `${at}: give at least one of status, body, drop or delayMs`;
  return undefined;
}

/** Throws a RangeError naming every invalid rule; returns the rules normalised (method upper-cased). */
export function validateFaultRules(rules: readonly FaultRule[]): FaultRule[] {
  if (rules.length > MAX_FAULT_RULES) throw new RangeError(`at most ${MAX_FAULT_RULES} fault rules`);
  const problems = rules.map((r, i) => ruleProblem(r, i + 1)).filter((p): p is string => p !== undefined);
  if (problems.length) throw new RangeError(problems.join('; '));
  return rules.map((r) => ({
    match: r.match,
    ...(r.method !== undefined ? { method: r.method.toUpperCase() } : {}),
    ...(r.status !== undefined ? { status: r.status } : {}),
    ...(r.delayMs !== undefined ? { delayMs: r.delayMs } : {}),
    ...(r.drop ? { drop: true } : {}),
    ...(r.body !== undefined ? { body: r.body } : {}),
    ...(r.contentType !== undefined ? { contentType: r.contentType } : {}),
  }));
}

/**
 * Validate `rules` and write them to `file` (0600, replaced at once: the addon never reads half a
 * file). An empty list clears the rules.
 */
export function writeFaultRules(file: string, rules: readonly FaultRule[]): FaultRule[] {
  const valid = validateFaultRules(rules);
  const tmp = path.join(path.dirname(file), `.${path.basename(file)}.${process.pid}.tmp`);
  try {
    writeFileSync(tmp, JSON.stringify({ version: 1, rules: valid }), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, file);
  } catch (err) {
    rmSync(tmp, { force: true });
    throw err;
  }
  return valid;
}

export interface HostAddonOptions {
  /** The live flows file (one JSON line per finished request: live-flows.ts). */
  flowsFile: string;
  /** The fault rules file (writeFaultRules); without it no rule ever applies. */
  faultsFile?: string;
  /** Exit when stdin ends: spawn mitmdump with `stdinPipe` (NetworkCaptureOptions), or it exits at once. */
  watchStdin?: boolean;
  /**
   * A proxy on the local network: require proxy authentication against `htpasswdFile`
   * (writeProxyAuthFile) and serve only the first client address that authenticates.
   */
  htpasswdFile?: string;
  /**
   * With `htpasswdFile`: this computer's own addresses. The proxy refuses servers at them, as it
   * refuses loopback and unspecified addresses, so the device never reaches this computer's services.
   */
  ownAddresses?: readonly string[];
}

/** An address the addon's `apollo_own_addrs` can carry (no comma, no space). */
const OWN_ADDRESS = /^[0-9A-Fa-f.:]{2,45}$/;

/** mitmdump arguments that load the host capture addon (addons/apollo_host.py) with `opts`. */
export function hostAddonArgs(opts: HostAddonOptions): string[] {
  return [
    '-s', HOST_ADDON,
    '--set', `apollo_flows=${opts.flowsFile}`,
    ...(opts.faultsFile !== undefined ? ['--set', `apollo_faults=${opts.faultsFile}`] : []),
    ...(opts.watchStdin ? ['--set', 'apollo_watch_stdin=true'] : []),
    ...(opts.htpasswdFile !== undefined ? ['--set', `proxyauth=@${opts.htpasswdFile}`, '--set', 'apollo_one_client=true'] : []),
    ...(opts.htpasswdFile !== undefined && opts.ownAddresses?.some((a) => OWN_ADDRESS.test(a))
      ? ['--set', `apollo_own_addrs=${opts.ownAddresses.filter((a) => OWN_ADDRESS.test(a)).join(',')}`]
      : []),
  ];
}

/**
 * Write an htpasswd file (0600) for mitmproxy's `proxyauth=@file` holding one user with an
 * Apache `{SHA}` hash of `password` (mitmproxy reads `{SHA}` and bcrypt). The password itself is
 * never on mitmdump's command line, where any local user could read it.
 */
export function writeProxyAuthFile(file: string, user: string, password: string): void {
  if (!/^[A-Za-z0-9_-]{1,32}$/.test(user) || /[:\s]/.test(password) || password.length < 8) throw new RangeError('invalid proxy user or password');
  const hash = createHash('sha1').update(password, 'utf8').digest('base64');
  writeFileSync(file, `${user}:{SHA}${hash}\n`, { mode: 0o600, flag: 'wx' });
  chmodSync(file, 0o600);
}
