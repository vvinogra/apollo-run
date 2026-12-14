## Context

Tests already write artifacts per test (video, logs, screenshots). mitmproxy 10.1+ ships a
`savehar` addon: `mitmdump --set hardump=<file>` writes a HAR on exit.

## Decisions

**Process.** `NetworkCapture.start({ port?, harPath, signal })` spawns `mitmdump` with an argument
array: `--listen-host 127.0.0.1 --listen-port <port> --set hardump=<tmp>.har --set
confdir=<private dir> --set flow_detail=0`. Readiness: mitmdump's "proxy listening at
127.0.0.1:<port>" log line plus a TCP connect to the port, polled (no sleeps), so another process
holding the port is never mistaken for the proxy. `stop()` sends
SIGINT so the addon flushes the HAR, waits up to 10 s, then SIGKILL. Cleanup is registered before
the process starts. A preflight at run start (`mitmdump --version`, at least 10.1 for `hardump`)
fails the run before the first test with the install hint. One confdir (and so one CA) per run,
in a private temp dir; the CA key never goes into artifacts. When a device is leased with capture
on, a stale `http_proxy` and reverse from a crashed run are reset first, as well as at cleanup.
On Android the proxy listens on 127.0.0.1 and `adb reverse tcp:<port> tcp:<port>` exposes it to the device as `127.0.0.1:<port>`;
nothing listens on a public interface.

**Redaction.** The raw HAR is read from a private temp dir, redacted and written to the artifact
path; the raw file is deleted. Masked headers: authorization, proxy-authorization, cookie,
set-cookie, x-api-key, x-amz-security-token, x-goog-api-key, any header whose name matches
`/(auth|token|secret|session|api-?key|csrf|xsrf)/i`, plus configured names. Query parameters and
bodies have vault values (the test's scoped vault, including runtime secrets such as OTP codes)
replaced with `${secrets.x}`, including their URL-encoded and JSON-escaped forms; JSON bodies that
parse are scrubbed after decoding and re-serialized, so `\uXXXX`-escaped values are caught too.
JSON, form-encoded (request and response) and query/fragment keys are masked when they are
`access_token`, `refresh_token`, `id_token`, `password`, `client_secret`, `otp`, a configured key,
or match `/(token|secret|password|passwd|api[-_]?key|session|otp)/i` (accessToken, apiKey,
session_token, ...). The same key masking applies inside mitmproxy's private `_`-prefixed fields,
including `_webSocketMessages[].data`. OAuth's `code` is not masked: the name is common for error
and status codes, and an authorization code is single-use, short-lived and needs the PKCE verifier.
Bodies over 64 KB are cut on a character boundary with a note. Binary and multipart bodies are
dropped with a note (multipart `postData.params` are kept and masked).

**Summary.** `summarizeHar(har)` returns `{ total, failed (status >= 400 or 0), slowest[5], byHost }`
for the report.

**CA.** mitmproxy writes its CA to `confdir`. iOS: `simctl keychain <udid> add-root-cert
<confdir>/mitmproxy-ca-cert.pem`. Android: documented debug-build `network_security_config`.

**CLI and runner.** `appolo run --capture-network` runs the preflight, then starts and stops
mitmdump once in the run's private confdir (so the CA exists before shards start at once, and a
mitmdump that cannot run fails the run before its first test). runSuite gets a hook per attempt
(`networkCapture(test, dir)`); runTest starts it on the default device before the first setup step
and finishes it after teardown, also after an abort or an error. `finish` resets the device proxy,
stops mitmdump and writes `<dir>/network.har` redacted with the test's own scrub (env vault,
runtime codes, remembered values). The summary goes on the result (`TestResult.network`), so it is
in the attempt's `events.jsonl` result line; the sink lists the HAR as an artifact (JUnit
attachments, summary.json). A start failure is an infra error for the test; an incomplete capture
(mitmdump crashed, no HAR, proxy reset failed) never changes the test's status but is a `network`
run problem (exit 2). A `finish` that has not returned in 60 s is aborted (mitmdump killed, its
files removed, no HAR written afterwards) and the device is reported unsettled, as after a failed
proxy reset. `appolo run` does not use the process-wide signal handler for capture: the first
Ctrl-C cancels gracefully so each test still finishes its capture, and the run's `dispose` (at the
end, or on the second Ctrl-C) kills any mitmdump left and removes the CA. Problem messages never
quote mitmdump's stderr, which can print request URLs. Only Android devices route traffic through the proxy: an iOS simulator shares
the host's network, so a test on one is an infra error with capture on rather than an empty capture.

**Report.** The test page shows a Network panel for the shown attempt: requests, failed, the five
slowest requests, requests per host (top 20) and a download link to `network.har`, which the
server serves as `application/json`. Everything is rendered as text nodes.

## Risks / Trade-offs

- Flutter and some HTTP stacks ignore the system proxy; their traffic is not captured.

- HTTPS on Android needs the app to trust user CAs in debug builds; without it, only HTTP and
  failed TLS handshakes show up (the summary counts them).
