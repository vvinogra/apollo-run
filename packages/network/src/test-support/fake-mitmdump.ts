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
// FAKE_MITM_VERSION is what `--version` prints (default 10.1.5).
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import * as http from 'node:http';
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

if (mode === 'exit-early') {
  process.stderr.write('Error: address already in use (fake)\n');
  process.exit(3);
}
if (mode === 'bind-fail-once' && confdir) {
  const marker = path.join(confdir, '.fake-bind-failed');
  mkdirSync(confdir, { recursive: true });
  if (!existsSync(marker)) {
    writeFileSync(marker, '');
    process.stderr.write(`Error starting proxy server: OSError(98, 'Address already in use') on port ${port} (fake)\n`);
    process.exit(3);
  }
}
if (confdir) {
  mkdirSync(confdir, { recursive: true });
  writeFileSync(path.join(confdir, 'mitmproxy-ca.pem'), 'FAKE CA KEY AND CERT\n');
  writeFileSync(path.join(confdir, 'mitmproxy-ca-cert.pem'), 'FAKE CA CERT\n');
}

interface Entry { startedDateTime: string; time: number; request: unknown; response: unknown }
const entries: Entry[] = [];
const server = http.createServer((req, res) => {
  const started = Date.now();
  const target = req.url ?? '/';
  const upstream = http.request(target, { method: req.method, headers: req.headers }, (up) => {
    const chunks: Buffer[] = [];
    up.on('data', (d: Buffer) => chunks.push(d));
    up.on('end', () => {
      const body = Buffer.concat(chunks);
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
  upstream.on('error', () => { res.writeHead(502); res.end(); });
  req.pipe(upstream);
});

const shutdown = (): void => {
  if (mode === 'ignore-sigint') return;
  if (hardump && mode !== 'no-har') {
    writeFileSync(hardump, JSON.stringify({ log: { version: '1.2', creator: { name: 'fake-mitmdump', version: '0' }, entries } }));
  }
  server.close();
  process.exit(0);
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);

if (mode === 'never-ready') {
  setInterval(() => undefined, 1000);
} else {
  // Like mitmdump's info log line, which `NetworkCapture` waits for besides the TCP probe.
  server.listen(port, host, () => { process.stdout.write(`HTTP(S) proxy listening at ${host}:${port}.\n`); });
}
if (mode === 'crash') {
  setTimeout(() => { process.stderr.write('Traceback: fake crash in addon\n'); process.exit(5); }, 300);
}
if (mode === 'sigint-300') {
  setTimeout(shutdown, 300);
}
