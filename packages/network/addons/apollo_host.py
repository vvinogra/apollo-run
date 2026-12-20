"""apollo-run's mitmdump addon for host-mode network capture (the MCP server's
`get_network_requests` and `set_network_faults` tools).

Loaded with `mitmdump -s apollo_host.py --set apollo_flows=<file> ...` (@apollo-run/network
hostAddonArgs). Its options, each off when unset:

- `apollo_flows`: a JSONL file (created 0600) to which one line is appended per finished request,
  as soon as it finishes, so the server can list requests without stopping mitmdump:

      {"method": "GET", "url": "https://...", "status": 200, "startedMs": 1700000000000,
       "durationMs": 120, "requestBytes": 0, "responseBytes": 512,
       "contentType": "application/json", "faulted": false}

  `status` is 0 when there was no response (refused, reset, dropped, TLS failure). The URL is raw:
  the server redacts every line before it shows it, and the file lives in the capture's private
  directory, deleted at release.

- `apollo_faults`: the fault rules file written by @apollo-run/network (writeFaultRules), re-read
  whenever it changes, so new rules apply to the next request without restarting mitmdump. A
  missing or unreadable file means no rules. The file holds {"version": 1, "rules": [...]}, each:

      {"match": "/checkout", "method": "POST", "status": 500, "delayMs": 2000,
       "drop": false, "body": "...", "contentType": "application/json"}

  A `match` that names a server (parse_match: `api.example.com/checkout`, `https://api.example.com:8443/v1`)
  matches requests to that host or one of its subdomains (compared with the request's host, not
  the URL text, so `example.com` never matches `cdn.notexample.com` or `other.com/?r=example.com`),
  on its scheme and port when given, whose path starts with the match's path. Any other `match` (a
  path such as `/checkout`, only accepted on an iOS simulator's local capture) is plain text the
  request URL holds. The first matching rule (whose `method`, when given, is the request's) applies: wait `delayMs`, then drop the connection (`drop`), or answer with
  `status` and `body` without contacting the server, or let the request through. A request a rule
  answered or dropped carries the X-Apollo-Fault header (its rule's number, from 1), and so does
  the response of one it only delayed; every one is `faulted` in the flows file.

- `apollo_watch_stdin`: exit when stdin reaches end of file. The server spawns mitmdump with a
  pipe as its stdin and never writes to it; when the server dies, even by SIGKILL, the pipe
  closes and mitmdump stops, so it never keeps listening after the server is gone.

- `apollo_one_client`: for a proxy on the local network (a real iPhone's Wi-Fi proxy, with
  mitmproxy's `proxyauth`): the first client address that authenticates is the device; connections
  from any other address are refused from then on, and requests that did not authenticate are
  never logged. Such a proxy never connects to this computer itself: a server whose address is a
  loopback one (127.0.0.0/8, ::1), unspecified (0.0.0.0, ::), one of `apollo_own_addrs` (this
  computer's own addresses when the capture started, comma-separated) or one a UDP socket can bind
  to at connect time (an address this computer gained since, such as a new VPN's) is refused, so neither the device nor a web page it
  loads reaches services that listen only on this computer. The name is resolved before connecting
  (`server_connect`), and the address actually connected to is checked again (`server_connected`,
  against DNS rebinding between the two lookups): that connection is aborted before anything is
  sent on it, and requests are never sent on a connection to such an address.

It imports nothing but the standard library at load time, so its rule matching can be tested
without mitmproxy installed.
"""

import asyncio
import ipaddress
import json
import os
import re
import socket
import sys
import threading
import time
import urllib.parse

MARK = "x-apollo-fault"
MAX_RULES = 20
MAX_URL_CHARS = 8000


def read_rules(path):
    """The rules of `path`, or [] when it is missing, unreadable or malformed."""
    if not path:
        return []
    try:
        with open(path, "r", encoding="utf-8") as f:
            data = json.load(f)
    except (OSError, ValueError):
        return []
    rules = data.get("rules") if isinstance(data, dict) else None
    if not isinstance(rules, list):
        return []
    return [r for r in rules[:MAX_RULES] if isinstance(r, dict) and isinstance(r.get("match"), str) and r["match"]]


# Last labels that are common file extensions (a file name such as `config.json`, not a server).
# Keep in step with FILE_EXTENSIONS of packages/mcp/src/host-network-fault.ts.
FILE_EXTENSIONS = frozenset(
    "json html htm xhtml js mjs cjs css xml txt csv tsv yaml yml toml ini conf cfg "
    "png jpg jpeg gif svg webp avif heic ico bmp tif tiff pdf gz tgz tar bz2 xz rar 7z "
    "mp3 mp4 m4a m4v wav ogg webm m3u8 woff woff2 ttf otf eot map wasm bin dat proto pb "
    "php asp aspx jsp cgi do action apk ipa plist db sqlite log jar dex zst".split()
)
_SCHEME = re.compile(r"^([A-Za-z][A-Za-z0-9+.-]*)://")
_HOST = re.compile(
    r"^(?:[A-Za-z0-9](?:[A-Za-z0-9-]*[A-Za-z0-9])?\.)+[A-Za-z][A-Za-z0-9-]*\.?$|^localhost$|^\d{1,3}(?:\.\d{1,3}){3}$|^\[[0-9A-Fa-f:.]+\]$"
)
_IPV4 = re.compile(r"^\d{1,3}(?:\.\d{1,3}){3}$")
_AUTHORITY = re.compile(r"^(.*?)(?::(\d{1,5}))?$", re.S)


def parse_match(text):
    """A rule's `match` as a server: {"scheme", "host", "port", "path"} (scheme and port None when
    not given; path a prefix of the request path, "" for any), or None when it names no server and
    is plain URL text. Same reading as parseFaultMatch of packages/mcp/src/host-network-fault.ts."""
    m = _SCHEME.match(text)
    scheme = m.group(1).lower() if m else None
    rest = text[m.end():] if m else text
    cut = min([i for i in (rest.find("/"), rest.find("?"), rest.find("#")) if i >= 0], default=-1)
    authority = rest if cut < 0 else rest[:cut]
    a = _AUTHORITY.match(authority)
    host, port = a.group(1), a.group(2)
    if not _HOST.match(host) or (port is not None and int(port) > 65535):
        return None
    bare = host.lower().rstrip(".") if not host.startswith("[") else host.lower()
    if scheme is None and not bare.startswith("[") and not _IPV4.match(bare):
        labels = bare.split(".")
        if labels[-1] in FILE_EXTENSIONS:
            return None
        if len(labels) == 2 and re.match(r"^v\d+$", labels[0]):
            return None
    path = "" if cut < 0 else rest[cut:].split("#", 1)[0]
    if path.startswith("?"):
        path = "/" + path
    return {"scheme": scheme, "host": bare.strip("[]"), "port": int(port) if port is not None else None, "path": path}


def request_target(url, scheme=None, host=None, port=None, path=None):
    """(scheme, host, port, path) of a request: the given parts, the missing ones from `url`."""
    try:
        u = urllib.parse.urlsplit(url or "")
        u_port = u.port
    except ValueError:
        u, u_port = None, None
    if u is not None:
        scheme = scheme if scheme is not None else u.scheme
        host = host if host is not None else u.hostname
        if port is None:
            port = u_port if u_port is not None else {"http": 80, "https": 443}.get((u.scheme or "").lower())
        if path is None:
            path = (u.path or "/") + ("?" + u.query if u.query else "")
    return ((scheme or "").lower(), (host or "").lower().rstrip(".").strip("[]"), port, path or "")


def host_matches(want, host):
    """`host` is `want` or, when `want` is a name, one of its subdomains."""
    return host == want or (normal_ip(want) is None and host.endswith("." + want))


def target_matches(target, req, alt_host=None):
    """Whether a parsed match (`target`) covers the request `req` (request_target). `alt_host` (the
    Host header's name) is also tried when the request's host is an IP address (transparent capture)."""
    scheme, host, port, path = req
    if target["scheme"] is not None and target["scheme"] != scheme:
        return False
    want = target["host"]
    alt = (alt_host or "").lower().rstrip(".").strip("[]")
    if not host_matches(want, host) and not (alt and normal_ip(host) is not None and host_matches(want, alt)):
        return False
    if target["port"] is not None and target["port"] != port:
        return False
    return path.startswith(target["path"])


def match_rule(rules, method, url, target=None, alt_host=None):
    """(number, rule) of the first rule matching the request, numbered from 1; None when none does.
    `target` is the request's (scheme, host, port, path) (request_target), read from `url` when None;
    `alt_host` its Host header's name (see target_matches)."""
    req = target if target is not None else request_target(url)
    for n, rule in enumerate(rules, start=1):
        want = rule.get("method")
        if isinstance(want, str) and want and want.upper() != (method or "").upper():
            continue
        parsed = parse_match(rule["match"])
        if parsed is None:
            if rule["match"] in (url or ""):
                return n, rule
        elif target_matches(parsed, req, alt_host):
            return n, rule
    return None


def effect(rule):
    """What a rule does to a matching request: ("drop" | "respond" | "pass", delay in seconds)."""
    delay = rule.get("delayMs")
    seconds = min(max(float(delay), 0.0), 60000.0) / 1000.0 if isinstance(delay, (int, float)) and not isinstance(delay, bool) else 0.0
    if rule.get("drop") is True:
        return "drop", seconds
    if isinstance(rule.get("status"), int) or isinstance(rule.get("body"), str):
        return "respond", seconds
    return "pass", seconds


def client_ip(peername):
    """The client's IP address, an IPv4-mapped IPv6 address as IPv4; None when unknown."""
    if not peername:
        return None
    ip = str(peername[0])
    return ip[7:] if ip.startswith("::ffff:") else ip


def own_addresses(text):
    """The addresses of a comma-separated `apollo_own_addrs` value, normalised; invalid ones are left out."""
    out = set()
    for part in (text or "").split(","):
        ip = normal_ip(part.strip())
        if ip is not None:
            out.add(ip)
    return out


def normal_ip(text):
    """`text` as an ipaddress object (an IPv4-mapped IPv6 address as IPv4, a zone id dropped); None when it is no address."""
    if not text:
        return None
    try:
        ip = ipaddress.ip_address(str(text).split("%", 1)[0].strip("[]"))
    except ValueError:
        return None
    if ip.version == 6 and ip.ipv4_mapped is not None:
        return ip.ipv4_mapped
    return ip


def can_bind(ip):
    """Whether a UDP socket binds to `ip` (an ipaddress object), port 0: only an address assigned to
    one of this computer's interfaces binds. Nothing is sent; a link-local IPv6 address without its
    zone never binds."""
    family = socket.AF_INET6 if ip.version == 6 else socket.AF_INET
    try:
        with socket.socket(family, socket.SOCK_DGRAM) as sock:
            sock.bind((str(ip), 0))
        return True
    except OSError:
        return False


_BIND_TELLS = {}


def bind_tells(version):
    """Whether binding tells local addresses apart for this IP version: not where any address binds
    (Linux's ip_nonlocal_bind), checked once with a documentation address (TEST-NET-1, 2001:db8::)."""
    if version not in _BIND_TELLS:
        probe = ipaddress.ip_address("192.0.2.1" if version == 4 else "2001:db8::1")
        _BIND_TELLS[version] = not can_bind(probe)
    return _BIND_TELLS[version]


def is_local_address(ip):
    """`ip` is assigned to one of this computer's interfaces now (an address added since the proxy
    started included), as far as a UDP bind tells."""
    return bind_tells(ip.version) and can_bind(ip)


def refused_server(address, own=frozenset(), local=None):
    """Why a server at `address` (an IP address text) is refused in one-client mode, or None when it
    is not. `local(ip)` (is_local_address) says whether an address is this computer's at connect time,
    beyond the `own` addresses read when the capture started."""
    ip = normal_ip(address)
    if ip is None:
        return None
    if ip.is_loopback:
        return "loopback"
    if ip.is_unspecified:
        return "unspecified"
    if ip in own or (local is not None and local(ip)):
        return "this computer"
    return None


def flow_line(flow, now=None):
    """The flows-file record of a finished flow (a dict)."""
    req = flow.request
    res = flow.response
    now = time.time() if now is None else now
    started = req.timestamp_start or now
    ended = (res.timestamp_end if res is not None and res.timestamp_end else None) or now
    url = req.pretty_url or ""
    content_type = res.headers.get("content-type") if res is not None else None
    req_body = req.raw_content
    res_body = res.raw_content if res is not None else None
    return {
        "method": req.method,
        "url": url[:MAX_URL_CHARS],
        "status": int(res.status_code) if res is not None else 0,
        "startedMs": int(started * 1000),
        "durationMs": max(0, int((ended - started) * 1000)),
        "requestBytes": len(req_body) if req_body is not None else None,
        "responseBytes": len(res_body) if res_body is not None else None,
        "contentType": content_type if isinstance(content_type, str) else None,
        "faulted": flow.metadata.get("apollo_fault") is not None,
    }


def abort_server(data):
    """Abort the server connection of `data` (a server_connected hook's), through mitmproxy's proxy
    server: its connection handler holds the socket. True when it was found and aborted."""
    try:
        from mitmproxy import ctx

        proxyserver = ctx.master.addons.get("proxyserver")
        for handler in list(getattr(proxyserver, "connections", {}).values()):
            if getattr(handler, "client", None) is not data.client:
                continue
            io = handler.transports.get(data.server)
            writer = getattr(io, "writer", None)
            transport = getattr(writer, "transport", None)
            if transport is not None:
                transport.abort()
            elif writer is not None:
                writer.close()
            else:
                continue
            return True
    except Exception:
        pass
    return False


class ApolloHost:
    def __init__(self):
        self.path = ""
        self.stamp = None
        self.rules = []
        self.flows_path = ""
        self.watch_stdin = False
        self.one_client = False
        self.client = None
        self.own = set()
        self.watching = False

    def load(self, loader):
        loader.add_option("apollo_faults", str, "", "apollo-run fault rules (a JSON file)")
        loader.add_option("apollo_flows", str, "", "apollo-run: append one JSON line per finished request to this file")
        loader.add_option("apollo_watch_stdin", bool, False, "apollo-run: exit when stdin reaches end of file")
        loader.add_option("apollo_one_client", bool, False, "apollo-run: serve only the first client address that authenticates")
        loader.add_option("apollo_own_addrs", str, "", "apollo-run: this computer's addresses (comma-separated), refused as servers in one-client mode")

    def configure(self, updated):
        from mitmproxy import ctx

        if "apollo_faults" in updated:
            self.path = ctx.options.apollo_faults
            self.stamp = None
            self.rules = []
        if "apollo_flows" in updated:
            self.flows_path = ctx.options.apollo_flows
        if "apollo_watch_stdin" in updated:
            self.watch_stdin = ctx.options.apollo_watch_stdin
        if "apollo_one_client" in updated:
            self.one_client = ctx.options.apollo_one_client
        if "apollo_own_addrs" in updated:
            self.own = own_addresses(ctx.options.apollo_own_addrs)

    def running(self):
        if self.watch_stdin and not self.watching:
            self.watching = True
            loop = asyncio.get_running_loop()
            threading.Thread(target=self.watch, args=(loop,), name="apollo-stdin", daemon=True).start()

    def watch(self, loop):
        """Block until stdin ends (the server is gone), then shut mitmdump down; exit at once if that hangs."""
        try:
            while sys.stdin.buffer.read(4096):
                pass
        except Exception:
            pass
        try:
            from mitmproxy import ctx

            loop.call_soon_threadsafe(ctx.master.shutdown)
        except Exception:
            os._exit(0)
        time.sleep(5)
        os._exit(0)

    # -- one client ------------------------------------------------------------------------------

    def client_connected(self, client):
        if self.one_client and self.client is not None and client_ip(client.peername) != self.client:
            client.error = "apollo-run: this proxy serves one device only"

    def admit(self, flow):
        """Pin the first authenticated client address; kill flows from any other one (runs after proxyauth)."""
        if not self.one_client:
            return
        ip = client_ip(flow.client_conn.peername)
        if self.client is None:
            if "proxyauth" in flow.metadata and flow.response is None:
                self.client = ip
            return
        if ip != self.client:
            flow.kill()

    def http_connect(self, flow):
        self.admit(flow)

    def requestheaders(self, flow):
        self.admit(flow)
        self.guard(flow)

    # -- no connection to this computer (one client) ---------------------------------------------

    def refused(self, address):
        return refused_server(address, self.own, is_local_address) if self.one_client else None

    async def server_connect(self, data):
        """Before connecting: refuse a server whose name resolves to (or is) a refused address."""
        if not self.one_client or data.server.address is None or data.server.error:
            return
        host, port = data.server.address[0], data.server.address[1]
        why = self.refused(host)
        if why is None and normal_ip(host) is None:
            try:
                infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
            except (OSError, UnicodeError):
                infos = []
            for info in infos:
                why = self.refused(info[4][0])
                if why is not None:
                    break
        if why is not None:
            data.server.error = f"apollo-run: this proxy does not connect to {why} addresses"

    def server_connected(self, data):
        """After connecting: a server that turned out to be at a refused address is aborted before anything is sent."""
        why = self.refused(client_ip(data.server.peername))
        if why is None:
            return
        data.server.error = f"apollo-run: this proxy does not connect to {why} addresses"
        abort_server(data)

    def guard(self, flow):
        """Kill a request about to go over an open connection to a refused address."""
        conn = getattr(flow, "server_conn", None)
        if conn is not None and self.refused(client_ip(getattr(conn, "peername", None))) is not None:
            flow.kill()

    # -- faults ----------------------------------------------------------------------------------

    def current(self):
        try:
            st = os.stat(self.path) if self.path else None
        except OSError:
            st = None
        stamp = (st.st_mtime_ns, st.st_size, st.st_ino) if st else None
        if stamp != self.stamp:
            self.stamp = stamp
            self.rules = read_rules(self.path) if st else []
        return self.rules

    async def request(self, flow):
        self.guard(flow)
        if flow.response is not None or flow.error is not None:
            return
        req = flow.request
        target = request_target(
            req.pretty_url,
            getattr(req, "scheme", None),
            getattr(req, "host", None),
            getattr(req, "port", None),
            getattr(req, "path", None),
        )
        hit = match_rule(self.current(), req.method, req.pretty_url, target, getattr(req, "pretty_host", None))
        if hit is None:
            return
        n, rule = hit
        what, seconds = effect(rule)
        flow.metadata["apollo_fault"] = n
        if seconds > 0:
            await asyncio.sleep(seconds)
        if what == "drop":
            flow.request.headers[MARK] = str(n)
            flow.kill()
        elif what == "respond":
            from mitmproxy import http

            flow.request.headers[MARK] = str(n)
            headers = {MARK: str(n)}
            body = rule.get("body")
            if isinstance(body, str):
                headers["content-type"] = rule.get("contentType") or "text/plain; charset=utf-8"
            status = rule.get("status") if isinstance(rule.get("status"), int) else 200
            flow.response = http.Response.make(status, (body or "").encode("utf-8"), headers)

    # -- the flows file --------------------------------------------------------------------------

    def response(self, flow):
        n = flow.metadata.get("apollo_fault")
        if n is not None and flow.response is not None:
            flow.response.headers[MARK] = str(n)
        self.log(flow)

    def error(self, flow):
        self.log(flow)

    def log(self, flow):
        if not self.flows_path or flow.metadata.get("apollo_logged"):
            return
        if (flow.request.method or "").upper() == "CONNECT":
            return
        if self.one_client and "proxyauth" not in flow.metadata:
            return
        flow.metadata["apollo_logged"] = True
        data = (json.dumps(flow_line(flow), separators=(",", ":")) + "\n").encode("utf-8")
        try:
            fd = os.open(self.flows_path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
            try:
                os.write(fd, data)
            finally:
                os.close(fd)
        except OSError:
            pass


addons = [ApolloHost()]
