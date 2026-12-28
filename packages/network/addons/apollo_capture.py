"""apollo-run's mitmdump addon for every network capture (@apollo-run/network loads it last).

- Readiness: once mitmdump's own proxy server listens on `--listen-port`, it writes
  "apollo-run: proxy listening on port <port>" to stderr and flushes it. mitmdump's own log line
  can stay buffered on a pipe until it exits; this line is written by the process that holds the
  port, once the addons given before this one are loaded.

- `apollo_passthrough` (a file path; unset: off): TLS is not decrypted. Each TLS connection is
  forwarded unchanged, and one JSON line {"host": ..., "port": ...} is appended to the file (0600):
  `host` is the client's SNI, else the address it asked the proxy for. Used when the device does
  not trust mitmdump's CA (Android), so the app's HTTPS keeps working.

- `apollo_host_alias` (an address; unset: off): the address the device uses for this computer (an
  Android emulator's 10.0.2.2). Connections to it, or to a name that resolves to it, are made to
  127.0.0.1, as the emulator itself would; the request and what is recorded keep the address the
  app used.

- `apollo_reverse_ports` ("<device port>:<computer port>,..."; unset: off): the device's
  `adb reverse` forwards. A connection for the device's loopback (localhost, 127.x, ::1, 0.0.0.0,
  or a name with no other addresses) at one is made to that port of this computer, as adb would,
  and recorded as asked.

- `apollo_forwards` (a file path; unset: off): a connection for the device's loopback at any other
  port goes to that port of the device, as without the proxy. The addon writes
  "apollo-run: forward <port>" to stderr; apollo-run makes an `adb forward` for it and appends
  "<port> <computer port>" to the file (0: it could not), and the connection is made to that port.

It imports nothing but the standard library at load time, so it can be tested without mitmproxy.
"""

import asyncio
import ipaddress
import json
import os
import socket
import sys
import time

READY = "apollo-run: proxy listening on port %d\n"
FORWARD = "apollo-run: forward %d\n"
POLL_SECONDS = 0.05
FORWARD_POLL_SECONDS = 0.01
FORWARD_SECONDS = 20


class Capture:
    def __init__(self):
        # Connections being made somewhere else than asked: id -> the address the app asked for.
        self.aliased = {}
        # Ports of this computer that lead to the device: device port -> computer port.
        self.forwards = {}
        # The last ask for each device port: port -> task.
        self.asking = {}

    def load(self, loader):
        loader.add_option("apollo_passthrough", str, "", "Do not decrypt TLS; append each connection's server to this file.")
        loader.add_option("apollo_host_alias", str, "", "The device's address for this computer: connect to 127.0.0.1 instead.")
        loader.add_option("apollo_reverse_ports", str, "", "The device's adb reverse forwards, <device>:<computer>,...")
        loader.add_option("apollo_forwards", str, "", "Reach the device's other loopback ports: apollo-run answers in this file.")

    def running(self):
        from mitmproxy import ctx

        port = ctx.options.listen_port
        if any(address[1] == port for address in ctx.master.addons.get("proxyserver").listen_addrs()):
            sys.stderr.write(READY % port)
            sys.stderr.flush()
        else:
            asyncio.get_running_loop().call_later(POLL_SECONDS, self.running)

    async def addresses(self, host, port):
        """The addresses this computer resolves `host` to (none when it does not)."""
        try:
            infos = await asyncio.get_running_loop().getaddrinfo(host, port, type=socket.SOCK_STREAM)
        except (OSError, UnicodeError):
            return []
        return [info[4][0] for info in infos]

    def is_device_loopback(self, host, found):
        """Whether `host`, which this computer resolves to `found`, is the device's own loopback."""
        name = host.lower()
        # Loopback to the device whatever this computer's hosts file adds to it.
        if name == "localhost":
            return True
        # To the device, the computer's own name is the computer on the network, though here it may
        # resolve to loopback (Debian's hosts file gives it 127.0.1.1 only).
        if name.split(".")[0] == socket.gethostname().split(".")[0].lower():
            return False
        # Every address, not only the first. 0.0.0.0 and :: reach the loopback too.
        ips = [ipaddress.ip_address(a) for a in found]
        return bool(ips) and all(ip.is_loopback or ip.is_unspecified for ip in ips)

    def answers(self, port, path):
        """The computer ports apollo-run has answered with for the device's `port`, oldest first."""
        with open(path, encoding="ascii") as f:
            # Without the last piece: a line still being written.
            lines = f.read().split("\n")[:-1]
        return [int(local) for device, local in (line.split() for line in lines) if int(device) == port]

    async def ask(self, port, path):
        try:
            seen = len(self.answers(port, path))
            sys.stderr.write(FORWARD % port)
            sys.stderr.flush()
            deadline = time.monotonic() + FORWARD_SECONDS
            while time.monotonic() < deadline:
                new = self.answers(port, path)[seen:]
                if new:
                    if new[0]:
                        self.forwards[port] = new[0]
                    return new[0]
                await asyncio.sleep(FORWARD_POLL_SECONDS)
            return 0
        except (OSError, ValueError):
            return 0

    async def forward(self, port, path):
        """The port of this computer that leads to the device's `port`; 0 when apollo-run could not make one."""
        if port in self.forwards:
            return self.forwards[port]
        task = self.asking.get(port)
        # A finished task stays until the next ask replaces it: it cannot remove itself, because
        # mitmproxy runs tasks eagerly and one may finish before it is stored here.
        if task is None or task.done():
            task = self.asking[port] = asyncio.ensure_future(self.ask(port, path))
        # Shielded: one connection given up does not take the answer from the others waiting for it.
        return await asyncio.shield(task)

    async def reversed_to(self, port):
        """
        The computer's `port` as `adb reverse` reaches it: over IPv4, and over IPv6 when nothing
        listens there. "localhost" alone would try ::1 first, where another server may listen.
        """
        try:
            _, writer = await asyncio.wait_for(asyncio.open_connection("127.0.0.1", port), 1)
        except (OSError, asyncio.TimeoutError):
            return ("localhost", port)
        writer.close()
        return ("127.0.0.1", port)

    async def on_this_computer(self, host, port, options):
        """
        Where on this computer the device's connection to `host`:`port` belongs; None to leave it.
        Raises OSError when it belongs to the device and the device cannot be reached.
        """
        alias = options.apollo_host_alias
        forwards = dict(pair.split(":") for pair in options.apollo_reverse_ports.split(",") if pair)
        forwarded = forwards.get(str(port))
        if not alias and forwarded is None and not options.apollo_forwards:
            return None
        # A name such as 10.0.2.2.nip.io or 127.0.0.1.nip.io means the same to the device.
        found = await self.addresses(host, port)
        if alias and (host == alias or found[:1] == [alias]):
            return ("127.0.0.1", port)
        if (forwarded is None and not options.apollo_forwards) or not self.is_device_loopback(host, found):
            return None
        if forwarded is not None:
            return await self.reversed_to(int(forwarded))
        local = await self.forward(port, options.apollo_forwards)
        if not local:
            raise OSError("apollo-run: port %d of the device could not be reached" % port)
        return ("127.0.0.1", local)

    async def server_connect(self, data):
        from mitmproxy import ctx

        address = data.server.address
        # Not the proxy's own port: it would connect to itself.
        if not address or address[1] == ctx.options.listen_port:
            return
        try:
            target = await self.on_this_computer(address[0], address[1], ctx.options)
        except Exception as error:
            # mitmproxy would go on to the address as asked, after a hook that raised too: this
            # computer's port of the same number, where another server would answer.
            data.server.error = str(error) if isinstance(error, OSError) else "apollo-run: %r" % error
            return
        if target is None or target[1] == ctx.options.listen_port:
            return
        self.aliased[data.server.id] = address
        data.server.address = target

    def server_connected(self, data):
        # The connection gets back the address the app asked for: mitmproxy looks for an open one by
        # that address, and would otherwise open another for every request and stall at its limit of
        # five. mitmproxy refuses to assign it on an open connection, so it is set past that check.
        address = self.aliased.pop(data.server.id, None)
        if address:
            object.__setattr__(data.server, "address", address)

    def server_connect_error(self, data):
        if data.server.id in self.aliased:
            # A forward that is gone (another program's `adb forward --remove-all`): ask again next time.
            target = data.server.address
            self.forwards = {device: local for device, local in self.forwards.items() if ("127.0.0.1", local) != target}
        self.server_connected(data)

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
