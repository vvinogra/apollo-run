"""apollo-run's mitmdump addon for every network capture (@apollo-run/network loads it last).

- Readiness: once mitmdump's own proxy server listens on `--listen-port`, it writes
  "apollo-run: proxy listening on port <port>" to stderr and flushes it. mitmdump's own log line
  can stay buffered on a pipe until it exits; this line is written by the process that holds the
  port, once the addons given before this one are loaded.

- `apollo_passthrough` (a file path; unset: off): TLS is not decrypted. Each TLS connection is
  forwarded unchanged, and one JSON line {"host": ..., "port": ...} is appended to the file (0600):
  `host` is the client's SNI, else the address it asked the proxy for. Used when the device does
  not trust mitmdump's CA (Android), so the app's HTTPS keeps working.

It imports nothing but the standard library at load time, so it can be tested without mitmproxy.
"""

import asyncio
import json
import os
import sys

READY = "apollo-run: proxy listening on port %d\n"
POLL_SECONDS = 0.05


class Capture:
    def load(self, loader):
        loader.add_option("apollo_passthrough", str, "", "Do not decrypt TLS; append each connection's server to this file.")

    def running(self):
        from mitmproxy import ctx

        port = ctx.options.listen_port
        if any(address[1] == port for address in ctx.master.addons.get("proxyserver").listen_addrs()):
            sys.stderr.write(READY % port)
            sys.stderr.flush()
        else:
            asyncio.get_running_loop().call_later(POLL_SECONDS, self.running)

    def tls_clienthello(self, data):
        from mitmproxy import ctx

        path = ctx.options.apollo_passthrough
        if not path:
            return
        # First: the connection passes through even when the line below cannot be written.
        data.ignore_connection = True
        address = data.context.server.address
        host = data.client_hello.sni or (address[0] if address else "(unknown)")
        fd = os.open(path, os.O_WRONLY | os.O_APPEND | os.O_CREAT, 0o600)
        try:
            os.write(fd, (json.dumps({"host": host, "port": address[1] if address else 443}) + "\n").encode("utf-8"))
        finally:
            os.close(fd)


addons = [Capture()]
