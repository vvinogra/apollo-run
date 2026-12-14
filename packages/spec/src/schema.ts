import { z } from 'zod';

/** The most retries a test may ask for (`retries:` in a test, `--retries` on the CLI). */
export const MAX_RETRIES = 10;

/** Platforms a test can target. */
export const Platform = z.enum(['android', 'ios']);
export type Platform = z.infer<typeof Platform>;

/** A scalar value that YAML authors may write unquoted (`count: 3`, `admin: true`). */
export const Scalar = z.union([z.string(), z.number(), z.boolean()]);
export type Scalar = z.infer<typeof Scalar>;

/** Deterministic checks the runner evaluates without an LLM. */
export const Assertion = z.union([
  z.strictObject({ visible: z.string() }),
  z.strictObject({ not_visible: z.string() }),
  z.strictObject({ text_equals: z.strictObject({ target: z.string(), value: z.string() }) }),
  z.strictObject({ app_in_foreground: z.string() }),
  z.strictObject({ checked: z.string() }),
], { error: 'assert must be one of: visible, not_visible, text_equals {target, value}, app_in_foreground, checked' });
export type Assertion = z.infer<typeof Assertion>;

/** A device role in a multi-device test (`devices:` keys, `on:` values). */
export const RoleName = z.string().regex(/^[a-z][a-z0-9_-]*$/, 'role names start with a lowercase letter and use a-z, 0-9, _ and -');
export type RoleName = z.infer<typeof RoleName>;

/** One device role of a multi-device test. */
export const DeviceRole = z.strictObject({ platform: Platform.optional() });
export type DeviceRole = z.infer<typeof DeviceRole>;

/** `on: <role>`: the device a step runs on, in a test that declares `devices:`. */
const On = { on: RoleName.optional() };

export const AssertStep = z.strictObject({ ...On, assert: Assertion });
export type AssertStep = z.infer<typeof AssertStep>;

export const FlowCall = z
  .strictObject({
    ...On,
    flow: z.string().min(1),
    with: z.record(z.string(), Scalar).optional(),
  })
  .describe('Reusable sub-flow');
export type FlowCall = z.infer<typeof FlowCall>;

/** A name for a value kept in a test's shared memory (`remember: {as}`, `${memory.<name>}`). */
export const MemoryName = z.string().regex(/^[A-Za-z0-9_-]+$/, 'memory names use letters, digits, _ and -');

/**
 * Read the text of the one element `text_of` matches on the step's device and keep it as
 * `${memory.<as>}` for the rest of the test attempt.
 */
export const RememberStep = z.strictObject({
  ...On,
  remember: z.strictObject({ as: MemoryName, text_of: z.string().min(1) }),
}).describe('Shared memory: keep an element\'s text for later steps');
export type RememberStep = z.infer<typeof RememberStep>;

/** A natural-language step as an object, so it can name its device: `{on: bob, do: "..."}`. */
export const DoStep = z.strictObject({ ...On, do: z.string().min(1) }).describe('Natural-language step on a device');
export type DoStep = z.infer<typeof DoStep>;

export const Step = z.union([
  z.string().min(1).describe('Natural-language step for the agent'),
  DoStep,
  AssertStep,
  RememberStep,
  FlowCall,
], { error: 'a step must be text, {do: ...}, {assert: ...}, {remember: {as, text_of}} or {flow: <name>, with: {...}}, each object optionally with on: <role>' });
export type Step = z.infer<typeof Step>;

/** One data row for a data-driven test. */
export const ParamsRow = z.record(z.string().regex(/^[A-Za-z0-9_-]+$/, 'param names use letters, digits, _ and -'), Scalar);
export type ParamsRow = z.infer<typeof ParamsRow>;

export const Expectation = z.union([z.string().min(1), AssertStep], {
  error: 'expected_state entries must be text or {assert: ...} (optionally with on: <role>)',
});
export type Expectation = z.infer<typeof Expectation>;

/** The schema of one test file. Unknown keys are rejected so typos (`retry:`) fail loudly. */
export const TestCase = z.strictObject({
  name: z.string().trim().min(1),
  description: z.string().optional(),
  tags: z.array(z.string().min(1)).default([]),
  platforms: z.array(Platform).min(1).optional(),
  /** Device roles of a multi-device test, in order; the first is the default for steps without `on:`. */
  devices: z.record(z.string(), DeviceRole)
    .superRefine((d, ctx) => {
      if (Object.keys(d).length === 0) ctx.addIssue({ code: 'custom', message: 'devices must declare at least one role' });
      for (const role of Object.keys(d)) {
        if (!RoleName.safeParse(role).success) {
          ctx.addIssue({ code: 'custom', path: [role], message: `role "${role}": role names start with a lowercase letter and use a-z, 0-9, _ and -` });
        }
      }
    })
    .optional()
    .describe('Multi-device test: role name to {platform?}'),
  params: z.array(ParamsRow).min(1).optional().describe('Data-driven: one run per row'),
  timeout_s: z.number().positive().optional(),
  max_cost_usd: z.number().positive().optional(),
  /** Device actions for the whole test (a running total across its steps); the runner clamps it by its cap. */
  max_actions: z.number().int().positive().optional(),
  retries: z.number().int().min(0).max(MAX_RETRIES, { error: `retries must be at most ${MAX_RETRIES}` }).default(0),
  setup: z.array(Step).default([]),
  steps: z.array(Step).min(1),
  expected_state: z.array(Expectation).default([]),
  teardown: z.array(Step).default([]),
});
export type TestCase = z.infer<typeof TestCase>;

/** A reusable flow file (`.appolo/flows/<name>.yaml`). */
export const FlowFile = z.strictObject({
  name: z.string().optional(),
  description: z.string().optional(),
  /** Declared inputs: a list of required names, or a map of name to default (`null` means required). */
  params: z.union([z.array(z.string().min(1)), z.record(z.string(), Scalar.nullable())]).optional(),
  steps: z.array(Step).min(1),
});
export type FlowFile = z.infer<typeof FlowFile>;

const ENV_REFERENCE = /^\$\{[A-Za-z_][A-Za-z0-9_]*\}$/;

export const EnvFile = z.strictObject({
  /** App identifiers per platform: Android package name, iOS bundle id. */
  app: z.strictObject({ android: z.string().min(1).optional(), ios: z.string().min(1).optional() }).default({}),
  /**
   * The app build under test per platform: a file (`.apk`, `.ipa`) or an `.app` bundle directory,
   * relative to the env file. Its sha256 pins the replay cache to that build; without it the CLI
   * does not read the cache.
   */
  app_file: z.strictObject({ android: z.string().min(1).optional(), ios: z.string().min(1).optional() }).default({}),
  variables: z.record(z.string(), Scalar).default({}),
  /** Values are `${ENV_VAR}` references. They never reach a prompt; the agent sees placeholders. */
  secrets: z
    .record(z.string().regex(/^[A-Za-z0-9_-]+$/), z.string().regex(ENV_REFERENCE, 'must be exactly ${ENV_VAR}'))
    .default({}),
});
export type EnvFile = z.infer<typeof EnvFile>;

/** A suite file (`.appolo/suites/<name>.yaml`). */
export const SuiteFile = z.strictObject({
  name: z.string().trim().min(1),
  description: z.string().optional(),
  /** Test files: paths or globs relative to the tests directory. */
  tests: z.array(z.string().min(1)).min(1),
  tags: z.array(z.string().min(1)).default([]),
  exclude_tags: z.array(z.string().min(1)).default([]),
});
export type SuiteFile = z.infer<typeof SuiteFile>;

/** The part of `appolo.config.yaml` this package reads. Other sections belong to other packages. */
/** `null` (an empty `tests:` line) means the default, like leaving the key out. */
export const WorkspacePaths = z.strictObject({
  tests: z.string().min(1).nullish(),
  flows: z.string().min(1).nullish(),
  env: z.string().min(1).nullish(),
  suites: z.string().min(1).nullish(),
});
export type WorkspacePaths = z.infer<typeof WorkspacePaths>;
