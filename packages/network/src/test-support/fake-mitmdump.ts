// A stand-in for `mitmdump` in tests. Understands the arguments NetworkCapture
// passes, acts as a plain HTTP proxy for http:// URLs and writes a HAR on SIGINT,
// as mitmproxy's savehar addon does. FAKE_MITM_MODE picks a misbehaviour:
//   exit-early     print to stderr and exit 3 before listening
//   never-ready    stay alive without listening
//   ignore-sigint  keep running on SIGINT (needs SIGKILL)
//   no-har         exit on SIGINT without writing a HAR
//   bind-fail-once exit 3 with a bind error the first time per confdir, then work
//   crash          listen, then print to stderr and exit 5 after 300 ms
//   sigint-300     listen, then shut down as on SIGINT (HAR written, exit 0) after 300 ms
// Like a mitmdump whose output is buffered on a pipe, its "proxy listening at" log line appears
// only when it exits; with addons/apollo_capture.py among its `-s` arguments it writes that
// addon's line once it listens. With that addon's `--set apollo_passthrough=<file>`, a CONNECT is
// tunnelled unchanged and `{"host","port"}` is appended to the file.
// FAKE_MITM_VERSION is what `--version` prints (default 10.1.5).
// FAKE_MITM_ARGS_LOG names a file each start appends its arguments to (one JSON array per line).
// `--set apollo_faults=<file>` applies the rules in that file as addons/apollo_faults.py does
// (first match by URL text and method; delay, then drop, or answer with status/body, marking the
// request or response with X-Apollo-Fault).
// As the host addon does: `--set apollo_flows=<file>` appends one JSON line per finished request
// (before the response is sent); `--set apollo_watch_stdin=true` exits when stdin ends;
// `--set proxyauth=@<htpasswd>` (one `user:{SHA}...` line) answers 407 without valid
// Proxy-Authorization and logs nothing for such a request.
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
import * as net from 'node:net';
import path from 'node:path';

const argv = process.argv.slice(2);
const mode = process.env.FAKE_MITM_MODE ?? '';

if (argv.includes('--version')) {
  process.stdout.write(`Mitmproxy: ${process.env.FAKE_MITM_VERSION ?? '10.1.5'}\nPython:    3.12.0\nOpenSSL:   OpenSSL 3.0\nPlatform:  test\n`);
  process.exit(0);
}

function option(flag: string): string | undefined {
  const i = argv.indexOf(flag);
  return i >= 0 ? argv[i + 1] : undefined;
}
function setting(name: string): string | undefined {
  for (let i = 0; i < argv.length - 1; i++) {
    if (argv[i] === '--set' && argv[i + 1]?.startsWith(`${name}=`)) return argv[i + 1]!.slice(name.length + 1);
  }
  return undefined;
}

const host = option('--listen-host') ?? '127.0.0.1';
const port = Number(option('--listen-port'));
const hardump = setting('hardump');
const confdir = setting('confdir');
const faultsFile = setting('apollo_faults');
const flowsFile = setting('apollo_flows');
const proxyauth = setting('proxyauth');
const passthroughFile = setting('apollo_passthrough');
const captureAddon = argv.some((a, i) => argv[i - 1] === '-s' && path.basename(a) === 'apollo_capture.py');
if (setting('apollo_watch_stdin') === 'true') {
  process.stdin.on('end', () => process.exit(0));
  process.stdin.on('error', () => process.exit(0));
  process.stdin.resume();
}
function authorized(req: http.IncomingMessage): boolean {
  if (!proxyauth?.startsWith('@')) return true;
  const [user, hash] = readFileSync(proxyauth.slice(1), 'utf8').trim().split(':{SHA}');
  const m = /^Basic\s+(\S+)$/i.exec(String(req.headers['proxy-authorization'] ?? ''));
  if (!m) return false;
  const [u, ...rest] = Buffer.from(m[1]!, 'base64').toString('utf8').split(':');
  return u === user && createHash('sha1').update(rest.join(':')).digest('base64') === hash;
}
function logFlow(method: string, url: string, status: number, started: number, responseBytes: number | null, contentType: string | null, faulted: boolean): void {
  if (!flowsFile) return;
  appendFileSync(flowsFile, `${JSON.stringify({ method, url, status, startedMs: started, durationMs: Date.now() - started, requestBytes: 0, responseBytes, contentType, faulted })}\n`, { mode: 0o600 });
}
if (process.env.FAKE_MITM_ARGS_LOG) appendFileSync(process.env.FAKE_MITM_ARGS_LOG, `${JSON.stringify(argv)}\n`);

interface Rule { match: string; method?: string; status?: number; delayMs?: number; drop?: boolean; body?: string; contentType?: string }
function faultFor(method: string, url: string): { n: number; rule: Rule } | undefined {
  if (!faultsFile || !existsSync(faultsFile)) return undefined;
  let rules: Rule[] = [];
  try {
    rules = (JSON.parse(readFileSync(faultsFile, 'utf8')) as { rules?: Rule[] }).rules ?? [];
  } catch {
    return undefined;
  }
  const i = rules.findIndex((r) => (!r.method || r.method.toUpperCase() === method.toUpperCase()) && url.includes(r.match));
  return i >= 0 ? { n: i + 1, rule: rules[i]! } : undefined;
}

if (mode === 'exit-early') {
  // mitmdump prints startup errors on stdout, and only this on stderr.
  process.stdout.write('Error: address already in use (fake)\n');
  process.stderr.write('Error logged during startup, exiting...\n');
  process.exit(3);
}
if (mode === 'bind-fail-once' && confdir) {
  const marker = path.join(confdir, '.fake-bind-failed');
  mkdirSync(confdir, { recursive: true });
  if (!existsSync(marker)) {
    writeFileSync(marker, '');
    process.stdout.write(`Error starting proxy server: OSError(98, 'Address already in use') on port ${port} (fake)\n`);
    process.stderr.write('Error logged during startup, exiting...\n');
    process.exit(3);
  }
}
if (confdir) {
  mkdirSync(confdir, { recursive: true });
  writeFileSync(path.join(confdir, 'mitmproxy-ca.pem'), 'FAKE CA KEY AND CERT\n');
  writeFileSync(path.join(confdir, 'mitmproxy-ca-cert.pem'), 'FAKE CA CERT\n');
}

let listeningLine = '';
interface Entry { startedDateTime: string; time: number; request: unknown; response: unknown }
const entries: Entry[] = [];
const headerList = (h: http.IncomingHttpHeaders | http.OutgoingHttpHeaders): { name: string; value: string }[] => Object.entries(h).map(([name, value]) => ({ name, value: String(value) }));
const server = http.createServer((req, res) => {
  void handle(req, res);
});
async function handle(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
  const started = Date.now();
  const target = req.url ?? '/';
  if (!authorized(req)) {
    req.resume();
    res.writeHead(407, { 'proxy-authenticate': 'Basic realm="mitmproxy"' });
    res.end();
    return;
  }
  delete req.headers['proxy-authorization'];
  const fault = faultFor(req.method ?? 'GET', target);
  if (fault?.rule.delayMs) await new Promise((r) => setTimeout(r, fault.rule.delayMs));
  if (fault && (fault.rule.drop || fault.rule.status !== undefined || fault.rule.body !== undefined)) {
    const reqHeaders = { ...req.headers, 'x-apollo-fault': String(fault.n) };
    const request = { method: req.method, url: target, httpVersion: 'HTTP/1.1', headers: headerList(reqHeaders), queryString: [], cookies: [], headersSize: -1, bodySize: 0 };
    req.resume();
    if (fault.rule.drop) {
      logFlow(req.method ?? 'GET', target, 0, started, null, null, true);
      res.socket?.destroy();
      entries.push({ startedDateTime: new Date(started).toISOString(), time: Date.now() - started, request, response: { status: 0, statusText: '', httpVersion: '', headers: [], cookies: [], content: { size: 0, mimeType: '' }, redirectURL: '', headersSize: -1, bodySize: -1 } });
      return;
    }
    const body = Buffer.from(fault.rule.body ?? '');
    const headers: Record<string, string> = { 'x-apollo-fault': String(fault.n), ...(fault.rule.body !== undefined ? { 'content-type': fault.rule.contentType ?? 'text/plain; charset=utf-8' } : {}) };
    logFlow(req.method ?? 'GET', target, fault.rule.status ?? 200, started, body.length, headers['content-type'] ?? null, true);
    res.writeHead(fault.rule.status ?? 200, headers);
    res.end(body);
    entries.push({ startedDateTime: new Date(started).toISOString(), time: Date.now() - started, request, response: { status: fault.rule.status ?? 200, statusText: '', httpVersion: 'HTTP/1.1', headers: headerList(headers), cookies: [], content: { size: body.length, mimeType: headers['content-type'] ?? '' }, redirectURL: '', headersSize: -1, bodySize: body.length } });
    return;
  }
  const upstream = http.request(target, { method: req.method, headers: req.headers }, (up) => {
    const chunks: Buffer[] = [];
    up.on('data', (d: Buffer) => chunks.push(d));
    up.on('end', () => {
      const body = Buffer.concat(chunks);
      if (fault) up.headers['x-apollo-fault'] = String(fault.n);
      logFlow(req.method ?? 'GET', target, up.statusCode ?? 0, started, body.length, up.headers['content-type'] ?? null, fault !== undefined);
      res.writeHead(up.statusCode ?? 502, up.headers);
      res.end(body);
      entries.push({
        startedDateTime: new Date(started).toISOString(),
        time: Date.now() - started,
        request: { method: req.method, url: target, httpVersion: 'HTTP/1.1', headers: Object.entries(req.headers).map(([name, value]) => ({ name, value: String(value) })), queryString: [], cookies: [], headersSize: -1, bodySize: 0 },
        response: { status: up.statusCode, statusText: up.statusMessage ?? '', httpVersion: 'HTTP/1.1', headers: Object.entries(up.headers).map(([name, value]) => ({ name, value: String(value) })), cookies: [], content: { size: body.length, mimeType: up.headers['content-type'] ?? '', text: body.toString('utf8') }, redirectURL: '', headersSize: -1, bodySize: body.length },
      });
    });
  });
  upstream.on('error', () => {
    // As mitmproxy: no response on the flow (status 0), an error page for the client.
    logFlow(req.method ?? 'GET', target, 0, started, null, null, fault !== undefined);
    entries.push({ startedDateTime: new Date(started).toISOString(), time: Date.now() - started, request: { method: req.method, url: target, httpVersion: 'HTTP/1.1', headers: [], queryString: [], cookies: [], headersSize: -1, bodySize: 0 }, response: { status: 0, statusText: '', httpVersion: '', headers: [], cookies: [], content: { size: 0, mimeType: '' }, redirectURL: '', headersSize: -1, bodySize: -1 } });
    res.writeHead(502);
    res.end();
  });
  req.pipe(upstream);
}

if (passthroughFile) {
  server.on('connect', (req: http.IncomingMessage, client: net.Socket, head: Buffer) => {
    const [name, p] = (req.url ?? '').split(':');
    appendFileSync(passthroughFile, `${JSON.stringify({ host: name, port: Number(p) })}\n`, { mode: 0o600 });
    const upstream = net.connect(Number(p), name, () => {
      client.write('HTTP/1.1 200 Connection established\r\n\r\n');
      upstream.write(head);
      client.pipe(upstream).pipe(client);
    });
    upstream.on('error', () => client.destroy());
    client.on('error', () => upstream.destroy());
  });
}

const shutdown = (): void => {
  if (mode === 'ignore-sigint') return;
  if (hardump && mode !== 'no-har') {
    writeFileSync(hardump, JSON.stringify({ log: { version: '1.2', creator: { name: 'fake-mitmdump', version: '0' }, entries } }));
  }
  server.close();
  process.stdout.write(listeningLine);
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (mode === 'never-ready') {
  setInterval(() => undefined, 1000);
} else {
  server.listen(port, host, () => {
    // mitmproxy prints `*` for every address (0.0.0.0).
    listeningLine = `HTTP(S) proxy listening at ${host === '0.0.0.0' ? '*' : host}:${port}.\n`;
    if (captureAddon) process.stderr.write(`apollo-run: proxy listening on port ${port}\n`);
  });
}
if (mode === 'crash') {
  setTimeout(() => { process.stderr.write('Traceback: fake crash in addon\n'); process.exit(5); }, 300);
}
if (mode === 'sigint-300') {
  setTimeout(shutdown, 300);
}
