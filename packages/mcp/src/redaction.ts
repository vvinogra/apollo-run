import { createRedactor } from '@appolo/security';

/** Env var names that hold credentials: provider API keys, tokens, passwords. */
export const SECRET_ENV_NAME = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i;

/** Shorter values are not masked: `1` or `true` would turn every number or boolean into `***`. */
export const MIN_ENV_SECRET_LENGTH = 8;

/**
 * A redactor for the values of credential-like env vars (`OPENAI_API_KEY`, `GITHUB_TOKEN`, ...).
 * The server never reads these values into a result; this masks them in tool error messages and
 * diagnostics in case a dependency's error text quotes one.
 */
export function envSecretRedactor(env: Readonly<Record<string, string | undefined>>): (text: string) => string {
  const secrets = Object.entries(env)
    .filter(([name, value]) => SECRET_ENV_NAME.test(name) && typeof value === 'string' && value.length >= MIN_ENV_SECRET_LENGTH)
    .map(([, value]) => value);
  return createRedactor(secrets);
}
