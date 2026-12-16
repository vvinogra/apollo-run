import { REDACTED, redactForms, secretForms } from '@apollo-run/security';

/**
 * Env var names that hold credentials: API keys, tokens, secrets, passwords and passphrases
 * (`PASS`, `MYSQL_PWD`), auth values (`HTTP_AUTHORIZATION`, `NPM_AUTH`), session ids and cookies,
 * private keys, DSNs (`SENTRY_DSN`), credentials files and personal access tokens (`GITHUB_PAT`;
 * `_PATH` is not one). `AUTHOR` (`GIT_AUTHOR_NAME`) is a name, not a credential, and
 * `GIT_CONFIG_KEY_<n>` holds a git config key name (`user.name`), not a key.
 */
export const SECRET_ENV_NAME =
  /KEY(?<!^GIT_CONFIG_KEY(?=_\d+$))|TOKEN|SECRET|PASS|PWD|AUTH(?!ORS?(?:_|$))|SESSION|COOKIE|PRIVATE|CREDENTIAL|DSN|(?:^|_)PAT(?:_|$)/i;

/** Names `SECRET_ENV_NAME` matches that are not credentials: the shell's working directories. */
export const NOT_SECRET_ENV_NAMES: ReadonlySet<string> = new Set(['PWD', 'OLDPWD']);

/**
 * Shorter secret values are not masked: `1`, `true` or a short word would turn every such number,
 * boolean or word into `***`. (A URL's password is masked inside the URL whatever its length.)
 */
export const MIN_SECRET_VALUE_LENGTH = 8;

/**
 * `scheme://user:password@` in free text. The password runs to the last `@` of the same URL (as
 * URL parsers read it), so an unencoded `@` in a password does not leave its tail visible. It never
 * runs across whitespace, `/`, `"` or `,`, so it stops inside its own URL, also in JSON or a list
 * (`{"url":"https://u:p@h","mail":"a@b.c"}` keeps `a@b.c`).
 *
 * Linear in the text, which a tool or a dependency controls. A match starts only where a run of
 * scheme characters (`[a-z0-9+.-]`) starts, and the run's leading digits and `+.-` are matched
 * without backtracking into the scheme (`...https://` and `1.2-https://` are masked, the prefix kept).
 * A `\b` there would start a scan to the end of the run at every word in it: quadratic, seconds for
 * `com.example.` repeated over 240 KB. Each part after `://` stops at the next `/`, so the parts of
 * different URLs never overlap.
 */
const URL_CREDENTIALS = /(?<![a-z0-9+.-])([0-9+.-]*[a-z][a-z0-9+.-]*:\/\/)([^\s/?#@:]*):([^\s/?#",]+)@/gi;

/** Masks secret values in text. Callable, so it fits wherever a `(text) => string` is expected. */
export interface Redactor {
  (text: string): string;
  /**
   * Mask these values too from now on, e.g. secrets a tool loads from a workspace's secrets file.
   * Values shorter than `MIN_SECRET_VALUE_LENGTH` (8) characters are ignored.
   */
  add(...secrets: readonly string[]): void;
}

/**
 * A redactor for the given secret values (8 characters or more), their encoded forms
 * (`@apollo-run/security` `secretForms`) and, in any text, the password of a `scheme://user:password@host`
 * URL. The encoded forms are computed when a secret is added, not for every text.
 */
export function secretRedactor(secrets: Iterable<string> = []): Redactor {
  const known = new Set<string>();
  let forms: readonly string[] = [];
  const redactor = ((text: string): string => maskUrlPasswords(redactForms(text, forms))) as Redactor;
  redactor.add = (...values) => {
    const before = known.size;
    for (const value of values) if (typeof value === 'string' && value.length >= MIN_SECRET_VALUE_LENGTH) known.add(value);
    if (known.size !== before) forms = secretForms(known);
  };
  redactor.add(...secrets);
  return redactor;
}

/**
 * A redactor for the values of credential-like env vars (`OPENAI_API_KEY`, `GITHUB_TOKEN`, ...) and
 * for passwords inside URL values of any env var (`DATABASE_URL=postgres://app:pw@db/app`). The
 * server never reads these values into a result; this masks them in tool results, error messages
 * and diagnostics in case a dependency's text quotes one.
 */
export function envSecretRedactor(env: Readonly<Record<string, string | undefined>>): Redactor {
  const secrets: string[] = [];
  for (const [name, value] of Object.entries(env)) {
    if (typeof value !== 'string') continue;
    if (isSecretEnvName(name)) secrets.push(value);
    secrets.push(...urlPasswords(value));
  }
  return secretRedactor(secrets);
}

/** Whether an env var with this name holds a credential (`SECRET_ENV_NAME`, minus `PWD`/`OLDPWD`). */
export function isSecretEnvName(name: string): boolean {
  return SECRET_ENV_NAME.test(name) && !NOT_SECRET_ENV_NAMES.has(name.toUpperCase());
}

/** The passwords of `scheme://user:password@` URLs in `value`, as written and percent-decoded. */
function urlPasswords(value: string): string[] {
  const out: string[] = [];
  for (const match of value.matchAll(URL_CREDENTIALS)) {
    const raw = match[3] ?? '';
    out.push(raw);
    try {
      const decoded = decodeURIComponent(raw);
      if (decoded !== raw) out.push(decoded);
    } catch {
      // Not valid percent-encoding: the raw form is all there is.
    }
  }
  return out;
}

function maskUrlPasswords(text: string): string {
  return text.replace(URL_CREDENTIALS, (_match, scheme: string, user: string) => `${scheme}${user}:${REDACTED}@`);
}
