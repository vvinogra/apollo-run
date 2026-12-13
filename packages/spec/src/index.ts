import { z } from 'zod';

/** Deterministic checks the runner evaluates without an LLM. */
export const Assertion = z.union([
  z.object({ visible: z.string() }),
  z.object({ not_visible: z.string() }),
  z.object({ text_equals: z.object({ target: z.string(), value: z.string() }) }),
  z.object({ app_in_foreground: z.string() }),
  z.object({ checked: z.string() }),
]);

export const Step = z.union([
  z.string().describe('Natural-language step for the agent'),
  z.object({ assert: Assertion }),
  z.object({ flow: z.string(), with: z.record(z.string(), z.string()).optional() }).describe('Reusable sub-flow'),
]);

export const TestCase = z.object({
  name: z.string(),
  description: z.string().optional(),
  tags: z.array(z.string()).default([]),
  platforms: z.array(z.enum(['android', 'ios'])).optional(),
  params: z.array(z.record(z.string(), z.string())).optional().describe('Data-driven: one run per row'),
  timeout_s: z.number().positive().optional(),
  max_cost_usd: z.number().positive().optional(),
  retries: z.number().int().min(0).default(0),
  setup: z.array(Step).default([]),
  steps: z.array(Step).min(1),
  expected_state: z.array(z.union([z.string(), z.object({ assert: Assertion })])).default([]),
  teardown: z.array(Step).default([]),
});
export type TestCase = z.infer<typeof TestCase>;

export const EnvFile = z.object({
  app: z.object({ android: z.string().optional(), ios: z.string().optional() }),
  variables: z.record(z.string(), z.string()).default({}),
  /** Values are `${ENV_VAR}` references. They never reach a prompt; the agent sees placeholders. */
  secrets: z.record(z.string(), z.string()).default({}),
});
export type EnvFile = z.infer<typeof EnvFile>;
