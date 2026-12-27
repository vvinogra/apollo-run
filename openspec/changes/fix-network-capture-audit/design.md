# Design

## Context

See proposal.md. `RunNetworkCapture` signs with a CA in a private directory that is deleted at the end of the
run. Android apps trust user CAs only when their network security config says so, and only a root shell can add
a system CA; apollo can do neither over adb on a normal device. The one caller whose devices do trust the CA is
iOS host capture, which passes mitmproxy's own directory as `confdir`.

## Goals / Non-Goals

**Goals:** the app behaves with capture on as it does without; what was not recorded is visible.

**Non-Goals:** decrypting Android HTTPS; capturing apps that ignore the system proxy.

## Decisions

- **Pass TLS through, rather than refuse `--capture-network` on Android.** Plain HTTP (local and staging
  backends, cleartext test servers) is still worth recording. Refusing would take that away.
- **Decide by the CA's directory.** A private per-run CA cannot be trusted by any device, so it implies
  passthrough; a `confdir` the caller keeps implies interception (iOS today). No new flag.
- **One addon, `addons/apollo_capture.py`, for readiness and passthrough.** It waits on mitmdump's own loop until
  `proxyserver.listen_addrs()` holds the listen port, then writes a flushed line to stderr. It is passed as the
  last `-s`, so the line also means the addons before it are loaded, and a proxy is never attached to a device
  before passthrough is active. Its `tls_clienthello` hook sets `ignore_connection` and appends the server to a
  private JSON-lines file. Alternatives: a pseudo-terminal for line-buffered output (no portable way without a
  native module), `--ignore-hosts '.*'` (matches by address text, records nothing).
- **One mitmdump per device for multi-device tests**, HARs merged after redaction, each entry carrying
  `_device: <role>`. A shared proxy could not tell the devices apart, as all reach it from 127.0.0.1.
- **HTTPS not recorded is not a problem.** `network.problem` makes a run exit 3; HTTPS not being recorded is
  expected on every Android run, so it goes in `httpsNotCaptured`. A role whose device cannot be captured is
  named in `devicesNotCaptured`; capture is refused only when no device of the test can be captured.

## Risks / Trade-offs

- [A mitmproxy version without `listen_addrs` or `ignore_connection`] → both exist in 10.1.0, the minimum.
- [An app talks TLS the proxy cannot parse] → unchanged from before: mitmdump handles the tunnel.
- [Someone relied on decrypted Android HTTPS] → it could not work with a CA deleted after each run.
