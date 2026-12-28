import { z } from 'zod';

/** The most retries a test may ask for (`retries:` in a test, `--retries` on the CLI). */
export const MAX_RETRIES = 10;

/** Platforms a test can target. */
export const Platform = z.enum(['android', 'ios']);
export type Platform = z.infer<typeof Platform>;

/** A scalar value that YAML authors may write unquoted (`count: 3`, `admin: true`). */
export const Scalar = z.union([z.string(), z.number(), z.boolean()]);
export type Scalar = z.infer<typeof Scalar>;

/** `app_in_foreground`: one app id, or one per platform where the builds differ. */
export const ForegroundApp = z.union([
  z.string(),
  z.strictObject({ android: z.string().optional(), ios: z.string().optional() })
    .refine((a) => a.android !== undefined || a.ios !== undefined, 'app_in_foreground needs android, ios or both'),
], { error: 'app_in_foreground must be an app id or {android: <id>, ios: <id>}' });
export type ForegroundApp = z.infer<typeof ForegroundApp>;

/** Deterministic checks the runner evaluates without an LLM. */
export const Assertion = z.union([
  z.strictObject({ visible: z.string() }),
  z.strictObject({ not_visible: z.string() }),
  z.strictObject({ text_equals: z.strictObject({ target: z.string(), value: z.string() }) }),
  z.strictObject({ app_in_foreground: ForegroundApp }),
  z.strictObject({ checked: z.string() }),
  z.strictObject({ unchecked: z.string() }),
  z.strictObject({ enabled: z.string() }),
  z.strictObject({ disabled: z.string() }),
], { error: 'assert must be one of: visible, not_visible, text_equals {target, value}, app_in_foreground, checked, unchecked, enabled, disabled' });
export type Assertion = z.infer<typeof Assertion>;

/** The selector an assertion reads; undefined for `app_in_foreground`. */
export function assertionSelector(a: Assertion): string | undefined {
  if ('app_in_foreground' in a) return undefined;
  if ('text_equals' in a) return a.text_equals.target;
  return Object.values(a)[0] as string;
}

/** A device role in a multi-device test (`devices:` keys, `on:` values). */
export const RoleName = z.string().regex(/^[a-z][a-z0-9_-]*$/, 'role names start with a lowercase letter and use a-z, 0-9, _ and -');
export type RoleName = z.infer<typeof RoleName>;

/** One device role of a multi-device test. */
export const DeviceRole = z.strictObject({ platform: Platform.optional() });
export type DeviceRole = z.infer<typeof DeviceRole>;

/**
 * What every object step takes: `on: <role>`, the device it runs on in a test that declares
 * `devices:`, and `platform:`, the one platform it runs on.
 */
const On = { on: RoleName.optional(), platform: Platform.optional() };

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

/** A runtime secret name (`save_as:`), read later as `${secrets.<name>}`. */
const RuntimeSecretName = z.string().regex(/^[A-Za-z0-9_-]+$/, 'save_as names use letters, digits, _ and -');

/** Emulator console link presets (`device: {network: {speed, delay}}`). */
export const NETWORK_SPEEDS = ['gsm', 'hscsd', 'gprs', 'edge', 'umts', 'hsdpa', 'lte', 'evdo', 'full'] as const;
export const NETWORK_DELAYS = ['gprs', 'edge', 'umts', 'none'] as const;

const NetworkMode = z.enum(['offline', 'online']);

/** `otp: {totp: <secret name>, save_as}`: an RFC 6238 code from a base32 seed held as a secret. */
const TotpOtp = z.strictObject({
  totp: z.string().regex(/^[A-Za-z0-9_-]+$/, 'totp names the secret holding the base32 seed, e.g. totp: login_seed'),
  digits: z.number().int().min(6).max(8).optional(),
  period: z.number().int().min(1).max(300).optional(),
  algorithm: z.enum(['SHA1', 'SHA256', 'SHA512']).optional(),
  save_as: RuntimeSecretName,
});

/** `otp: {email: {inbox, ...}, save_as}`: the newest matching code from an `inboxes:` entry of the env file. */
const EmailOtp = z.strictObject({
  email: z.strictObject({
    inbox: z.string().min(1),
    to: z.string().min(1).optional(),
    subject: z.string().min(1).optional(),
    /** A regular expression; its first capture group (or the whole match) is the code. Default: the first 4-8 digit run. */
    pattern: z.string().min(1).optional(),
    timeout_s: z.number().positive().max(600).optional(),
  }),
  save_as: RuntimeSecretName,
});

/**
 * One deterministic device action, run without the model. Exactly one key; `push` and `image`
 * are only available here (the model never chooses them).
 */
export const DeviceAction = z.strictObject({
  biometric: z.enum(['enroll', 'match', 'no_match']).optional(),
  network: z.union([
    NetworkMode,
    z.strictObject({ mode: NetworkMode.optional(), speed: z.enum(NETWORK_SPEEDS).optional(), delay: z.enum(NETWORK_DELAYS).optional() })
      .refine((n) => n.mode !== undefined || n.speed !== undefined || n.delay !== undefined, 'network needs mode, speed or delay'),
  ], { error: 'network must be offline, online or {mode?, speed?, delay?}' }).optional(),
  push: z.strictObject({
    title: z.string(),
    body: z.string(),
    data: z.record(z.string(), Scalar).optional(),
    android_action: z.string().min(1).optional(),
  }).optional(),
  image: z.strictObject({ file: z.string().min(1), to: z.enum(['camera', 'gallery']) }).optional(),
  otp: z.union([TotpOtp, EmailOtp], { error: 'otp must be {totp: <secret>, save_as} or {email: {inbox, ...}, save_as}' }).optional(),
}).superRefine((d, ctx) => {
  const keys = Object.entries(d).filter(([, v]) => v !== undefined).map(([k]) => k);
  if (keys.length !== 1) {
    ctx.addIssue({ code: 'custom', message: keys.length === 0
      ? 'device needs one of: biometric, network, push, image, otp'
      : `device takes exactly one action, got ${keys.join(' and ')}; split it into one step per action` });
  }
});
export type DeviceAction = z.infer<typeof DeviceAction>;

/** `{device: {...}}`: a deterministic device action (biometrics, network, push, image, one-time code). */
export const DeviceStep = z.strictObject({ ...On, device: DeviceAction }).describe('Deterministic device action, no model');
export type DeviceStep = z.infer<typeof DeviceStep>;

export const Step = z.union([
  z.string().min(1).describe('Natural-language step for the agent'),
  DoStep,
  AssertStep,
  RememberStep,
  DeviceStep,
  FlowCall,
], { error: 'a step must be text, {do: ...}, {assert: ...}, {remember: {as, text_of}}, {device: {...}} or {flow: <name>, with: {...}}, each object optionally with on: <role>' });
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
  /** Keep the agent in the app under test: outside it, only relaunching the app is allowed and no step passes. Default false. */
  stay_in_app: z.boolean().optional(),
  retries: z.number().int().min(0).max(MAX_RETRIES, { error: `retries must be at most ${MAX_RETRIES}` }).default(0),
  /** How long `assert:` and `remember` steps wait. */
  assert_timeout_s: z.number().positive().max(600).optional(),
  /** The time teardown may take, in place of the run's default. */
  teardown_timeout_s: z.number().positive().max(600).optional(),
  /** What teardown may spend, in place of the test's `max_cost_usd`. */
  teardown_max_cost_usd: z.number().positive().optional(),
  /** Device actions each step may take, in place of the run's default; `max_actions` still bounds the test. */
  max_actions_per_step: z.number().int().positive().optional(),
  setup: z.array(Step).default([]),
  steps: z.array(Step).min(1),
  expected_state: z.array(Expectation).default([]),
  teardown: z.array(Step).default([]),
});
export type TestCase = z.infer<typeof TestCase>;

/** A reusable flow file (`.apollo/flows/<name>.yaml`). */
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
  /**
   * The build's debug symbols per platform, relative to the env file: Android the R8 / ProGuard
   * `mapping.txt`, iOS the `<App>.app.dSYM` directory. Crashes the host agent's `logs` returns are
   * mapped back to source with them. Optional: without it they are looked for next to `app_file`.
   */
  symbols: z.strictObject({ android: z.string().min(1).optional(), ios: z.string().min(1).optional() }).default({}),
  variables: z.record(z.string(), Scalar).default({}),
  /** Values are `${ENV_VAR}` references. They never reach a prompt; the agent sees placeholders. */
  secrets: z
    .record(z.string().regex(/^[A-Za-z0-9_-]+$/), z.string().regex(ENV_REFERENCE, 'must be exactly ${ENV_VAR}'))
    .default({}),
  /**
   * Email inboxes for `device: {otp: {email: {inbox: <key>}}}`. Keys and passwords must be
   * `${secrets.<name>}` references; the inbox client checks each provider's settings.
   */
  inboxes: z.record(z.string().regex(/^[A-Za-z0-9_-]+$/, 'inbox names use letters, digits, _ and -'), z.strictObject({
    provider: z.enum(['mailpit', 'mailosaur']),
    url: z.string().url().optional(),
    server: z.string().min(1).optional(),
    api_key: z.string().regex(/^\$\{secrets\.[A-Za-z0-9_-]+\}$/, 'api_key must be a ${secrets.<name>} reference').optional(),
    username: z.string().min(1).optional(),
    password: z.string().regex(/^\$\{secrets\.[A-Za-z0-9_-]+\}$/, 'password must be a ${secrets.<name>} reference').optional(),
  })).default({}),
});
export type EnvFile = z.infer<typeof EnvFile>;

/** A suite file (`.apollo/suites/<name>.yaml`). */
export const SuiteFile = z.strictObject({
  name: z.string().trim().min(1),
  description: z.string().optional(),
  /** Test files: paths or globs relative to the tests directory. */
  tests: z.array(z.string().min(1)).min(1),
  tags: z.array(z.string().min(1)).default([]),
  exclude_tags: z.array(z.string().min(1)).default([]),
});
export type SuiteFile = z.infer<typeof SuiteFile>;

/** The part of `apollo.config.yaml` this package reads. Other sections belong to other packages. */
/** `null` (an empty `tests:` line) means the default, like leaving the key out. */
export const WorkspacePaths = z.strictObject({
  tests: z.string().min(1).nullish(),
  flows: z.string().min(1).nullish(),
  env: z.string().min(1).nullish(),
  suites: z.string().min(1).nullish(),
});
export type WorkspacePaths = z.infer<typeof WorkspacePaths>;
