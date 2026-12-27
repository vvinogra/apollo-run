/**
 * Network faults for a captured host session (`set_network_faults`, the user's network-faults opt-in):
 * the rules are validated and written by @apollo-run/network (faults.ts) for the mitmdump addon
 * the session's capture loads (host-network.ts). Here: how the active rules are shown, masked, in
 * every `get_network_requests` and `set_network_faults` result.
 */
import type { FaultRule } from '@apollo-run/network';

/** One active rule as results show it: the body by its size, never its text. */
export interface FaultSummary {
  /** The rule's number, from 1 (the X-Apollo-Fault value of the requests it changed). */
  n: number;
  match: string;
  method: string | null;
  status: number | null;
  delayMs: number | null;
  drop: boolean;
  /** The replaced body's size in bytes, or null when the body is not replaced. */
  bodyBytes: number | null;
  contentType: string | null;
}

/** The active rules as results show them, the match text through `scrub`. */
export function faultsOf(rules: readonly FaultRule[], scrub: (text: string) => string): FaultSummary[] {
  return rules.map((r, i) => ({
    n: i + 1,
    match: scrub(r.match),
    method: r.method ?? null,
    status: r.status ?? null,
    delayMs: r.delayMs ?? null,
    drop: r.drop === true,
    bodyBytes: r.body !== undefined ? Buffer.byteLength(r.body) : null,
    contentType: r.body !== undefined ? (r.contentType ?? 'text/plain; charset=utf-8') : null,
  }));
}

/** A host name or IP address: a dotted name ending in a letter label, `localhost`, an IPv4 or a bracketed IPv6 address. */
const HOST = /^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]*\.?$|^localhost$|^\d{1,3}(?:\.\d{1,3}){3}$|^\[[0-9A-Fa-f:.]+\]$/;
const SCHEME = /^([A-Za-z][A-Za-z0-9+.-]*):\/\//;
/**
 * Last labels that are common file extensions and no popular top-level domain: `config.json` or
 * `index.html` is a file name, not a server. The addon (addons/apollo_host.py) keeps the same list.
 */
export const FILE_EXTENSIONS = new Set([
  'json', 'html', 'htm', 'xhtml', 'js', 'mjs', 'cjs', 'css', 'xml', 'txt', 'csv', 'tsv', 'yaml', 'yml', 'toml', 'ini', 'conf', 'cfg',
  'png', 'jpg', 'jpeg', 'gif', 'svg', 'webp', 'avif', 'heic', 'ico', 'bmp', 'tif', 'tiff', 'pdf', 'gz', 'tgz', 'tar', 'bz2', 'xz', 'rar', '7z',
  'mp3', 'mp4', 'm4a', 'm4v', 'wav', 'ogg', 'webm', 'm3u8', 'woff', 'woff2', 'ttf', 'otf', 'eot', 'map', 'wasm', 'bin', 'dat', 'proto', 'pb',
  'php', 'asp', 'aspx', 'jsp', 'cgi', 'do', 'action', 'apk', 'ipa', 'plist', 'db', 'sqlite', 'log', 'jar', 'dex', 'zst',
]);

/** A rule's match read as a server and path: host (lower-case, no brackets), optional scheme and port, and the path prefix. */
export interface FaultTarget {
  scheme?: string;
  host: string;
  port?: number;
  /** A prefix of the request's path and query (starts with `/`); empty: any path. */
  path: string;
}

/**
 * `match` as a server and path, or undefined when it names no server (it is then plain URL text).
 * With a scheme (`https://api.example.com/x`), any host name or address is taken. Without one, the
 * text before the first `/`, `?` or `#` must be a host (a dotted name, `localhost`, an IP address),
 * optionally with a port, whose last label is not a common file extension (`config.json`) and which
 * is not an API version before a single word (`v1.users/list`): such text is a path, not a server.
 * The addon parses rules the same way (parse_match).
 */
export function parseFaultMatch(match: string): FaultTarget | undefined {
  const scheme = SCHEME.exec(match)?.[1]?.toLowerCase();
  const rest = scheme !== undefined ? match.slice(match.indexOf('://') + 3) : match;
  const cut = rest.search(/[/?#]/);
  const authority = cut < 0 ? rest : rest.slice(0, cut);
  const port = /^(.*?)(?::(\d{1,5}))?$/.exec(authority)!;
  const host = port[1]!;
  if (!HOST.test(host) || (port[2] !== undefined && Number(port[2]) > 65535)) return undefined;
  const bare = host.toLowerCase().replace(/\.$/, '');
  if (scheme === undefined && !bare.startsWith('[') && !/^\d{1,3}(?:\.\d{1,3}){3}$/.test(bare)) {
    const labels = bare.split('.');
    if (FILE_EXTENSIONS.has(labels.at(-1)!)) return undefined;
    if (labels.length === 2 && /^v\d+$/.test(labels[0]!)) return undefined;
  }
  let p = cut < 0 ? '' : rest.slice(cut).replace(/#.*$/s, '');
  if (p.startsWith('?')) p = `/${p}`;
  return {
    ...(scheme !== undefined ? { scheme } : {}),
    host: bare.replace(/^\[|\]$/g, ''),
    ...(port[2] !== undefined ? { port: Number(port[2]) } : {}),
    path: p,
  };
}

/**
 * `match` names the server: it starts with a host (`api.example.com/checkout`), optionally after a
 * scheme (`https://api.example.com`) and before a port or path (parseFaultMatch). `/checkout`,
 * `checkout`, `config.json` or `v1.users/list` do not.
 */
export function matchHasHost(match: string): boolean {
  return parseFaultMatch(match) !== undefined;
}

/**
 * Why `rules` are refused for a capture whose traffic is the whole device's (an Android device
 * proxy, a real iPhone's Wi-Fi proxy): there every app on the device goes through the rules, so each
 * rule must name the app's server in its match. Only an iOS simulator's local capture (the session
 * app's process alone) takes rules without a host. Undefined when they are allowed.
 */
export function faultScopeRefusal(rules: readonly FaultRule[], localCapture: boolean): string | undefined {
  if (localCapture) return undefined;
  const bad = rules.flatMap((r, i) => (matchHasHost(r.match) ? [] : [i + 1]));
  if (bad.length === 0) return undefined;
  return (
    `fault rule${bad.length > 1 ? 's' : ''} ${bad.join(', ')}: match must start with the server's host (e.g. api.example.com/checkout or https://api.example.com/checkout), ` +
    'because this capture sees every app on the device (the device or Wi-Fi proxy), and a rule without a host would make other apps\' requests fail too. ' +
    'A match is read as a host only when the text before its first / is a dotted name or IP address whose last label is no file extension ' +
    '(config.json, index.html and v1.users/list are paths); write the scheme (https://host/path) to name any host'
  );
}

/** The host and port of `url` when it is a plain HTTP one. */
function plainServer(url: string): { host: string; port: number }[] {
  try {
    const u = new URL(url);
    return u.protocol === 'http:' ? [{ host: u.hostname.replace(/^\[|\]$/g, ''), port: Number(u.port || 80) }] : [];
  } catch {
    return [];
  }
}

/**
 * On Android the capture passes TLS through undecrypted, so a rule that names an https:// (or
 * wss://) server, or a server without a scheme that was reached over TLS only (`tlsServers`,
 * `host:port`; none of `requests` was plain HTTP to it), would never apply: refused rather than
 * accepted and silently idle. Returns the reason, or undefined.
 */
export function faultTlsRefusal(rules: readonly FaultRule[], tlsServers: readonly string[], requests: readonly string[]): string | undefined {
  const tls = tlsServers.map((s) => ({ host: s.slice(0, s.lastIndexOf(':')).toLowerCase(), port: Number(s.slice(s.lastIndexOf(':') + 1)) }));
  const plain = requests.flatMap(plainServer);
  const bad = rules.flatMap((r, i) => {
    const target = parseFaultMatch(r.match);
    if (!target) return [];
    if (target.scheme !== undefined) return target.scheme === 'https' || target.scheme === 'wss' ? [i + 1] : [];
    const named = (s: { host: string; port: number }): boolean => s.host === target.host && (target.port === undefined || s.port === target.port);
    return tls.some(named) && !plain.some(named) ? [i + 1] : [];
  });
  if (bad.length === 0) return undefined;
  return (
    `fault rule${bad.length > 1 ? 's' : ''} ${bad.join(', ')}: HTTPS is not captured on Android (the app does not trust the capture's certificate, ` +
    'so it passes through untouched), so a rule for an https:// or wss:// URL, or for a server reached over HTTPS only, would never apply; ' +
    'faults work on plain HTTP requests only (write http://host/path if the app also calls the server that way)'
  );
}
