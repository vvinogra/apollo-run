/**
 * Tool errors with a code. A failed tool call's text starts with one code from TOOL_ERROR_CODES and
 * a colon (`busy: host session h1 is busy ...`), so an agent can tell what to do without parsing the
 * message: wait and retry (`busy`), fix the call (`invalid`, `not_found`), ask the user
 * (`not_allowed`, `no_device`, `unavailable`), or read the message (`refused`, `failed`).
 */
export const TOOL_ERROR_CODES = [
  /** An argument is wrong for this call (beyond its schema): an index not listed, rules that do not parse. */
  'invalid',
  /** The session, run, step or file named does not exist (or has ended). */
  'not_found',
  /** The user's opt-ins (`allow:` in the user-level config) or limits refuse it. */
  'not_allowed',
  /** Something else holds what the call needs: another call of the session, a run, a lease. Retry later. */
  'busy',
  /** No device fits: none connected, none of that platform, or the one named is not there. */
  'no_device',
  /** The machine or device cannot do it: not supported, a tool missing, the server shutting down. */
  'unavailable',
  /** The call is valid but refused in the session's current state; the message says what to do first. */
  'refused',
  /** Anything else: a device, driver or file error. */
  'failed',
] as const;
export type ToolErrorCode = (typeof TOOL_ERROR_CODES)[number];

/** An error a tool throws on purpose, with its code. */
export class ToolError extends Error {
  override name = 'ToolError';
  constructor(
    readonly code: ToolErrorCode,
    message: string,
  ) {
    super(message);
  }
}

/** The code of any error a tool threw: a ToolError's own, else `failed`. */
export function errorCode(err: unknown): ToolErrorCode {
  return err instanceof ToolError ? err.code : 'failed';
}
