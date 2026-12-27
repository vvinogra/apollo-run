/**
 * What a push notification may hold. The drivers check it before any command runs, and the test
 * loader checks it before a device is leased, so the two cannot drift.
 */

/** APNs payload limit for a regular notification. */
export const MAX_PUSH_PAYLOAD_BYTES = 4096;
const MAX_TEXT = 1024;
const MAX_DATA_ENTRIES = 30;
const DATA_KEY_RE = /^[a-zA-Z_][\w.]{0,127}$/;
/** Keys a data entry may not take: they are the notification itself. */
const RESERVED_KEYS = new Set(['aps', 'title', 'body']);
const ACTION_RE = /^[a-zA-Z]\w*(\.[a-zA-Z_]\w*)+$/;

export interface PushContent { title: string; body: string; data?: Record<string, string>; androidAction?: string }

/**
 * Why `p` cannot be sent, or undefined: a one-line title and body (at most 1024 characters, no
 * control characters), data keys like Android extra keys (not `aps`, `title` or `body`), one-line
 * string values, at most 30 entries, and an Android broadcast action that looks like an intent
 * action.
 */
export function pushContentProblem(p: PushContent): string | undefined {
  const line = (what: string, v: unknown, allowEmpty = false): string | undefined =>
    // eslint-disable-next-line no-control-regex -- matching control characters is the point
    typeof v !== 'string' || (!allowEmpty && v.trim().length === 0) || v.length > MAX_TEXT || /[\x00-\x1f\x7f\u0080-\u009f\u2028\u2029]/.test(v)
      ? `${what} must be one line of 1-${MAX_TEXT} characters`
      : undefined;
  const text = line('title', p.title) ?? line('body', p.body);
  if (text) return text;
  for (const [k, v] of Object.entries(p.data ?? {})) {
    if (!DATA_KEY_RE.test(k) || RESERVED_KEYS.has(k)) return `invalid data key ${JSON.stringify(k)}`;
    const bad = line(`data.${k}`, v, true);
    if (bad) return bad;
  }
  if (Object.keys(p.data ?? {}).length > MAX_DATA_ENTRIES) return `at most ${MAX_DATA_ENTRIES} data entries`;
  if (p.androidAction !== undefined && !ACTION_RE.test(p.androidAction)) {
    return `invalid Android broadcast action ${JSON.stringify(p.androidAction)}`;
  }
  return undefined;
}

/** The APNs JSON of a push: alert title and body under `aps`, data keys beside it. */
export function apnsPayloadJson(p: PushContent): string {
  return JSON.stringify({ aps: { alert: { title: p.title, body: p.body }, sound: 'default' }, ...(p.data ?? {}) });
}
