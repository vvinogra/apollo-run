# @appolo/security

Security primitives every other appolo-run package uses. No runtime
dependencies. Threat model and reporting: [SECURITY.md](../../SECURITY.md).

| Module | Exports | Fixes |
| --- | --- | --- |
| `process.ts` | `run`, `runChecked`, `RunOptions`, `RunResult` | artemis #55, #99, #139; finalrun #158 |
| `adb-policy.ts` | `AdbShellPolicy`, `assertAllowedAdbShell`, `adbShellArgs`, `CommandNotAllowed`, `isPackageName`, `assertPackageName`, `assertDeepLink`, `quoteForDeviceShell` | artemis #55, #259 |
| `paths.ts` | `safeJoin`, `runDir`, `assertRunId`, `assertEnvName`, `assertSafeRelativePath`, `PathEscapeError` | finalrun #129 |
| `escape.ts` | `escapeHtml`, `sanitizeForTerminal` | finalrun #129 |
| `redact.ts` | `redact`, `createRedactor`, `REDACTED` | secrets in logs |
| `http-auth.ts` | `createLocalAuth`, `assertLoopbackBind`, `listenLocal` | artemis unauthenticated console/API |
| `integrity.ts` | `verifySha256`, `sha256File`, `InstallPolicy`, `hasInstallConsent`, `IntegrityError`, `ConsentRequired` | artemis #119, Maestro uninstall |

## Running processes

```ts
import { run, runChecked } from '@appolo/security';
const { code, stdout, truncated, timedOut } = await run('adb', ['-s', serial, 'devices'], { timeoutMs: 10_000, signal });
```

Arguments are an array; there is never a shell. NUL bytes and non-strings
throw `TypeError` before spawning. `maxOutputBytes` (default 16 MiB) caps each
stream; `signal` kills the child and rejects with `AbortError`; `timeoutMs`
kills it and resolves with `timedOut: true` (`runChecked` rejects).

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
root. Limit: a symlink planted between the check and the open is not caught.

## Escaping and redaction

`escapeHtml` escapes `& < > " ' \``. `sanitizeForTerminal` removes ANSI
CSI/OSC/DCS sequences, C0/C1 control characters (keeps `\n` and `\t`; `\r`
is removed), and bidi overrides. `redact(text, secrets)` replaces each
secret of 3+ characters, longest first, including its URL-encoded forms.

## Local HTTP

```ts
const auth = createLocalAuth();
const server = createServer((req, res) => { if (!auth.guard(req, res)) return; /* ... */ });
const { url } = await listenLocal(server, { auth }); // 127.0.0.1, random port
console.log(auth.urlFor(url)); // http://127.0.0.1:PORT/?token=...
```

`guard` answers 403 on a Host or Origin that is not this loopback server
(DNS rebinding) or a cross-site fetch, 401 without a valid token, and on the
first `GET ?token=` sets an `HttpOnly; SameSite=Strict` cookie and redirects
to the same URL without the token. API clients send `Authorization: Bearer`.
`assertLoopbackBind` refuses `0.0.0.0`/`::`/LAN addresses unless
`allowRemote: true`, which emits a warning.

## Helper installs

```ts
const policy = new InstallPolicy({ ownPackages: ['dev.appolo.driver'], config, cliFlag: argv.allowHelperInstall });
await policy.installVerified({ packageId, file, sha256: PINNED }, (f) => runChecked('adb', ['-s', serial, 'install', '-r', f]));
policy.assertMayUninstall(pkg); // throws for anything that is not ours
```

## Lint rules

`eslint.config.mjs` rejects, and `src/lint.test.ts` proves it:

- `exec`/`execSync` imports, bare `exec(`/`execSync(` calls, `cp.exec(`,
  `*.execSync(`, `require('child_process').exec`;
- any `shell` property that is not literally `false`;
- spawning a shell interpreter directly (`spawn('sh', ...)`, `run('bash', ...)`, `execFile('cmd.exe', ...)`);
- `dangerouslySetInnerHTML` (JSX attribute, object key, member access),
  `innerHTML`/`outerHTML` assignment, `insertAdjacentHTML`, `document.write`;
- `eval`, `new Function`, string `setTimeout`.

Limits: the rules are syntactic. They do not follow aliases (`const e = cp.exec; e(...)`),
computed keys (`{ [k]: true }`), a shell name held in a variable, or an
`exec` method on an object not named like `child_process`. Review still
matters; the rules catch the common spellings.
