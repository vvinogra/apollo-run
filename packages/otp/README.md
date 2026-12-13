# @appolo/otp

One-time codes for tests: RFC 6238 TOTP and email inboxes (Mailpit, Mailosaur).
No runtime dependencies (`node:crypto` and global `fetch`). Used by the
`device: { otp: ... }` step (OpenSpec change `add-environment-actions`).

| Module | Exports |
| --- | --- |
| `totp.ts` | `totp`, `freshTotp`, `hotp`, `base32Decode`, `totpRemainingMs`, `TotpOptions`, `FreshTotpOptions`, `TotpAlgorithm` |
| `inbox.ts` | `InboxProvider`, `WaitForCodeOptions`, `InboxCode`, `OtpTimeoutError`, `OtpInboxError`, `DEFAULT_CODE_PATTERN`, `extractCode`, `codeFromBodies`, `htmlToText` |
| `mailpit.ts` | `MailpitInbox`, `mailpitQuery` |
| `mailosaur.ts` | `MailosaurInbox` |
| `config.ts` | `createInbox`, `InboxConfig`, `ResolveSecret` |

## TOTP

```ts
import { totp, freshTotp } from '@appolo/otp';
totp('JBSW Y3DP EHPK 3PXP');                                   // 6 digits, 30 s, SHA1
totp(seed, { digits: 8, algorithm: 'SHA512', now: () => t });
await freshTotp(seed, { signal });                              // waits for the next period if < 5 s are left
```

The seed is RFC 4648 base32: whitespace is ignored, case does not matter and
`=` padding is optional (only at the end). Any other character throws; errors
give the position, never the seed. `digits` is 6 to 8. Tested against the
RFC 6238 Appendix B and RFC 4226 Appendix D vectors.

## Inboxes

```ts
const inbox = createInbox(env.inboxes.staging, (name) => vault.resolve(`\${secrets.${name}}`), { name: 'staging' });
const { code, messageId } = await inbox.waitForCode({ to, subject, since: stepStart, timeoutMs: 60_000, signal });
```

Env file config: `{ provider: mailpit, url, username?, password? }` or
`{ provider: mailosaur, server, api_key, url? }`. `api_key` and `password` must
be `${secrets.<name>}` references, read only through the callback; a literal
value is refused (without echoing it). URLs must be http or https with no
credentials, query or fragment.

- **Mailpit**: `GET {url}/api/v1/search?query=to:<to> subject:"<subject>"`
  (`/api/v1/messages` with no terms), keeps messages with `Created >= since`,
  newest first, then `GET {url}/api/v1/message/{ID}` for `Text`/`HTML`. Polls
  every `pollMs` (default 1 s). Optional HTTP Basic auth.
- **Mailosaur**: `POST {url}/api/messages/await?server=<id>&receivedAfter=<iso>&timeout=<ms>`
  with `{ sentTo?, subject? }` and Basic auth `<api key>:` (empty password);
  the server waits, HTTP 204 is a timeout. Without a `pattern`, Mailosaur's
  detected `text.codes[0]` (then `html.codes[0]`) is used.

The code is the first match of `pattern` (group 1 if it has groups; default
`/\b(\d{4,8})\b/`) in the text body, falling back to the HTML body with tags
removed. A message with no code is skipped and the wait goes on.

`waitForCode` honours `signal` (rejects with its reason) and throws
`OtpTimeoutError` after `timeoutMs`; its message names the inbox
(`mailpit inbox "staging" at http://...`, `mailosaur server "qa" (abc123)`).
HTTP failures throw `OtpInboxError` with the status only. No message from this
package holds an API key, password or code, and it never logs. Tests inject
`now`/`sleep` (Mailpit) or `now` (Mailosaur) so no test sleeps for real.
