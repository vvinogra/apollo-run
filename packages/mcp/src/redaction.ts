import { REDACTED, redact } from '@appolo/security';

/**
 * Env var names that hold credentials: API keys, tokens, secrets, passwords and passphrases
 * (`PASS`, `MYSQL_PWD`), auth values (`HTTP_AUTHORIZATION`, `NPM_AUTH`), session ids and cookies,
 * private keys, DSNs (`SENTRY_DSN`), credentials files and personal access tokens (`GITHUB_PAT`;
 * `_PATH` is not one). `AUTHOR` (`GIT_AUTHOR_NAME`) is a name, not a credential.
 */
export const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASS|PWD|AUTH(?!ORS?(?:_|$))|SESSION|COOKIE|PRIVATE|CREDENTIAL|DSN|(?:^|_)PAT(?:_|$)/i;

/** Names `SECRET_ENV_NAME` matches that are not credentials: the shell's working directories. */
export const NOT_SECRET_ENV_NAMES: ReadonlySet<string> = new Set(['PWD', 'OLDPWD']);

/** Shorter values are not masked: `1` or `true` would turn every number or boolean into `***`. */
export const MIN_ENV_SECRET_LENGTH = 8;

/**
 * `scheme://user:password@` in free text. The password runs to the last `@` before the host
 * (as URL parsers read it), so an unencoded `@` in a password does not leave its tail visible.
 */
const URL_CREDENTIALS = /\b([a-z][a-z0-9+.-]*:\/\/)([^\s/?#@:]*):([^\s/?#]+)@/gi;

/** Masks secret values in text. Callable, so it fits wherever a `(text) => string` is expected. */
export interface Redactor {
  (text: string): string;
  /**
   * Mask these values too from now on, e.g. secrets a tool loads from a workspace's secrets file.
   * Values shorter than 3 characters are ignored (`@appolo/security` `MIN_SECRET_LENGTH`).
   */
  add(...secrets: readonly string[]): void;
}

/**
 * A redactor for the given secret values, their encoded forms (`@appolo/security` `redact`) and,
 * in any text, the password of a `scheme://user:password@host` URL.
 */
export function secretRedactor(secrets: Iterable<string> = []): Redactor {
  const known = new Set<string>();
  const redactor = ((text: string): string => maskUrlPasswords(redact(text, known))) as Redactor;
  redactor.add = (...values) => {
    for (const value of values) if (typeof value === 'string' && value !== '') known.add(value);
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
    if (isSecretEnvName(name) && value.length >= MIN_ENV_SECRET_LENGTH) secrets.push(value);
    for (const password of urlPasswords(value)) if (password.length >= MIN_ENV_SECRET_LENGTH) secrets.push(password);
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
