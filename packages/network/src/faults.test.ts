import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createHash } from 'node:crypto';
import { HOST_ADDON, hostAddonArgs, MAX_FAULT_BODY_BYTES, validateFaultRules, writeFaultRules, writeProxyAuthFile } from './faults.js';

const tmp = (t: { after(fn: () => void): void }): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'apollo-faults-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
};

test('fault rules: valid rules are normalised, every invalid one is named', () => {
  assert.deepEqual(validateFaultRules([{ match: '/checkout', method: 'post', status: 500 }, { match: 'api', delayMs: 2000 }]), [
    { match: '/checkout', method: 'POST', status: 500 },
    { match: 'api', delayMs: 2000 },
  ]);
  assert.deepEqual(validateFaultRules([{ match: '/x', body: '{}', contentType: 'application/json', status: 400 }]), [{ match: '/x', status: 400, body: '{}', contentType: 'application/json' }]);
  assert.throws(
    () => validateFaultRules([{ match: '' , status: 500 }, { match: '/a', status: 99 }, { match: '/b', drop: true, status: 500 }, { match: '/c' }, { match: '/d', delayMs: 60_001 }]),
    (err: Error) => err instanceof RangeError && /rule 1: match/.test(err.message) && /rule 2: status/.test(err.message) && /rule 3: drop cannot/.test(err.message) && /rule 4: give at least one/.test(err.message) && /rule 5: delayMs/.test(err.message),
  );
  assert.throws(() => validateFaultRules([{ match: '/a', body: 'x'.repeat(MAX_FAULT_BODY_BYTES + 1) }]), /body must be at most 64 KiB/);
  assert.throws(() => validateFaultRules([{ match: '/a', status: 500, contentType: 'text/plain' }]), /contentType goes with body/);
  assert.throws(() => validateFaultRules(Array.from({ length: 21 }, () => ({ match: '/a', status: 500 }))), /at most 20/);
});

test('fault rules: written whole to a private file the addon reads; an empty list clears them', (t) => {
  const file = path.join(tmp(t), 'faults.json');
  writeFaultRules(file, [{ match: '/checkout', method: 'POST', status: 500 }]);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')), { version: 1, rules: [{ match: '/checkout', method: 'POST', status: 500 }] });
  assert.equal(statSync(file).mode & 0o777, 0o600);
  writeFaultRules(file, []);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).rules, []);
  assert.throws(() => writeFaultRules(file, [{ match: '/x' }]), RangeError);
  assert.deepEqual(JSON.parse(readFileSync(file, 'utf8')).rules, [], 'an invalid list changes nothing');
  assert.ok(existsSync(HOST_ADDON), `the addon ships at ${HOST_ADDON}`);
});

test('host addon arguments: the flows file always; faults, the stdin watch and LAN proxy auth when asked', () => {
  assert.deepEqual(hostAddonArgs({ flowsFile: '/p/flows.jsonl' }), ['-s', HOST_ADDON, '--set', 'apollo_flows=/p/flows.jsonl']);
  assert.deepEqual(hostAddonArgs({ flowsFile: '/p/f', faultsFile: '/p/r.json', watchStdin: true, htpasswdFile: '/p/htpasswd' }), [
    '-s', HOST_ADDON, '--set', 'apollo_flows=/p/f', '--set', 'apollo_faults=/p/r.json', '--set', 'apollo_watch_stdin=true',
    '--set', 'proxyauth=@/p/htpasswd', '--set', 'apollo_one_client=true',
  ]);
  assert.deepEqual(hostAddonArgs({ flowsFile: '/p/f', htpasswdFile: '/p/h', ownAddresses: ['192.168.1.20', 'fe80::1', 'a,b', ''] }).slice(-2), ['--set', 'apollo_own_addrs=192.168.1.20,fe80::1']);
  assert.ok(!hostAddonArgs({ flowsFile: '/p/f', ownAddresses: ['192.168.1.20'] }).some((a) => a.startsWith('apollo_own_addrs')), 'only for a LAN proxy');
});

test('proxy auth file: one user with an Apache {SHA} hash, 0600; the password itself is not in it', (t) => {
  const file = path.join(tmp(t), 'htpasswd');
  writeProxyAuthFile(file, 'apollo', 'Zx9-password');
  const text = readFileSync(file, 'utf8');
  assert.equal(text, `apollo:{SHA}${createHash('sha1').update('Zx9-password').digest('base64')}\n`);
  assert.doesNotMatch(text, /Zx9-password/);
  assert.equal(statSync(file).mode & 0o777, 0o600);
  assert.throws(() => writeProxyAuthFile(path.join(tmp(t), 'x'), 'apollo', 'short'), RangeError);
  assert.throws(() => writeProxyAuthFile(path.join(tmp(t), 'y'), 'a:b', 'long-enough'), RangeError);
});

// The addon's rule matching and effects, without mitmproxy (it imports it only to build a response).
const PY_TEST = String.raw`
import asyncio, importlib.util, json, sys
spec = importlib.util.spec_from_file_location("apollo_host", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
rules_file = sys.argv[2]
out = {}
out["missing"] = m.read_rules(rules_file + ".none")
rules = m.read_rules(rules_file)
out["count"] = len(rules)
out["post_checkout"] = m.match_rule(rules, "POST", "https://api.example.com/v1/checkout?x=1")
out["get_checkout"] = m.match_rule(rules, "GET", "https://api.example.com/v1/checkout")
out["none"] = m.match_rule(rules, "GET", "https://api.example.com/v1/cart")
out["effects"] = [list(m.effect(r)) for r in rules]

class Headers(dict):
    pass
class Req:
    def __init__(self, method, url):
        self.method, self.pretty_url, self.headers = method, url, Headers()
class Flow:
    def __init__(self, method, url):
        self.request, self.response, self.error, self.metadata, self.killed = Req(method, url), None, None, {}, False
    def kill(self):
        self.killed = True
a = m.ApolloHost(); a.path = rules_file
drop = Flow("GET", "https://api.example.com/v1/feed")
asyncio.run(a.request(drop))
out["drop"] = [drop.killed, drop.request.headers.get(m.MARK)]
late = Flow("GET", "https://api.example.com/slow")
asyncio.run(a.request(late))
class Resp:
    def __init__(self): self.headers = Headers()
late.response = Resp(); a.response(late)
out["late"] = [late.killed, late.response.headers.get(m.MARK)]
print(json.dumps(out))
`;

test('the mitmdump addon matches rules by URL text and method and marks what it changed (python3)', (t) => {
  const probe = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip('python3 is not installed');
    return;
  }
  const file = path.join(tmp(t), 'faults.json');
  writeFaultRules(file, [
    { match: '/checkout', method: 'POST', status: 500 },
    { match: '/feed', drop: true },
    { match: '/slow', delayMs: 10 },
    { match: 'example.com', body: '{"items":[]}', contentType: 'application/json' },
  ]);
  const r = spawnSync('python3', ['-I', '-c', PY_TEST, HOST_ADDON, file], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, unknown>;
  assert.deepEqual(out.missing, []);
  assert.equal(out.count, 4);
  assert.deepEqual(out.post_checkout, [1, { match: '/checkout', method: 'POST', status: 500 }]);
  // GET /checkout skips rule 1 (POST only) and falls to the catch-all body rule.
  assert.equal((out.get_checkout as [number])[0], 4);
  assert.equal((out.none as [number])[0], 4);
  assert.deepEqual(out.effects, [['respond', 0], ['drop', 0], ['pass', 0.01], ['respond', 0]]);
  assert.deepEqual(out.drop, [true, '2']);
  assert.deepEqual(out.late, [false, '3']);
});

// The addon's reading of a match: a server (host, scheme, port, path prefix) or plain URL text.
const PY_SCOPE_TEST = String.raw`
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("apollo_host", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
out = {"parsed": {}, "hits": {}}
for t in ["example.com", "https://api.example.com:8443/v1?x", "[::1]:8080/a", "shop.example.co.uk?x=1", "config.json", "index.html", "v1.users/list", "/checkout"]:
    out["parsed"][t] = m.parse_match(t)
cases = [
    ("example.com", "https://example.com/a"),
    ("example.com", "https://cdn.example.com/a"),
    ("example.com", "https://cdn.notexample.com/a"),
    ("example.com", "https://other.com/?r=https://example.com/x"),
    ("example.com", "https://example.com.evil.net/"),
    ("api.example.com/checkout", "https://api.example.com/checkout/pay?x=1"),
    ("api.example.com/checkout", "https://api.example.com/v1/checkout"),
    ("https://api.example.com:8443/v1", "https://api.example.com:8443/v1/items"),
    ("https://api.example.com:8443/v1", "https://api.example.com/v1/items"),
    ("https://api.example.com/v1", "http://api.example.com/v1/items"),
    ("127.0.0.1:9/slow", "http://127.0.0.1:9/slow"),
    ("127.0.0.1/slow", "http://x.127.0.0.1/slow"),
    ("/checkout", "https://any.example.org/v1/checkout"),
    ("config.json", "https://cdn.example.org/app/config.json"),
]
for rule, url in cases:
    out["hits"][rule + " " + url] = m.match_rule([{"match": rule, "status": 500}], "GET", url) is not None
# Transparent (local) capture: the request's host is an address, its Host header the name.
out["transparent"] = m.match_rule([{"match": "api.example.com/x", "status": 500}], "GET", "https://api.example.com/x", ("https", "93.184.216.34", 443, "/x"), "api.example.com") is not None
out["header_only"] = m.match_rule([{"match": "api.example.com/x", "status": 500}], "GET", "https://api.example.com/x", ("https", "other.example.net", 443, "/x"), "api.example.com") is not None
print(json.dumps(out))
`;

test('the addon matches a rule naming a server by host (or a subdomain), scheme, port and path prefix, never as URL text (python3)', (t) => {
  const probe = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip('python3 is not installed');
    return;
  }
  const r = spawnSync('python3', ['-I', '-c', PY_SCOPE_TEST, HOST_ADDON], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as { parsed: Record<string, unknown>; hits: Record<string, boolean>; transparent: boolean; header_only: boolean };
  assert.deepEqual(out.parsed, {
    'example.com': { scheme: null, host: 'example.com', port: null, path: '' },
    'https://api.example.com:8443/v1?x': { scheme: 'https', host: 'api.example.com', port: 8443, path: '/v1?x' },
    '[::1]:8080/a': { scheme: null, host: '::1', port: 8080, path: '/a' },
    'shop.example.co.uk?x=1': { scheme: null, host: 'shop.example.co.uk', port: null, path: '/?x=1' },
    'config.json': null,
    'index.html': null,
    'v1.users/list': null,
    '/checkout': null,
  });
  assert.deepEqual(out.hits, {
    'example.com https://example.com/a': true,
    'example.com https://cdn.example.com/a': true,
    'example.com https://cdn.notexample.com/a': false,
    'example.com https://other.com/?r=https://example.com/x': false,
    'example.com https://example.com.evil.net/': false,
    'api.example.com/checkout https://api.example.com/checkout/pay?x=1': true,
    'api.example.com/checkout https://api.example.com/v1/checkout': false,
    'https://api.example.com:8443/v1 https://api.example.com:8443/v1/items': true,
    'https://api.example.com:8443/v1 https://api.example.com/v1/items': false,
    'https://api.example.com/v1 http://api.example.com/v1/items': false,
    '127.0.0.1:9/slow http://127.0.0.1:9/slow': true,
    '127.0.0.1/slow http://x.127.0.0.1/slow': false,
    // A path or file name (an iOS simulator's local capture only) is still URL text.
    '/checkout https://any.example.org/v1/checkout': true,
    'config.json https://cdn.example.org/app/config.json': true,
  });
  assert.equal(out.transparent, true, 'an address host falls back to the Host header name');
  assert.equal(out.header_only, false, 'a name host is never replaced by the Host header');
});

// The addon inside mitmproxy, with its test utilities (taddons, tflow): the request hook applies the
// rules (a delay-only rule whose upstream then fails is still logged as faulted, with status 0),
// every finished request is one line of the flows file, and one-client mode pins the first
// authenticated address. Needs a Python with mitmproxy: APOLLO_MITM_PYTHON, else python3.
const PY_MITM_TEST = String.raw`
import asyncio, importlib.util, json, sys
from mitmproxy.test import taddons, tflow
from mitmproxy import connection
spec = importlib.util.spec_from_file_location("apollo_host", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
rules_file, flows_file = sys.argv[2], sys.argv[3]
out = {}
a = m.ApolloHost()
async def main():
    with taddons.context(a) as tctx:
        tctx.configure(a, apollo_faults=rules_file, apollo_flows=flows_file)
        f = tflow.tflow(); f.request.url = "http://example.com/checkout"; f.request.method = "POST"
        await a.request(f)
        out["status"] = [f.response.status_code, f.response.headers.get(m.MARK), f.request.headers.get(m.MARK)]
        a.response(f)
        d = tflow.tflow(); d.request.url = "http://example.com/feed"
        await a.request(d)
        out["drop"] = [d.error is not None, d.response]
        a.error(d)
        s = tflow.tflow(); s.request.url = "http://example.com/slow"
        await a.request(s)
        out["slow"] = [s.response, s.error, s.metadata.get("apollo_fault")]
        s.error = tflow.terr(); a.error(s)
        ok = tflow.tflow(resp=True); ok.request.url = "http://example.com/plain"
        await a.request(ok); a.response(ok)
        tctx.configure(a, apollo_one_client=True)
        anon = tflow.tflow(resp=True); anon.request.url = "http://example.com/anon"; a.requestheaders(anon); a.response(anon)
        first = tflow.tflow(); first.client_conn.peername = ("192.168.1.30", 5000); first.metadata["proxyauth"] = ("apollo", "x")
        a.requestheaders(first)
        out["pinned"] = a.client
        other = tflow.tflow(); other.client_conn.peername = ("::ffff:192.168.1.31", 5001); other.metadata["proxyauth"] = ("apollo", "x")
        a.requestheaders(other)
        out["other_killed"] = other.error is not None
        c = connection.Client(peername=("192.168.1.31", 5002), sockname=("0.0.0.0", 8080), timestamp_start=0)
        a.client_connected(c)
        out["other_refused"] = c.error is not None
        same = connection.Client(peername=("::ffff:192.168.1.30", 5003), sockname=("0.0.0.0", 8080), timestamp_start=0)
        a.client_connected(same)
        out["same_ok"] = same.error is None
asyncio.run(main())
out["lines"] = [json.loads(l) for l in open(flows_file)]
print(json.dumps(out))
`;

test('the host addon in mitmproxy: rules, the live flows file and one-client mode (mitmproxy test utilities)', (t) => {
  const python = process.env.APOLLO_MITM_PYTHON ?? 'python3';
  const probe = spawnSync(python, ['-c', 'import mitmproxy.test.taddons'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip(`${python} cannot import mitmproxy (set APOLLO_MITM_PYTHON to a Python that can)`);
    return;
  }
  const dir = tmp(t);
  const rules = path.join(dir, 'faults.json');
  const flows = path.join(dir, 'flows.jsonl');
  writeFaultRules(rules, [{ match: '/checkout', method: 'POST', status: 500 }, { match: '/feed', drop: true }, { match: '/slow', delayMs: 10 }]);
  const r = spawnSync(python, ['-I', '-c', PY_MITM_TEST, HOST_ADDON, rules, flows], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, unknown>;
  assert.deepEqual(out.status, [500, '1', '1']);
  assert.deepEqual(out.drop, [true, null]);
  assert.deepEqual(out.slow, [null, null, 3], 'a delay-only rule lets the request through');
  const lines = out.lines as { url: string; status: number; faulted: boolean; method: string }[];
  assert.deepEqual(lines.map((l) => [l.method, new URL(l.url).pathname, l.status, l.faulted]), [
    ['POST', '/checkout', 500, true],
    ['GET', '/feed', 0, true],
    ['GET', '/slow', 0, true],
    ['GET', '/plain', 200, false],
  ], 'the unauthenticated request in one-client mode is not logged');
  assert.equal(statSync(flows).mode & 0o777, 0o600);
  assert.equal(out.pinned, '192.168.1.30');
  assert.equal(out.other_killed, true);
  assert.equal(out.other_refused, true);
  assert.equal(out.same_ok, true);
});

// Which servers a LAN proxy refuses: loopback, unspecified and this computer's own addresses (a pure helper).
const PY_REFUSE_TEST = String.raw`
import importlib.util, json, sys
spec = importlib.util.spec_from_file_location("apollo_host", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
own = m.own_addresses("192.168.1.20, fe80::1%en0,not-an-ip,,::ffff:10.0.0.5")
cases = ["127.0.0.1", "127.8.9.10", "::1", "::ffff:127.0.0.1", "0.0.0.0", "::", "192.168.1.20", "fe80::1", "10.0.0.5", "93.184.216.34", "192.168.1.21", "2606:4700::1111", "example.com", None]
print(json.dumps({"own": sorted(str(a) for a in own), "refused": {str(c): m.refused_server(c, own) for c in cases}}))
`;

test('the host addon refuses servers at loopback, unspecified and this computer\'s own addresses (python3)', (t) => {
  const probe = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip('python3 is not installed');
    return;
  }
  const r = spawnSync('python3', ['-I', '-c', PY_REFUSE_TEST, HOST_ADDON], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as { own: string[]; refused: Record<string, string | null> };
  assert.deepEqual(out.own, ['10.0.0.5', '192.168.1.20', 'fe80::1']);
  assert.deepEqual(out.refused, {
    '127.0.0.1': 'loopback',
    '127.8.9.10': 'loopback',
    '::1': 'loopback',
    '::ffff:127.0.0.1': 'loopback',
    '0.0.0.0': 'unspecified',
    '::': 'unspecified',
    '192.168.1.20': 'this computer',
    'fe80::1': 'this computer',
    '10.0.0.5': 'this computer',
    '93.184.216.34': null,
    '192.168.1.21': null,
    '2606:4700::1111': null,
    'example.com': null,
    None: null,
  });
});

// An address this computer gained after the capture started (not in apollo_own_addrs) is refused
// too: a UDP socket binds to it at connect time.
const PY_LOCAL_TEST = String.raw`
import importlib.util, ipaddress, json, socket, sys
spec = importlib.util.spec_from_file_location("apollo_host", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
out = {
    "fake": [m.refused_server("10.9.9.9", set(), lambda ip: str(ip) == "10.9.9.9"), m.refused_server("10.9.9.8", set(), lambda ip: str(ip) == "10.9.9.9")],
    "loopback_binds": m.can_bind(ipaddress.ip_address("127.0.0.1")),
    "doc_binds": m.can_bind(ipaddress.ip_address("192.0.2.1")),
    "doc_local": m.is_local_address(ipaddress.ip_address("192.0.2.1")),
    "remote": m.refused_server("93.184.216.34", set(), m.is_local_address),
}
# This machine's own source address (no packet is sent by a UDP connect), when it has a route.
try:
    with socket.socket(socket.AF_INET, socket.SOCK_DGRAM) as s:
        s.connect(("192.0.2.1", 9))
        mine = s.getsockname()[0]
    out["mine"] = m.refused_server(mine, set(), m.is_local_address) if m.bind_tells(4) and not ipaddress.ip_address(mine).is_loopback else "this computer"
except OSError:
    out["mine"] = "this computer"
print(json.dumps(out))
`;

test('the host addon also refuses an address this computer gained after the capture started (python3)', (t) => {
  const probe = spawnSync('python3', ['--version'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip('python3 is not installed');
    return;
  }
  const r = spawnSync('python3', ['-I', '-c', PY_LOCAL_TEST, HOST_ADDON], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, unknown>;
  assert.deepEqual(out.fake, ['this computer', null]);
  assert.equal(out.loopback_binds, true);
  assert.equal(out.doc_local, false, 'a documentation address is never local');
  assert.equal(out.remote, null);
  assert.equal(out.mine, 'this computer');
});

// The refusal inside mitmproxy, one-client mode: server_connect refuses a server whose address is,
// or whose name resolves to, a refused one; server_connected marks a connection that reached one
// (DNS rebinding) and a request over it is killed. Off without one-client mode (a simulator's local capture).
const PY_MITM_REFUSE_TEST = String.raw`
import asyncio, importlib.util, json, sys
from mitmproxy.test import taddons, tflow
from mitmproxy import connection
from mitmproxy.proxy import server_hooks
spec = importlib.util.spec_from_file_location("apollo_host", sys.argv[1])
m = importlib.util.module_from_spec(spec); spec.loader.exec_module(m)
out = {}
a = m.ApolloHost()
def hook(address, peername=None):
    client = connection.Client(peername=("192.168.1.30", 5000), sockname=("0.0.0.0", 8080), timestamp_start=0)
    server = connection.Server(address=address)
    if peername is not None:
        server.peername = peername
    return server_hooks.ServerConnectionHookData(server=server, client=client)
async def connect(address):
    d = hook(address)
    await a.server_connect(d)
    return d.server.error
async def main():
    with taddons.context(a) as tctx:
        out["off"] = await connect(("127.0.0.1", 80))
        tctx.configure(a, apollo_one_client=True, apollo_own_addrs="192.168.1.20")
        for name, addr in [("loopback", ("127.0.0.1", 80)), ("v6", ("::1", 80)), ("any", ("0.0.0.0", 80)), ("own", ("192.168.1.20", 22)), ("localhost", ("localhost", 5000)), ("public", ("93.184.216.34", 443))]:
            out[name] = await connect(addr)
        d = hook(("rebind.example", 80), peername=("127.0.0.1", 80))
        a.server_connected(d)
        out["rebind"] = d.server.error
        f = tflow.tflow(); f.server_conn.peername = ("127.0.0.1", 80)
        await a.request(f)
        out["killed"] = f.error is not None
        ok = tflow.tflow(); ok.server_conn.peername = ("93.184.216.34", 80)
        await a.request(ok)
        out["kept"] = ok.error is None
asyncio.run(main())
print(json.dumps(out))
`;

test('the host addon in one-client mode never connects to this computer: loopback, unspecified, own addresses, names resolving to them (mitmproxy test utilities)', (t) => {
  const python = process.env.APOLLO_MITM_PYTHON ?? 'python3';
  const probe = spawnSync(python, ['-c', 'import mitmproxy.test.taddons'], { encoding: 'utf8' });
  if (probe.error || probe.status !== 0) {
    t.skip(`${python} cannot import mitmproxy (set APOLLO_MITM_PYTHON to a Python that can)`);
    return;
  }
  const r = spawnSync(python, ['-I', '-c', PY_MITM_REFUSE_TEST, HOST_ADDON], { encoding: 'utf8' });
  assert.equal(r.status, 0, r.stderr);
  const out = JSON.parse(r.stdout) as Record<string, string | boolean | null>;
  assert.equal(out.off, null, 'a loopback capture (simulator) is not restricted');
  for (const k of ['loopback', 'v6', 'localhost']) assert.match(String(out[k]), /does not connect to loopback addresses/, k);
  assert.match(String(out.any), /unspecified/);
  assert.match(String(out.own), /this computer/);
  assert.equal(out.public, null);
  assert.match(String(out.rebind), /loopback/);
  assert.equal(out.killed, true, 'no request goes over a connection to this computer');
  assert.equal(out.kept, true);
});
