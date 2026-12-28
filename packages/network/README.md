# @apollo-run/network

Per-test network capture through `mitmdump` (mitmproxy 10.1+, for its
`savehar` addon), redaction of the HAR before it becomes an artifact, and a
summary for the report's Network tab. OpenSpec change: `add-network-capture`.

```ts
import { NetworkCapture, preflightMitmdump, writeRedactedHar, summarizeHar } from '@apollo-run/network';

await preflightMitmdump({ signal });                    // once per run; throws MitmdumpUnavailableError with the install hint
const capture = new NetworkCapture({ confdir: runConfdir }); // one confdir (one CA) per run
try {
  const { port } = await capture.start({ signal });     // 127.0.0.1:<port>, ready when it accepts TCP
  // ... point the device at 127.0.0.1:<port> and run the test ...
  const raw = await capture.stop();                     // SIGINT, up to 10 s for the HAR to flush, then SIGKILL
  if (raw) {
    const har = writeRedactedHar(raw, path.join(testDir, 'network.har'), { secrets: vault.entries() });
    report.network = summarizeHar(har);
  }
} finally {
  await capture.dispose();                              // kills mitmdump, removes private temp files
}
```

## Capture

| Export | What |
| --- | --- |
| `preflightMitmdump({ run?, command?, commandArgs?, signal? })` | runs `mitmdump --version` (argument array, no shell); needs 10.1 or newer |
| `NetworkCapture` | `start({ port?, signal })`, `stop()`, `dispose()`, `confdir`, `caCertPath`, `running`, `passedThrough` |
| `RunNetworkCapture` | a whole run: `open()`, `hook(dir).start(driver, signal, devices?)`, `dispose()`; one mitmdump per device, one `network.har` |
| `MitmdumpUnavailableError`, `MitmdumpStartError` | missing/old binary (with `pipx install mitmproxy` / `brew install mitmproxy`); exit before ready or readiness timeout (with what mitmdump printed) |
| `allocateLoopbackPort`, `probeLoopbackPort`, `parseMitmdumpVersion` | helpers, exported for tests and callers |

mitmdump runs as `mitmdump --listen-host 127.0.0.1 --listen-port <port> --set
hardump=<private tmp>/raw-<n>.har --set confdir=<confdir> --set flow_detail=0
-s addons/apollo_capture.py`. It never listens on a public interface unless a
caller passes `listenHost`. It is ready once that addon, inside mitmdump, writes
to stderr that the proxy server listens on the port, and the port accepts
connections. mitmproxy's own "proxy listening at" line is not used: its output
can stay buffered until the process exits. Readiness is polled on the injected
`Clock` (no sleeps on a guess); if the process exits first, `start` fails with
what it printed.

With `passthroughTls` the same addon forwards every TLS connection unchanged
(`passedThrough` counts them per `host:port`). `RunNetworkCapture` sets it
whenever it made the CA itself: no device trusts that CA, so decrypting would
only break the app's HTTPS. With a `confdir` the caller keeps (iOS host capture,
where the CA is installed) TLS is decrypted.

For an Android emulator `RunNetworkCapture` also sets `hostAlias` (`10.0.2.2`):
the emulator's address for this computer means nothing to a proxy running on it,
so the addon connects to `127.0.0.1` instead, for that address and for a name
that resolves to it. The request, the HAR and `passedThrough` keep what the app
used.

Cleanup is registered before the process is spawned and runs on failure, abort
and SIGINT/SIGTERM (through `@apollo-run/devices` `SignalCleanup`).

The HAR's temp directory and a confdir created by `NetworkCapture` are mode
0700 and removed by `dispose()`; a `confdir` you pass in is left alone. The
confdir holds the CA private key (`mitmproxy-ca.pem`): only `caCertPath`
(`mitmproxy-ca-cert.pem`, public) may be handed to a device, and nothing from
the confdir goes into artifacts. The HAR is written outside the confdir.

Tests and callers can swap the program with `command` / `commandArgs` (the
tests run a fake mitmdump with `process.execPath`), the `spawn`er, `clock`,
`probe` and `allocatePort`.

## Redaction

`redactHar(har, opts)` returns a redacted copy; `writeRedactedHar(raw, out,
opts)` reads the raw HAR, writes the redacted one with mode 0600 and deletes
the raw file (also when redaction fails).

| Option | Default | Effect |
| --- | --- | --- |
| `secrets: { name, value }[]` | none | every string in the HAR has the value replaced by `${secrets.<name>}`, in plain, URL-encoded, form-encoded, JSON-escaped, HTML-escaped and base64 forms (`secretForms` from `@apollo-run/security`); values under 3 characters are ignored |
| `scrub: (text) => string` | none | extra scrubber run on every string after `secrets`, e.g. `createRedactor(...)` |
| `maskHeaders` | `authorization`, `proxy-authorization`, `cookie`, `set-cookie`, `x-api-key` | header values become `***` (names match in any case) |
| `maskJsonKeys` | `access_token`, `refresh_token`, `id_token`, `password`, `client_secret`, `otp` | values become `***` in JSON bodies (recursive, any case; a pattern match when the JSON does not parse), form bodies, `postData.params`, `queryString` and the query or fragment of URLs and Location/Referer headers |
| `maxBodyBytes` | 65536 | longer text bodies are cut on a UTF-8 boundary, with a note in `comment` |

Every `cookies` entry's value is masked. Bodies with `encoding: base64` or a
non-text MIME type are dropped, with a note in `comment`. Secrets are replaced
before bodies are cut, so a cut never leaves part of a secret.

## Summary

`summarizeHar(har)` → `{ total, failed, slowest, byHost }`: `failed` counts
status >= 400 or 0 (no response), `slowest` holds the five slowest requests
(`{ method, url, status, timeMs }`, slowest first), `byHost` counts requests
per `host[:port]`.

## Tests

`npm test -w @apollo-run/network`. A fake mitmdump (`src/test-support/fake-mitmdump.ts`)
proxies HTTP, writes a HAR on SIGINT and can misbehave on request. When a real
`mitmdump` is on PATH, more tests run it: a request to a local server, HTTPS
passing through undecrypted, and a port held by another program; otherwise those
tests are skipped.
