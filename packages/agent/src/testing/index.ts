/**
 * Test support for packages that drive the agent loop end to end: a stateful fake app behind the
 * Driver interface and a real LlmClient over scripted fake models. Import it as
 * `@apollo-run/agent/testing`; it is not part of the main `@apollo-run/agent` entry.
 */
export * from './fake-app.js';
export * from './support.js';
export type { FakeCall, FakeReply, FakeStep } from '@apollo-run/providers/testing';
