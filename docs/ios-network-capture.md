# Capturing an iOS app's network traffic

In host mode (an agent driving the device through the MCP server), `acquire_device` with
`captureNetwork: true` lets the agent list the app's HTTP(S) requests with the `get_network_requests` tool, and,
with a second opt-in, make them fail with `set_network_faults`. On Android this works with no setup
beyond mitmproxy. On iOS it is **off unless you turn it on**, because it needs a certificate that
can read the app's HTTPS traffic, and on a real iPhone a few manual steps.

Nothing in this guide is needed to drive an iOS app with `observe_device` and `act_on_device`. Skip it if you
don't need the app's requests.

- [What happens](#what-happens)
- [1. Prerequisites](#1-prerequisites)
- [2. Turn it on](#2-turn-it-on)
- [3. Simulator](#3-simulator)
- [4. Real iPhone](#4-real-iphone)
- [5. Network faults (optional)](#5-network-faults-optional)
- [6. Undo everything](#6-undo-everything)
- [Troubleshooting](#troubleshooting)

## What happens

| | Simulator | Real iPhone |
| --- | --- | --- |
| How traffic reaches mitmdump | mitmproxy's *local capture mode* intercepts the app's process on your Mac. | The iPhone's Wi-Fi proxy points at mitmdump on your Mac. You set it. |
| Certificate | apollo adds mitmproxy's CA to that simulator's keychain (`xcrun simctl keychain <udid> add-root-cert`). | You install and trust mitmproxy's CA on the iPhone, once. |
| What you do each session | Nothing. | Turn the Wi-Fi proxy on before (with that session's password), and off after. |
| What apollo changes on the device | The simulator's keychain (the CA). | Nothing. |

Both use mitmproxy's own directory, `~/.mitmproxy`, so the CA a device trusts stays the same
from one session to the next. If that directory is missing, apollo creates it the first time (it
starts mitmdump once, which writes the CA). The CA's private key stays in that directory on your
Mac and is never copied anywhere.

What is captured differs: on a **simulator**, only the session app's traffic (section 3 says how
exactly it is matched); on a **real iPhone**, the Wi-Fi proxy carries **all of the iPhone's HTTP(S)
traffic** while it is set (other apps, system services), and all of it is listed. Either way,
URLs are redacted as in a run's HAR (env secrets, token-like query keys), the agent sees no
headers or bodies, and nothing of the raw capture stays on disk after the session.

## 1. Prerequisites

- macOS with Xcode (for simulators) and apollo's iOS driver set up (`diagnose_setup` checks both).
- mitmproxy 10.1 or newer:

  ```bash
  brew install mitmproxy
  mitmdump --version
  ```

- For a simulator: the app installed on it (local capture needs the app's process name, read from
  its `Info.plist`), or an `app_file:` for `ios` in the env file.
- For a real iPhone: the iPhone and the Mac on the **same Wi-Fi network**, and a network that lets
  devices reach each other (many guest and corporate networks don't).

## 2. Turn it on

Add `ios-network-capture` to the `allow:` list of your **user-level** config,
`$XDG_CONFIG_HOME/apollo/config.yaml`, else `~/.config/apollo/config.yaml`:

```yaml
allow: [ios-network-capture]
# with fault injection too (section 5):
# allow: [ios-network-capture, network-faults]
```

The project's `apollo.config.yaml`, or a user config inside the repository, grants nothing: only
you can turn this on, never the agent or a pull request. Host mode reads `allow:` when a device
is acquired, so if a session is open, have the agent call `release_device` and `acquire_device`
again.

Without the opt-in, `acquire_device { captureNetwork: true }` on an iOS device is refused, the
message names `ios-network-capture` and this guide, and the device is given back. Acquiring
without `captureNetwork` works as before.

Check the setup: ask the agent to call `diagnose_setup`, or run `apollo-run doctor`.

## 3. Simulator

1. Boot the simulator and install your app on it (Xcode, or `xcrun simctl install booted
   path/to/YourApp.app`).
2. Ask the agent to acquire it with capture, for example *"acquire the iOS simulator with
   captureNetwork and show me the requests the login screen makes"*. The agent calls
   `acquire_device { platform: "ios", captureNetwork: true }`.
3. **The first time only**, macOS asks you to allow mitmproxy's network extension (*"Mitmproxy
   Redirector" would like to filter network content*). Click **Allow**, or go to
   **System Settings > General > Login Items & Extensions > Network Extensions** (on older macOS:
   **System Settings > Privacy & Security**) and turn on **Mitmproxy Redirector**. Then have the
   agent release the device and acquire it again.

The result's `networkSetup` has `mode: "simulator"`, what was done, and how to undo it. Use the app;
`get_network_requests` lists its requests.

mitmproxy's local capture matches a process when its executable's **path contains** the given
text (not an exact name). apollo gives it `<YourApp>.app/<CFBundleExecutable>` (for example
`Shop.app/Shop`), which only your app's own executable path contains, so Safari, other apps and
the rest of your Mac are not captured. It does match the same app on another booted simulator, or
any other process whose path happens to contain that text (for example a helper named
`Shop.app/ShopHelper` inside the bundle). It keeps matching after the app is relaunched or
reinstalled.

## 4. Real iPhone

Once per Mac and iPhone, install mitmproxy's certificate. Then, each session, set the proxy.

1. Ask the agent to acquire the iPhone with `captureNetwork: true`. The result's `networkSetup`
   gives `proxyHost` (your Mac's LAN address, e.g. `192.168.1.20`), `proxyPort` (8080, or a free
   port when 8080 is taken), `proxyUser` (`apollo`), `proxyPassword` (random, **new every
   session**) and these steps, with your values filled in. The agent sees the password once, in
   that result, and should pass it to you; everywhere else (other results, the server log) it is
   masked.
2. **Set the Wi-Fi proxy.** On the iPhone: **Settings > Wi-Fi**, tap **(i)** next to the network
   you're on, scroll to **Configure Proxy** > **Manual**. Enter **Server** = `proxyHost`,
   **Port** = `proxyPort`, turn **Authentication** on, **Username** = `apollo`, **Password** =
   `proxyPassword`, tap **Save**. Next session usually only the password changes, but check
   `proxyHost` and `proxyPort` each time: your Mac's address changes when the network or its
   lease does, and the port is another one when 8080 is taken.
3. **Install the certificate (first time only).** On the iPhone, open **http://mitm.it** in
   **Safari** (not another browser; if it asks for the proxy's user name and password, enter them
   again), tap the **Apple** (iOS) entry and **Allow** the profile download. If the page says
   traffic is not passing through mitmproxy, check step 2.
4. **Install the profile (first time only).** **Settings > General > VPN & Device Management**,
   tap **mitmproxy** under *Downloaded Profile*, **Install**, enter your passcode, **Install**
   again.
5. **Trust it (first time only).** **Settings > General > About > Certificate Trust Settings**,
   turn on full trust for **mitmproxy**, **Continue**.
6. Use the app; `get_network_requests` lists its requests.
7. **After the session, turn the proxy off**: **Settings > Wi-Fi > (i) > Configure Proxy > Off**.
   Once mitmdump stops, the iPhone has no internet through that proxy. `release_device` reminds
   you (its `reminder` field), but it cannot change the iPhone's settings. If mitmdump stops on
   its own during the session, `get_network_requests` says so and repeats these undo steps: nothing on the
   iPhone was reset.

While the session runs, mitmdump listens on **all of your Mac's network interfaces** (`0.0.0.0`)
on that port, and the MCP server logs a warning saying so. What protects it:

- **Proxy authentication.** Without the session's password, a client gets `407 Proxy
  Authentication Required` and its requests are not listed. The password is stored only as a
  hash, in a 0600 file in the session's private directory, never on mitmdump's command line.
- **One device.** The first address that authenticates is taken to be your iPhone; connections
  from any other address are refused until the session ends.
- **It ends with the session.** `release_device`, the idle timeout and server shutdown stop
  mitmdump; if the server is killed outright, mitmdump notices (its stdin closes) and exits.
  mitmproxy also refuses clients from public addresses.
- **No way into your Mac.** The proxy refuses to connect to your Mac itself: loopback addresses
  (`127.0.0.0/8`, `::1`), `0.0.0.0` / `::`, and your Mac's own addresses (those it has when the
  session starts, and any address it gains later, such as a VPN's, checked at each connection by
  whether the proxy could bind to it), including host names
  that resolve to any of them (checked again on the address actually connected to, so DNS
  rebinding does not get around it). So neither the iPhone nor a web page it loads can reach
  services that listen only on your Mac (a local database or dev server): such a request fails
  with *this proxy does not connect to loopback addresses* and nothing is sent. To capture an app
  that talks to a dev server on your Mac, use a simulator.

What it does not protect: whoever has the password (your iPhone) uses your Mac as its proxy, so it
can reach other machines your Mac can reach on your networks (for example your router's admin
page or a VPN). Use a network you trust, and release the device when you're done. macOS may ask
whether `mitmdump` (Python) may accept incoming connections: allow it, or the iPhone can't
connect.

## 5. Network faults (optional)

With `network-faults` in `allow:` as well, `set_network_faults` makes the session's requests fail, on
Android and iOS alike:

```json
{ "session": "hs-…", "rules": [ { "match": "api.example.com/checkout", "method": "POST", "status": 500 } ] }
```

**Rules affect every app on the device, not only yours**, wherever the capture carries the whole
device's traffic: on Android (the device proxy) and on a real iPhone (the Wi-Fi proxy), a rule
also fails other apps' and the system's requests that match it. So there, each `match` must start
with your server's host (`api.example.com/checkout`, or `https://api.example.com/checkout`); a
rule whose match is a path alone (`/checkout`) is refused with a message saying why. On a
simulator, local capture sees only your app's process, so a path alone is accepted there.

A `match` that starts with a host (`api.example.com/checkout`, `https://api.example.com:8443/v1`)
matches requests to that host or a subdomain of it (compared with the request's host, not the URL
text: `example.com` matches `cdn.example.com` but never `cdn.notexample.com` or
`other.com/?r=https://example.com/x`), on its scheme and port when given, whose path starts with
its path. Without a scheme, the text before the first `/` counts as a host only if it is a dotted
name or IP address whose last label is no file extension: `config.json`, `index.html` and
`v1.users/list` are paths (refused outside a simulator); write `https://…` to name any host. A path
alone (simulator only) matches requests whose URL contains it. Each rule also matches only `method`,
when given, and does one of: `status` (and/or `body`, answered without contacting the server), `drop: true` (no
response), or `delayMs` (at most 60 s, before the request goes through or the fault applies). Up
to 20 rules, first match wins. Each call replaces the rules, `[]` clears them, and
`release_device` clears them too. `get_network_requests` lists the active rules (`faults`) and marks each
request a rule changed (`faulted: true`).

## 6. Undo everything

- **Simulator:** `xcrun simctl keychain <udid> reset` removes the CA, along with every other
  certificate added to that simulator's keychain. Erasing the simulator also removes it.
- **iPhone:** turn the Wi-Fi proxy off (**Settings > Wi-Fi > (i) > Configure Proxy > Off**), and to
  stop trusting mitmproxy, **Settings > General > VPN & Device Management > mitmproxy > Remove
  Profile**.
- **Mac:** remove `ios-network-capture` (and `network-faults`) from `allow:`. To remove
  mitmproxy's CA itself, delete `~/.mitmproxy`; a new one is made next time, and devices then have
  to trust the new one.
- **Network extension:** **System Settings > General > Login Items & Extensions > Network
  Extensions**, turn off **Mitmproxy Redirector**.

## Troubleshooting

| Symptom | Cause and fix |
| --- | --- |
| `acquire_device` is refused and names `ios-network-capture` | The opt-in is missing, or it is in a config apollo doesn't trust (the project's, or one inside the repository). See [section 2](#2-turn-it-on). |
| Refused: *needs mitmdump* | Install mitmproxy 10.1+ (`brew install mitmproxy`) and make sure `mitmdump` is on the `PATH` the MCP server sees. |
| Simulator: refused, *CFBundleExecutable … not installed* | Install the app on the simulator first (or add `app_file: {ios: …}` to the env), then acquire again. |
| Simulator: refused or no requests, mentioning the network extension | Allow *Mitmproxy Redirector* (section 3, step 3), then acquire again. |
| Real iPhone: refused, *no LAN IPv4 address* | The Mac is not on a network. Connect the Mac and the iPhone to the same Wi-Fi. |
| Real iPhone: Safari or the app says the proxy needs a password, or nothing loads | Authentication is off or the password is an old session's: each session has a new one (step 2). |
| Real iPhone: no requests at all | The proxy is off or wrong on the iPhone (step 2); the network isolates devices (try a phone hotspot or home Wi-Fi); or the macOS firewall blocks incoming connections to mitmdump. Opening http://mitm.it in Safari shows the certificate page only when the proxy works. |
| Requests listed with status 0, or the app shows TLS / connection errors | The certificate is not trusted (iPhone steps 3-5; on a simulator, acquire again to re-add it), or the app **pins its certificates**: pinned connections refuse mitmproxy's certificate by design. Use a debug build without pinning to capture them. |
| The iPhone has no internet after a session | The Wi-Fi proxy is still set: **Settings > Wi-Fi > (i) > Configure Proxy > Off**. |
| `get_network_requests` says the capture stopped | mitmdump exited. `release_device`, then `acquire_device` again. |
