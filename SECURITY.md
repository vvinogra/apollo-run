# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through GitHub's **private vulnerability
reporting**: open this repository's **Security** tab and choose **Report a
vulnerability**. Do not open a public issue, pull request or discussion for a
suspected vulnerability.

Include what you can: the affected package and version or commit, a minimal
reproduction (test spec, command line, request), and the impact you expect. We
aim to acknowledge a report within 5 working days and to agree on a disclosure
date with you once a fix is ready. We credit reporters in the advisory unless
you ask us not to.

## Supported versions

apollo-run is pre-1.0. Only the latest release and the `main` branch receive
security fixes. Once 1.0 ships, the latest minor release of the current major
version will be supported.

| Version        | Supported |
| -------------- | --------- |
| `main`         | yes       |
| latest release | yes       |
| anything older | no        |

## Threat model (summary)

apollo-run runs on a developer machine or a CI runner, drives Android and iOS
devices, and sends screenshots and screen text to an LLM. We treat as
**untrusted**: everything the model returns, all text and UI on the app under
test, test specs, env files and the workspace `apollo.config.yaml` from pull requests, device logs, and any
process or web page on the same machine that can reach a local port.

We protect against: shell injection on the host or the device, file access
outside the artifacts root, script injection into the HTML report and escape
sequences into the terminal, unauthenticated use of local HTTP surfaces
(including DNS rebinding), unconsented or tampered helper installs, and secrets
leaking into logs and reports.

Out of scope: sandboxing the app under test, a compromised host or device, and
a malicious LLM provider. Screenshots sent to the provider are not redacted:
a secret the app shows on screen reaches the model and, until the test's events
reference a secret, the saved screenshots.

## Secure defaults

These live in `@apollo-run/security` (see `packages/security/README.md`) and are
enforced by lint and tests:

- **No shell.** Host processes are spawned with argument arrays only
  (`run()`); `exec`, `execSync`, `shell: true` and spawning `sh`/`cmd`
  (by name, by path or through `env`-style wrappers) fail lint. A timeout or abort
  kills the child's whole process tree.
- **Device command allowlist.** Device commands go through `AdbShellPolicy`
  in `@apollo-run/devices`: every `adb shell` command must match the policy
  (fixed commands, validated package names, deep links and numbers) and is
  quoted for the device shell. The model never gets raw `adb shell`; a run
  can be locked to the app under test. Lint also rejects
  interpolated strings after `'shell'` in an adb argument list.
- **Path containment.** Run ids, env names and relative paths are validated,
  and artifact paths go through `safeJoin`, which resolves symlinks,
  including dangling ones.
- **Escaping.** Report HTML is escaped (`escapeHtml`); no
  `dangerouslySetInnerHTML`/`innerHTML` (lint). Untrusted text is passed
  through `sanitizeForTerminal` before printing.
- **Local HTTP.** Report and API servers bind `127.0.0.1`/`::1` only
  (`0.0.0.0` needs an explicit `allowRemote` and logs a warning), require a
  random per-session token (Bearer header, or `?token=` once, exchanged for an
  `HttpOnly; SameSite=Strict` cookie holding a separate session id), check
  Host and Origin, refuse requests from other origins including other
  localhost ports (`Sec-Fetch-Site`), and require a matching Origin for
  cookie-authenticated writes.
- **Host network capture on a real iPhone.** The one listener that binds
  `0.0.0.0` without `allowRemote`: mitmdump for a real iPhone's Wi-Fi proxy,
  which exists only with the user's `ios-network-capture` opt-in and
  `captureNetwork: true`, and only until the session ends; the server logs a
  warning while it listens. It requires proxy authentication (user `apollo`,
  a random password per session in a 0600 htpasswd file, never on a command
  line, shown once to the agent and masked in every other result), serves only
  the first client address that authenticates, and dies with the server (a
  stdin pipe). It refuses to connect to this machine itself: loopback
  (`127.0.0.0/8`, `::1`), unspecified (`0.0.0.0`, `::`) and this machine's
  own interface addresses, and host names resolving to them (checked before
  connecting, and again on the address actually connected to, against DNS
  rebinding; such a connection is aborted before anything is sent). So
  neither the iPhone nor a page it loads reaches services that listen only on
  this machine. An authenticated client can still reach other addresses this
  machine can (its LAN, a VPN): that is what a proxy is. Use a trusted
  network. Fault rules (`set_network_faults`) apply to every app on a device whose
  whole traffic goes through the proxy (Android, a real iPhone), so there
  each rule must name the server's host (a dotted name or IP address; a file
  name such as `config.json` is refused), and the addon compares it with the
  request's host (exactly or as a subdomain), port and path prefix, never as
  text of the URL. Its CA key stays in `~/.mitmproxy`
  (made 0700, key files 0600).
- **Helper installs.** apollo installs only its own driver helpers, with no
  opt-in, and only after their SHA-256 matches the pinned value. Hashes compiled into the
  package (or given in the environment) take precedence over the
  `apollo-checksums.json` next to the artifact, which only detects
  corruption. The verified bytes are a private copy, which is what gets
  installed (no swap between check and install). apollo-run never uninstalls
  another tool's packages.
- **LLM credentials.** The workspace `apollo.config.yaml` is untrusted (it
  arrives in pull requests). Its `models:` section may only name credential
  env vars (`api_key_env`, `headers_env`) that a trusted source allowlists
  (`APOLLO_TRUSTED_CREDENTIAL_ENVS`, or the CLI), and a `base_url` it sets that
  is not the vendor's own endpoint disables the built-in key fallbacks
  (`OPENAI_API_KEY`, ...) and is refused for Vertex AI and Bedrock (ambient
  credentials). Base URLs from the environment and the user-level config
  (`~/.config/apollo/config.yaml`, loaded with `trusted: true`) are trusted.
  A config file inside the workspace, or anywhere in the git checkout that
  holds it (HOME or XDG_CONFIG_HOME pointing into the checkout, a symlink
  into it), is untrusted wherever it is read from.
  See `packages/providers/README.md`.
- **Agent opt-ins.** Clearing app data, device-wide settings, biometrics,
  deep links and the `set_permissions` action are refused by the agent's
  action policy unless the run grants them with `apollo-run run --allow` or an
  `allow:` list in the user-level config. Leaving the app needs no opt-in in a
  run: unless a test sets `stay_in_app: true`, its agent may go to the home
  screen and act in other apps, in Settings and on permission dialogs, where
  its taps can change a setting or grant a permission without those opt-ins.
  The MCP server's host mode still needs the `leave-app` opt-in. An `allow:`
  in the workspace `apollo.config.yaml`, in a user-level config inside the
  workspace or its git checkout, or in a `--models` file is ignored with a
  warning. The MCP server takes no opt-in from tool input: its runs and its host mode
  (`acquire_device`, `act_on_device`, including `other-apps`, a session for another
  app) get only the user-level config's `allow:`, the same list with the
  same names and trust rule. There is no separate `mcp.allow` (a leftover one
  is an error that says where the list moved). When no workspace loads (its
  config is invalid, or there is none), "inside" is judged against the
  directory it would be loaded from and the git checkout of the cwd, so a
  broken workspace config never makes a config in the checkout trusted.
  A home directory that is part of a workspace (a copy of a checkout without
  `.git`, such as a container whose HOME is, or is inside, the repository:
  `apollo.config.yaml` in it, its `.apollo/` holding `tests/`, `flows/`,
  `env/` or `suites/`, or either marker in a directory above it) counts as
  inside too, whatever the cwd, although `~/.apollo/` alone (user-level
  state) never makes HOME a workspace.
- **Secrets.** Known secret values are replaced with `***` (plain, URL- and
  form-encoded, JSON- and HTML-escaped, base64) before logging (`redact`).
- **Supply chain.** GitHub Actions are pinned to commit SHAs and `docker://`
  actions to image digests (checked in CI for workflows and
  `.github/actions/`); workflows run with `contents: read`. CI tools such as
  the OpenSpec CLI are exact-version devDependencies locked in
  `package-lock.json`, not fetched with `npx`.
