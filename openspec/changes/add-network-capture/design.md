## Context

Tests already write artifacts per test (video, logs, screenshots). mitmproxy 10.1+ ships a
`savehar` addon: `mitmdump --set hardump=<file>` writes a HAR on exit.

## Decisions

**Process.** `NetworkCapture.start({ port?, harPath, signal })` spawns `mitmdump` with an argument
array: `--listen-host 127.0.0.1 --listen-port <port> --set hardump=<tmp>.har --set
confdir=<private dir> -q`. Readiness: poll a TCP connect to the port (no sleeps). `stop()` sends
SIGINT so the addon flushes the HAR, waits up to 10 s, then SIGKILL. Cleanup is registered before
the process starts. A preflight at run start (`mitmdump --version`, at least 10.1 for `hardump`)
fails the run before the first test with the install hint. One confdir (and so one CA) per run,
in a private temp dir; the CA key never goes into artifacts. When a device is leased with capture
on, a stale `http_proxy` and reverse from a crashed run are reset first, as well as at cleanup.
On Android the proxy listens on 127.0.0.1 and `adb reverse tcp:<port> tcp:<port>` exposes it to the device as `127.0.0.1:<port>`;
nothing listens on a public interface.

**Redaction.** The raw HAR is read from a private temp dir, redacted and written to the artifact
path; the raw file is deleted. Masked headers: authorization, proxy-authorization, cookie,
set-cookie, x-api-key plus configured names. Query parameters and bodies have vault values (the
test's scoped vault, including runtime secrets such as OTP codes) replaced with `${secrets.x}`, including their URL-encoded and JSON-escaped forms. JSON bodies also
mask the values of `access_token`, `refresh_token`, `id_token`, `password`, `client_secret`, `otp`
and configured keys. Bodies over 64 KB are cut with a note. Binary bodies are dropped.

**Summary.** `summarizeHar(har)` returns `{ total, failed (status >= 400 or 0), slowest[5], byHost }`
for the report.

**CA.** mitmproxy writes its CA to `confdir`. iOS: `simctl keychain <udid> add-root-cert
<confdir>/mitmproxy-ca-cert.pem`. Android: documented debug-build `network_security_config`.

## Risks / Trade-offs

- Flutter and some HTTP stacks ignore the system proxy; their traffic is not captured.

- HTTPS on Android needs the app to trust user CAs in debug builds; without it, only HTTP and
  failed TLS handshakes show up (the summary counts them).
