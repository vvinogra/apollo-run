import { DriverActionError } from '../types.js';

/** APNs payload limit for a regular notification. */
export const MAX_PUSH_PAYLOAD_BYTES = 4096;
const MAX_TEXT = 1024;
const DATA_KEY_RE = /^[a-zA-Z_][\w.]{0,127}$/;
/** Keys a data entry may not take: they are the notification itself. */
const RESERVED_KEYS = new Set(['aps', 'title', 'body']);
const ACTION_RE = /^[a-zA-Z]\w*(\.[a-zA-Z_]\w*)+$/;

export interface PushContent { title: string; body: string; data?: Record<string, string>; androidAction?: string }

/**
 * Checks a push before any command runs: one-line title and body (at most 1024 characters, no
 * control characters), data keys like Android extra keys (not `aps`, `title` or `body`), string
 * values, and an Android broadcast action that looks like an intent action.
 */
export function assertPushContent(p: PushContent): void {
  const line = (what: string, v: unknown, allowEmpty = false): void => {
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    if (typeof v !== 'string' || (!allowEmpty && v.trim().length === 0) || v.length > MAX_TEXT || /[\x00-\x1f\x7f\u0080-\u009f\u2028\u2029]/.test(v)) {
      throw new DriverActionError('send_push', `${what} must be one line of 1-${MAX_TEXT} characters`);
    }
  };
  line('title', p.title);
  line('body', p.body);
  for (const [k, v] of Object.entries(p.data ?? {})) {
    if (!DATA_KEY_RE.test(k) || RESERVED_KEYS.has(k)) throw new DriverActionError('send_push', `invalid data key ${JSON.stringify(k)}`);
    line(`data.${k}`, v, true);
  }
  if (Object.keys(p.data ?? {}).length > 30) throw new DriverActionError('send_push', 'at most 30 data entries');
  if (p.androidAction !== undefined && !ACTION_RE.test(p.androidAction)) {
    throw new DriverActionError('send_push', `invalid Android broadcast action ${JSON.stringify(p.androidAction)}`);
  }
}

/** The APNs JSON `simctl push` reads: alert title and body under `aps`, data keys beside it. */
export function apnsPayload(p: PushContent): string {
  const json = JSON.stringify({ aps: { alert: { title: p.title, body: p.body }, sound: 'default' }, ...(p.data ?? {}) });
  if (Buffer.byteLength(json) > MAX_PUSH_PAYLOAD_BYTES) {
    throw new DriverActionError('send_push', `payload is ${Buffer.byteLength(json)} bytes; APNs allows ${MAX_PUSH_PAYLOAD_BYTES}`);
  }
  return json;
}
