# @apollo-run/security

Security primitives every other apollo-run package uses. No runtime
dependencies. Threat model and reporting: [SECURITY.md](../../SECURITY.md).

| Module | Exports | Prevents |
| --- | --- | --- |
| `process.ts` | `run`, `runChecked`, `RunOptions`, `RunResult` | shell injection, unbounded output |
| `adb-policy.ts` | `AdbShellPolicy`, `assertAllowedAdbShell`, `adbShellArgs`, `CommandNotAllowed`, `isPackageName`, `assertPackageName`, `assertDeepLink`, `quoteForDeviceShell` | device-shell injection, commands on other apps |
| `paths.ts` | `safeJoin`, `openInside`, `runDir`, `assertRunId`, `assertEnvName`, `assertSafeRelativePath`, `PathEscapeError` | path traversal |
| `escape.ts` | `escapeHtml`, `sanitizeForTerminal` | HTML and terminal injection |
| `redact.ts` | `redact`, `createRedactor`, `secretForms`, `REDACTED` | secrets in logs |
| `http-auth.ts` | `createLocalAuth`, `assertLoopbackBind`, `listenLocal` | unauthenticated local servers |
| `integrity.ts` | `verifySha256`, `sha256File`, `InstallPolicy`, `hasInstallConsent`, `IntegrityError`, `ConsentRequired` | unverified helpers, removing other tools |

## Running processes

```ts
import { run, runChecked } from '@apollo-run/security';
const { code, stdout, truncated, timedOut } = await run('adb', ['-s', serial, 'devices'], { timeoutMs: 10_000, signal });
```

Arguments are an array; there is never a shell. NUL bytes and non-strings
throw `TypeError` before spawning. `maxOutputBytes` (default 16 MiB) caps each
stream; `signal` kills the child and rejects with `AbortError`; `timeoutMs`
kills it and resolves with `timedOut: true` (`runChecked` rejects).

On POSIX the child runs in its own process group, so a timeout or abort
kills the whole tree (grandchildren included): SIGTERM, then SIGKILL after
`killGraceMs` (default 2 s). The promise settles at most about
`killGraceMs + 0.5 s` after the kill even if an escaped process still holds
stdout open. On Windows the tree is killed with `taskkill /T /F`. Because the
child has its own group, a terminal Ctrl+C does not reach it directly: CLIs
abort their `AbortSignal` on SIGINT. Groups still running when this process
exits are SIGKILLed. While any group is running, `run()` also listens for
SIGINT, SIGTERM and SIGHUP: it SIGKILLs the groups and, if no other listener
handles that signal, re-raises it with the default action so the process dies
of it as usual. An application with its own listener keeps control of exiting.

`runChecked` puts the command line and stderr in its error. Pass
`redactor: createRedactor(secrets)` when an argument can hold a secret
(`input text <password>`); without it each argument is cut to 200 characters.

## Device commands

`adb shell a b c` joins its words and runs them through the device `sh`, so
an argument array on the host is not enough. Build device commands with
`adbShellArgs`, which validates against the allowlist and single-quotes each
word:

```ts
const policy = new AdbShellPolicy({ lockedPackage: appId }); // optional lock to the app under test
await run('adb', ['-s', serial, ...policy.shellArgs(['am', 'force-stop', appId])]);
```

Allowed shapes: `am start` (`-W -S -n pkg/activity -a -c -d <deep link> -p -e/--es/--ez/--ei`),
`am force-stop <pkg>`, `am broadcast` (airplane mode only), `pm grant|revoke <pkg> <perm>`,
`pm clear|path <pkg>`, `pm list packages [-3|-s|-f|-e|-d]`, `input keyevent|text|tap|swipe`,
`settings get|put` for locale (`system_locales`), appearance (`ui_night_mode`, `font_scale`),
animation scales, rotation and airplane mode, `wm size|density`, `getprop [prop]`,
`pidof <pkg>`, `dumpsys window|activity|package <pkg>|input_method|deviceidle whitelist ±<pkg>`,
`screencap -p`, `cmd uimode night yes|no`, `cmd connectivity airplane-mode`,
`cmd package resolve-activity --brief <pkg> -c android.intent.category.LAUNCHER`,
`svc wifi|data enable|disable`, `monkey -p <pkg> -c android.intent.category.LAUNCHER 1`.
Anything else throws `CommandNotAllowed`. Package names must match
`^[a-zA-Z]\w*(\.[a-zA-Z]\w*)+$`; deep links need a scheme, may not use
`file:`, `content:`, `javascript:` or `data:`, and may not contain whitespace,
quotes or shell metacharacters (`&` is allowed for query strings and is quoted).
`pm install`/`pm uninstall` are deliberately absent: helper installs go through
`InstallPolicy`.

To add a command, add a case to `match()` in `adb-policy.ts` with strict
operand checks and a test in both the allowed and denied lists.

## Paths

```ts
const dir = runDir(artifactsRoot, runId, 'screenshots'); // assertRunId + safeJoin
const file = safeJoin(root, assertSafeRelativePath(userPath));
```

`safeJoin` rejects absolute parts and `..` escapes, then resolves the real
path of the longest existing ancestor so a symlink cannot lead out of the
root. Dangling symlinks are followed to where a write would land, so
`root/link -> /outside/new-file` is rejected too. Run ids and env names may
not end in `.` or be Windows device names (`CON`, `NUL.txt`, `COM1`, ...).

Limit: a symlink planted between the check and the open is not caught.
`openInside(root, parts, flags?)` narrows that window: it checks with
`safeJoin` and opens the last component with `O_NOFOLLOW`, so a symlink
planted there fails with `ELOOP`.

## Escaping and redaction

`escapeHtml` escapes `& < > " ' \``. `sanitizeForTerminal` removes ANSI
CSI/OSC/DCS sequences, C0/C1 control characters (keeps `\n` and `\t`; `\r`
is removed), bidi overrides and zero-width characters (U+200B-U+200D,
U+2060, U+FEFF). `redact(text, secrets)` replaces each secret of 3+
characters, longest first, including its URL-encoded, form-encoded
(`URLSearchParams`), JSON-escaped and HTML-escaped forms and, for secrets of
6+ bytes, its base64/base64url forms at any byte offset (HTTP Basic auth).

## Local HTTP

```ts
const auth = createLocalAuth();
const server = createServer((req, res) => { if (!auth.guard(req, res)) return; /* ... */ });
const { url } = await listenLocal(server, { auth }); // 127.0.0.1, random port
console.log(auth.urlFor(url)); // http://127.0.0.1:PORT/?token=...
```

`guard` answers 403 to every request until the auth knows the server's port
(`listenLocal` sets it; pass `port` or call `setPort` when listening yourself),
403 on a Host or Origin that is not this loopback server
(DNS rebinding), or on a `Sec-Fetch-Site` other than `same-origin`/`none`
(another localhost port is `same-site`, and is refused); 401 without a valid
token. The first `GET ?token=` sets an `HttpOnly; SameSite=Strict` cookie
holding a fresh random session id (never the token itself, since cookies are
sent to every localhost port) and redirects to the same path without the
token (leading slashes collapsed, so it cannot become `//other.host`).
Cookie-authenticated requests other than GET/HEAD also need a matching
`Origin`. API clients send `Authorization: Bearer`; `browserSessions: false`
makes a server Bearer-only. `assertLoopbackBind` refuses `0.0.0.0`/`::`/LAN
addresses (and malformed ones such as `127.999.0.1`) unless
`allowRemote: true`, which emits a warning.

## Helper installs

The policy installs and uninstalls only the packages it is given as its own, and only after the
pinned checksum matches. There is no opt-in: the driver is part of apollo-run.

```ts
const policy = new InstallPolicy({ ownPackages: ['dev.apollo.driver'] });
await policy.installVerified({ packageId, file, sha256: PINNED }, (f) => runChecked('adb', ['-s', serial, 'install', '-r', f]));
policy.assertMayUninstall(pkg); // throws for anything that is not ours
```

## Lint rules

`eslint.config.mjs` rejects, and `src/lint.test.ts` proves it:

- `exec`/`execSync` imports, bare `exec(`/`execSync(` calls, `cp.exec(`,
  `*.execSync(`, `require('child_process').exec`;
- any `shell` property that is not literally `false`;
- spawning a shell interpreter directly, by name, path or template literal
  (`spawn('sh', ...)`, `spawn('/bin/sh', ...)`, ``spawn(`sh`)``, `run('bash', ...)`,
  `execFile('cmd.exe', ...)`) or through a wrapper (`spawn('env', ['sh', '-c', ...])`,
  `nohup`, `xargs`, `sudo`, ...);
- computed option keys in a spawn call (`spawn(f, a, { [k]: true })`);
- interpolated strings after `'shell'` in an adb argument list
  (``execFile('adb', ['shell', `monkey -p ${p}`])``, `'x' + p`): build them with `AdbShellPolicy`;
- `dangerouslySetInnerHTML` (JSX attribute, object key, member access),
  `innerHTML`/`outerHTML` assignment, `insertAdjacentHTML`, `document.write`;
- `eval`, `new Function`, string `setTimeout`.

Limits: the rules are syntactic. They do not follow aliases (`const e = cp.exec; e(...)`),
computed keys outside a spawn call (`const o = { [k]: true }`), a shell name held in a variable, or an
`exec` method on an object not named like `child_process`. Review still
matters; the rules catch the common spellings.
