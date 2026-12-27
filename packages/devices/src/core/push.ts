import { MAX_PUSH_PAYLOAD_BYTES, apnsPayloadJson, pushContentProblem, type PushContent } from '@apollo-run/security';
import { DriverActionError } from '../types.js';

export { MAX_PUSH_PAYLOAD_BYTES };
export type { PushContent };

/** Throws before any command runs when a push cannot be sent (`pushContentProblem`). */
export function assertPushContent(p: PushContent): void {
  const problem = pushContentProblem(p);
  if (problem) throw new DriverActionError('send_push', problem);
}

/** The APNs JSON `simctl push` reads, within APNs' size limit. */
export function apnsPayload(p: PushContent): string {
  const json = apnsPayloadJson(p);
  if (Buffer.byteLength(json) > MAX_PUSH_PAYLOAD_BYTES) {
    throw new DriverActionError('send_push', `payload is ${Buffer.byteLength(json)} bytes; APNs allows ${MAX_PUSH_PAYLOAD_BYTES}`);
  }
  return json;
}
