import { realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { MAX_PUSH_PAYLOAD_BYTES, apnsPayloadJson, pushContentProblem, type PushContent } from '@apollo-run/security';
import { SpecError, formatIssue, type FieldPath, type SpecIssue } from './errors.js';
import { FlowLibrary, bindFlowParams } from './flows.js';
import type { LoadedEnv } from './env.js';
import { REFERENCE_PATTERN, memoryNames, printable, substitute, unescapeLiterals, type Bindings } from './placeholders.js';
import { TestCase, assertionSelector, type Assertion, type DeviceAction, type Expectation, type Platform, type Step } from './schema.js';
import { SelectorSyntaxError, parseSelector, rolePlatforms, roleTypo } from './selector.js';
import { isWithin, testIdFromPath, toPosix, type Workspace } from './workspace.js';
import { YamlSource } from './yamlSource.js';

/** Where a compiled step came from. `flows` is the chain of flow names it was inlined through. */
export interface SourceRef {
  file: string;
  line?: number;
  flows: string[];
}

/**
 * A compiled step. `device` is the role it runs on: set on every step of a multi-device test
 * (one that declares `devices:`; steps without `on:` get the default role), never otherwise.
 * `platform` is set on a step limited to one platform (`platform:`); see testForPlatforms.
 */
export type ResolvedStep = StepBody & { platform?: Platform };

type StepBody =
  | { kind: 'action'; text: string; source: SourceRef; device?: string }
  | { kind: 'assert'; assert: Assertion; source: SourceRef; device?: string }
  /** Read the text of the one element `selector` matches and keep it as `${memory.<as>}`. */
  | { kind: 'remember'; as: string; selector: string; source: SourceRef; device?: string }
  /**
   * A deterministic device action (`device:`), run without the model. It is not part of the
   * replay cache key chain: the recorder keys only action and assert steps.
   */
  | { kind: 'device'; action: DeviceStepAction; source: SourceRef; device?: string };

/**
 * A compiled `device:` action. Text fields are substituted like step text (`${secrets.x}` stays a
 * placeholder for the runner to resolve with the test's vault). `push` goes to the env's app for
 * the device's platform. `image.file` is absolute and was checked to exist inside the workspace.
 * `saveAs` is a runtime secret of the test (`CompiledTest.runtimeSecrets`).
 */
export type DeviceStepAction =
  | { type: 'biometric'; result: 'enroll' | 'match' | 'no_match' }
  | { type: 'network'; mode?: 'offline' | 'online'; speed?: string; delay?: string }
  | { type: 'push'; title: string; body: string; data?: Record<string, string>; androidAction?: string }
  | { type: 'image'; file: string; written?: string; to: 'camera' | 'gallery' }
  | { type: 'totp'; secret: string; digits?: number; period?: number; algorithm?: 'SHA1' | 'SHA256' | 'SHA512'; saveAs: string }
  | { type: 'email_otp'; inbox: string; to?: string; subject?: string; pattern?: string; timeoutS?: number; saveAs: string };

/** A flow a case inlines: the `flow:` value that names it, and what its file calls itself. */
export interface CompiledFlow {
  flow: string;
  name?: string;
  description?: string;
}

/** A device role of a compiled multi-device test. */
export interface CompiledDevice {
  role: string;
  platform?: Platform;
}

/**
 * A runnable test case: variables and params substituted, flows inlined. Secrets are still
 * `${secrets.x}` placeholders; resolve them only when typing, with the vault scoped to this test:
 * `env.vault.forTest(test.secrets).resolve(text)`.
 */
export interface CompiledTest {
  /** Stable, unique id: the path relative to the tests dir without extension, plus `[row]` for data-driven cases. */
  id: string;
  name: string;
  file: string;
  /** Path relative to the tests directory, POSIX separators. */
  relativePath: string;
  description?: string;
  tags: string[];
  platforms?: Platform[];
  /**
   * The device roles of a multi-device test, in declaration order; the first is the default role.
   * Undefined for a one-device test (no `devices:`), whose steps carry no `device`.
   */
  devices?: CompiledDevice[];
  timeout_s?: number;
  max_cost_usd?: number;
  /** Device actions for the whole test; the runner clamps it by its cap. */
  max_actions?: number;
  /** The agent may not leave the app under test; undefined (it may) unless the test sets it. */
  stay_in_app?: true;
  retries: number;
  /** The test's own waits and per-step cap (see the schema); unset keeps the run's defaults. */
  assert_timeout_s?: number;
  teardown_timeout_s?: number;
  teardown_max_cost_usd?: number;
  max_actions_per_step?: number;
  /** The params row this case runs with, and its index in the file. */
  params?: Record<string, string>;
  paramsRow?: number;
  setup: ResolvedStep[];
  steps: ResolvedStep[];
  expected_state: ResolvedStep[];
  teardown: ResolvedStep[];
  /** The flows this case inlines, nested ones too, sorted by `flow`; undefined when it has none. */
  flows?: CompiledFlow[];
  /** Names of the secrets this case references (runtime secrets included). */
  secrets: string[];
  /** What loading found the test likely does not check (testWarnings lists them with the rest). */
  warnings?: StepWarning[];
  /**
   * Secrets this case sets itself while it runs (`save_as:` of `device: {otp}` steps), sorted;
   * undefined when it has none. Scope the vault with `vault.forTest(test.secrets, { runtime })`.
   */
  runtimeSecrets?: string[];
  /**
   * Env secrets only `device:` steps read (TOTP seeds, inbox credentials), sorted; undefined when
   * none. They are outside `secrets`, the typing scope, so no agent step can type them; the runner
   * resolves them through `vault.forTest(test.deviceSecrets)`. They must still be set to run.
   */
  deviceSecrets?: string[];
  /**
   * Names stored by this case's `remember` steps (sorted); undefined when it has none. Every
   * `${memory.x}` in the case names one of these (checked at compile time).
   */
  memory?: string[];
}

export interface CompileOptions {
  /** Provides the tests dir (for ids) and flows dir. */
  workspace?: Workspace;
  /** Overrides workspace.flowsDir; or pass a shared FlowLibrary. */
  flows?: FlowLibrary | string;
  /** Base for `relativePath` and ids. Defaults to workspace.testsDir, then the file's directory. */
  testsDir?: string;
  /** Without an env, any `${variables.x}` or `${secrets.x}` reference is an error. */
  env?: LoadedEnv;
}

/** A guard against flows that call each other in a fan-out (a -> b twice -> c twice ...). */
export const MAX_EXPANDED_STEPS = 5000;

export async function compileTestFile(file: string, options: CompileOptions = {}): Promise<CompiledTest[]> {
  return compileTestSource(await YamlSource.read(path.resolve(file)), options);
}

export async function compileTestSource(source: YamlSource, options: CompileOptions = {}): Promise<CompiledTest[]> {
  const test = source.validate(TestCase);
  const flows = resolveFlowLibrary(options);
  const testsDir = options.testsDir ?? options.workspace?.testsDir ?? path.dirname(source.file);
  const relativePath = toPosix(path.relative(testsDir, source.file));
  const baseId = testIdFromPath(relativePath);
  // The runner meters retries and teardown under `<id>#<n>` and `<id>#teardown`; a `#` in an id
  // could collide with another test's.
  if (baseId.includes('#')) {
    throw new SpecError([{ file: source.file, message: `test file path "${relativePath}" must not contain "#" (the runner reserves it in test ids); rename the file or directory` }]);
  }
  const env = options.env;

  const issues = new Map<string, SpecIssue>();
  const report = (issue: SpecIssue): void => {
    issues.set(formatIssue(issue), issue);
  };
  const secretNames = env
    ? new Set([...Object.keys(env.secretRefs), ...env.vault.names, ...env.vault.unavailableNames])
    : undefined;

  const devices = test.devices
    ? Object.entries(test.devices).map(([role, d]): CompiledDevice => ({ role, ...(d.platform ? { platform: d.platform } : {}) }))
    : undefined;
  checkDevicePlatforms(test, source, report);
  const roles = devices?.map((d) => d.role);

  const rows = rawRows(test, source, report);
  const root = options.workspace?.root ?? testsDir;
  const cases = rows.map((raw, index) => {
    // Each case gets its own set: `save_as:` names join it as their steps compile, so a later
    // `${secrets.<name>}` resolves and an earlier one is an unknown secret.
    const caseSecrets = secretNames && new Set(secretNames);
    const platforms = (device: string | undefined): readonly Platform[] => devicePlatforms({ devices, platforms: test.platforms }, { device });
    const ctx = new Expander(source, flows, report, roles, { env, root, secrets: caseSecrets, platforms });
    // Row values are substituted once, here, where they are written; `${params.x}` in a row is
    // an error. The step text then inserts them without scanning them again.
    const row = raw && Object.fromEntries(
      Object.entries(raw).map(([k, v]) => [
        k,
        ctx.text(v, ['params', index, k], {
          variables: env?.variables,
          secrets: secretNames,
          paramsLabel: 'a params row cannot use params; write the value itself',
          memory: true,
          value: true,
        }),
      ]),
    );
    const bindings: Bindings = {
      variables: env?.variables,
      secrets: caseSecrets,
      params: row,
      paramsLabel: row ? `row ${index + 1} of params` : 'the test has no params',
      memory: true,
    };
    // What listings and reports show of the row: the text its values stand for.
    const shown = row && Object.fromEntries(Object.entries(row).map(([k, v]) => [k, unescapeLiterals(v)]));
    return { index, row: shown, ctx, bindings, name: ctx.text(test.name, ['name'], { ...bindings, memory: false }) };
  });
  const names = rowNames(cases.map((c) => ({ name: c.name, row: c.row })), /\$\{params\./.test(test.name));

  const out: CompiledTest[] = [];
  for (const [i, { index, row, ctx, bindings }] of cases.entries()) {
    const setup = await ctx.steps(test.setup, ['setup'], bindings);
    const before = ctx.contradicted;
    const steps = await ctx.steps(test.steps, ['steps'], bindings);
    /** Steps of `steps` left out because a flow call's `platform:` contradicts theirs. */
    const leftOut = ctx.contradicted - before;
    const compiled: CompiledTest = {
      id: row ? `${baseId}[${index}]` : baseId,
      name: names[i]!,
      file: source.file,
      relativePath,
      description: test.description === undefined ? undefined : ctx.text(test.description, ['description'], { ...bindings, memory: false, prose: true }),
      tags: [...test.tags],
      platforms: test.platforms ? [...test.platforms] : undefined,
      ...(devices ? { devices: devices.map((d) => ({ ...d })) } : {}),
      timeout_s: test.timeout_s,
      max_cost_usd: test.max_cost_usd,
      max_actions: test.max_actions,
      ...(test.stay_in_app ? { stay_in_app: true as const } : {}),
      retries: test.retries,
      ...(test.assert_timeout_s !== undefined ? { assert_timeout_s: test.assert_timeout_s } : {}),
      ...(test.teardown_timeout_s !== undefined ? { teardown_timeout_s: test.teardown_timeout_s } : {}),
      ...(test.teardown_max_cost_usd !== undefined ? { teardown_max_cost_usd: test.teardown_max_cost_usd } : {}),
      ...(test.max_actions_per_step !== undefined ? { max_actions_per_step: test.max_actions_per_step } : {}),
      params: row,
      paramsRow: row ? index : undefined,
      setup,
      steps,
      expected_state: await ctx.steps(test.expected_state as Expectation[], ['expected_state'], bindings),
      teardown: await ctx.steps(test.teardown, ['teardown'], bindings),
      secrets: [],
    };
    compiled.secrets = [...ctx.secrets].sort();
    if (ctx.usedFlows.size) compiled.flows = [...ctx.usedFlows.values()].sort((a, b) => a.flow.localeCompare(b.flow));
    if (ctx.runtime.size) compiled.runtimeSecrets = [...ctx.runtime].sort();
    if (ctx.deviceSecrets.size) compiled.deviceSecrets = [...ctx.deviceSecrets].sort();
    const warnings = new Map<string, StepWarning>();
    const warn = ({ file, line, message }: SpecIssue): void => {
      warnings.set(`${file}:${line}:${message}`, { source: { file, ...(line !== undefined ? { line } : {}), flows: [] }, message });
    };
    checkPlatformLimits(compiled, ctx.flowCalls, leftOut, source, report, warn);
    checkSteps(compiled, report, warn);
    if (warnings.size) compiled.warnings = [...warnings.values()];
    const memory = checkMemory(compiled, report);
    if (memory.length) compiled.memory = memory;
    out.push(compiled);
  }

  if (issues.size) throw new SpecError([...issues.values()]);
  return out;
}

/**
 * Report names for params rows. A name without `${params.x}` gets every value appended. Rows whose
 * names still collide get the values that tell them apart (`login u1 [zip=2]`), and identical rows
 * get `#n`.
 */
function rowNames(cases: readonly { name: string; row?: Record<string, string> }[], usesParams: boolean): string[] {
  const label = (row: Record<string, string>, keys: readonly string[]): string =>
    `[${keys.map((k) => `${k}=${row[k]}`).join(', ')}]`;
  const names = cases.map(({ name, row }) => (row && !usesParams ? `${name} ${label(row, Object.keys(row))}` : name));
  const groups = new Map<string, number[]>();
  names.forEach((n, i) => groups.set(n, [...(groups.get(n) ?? []), i]));
  for (const [name, members] of groups) {
    if (members.length < 2) continue;
    const rows = members.map((i) => cases[i]!.row);
    const keys = rows[0] ? Object.keys(rows[0]).filter((k) => new Set(rows.map((r) => r?.[k])).size > 1) : [];
    for (const i of members) {
      const row = cases[i]!.row;
      if (keys.length && row) names[i] = `${name} ${label(row, keys)}`;
    }
  }
  const seen = new Map<string, number>();
  return names.map((n) => {
    const count = (seen.get(n) ?? 0) + 1;
    seen.set(n, count);
    return count > 1 ? `${n} #${count}` : n;
  });
}

/**
 * A role's platform must be one of the test's `platforms:`; with several platforms listed, every
 * role must name its own (a device filter holds one platform).
 */
function checkDevicePlatforms(test: TestCase, source: YamlSource, report: (i: SpecIssue) => void): void {
  if (!test.devices || !test.platforms) return;
  for (const [role, d] of Object.entries(test.devices)) {
    if (d.platform && !test.platforms.includes(d.platform)) {
      report(source.issue(['devices', role, 'platform'], `role "${role}" runs on ${d.platform}, which is not in the test's platforms (${test.platforms.join(', ')})`));
    } else if (!d.platform && test.platforms.length > 1) {
      report(source.issue(['devices', role], `role "${role}" must name its platform, since the test runs on ${test.platforms.join(' and ')}`));
    }
  }
}

/**
 * Reject what no run of a step could get past, so it fails here instead of after a device is
 * leased: a selector that cannot be parsed, a missing app id, push content the drivers refuse,
 * and a device action the only platform the step can run on does not support.
 */
function checkSteps(test: CompiledTest, report: (i: SpecIssue) => void, warn: (i: SpecIssue) => void): void {
  for (const [phase, steps] of phasesOf(test)) {
    for (const step of steps) {
      const platforms = stepPlatforms(test, step);
      for (const message of stepProblems(step, platforms)) issueAt(step, message, report);
      for (const message of roleWarnings(step, platforms)) issueAt(step, message, warn);
      // A teardown failure never changes the verdict, so a test that relies on that still loads.
      if (phase !== 'teardown' && platforms.length === 1) {
        for (const message of platformProblems(step, platforms[0]!)) issueAt(step, message, report);
      }
    }
  }
}

const phasesOf = (test: CompiledTest): (readonly [string, ResolvedStep[]])[] =>
  [['setup', test.setup], ['steps', test.steps], ['expected_state', test.expected_state], ['teardown', test.teardown]];

const BOTH: readonly Platform[] = ['android', 'ios'];

export interface StepWarning {
  source: SourceRef;
  message: string;
}

/** The platform of each role's leased device (undefined: the default device of a one-device test). */
export type LeasedPlatforms = (role: string | undefined) => Platform | undefined;

/**
 * Steps that load but do less than they read like, or that the run's platform refuses. They are
 * shown when tests are listed and before a run, and fail neither. `platform` is the one of the run,
 * when it names one, or what each role's device turned out to be once leased.
 */
export function testWarnings(test: CompiledTest, platform?: Platform | LeasedPlatforms): StepWarning[] {
  const warnings: StepWarning[] = [...(test.warnings ?? [])];
  for (const [, steps] of phasesOf(test)) {
    for (const step of steps) {
      if (step.kind !== 'device') continue;
      // A role that names its platform keeps it whatever the run's platform is.
      const known = typeof platform === 'function'
        ? platform(step.device ?? test.devices?.[0]?.role)
        : (test.devices?.find((d) => d.role === step.device)?.platform ?? platform);
      const runsOn = stepPlatforms(test, step).filter((p) => known === undefined || p === known);
      if (step.action.type === 'push' && step.action.androidAction === undefined && runsOn.includes('android')) {
        // Data, or a leading "-", the Android driver refuses: the step fails there instead of passing.
        const [refused] = platformProblems(step, 'android');
        const happens = refused
          ? `on Android this step fails (${refused.replace('device push: ', '')})`
          : 'on Android the step passes, but the app never receives the push (the shell only posts a notification)';
        warnings.push({ source: step.source, message: `push without android_action: ${happens}; set android_action, or limit the step with platform: ios` });
        continue;
      }
      // With a run platform, or a leased device, the step's device is known. A step that can also
      // run elsewhere (or a teardown step) loaded although this platform refuses it.
      const [on] = runsOn;
      if (platform === undefined || on === undefined) continue;
      const other = on === 'ios' ? 'android' : 'ios';
      const hint = step.platform === undefined && devicePlatforms(test, step).includes(other) ? `; limit it with platform: ${other}` : '';
      for (const problem of platformProblems(step, on)) {
        warnings.push({ source: step.source, message: `this step fails on ${on === 'ios' ? 'iOS' : 'Android'} (${problem})${hint}` });
      }
    }
  }
  return warnings;
}

/** `testWarnings` of several tests, each step once (a flow serves many tests), its file relative to `root`. */
export function stepWarnings(tests: readonly CompiledTest[], root: string, platform?: Platform | LeasedPlatforms): { file: string; message: string }[] {
  const byStep = new Map<string, { file: string; message: string }>();
  for (const { source, message } of tests.flatMap((t) => testWarnings(t, platform))) {
    const file = toPosix(path.relative(root, source.file));
    byStep.set(`${file}:${source.line}:${message}`, { file, message: source.line === undefined ? message : `line ${source.line}: ${message}` });
  }
  return [...byStep.values()];
}

/** The platforms the step's device can have: its role names one, or the test's `platforms` do. */
function devicePlatforms(test: Pick<CompiledTest, 'devices' | 'platforms'>, step: { device?: string | undefined }): readonly Platform[] {
  const role = test.devices?.find((d) => d.role === step.device)?.platform;
  return role ? [role] : (test.platforms ?? BOTH);
}

/** The platforms a step can run on: its own `platform:`, else its device's. */
const stepPlatforms = (test: CompiledTest, step: ResolvedStep): readonly Platform[] =>
  (step.platform ? [step.platform] : devicePlatforms(test, step));

/** A `flow:` call of the test itself: its steps carry the flow, not the call. */
interface FlowCall {
  source: SourceRef;
  flow: string;
  platform: Platform | undefined;
  device: string | undefined;
  steps: readonly ResolvedStep[];
  /** How many steps were left out because their `platform:` contradicts a call's. */
  contradicted: number;
  /** Whether the flow holds an assert, those left out included. */
  asserts: boolean;
}

/**
 * `platform:` against where the test can run. A step or `flow:` call written in the test that can
 * never run is an error; a step inside a flow is left out, since flows are shared between tests,
 * with a warning when that leaves a call doing or checking nothing. Every platform the test can run
 * on must keep a step of `steps`, so that no run passes having done nothing.
 */
function checkPlatformLimits(
  test: CompiledTest,
  calls: readonly FlowCall[],
  leftOut: number,
  source: YamlSource,
  report: (i: SpecIssue) => void,
  warn: (i: SpecIssue) => void,
): void {
  const runs = (step: ResolvedStep): boolean => !step.platform || devicePlatforms(test, step).includes(step.platform);
  for (const [, steps] of phasesOf(test)) {
    for (const step of steps) {
      if (!runs(step) && !step.source.flows.length) {
        issueAt(step, `this step is limited to ${step.platform}, but it can only run on ${devicePlatforms(test, step).join(' and ')} (platforms: and devices:)`, report);
      }
    }
  }
  /** Whether a step that can run does in a run of `platform`. */
  const runsOn = (step: ResolvedStep, platform: Platform): boolean => {
    const own = devicePlatforms(test, step);
    return runs(step) && (!step.platform || step.platform === (own.length === 1 ? own[0] : platform));
  };
  let deadCall = false;
  for (const call of calls) {
    const { source: at, platform, device, steps } = call;
    const can = devicePlatforms(test, { device });
    const say = (to: (i: SpecIssue) => void, message: string): void => to({ file: at.file, ...(at.line !== undefined ? { line: at.line } : {}), message });
    // A flow that did not load has no steps and left none out: its own error says why.
    const dead = !steps.some(runs) && steps.length + call.contradicted > 0;
    if (platform && !can.includes(platform)) {
      if (!steps.some(runs)) say(report, `this flow call is limited to ${platform}, but it can only run on ${can.join(' and ')} (platforms: and devices:)`);
    } else if (dead && platform) {
      deadCall = true;
      say(report, `this flow call is limited to ${platform} and every step of the flow to another platform, so it does nothing`);
    } else if (dead) {
      say(warn, `flow "${printable(call.flow)}" does nothing in this test: every step in it is limited to another platform`);
    } else if (call.asserts) {
      const unchecked = (platform ? [platform] : can).filter((p) => !steps.some((s) => s.kind === 'assert' && runsOn(s, p)));
      if (unchecked.length) say(warn, `flow "${printable(call.flow)}" checks nothing on ${unchecked.join(' and ')}: its asserts are limited to another platform`);
    }
  }
  const none = !test.steps.length;
  test.setup = test.setup.filter(runs);
  test.steps = test.steps.filter(runs);
  test.expected_state = test.expected_state.filter(runs);
  test.teardown = test.teardown.filter(runs);
  if (none) {
    // With no step to begin with, another error already says why, unless flow calls left them all out.
    if (leftOut && !deadCall) report(source.issue(['steps'], 'no step left to run: the platform: of each step contradicts that of the flow call above it'));
    return;
  }
  for (const platform of test.platforms ?? BOTH) {
    const left = test.steps.some((s) => !s.platform || s.platform === platform || !devicePlatforms(test, s).includes(platform));
    if (!left) report(source.issue(['steps'], `no step left to run on ${platform}: every step is limited to another platform; list the test's platforms (platforms: [${platform === 'ios' ? 'android' : 'ios'}])`));
  }
}

function issueAt(step: ResolvedStep, message: string, report: (i: SpecIssue) => void): void {
  report({ file: step.source.file, ...(step.source.line !== undefined ? { line: step.source.line } : {}), message: withFlows(message, step) });
}

/**
 * A push's content as far as loading knows it: each `${secrets.x}` or `${memory.x}` left for the
 * run counts as one character, so a length check cannot refuse what the value would pass.
 */
function pushContent(action: Extract<DeviceStepAction, { type: 'push' }>): PushContent {
  const { title, body, data, androidAction } = action;
  const known = (text: string): string => text.replace(REFERENCE_PATTERN, 'x');
  return {
    title: known(title),
    body: known(body),
    ...(data ? { data: Object.fromEntries(Object.entries(data).map(([k, v]) => [k, known(v)])) } : {}),
    ...(androidAction !== undefined && !androidAction.includes('${') ? { androidAction } : {}),
  };
}

function stepProblems(step: ResolvedStep, platforms: readonly Platform[]): string[] {
  const selector = (what: string, value: string): string[] => {
    try {
      const { role } = parseSelector(value);
      const meant = role === undefined ? undefined : roleTypo(role);
      return meant ? [`${what}: no control has the role "${role}"; did you mean role:${meant}?`] : [];
    } catch (err) {
      if (!(err instanceof SelectorSyntaxError)) throw err;
      return [`${what}: ${err.message}`];
    }
  };
  if (step.kind === 'remember') return selector('remember text_of', step.selector);
  if (step.kind === 'device') {
    const problem = step.action.type === 'push' ? pushContentProblem(pushContent(step.action)) : undefined;
    return problem ? [`device push: ${problem}`] : [];
  }
  if (step.kind !== 'assert') return [];
  const a = step.assert;
  if (!('app_in_foreground' in a)) return selector(`assert ${Object.keys(a)[0]}`, assertionSelector(a)!);
  const want = a.app_in_foreground;
  if (typeof want === 'string') return want.trim() ? [] : ['assert app_in_foreground: the app id is empty'];
  return platforms.filter((p) => !want[p]?.trim()).map(
    (p) => `assert app_in_foreground: no app id for ${p}, which this step can run on; add ${p}: <app id>, or list the test's platforms`,
  );
}

/**
 * A `not_visible` role no control has on a platform the step runs on: it passes there whatever the
 * screen shows. Any other assert with such a role fails when it runs.
 */
function roleWarnings(step: ResolvedStep, platforms: readonly Platform[]): string[] {
  if (step.kind !== 'assert' || !('not_visible' in step.assert)) return [];
  let role: string | undefined;
  try {
    ({ role } = parseSelector(step.assert.not_visible));
  } catch {
    return []; // stepProblems says why
  }
  if (role === undefined || roleTypo(role)) return [];
  const known = rolePlatforms(role);
  const missing = platforms.filter((p) => !known.includes(p));
  if (!missing.length) return [];
  const where = known.length
    ? `on ${missing.join(' and ')} no control has the role "${printable(role)}", so this not_visible always passes there; limit the step with platform:`
    : `no control is known to have the role "${printable(role)}", so not_visible passes whenever nothing matches it; check the name, or use id:`;
  return [`assert not_visible: ${where}`];
}

function platformProblems(step: ResolvedStep, platform: Platform): string[] {
  if (step.kind !== 'device') return [];
  const action = step.action;
  if (platform === 'ios') {
    if (action.type === 'network') return ['device network: iOS devices cannot change the network (Android only)'];
    if (action.type === 'image' && action.to === 'camera') return ['device image: iOS has no camera to inject into; use to: gallery'];
    if (action.type !== 'push') return [];
    if (action.androidAction !== undefined) return ['device push: android_action applies to Android only'];
    const bytes = Buffer.byteLength(apnsPayloadJson(pushContent(action)));
    return bytes > MAX_PUSH_PAYLOAD_BYTES ? [`device push: the payload is ${bytes} bytes; APNs allows ${MAX_PUSH_PAYLOAD_BYTES}`] : [];
  }
  if (action.type !== 'push' || action.androidAction !== undefined) return [];
  if (action.data && Object.keys(action.data).length) return ['device push: data needs android_action: a notification posted by the shell cannot carry data to the app'];
  return action.title.startsWith('-') || action.body.startsWith('-')
    ? ['device push: without android_action, a title or body cannot start with "-"']
    : [];
}

/** Every `${memory.x}` a step uses (text, assertion fields, remember selector). */
/** The step's own text, where references to saved values appear. */
function referring(step: ResolvedStep): string {
  if (step.kind === 'action') return step.text;
  if (step.kind === 'remember') return step.selector;
  return JSON.stringify(step.kind === 'device' ? step.action : step.assert);
}

/** The value a step saves: `memory.x` of a `remember`, `secrets.x` of an `otp` step. */
function savedBy(step: ResolvedStep): string | undefined {
  if (step.kind === 'remember') return `memory.${step.as}`;
  if (step.kind !== 'device' || (step.action.type !== 'totp' && step.action.type !== 'email_otp')) return undefined;
  return `secrets.${step.action.saveAs}`;
}

type Saved = 'memory' | 'secrets';

/**
 * Check saved values in run order: every `${memory.x}` must name a value an earlier `remember`
 * stores, on each platform the step runs on. The runner's order is setup, steps, the
 * expected_state text (with the last step when that is a plain-language one, so it may use what
 * every earlier step stored), expected_state asserts, teardown. `remember` is not allowed in
 * expected_state (the schema) or teardown. Teardown may use any name stored in setup or steps: one
 * whose step did not run fails at run time. A name stored twice holds the last value read. A code
 * an `otp` step saves is checked for its platforms the same way; that it is saved first is checked
 * as the steps compile. Returns the memory names stored.
 */
function checkMemory(test: CompiledTest, report: (i: SpecIssue) => void): string[] {
  /** Where each value has been saved so far: in every run (`*`), or on a role's platform. */
  const stored = new Map<string, Set<string>>();
  const on = (step: ResolvedStep, platform: Platform): string => `${step.device ?? ''}:${platform}`;
  // A limit the device's platform already implies hides the step from no run.
  const always = (step: ResolvedStep): boolean => !step.platform || devicePlatforms(test, step).length === 1;
  const memoryStored = (): string[] => [...stored.keys()].filter((k) => k.startsWith('memory.')).map((k) => k.slice('memory.'.length)).sort();
  const issue = (step: ResolvedStep, message: string): void => issueAt(step, message, report);
  const use = (step: ResolvedStep, kind: Saved, what: string): void => {
    const platforms = stepPlatforms(test, step);
    const text = referring(step);
    const names = kind === 'memory' ? memoryNames(text) : (test.runtimeSecrets ?? []).filter((name) => text.includes(`\${secrets.${name}}`));
    for (const name of names) {
      const have = stored.get(`${kind}.${name}`);
      const missing = have?.has('*') ? [] : platforms.filter((p) => !have?.has(on(step, p)));
      if (!missing.length) continue;
      // Name the platforms when the value is only missing on some.
      const where = have || missing.length < platforms.length ? ` on ${missing.join(' and ')}` : '';
      const before = kind === 'memory' ? `any remember step stores "${name}"` : `any otp step saves "${name}"`;
      const others = kind === 'memory' && !where && memoryStored().length ? ` (stored so far: ${memoryStored().join(', ')})` : '';
      issue(step, `\${${kind}.${name}} is used ${what}before ${before}${where}${others}`);
    }
  };
  const all = (step: ResolvedStep, what = ''): void => {
    use(step, 'memory', what);
    use(step, 'secrets', what);
  };
  const keep = (step: ResolvedStep): void => {
    const key = savedBy(step);
    if (!key) return;
    const at = (stored.get(key) ?? new Set<string>()).add(always(step) ? '*' : on(step, step.platform!));
    // Saved on each platform its role can be: saved in every run, so any role may use it.
    if (devicePlatforms(test, step).every((p) => at.has(on(step, p)))) at.add('*');
    stored.set(key, at);
  };
  for (const step of [...test.setup, ...test.steps]) {
    all(step);
    keep(step);
  }
  for (const step of test.expected_state) all(step, step.kind === 'action' ? 'in expected_state text (judged after the steps) ' : '');
  for (const step of test.teardown) {
    if (step.kind === 'remember') issue(step, 'remember is not allowed in teardown: nothing after it could use the value');
    else {
      all(step, 'in teardown ');
      keep(step);
    }
  }
  return memoryStored();
}

function withFlows(message: string, step: ResolvedStep): string {
  return step.source.flows.length ? `${message} (in flow ${step.source.flows.map((f) => `"${f}"`).join(' -> ')})` : message;
}

function resolveFlowLibrary(options: CompileOptions): FlowLibrary | undefined {
  if (options.flows instanceof FlowLibrary) return options.flows;
  if (typeof options.flows === 'string') return new FlowLibrary(options.flows);
  return options.workspace ? new FlowLibrary(options.workspace.flowsDir) : undefined;
}

/**
 * Params rows as string maps, before substitution; every row must name the same params. Unquoted
 * numbers and booleans keep their source text (`zip: 01234` stays "01234").
 */
function rawRows(
  test: TestCase,
  source: YamlSource,
  report: (i: SpecIssue) => void,
): (Record<string, string> | undefined)[] {
  if (!test.params) return [undefined];
  const rows = test.params.map((row, i) =>
    Object.fromEntries(Object.entries(row).map(([k, v]) => [k, source.scalarString(['params', i, k], v)])),
  );
  const keys = Object.keys(rows[0]!).sort();
  rows.forEach((row, i) => {
    const own = Object.keys(row).sort();
    const missing = keys.filter((k) => !own.includes(k));
    const extra = own.filter((k) => !keys.includes(k));
    if (missing.length || extra.length) {
      const parts = [missing.length ? `missing ${missing.join(', ')}` : '', extra.length ? `extra ${extra.join(', ')}` : ''];
      report(source.issue(['params', i], `every params row must have the same keys as row 1 (${parts.filter(Boolean).join('; ')})`));
    }
  });
  return rows;
}

/** One flow being expanded: its name, real path and where it was called from. */
interface Frame {
  name: string;
  realPath: string;
  /** `file:line` of the call. */
  calledAt: string;
}

/** Substitutes text and inlines flows for one test case. */
class Expander {
  readonly secrets = new Set<string>();
  /** The test's own `flow:` calls (checkPlatformLimits). */
  readonly flowCalls: FlowCall[] = [];
  /** Steps left out for a contradicting `platform:`, and asserts written, over the whole case. */
  contradicted = 0;
  #asserts = 0;
  /** `save_as:` names, in the order their steps compiled. */
  readonly runtime = new Set<string>();
  /** Env secrets only device steps read (seeds, inbox credentials). */
  readonly deviceSecrets = new Set<string>();
  readonly usedFlows = new Map<string, CompiledFlow>();
  #count = 0;

  constructor(
    readonly source: YamlSource,
    readonly flows: FlowLibrary | undefined,
    readonly report: (i: SpecIssue) => void,
    /** Declared roles of a multi-device test, the first being the default; undefined for one device. */
    readonly roles?: readonly string[],
    /** For `device:` steps: the env (inboxes, secrets), the root image files must stay in, and this case's secret names. */
    readonly deviceContext: {
      env?: LoadedEnv;
      root: string;
      secrets?: Set<string>;
      /** The platforms a role's device can be. */
      platforms?: (device: string | undefined) => readonly Platform[];
    } = { root: path.dirname(source.file) },
  ) {}

  /**
   * The role a step runs on: its own `on:`, else the one it inherits (a flow called `on:` a role),
   * else the default role. Undefined in a one-device test, where `on:` is an error.
   */
  #device(on: string | undefined, inherited: string | undefined, source: YamlSource, at: FieldPath, stack: readonly Frame[]): string | undefined {
    if (on !== undefined) {
      if (!this.roles) {
        this.#issue(source, [...at, 'on'], `on: ${on} needs the test to declare devices: (this test runs on one device)`, stack);
        return undefined;
      }
      if (!this.roles.includes(on)) {
        this.#issue(source, [...at, 'on'], `unknown device role "${on}"; the test declares ${this.roles.join(', ')}`, stack);
        return inherited ?? this.roles[0];
      }
      return on;
    }
    return this.roles ? (inherited ?? this.roles[0]) : undefined;
  }

  /** Report an issue; one inside a flow names the chain of call sites that led to it. */
  #issue(source: YamlSource, at: FieldPath, message: string, stack: readonly Frame[]): void {
    this.report(withCallSites(source.issue(at, message), stack));
  }

  text(value: string, at: FieldPath, bindings: Bindings, source: YamlSource = this.source, stack: readonly Frame[] = []): string {
    const result = substitute(value, bindings);
    for (const problem of result.problems) this.#issue(source, at, problem, stack);
    for (const name of result.secrets) this.secrets.add(name);
    return result.text;
  }

  async steps(
    items: readonly (Step | Expectation)[],
    base: FieldPath,
    bindings: Bindings,
    source: YamlSource = this.source,
    stack: readonly Frame[] = [],
    inherited?: string,
    /** The `platform:` of the flow calls above. */
    limit?: Platform,
  ): Promise<ResolvedStep[]> {
    const out: ResolvedStep[] = [];
    for (const [i, item] of items.entries()) {
      const at = [...base, i];
      const ref = (): SourceRef => ({ file: source.file, line: source.locate(at)?.line, flows: stack.map((f) => f.name) });
      if (++this.#count > MAX_EXPANDED_STEPS) {
        this.#issue(source, at, `test expands to more than ${MAX_EXPANDED_STEPS} steps; check for flows calling each other repeatedly`, stack);
        return out;
      }
      const device = this.#device(typeof item === 'string' ? undefined : item.on, inherited, source, at, stack);
      const own = typeof item === 'string' ? undefined : item.platform;
      if (typeof item !== 'string' && 'assert' in item) this.#asserts++;
      // A step limited to one platform inside a call limited to the other can never run.
      if (own && limit && own !== limit) {
        this.contradicted++;
        continue;
      }
      const platform = own ?? limit;
      // A step no run can reach (`platform:` its device never is) needs no secrets.
      const never = platform !== undefined && this.deviceContext.platforms?.(device).includes(platform) === false;
      let needed = never ? { secrets: new Set(this.secrets), device: new Set(this.deviceSecrets) } : undefined;
      const on = { ...(device !== undefined ? { device } : {}), ...(platform ? { platform } : {}) };
      if (typeof item === 'string') {
        out.push({ kind: 'action', text: this.text(item, at, bindings, source, stack), source: ref(), ...on });
      } else if ('do' in item) {
        out.push({ kind: 'action', text: this.text(item.do, [...at, 'do'], bindings, source, stack), source: ref(), ...on });
      } else if ('assert' in item) {
        out.push({ kind: 'assert', assert: this.#assertion(item.assert, [...at, 'assert'], bindings, source, stack), source: ref(), ...on });
      } else if ('device' in item) {
        const action = await this.#deviceAction(item.device, [...at, 'device'], bindings, source, stack);
        if (action) out.push({ kind: 'device', action, source: ref(), ...on });
      } else if ('remember' in item) {
        out.push({
          kind: 'remember',
          as: item.remember.as,
          selector: this.text(item.remember.text_of, [...at, 'remember', 'text_of'], bindings, source, stack),
          source: ref(),
          ...on,
        });
      } else {
        const contradicted = this.contradicted;
        const asserts = this.#asserts;
        const inner = await this.#flow(item, at, bindings, source, stack, device, platform);
        if (!stack.length) {
          this.flowCalls.push({ source: ref(), flow: item.flow, platform: own, device, steps: inner, contradicted: this.contradicted - contradicted, asserts: this.#asserts > asserts });
        }
        out.push(...inner);
        // A step of the flow may run on another role: then what the call reads is needed after all.
        if (inner.some((s) => !s.platform || this.deviceContext.platforms?.(s.device).includes(s.platform) !== false)) needed = undefined;
      }
      if (needed) {
        for (const name of this.secrets) if (!needed.secrets.has(name)) this.secrets.delete(name);
        for (const name of this.deviceSecrets) if (!needed.device.has(name)) this.deviceSecrets.delete(name);
      }
    }
    return out;
  }

  async #deviceAction(d: DeviceAction, at: FieldPath, bindings: Bindings, source: YamlSource, stack: readonly Frame[]): Promise<DeviceStepAction | undefined> {
    const text = (v: string, p: FieldPath): string => this.text(v, [...at, ...p], bindings, source, stack);
    const issue = (p: FieldPath, message: string): undefined => { this.#issue(source, [...at, ...p], message, stack); return undefined; };
    if (d.biometric !== undefined) return { type: 'biometric', result: d.biometric };
    if (d.network !== undefined) {
      if (typeof d.network === 'string') return { type: 'network', mode: d.network };
      return { type: 'network', ...(d.network.mode ? { mode: d.network.mode } : {}), ...(d.network.speed ? { speed: d.network.speed } : {}), ...(d.network.delay ? { delay: d.network.delay } : {}) };
    }
    if (d.push !== undefined) {
      const data = d.push.data && Object.fromEntries(Object.entries(d.push.data).map(([k, v]) => [k, text(source.scalarString([...at, 'push', 'data', k], v), ['push', 'data', k])]));
      return {
        type: 'push',
        title: text(d.push.title, ['push', 'title']),
        body: text(d.push.body, ['push', 'body']),
        ...(data ? { data } : {}),
        ...(d.push.android_action ? { androidAction: text(d.push.android_action, ['push', 'android_action']) } : {}),
      };
    }
    if (d.image !== undefined) {
      const written = text(d.image.file, ['image', 'file']);
      const file = path.resolve(path.dirname(source.file), written);
      const root = this.deviceContext.root;
      let real: string;
      try {
        real = await realpath(file);
        if (!(await stat(real)).isFile()) return issue(['image', 'file'], `image ${written} is not a file`);
      } catch {
        return issue(['image', 'file'], `image ${written} not found (paths are relative to ${toPosix(path.relative(root, path.dirname(source.file))) || '.'})`);
      }
      if (!isWithin(await realpath(root).catch(() => root), real)) return issue(['image', 'file'], `image ${written} must be inside the project (${root})`);
      if (!/\.(png|jpe?g)$/i.test(real)) return issue(['image', 'file'], `image ${written} must be a .png, .jpg or .jpeg file`);
      return { type: 'image', file: real, written, to: d.image.to };
    }
    if (d.otp !== undefined) {
      const saveAs = d.otp.save_as;
      const known = this.deviceContext.secrets;
      if (!known) return issue(['otp'], 'otp needs an environment for its secrets (add .apollo/env/<name>.yaml or pass --env)');
      if (this.deviceContext.env?.secretRefs[saveAs] !== undefined || (known.has(saveAs) && !this.runtime.has(saveAs))) {
        return issue(['otp', 'save_as'], `save_as: ${saveAs} is already a secret of the env file; pick another name`);
      }
      let out: DeviceStepAction;
      if ('totp' in d.otp) {
        if (!known.has(d.otp.totp)) return issue(['otp', 'totp'], `unknown secret "${d.otp.totp}" for the TOTP seed; declare it under secrets: in the env file`);
        if (this.runtime.has(d.otp.totp)) return issue(['otp', 'totp'], `the TOTP seed must be an env secret, not a saved code ("${d.otp.totp}")`);
        this.deviceSecrets.add(d.otp.totp);
        out = { type: 'totp', secret: d.otp.totp, ...(d.otp.digits ? { digits: d.otp.digits } : {}), ...(d.otp.period ? { period: d.otp.period } : {}), ...(d.otp.algorithm ? { algorithm: d.otp.algorithm } : {}), saveAs };
      } else {
        const e = d.otp.email;
        const inbox = this.deviceContext.env?.inboxes?.[e.inbox];
        if (!inbox) {
          const names = Object.keys(this.deviceContext.env?.inboxes ?? {});
          return issue(['otp', 'email', 'inbox'], `unknown inbox "${e.inbox}"; ${names.length ? `the env file declares ${names.join(', ')}` : 'declare it under inboxes: in the env file'}`);
        }
        const broken = this.deviceContext.env?.inboxProblems?.[e.inbox];
        if (broken) {
          const line = source.locate(at)?.line;
          this.report({ ...broken, message: `${broken.message} (read by ${toPosix(path.relative(this.deviceContext.root, source.file))}${line === undefined ? '' : `:${line}`})` });
        }
        for (const ref of [inbox.api_key, inbox.password, inbox.username]) {
          const name = ref && /^\$\{secrets\.([A-Za-z0-9_-]+)\}$/.exec(ref)?.[1];
          if (name) this.deviceSecrets.add(name);
        }
        let pattern: string | undefined;
        if (e.pattern !== undefined) {
          pattern = text(e.pattern, ['otp', 'email', 'pattern']);
          try { new RegExp(pattern); } catch (err) { return issue(['otp', 'email', 'pattern'], `invalid pattern: ${(err as Error).message}`); }
        }
        out = {
          type: 'email_otp',
          inbox: e.inbox,
          ...(e.to ? { to: text(e.to, ['otp', 'email', 'to']) } : {}),
          ...(e.subject ? { subject: text(e.subject, ['otp', 'email', 'subject']) } : {}),
          ...(pattern !== undefined ? { pattern } : {}),
          ...(e.timeout_s ? { timeoutS: e.timeout_s } : {}),
          saveAs,
        };
      }
      this.runtime.add(saveAs);
      known.add(saveAs);
      this.secrets.add(saveAs);
      return out;
    }
    return undefined;
  }

  #assertion(assertion: Assertion, at: FieldPath, bindings: Bindings, source: YamlSource, stack: readonly Frame[]): Assertion {
    const walk = (value: unknown, p: FieldPath): unknown => {
      if (typeof value === 'string') return this.text(value, p, bindings, source, stack);
      if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, walk(v, [...p, k])]));
      }
      return value;
    };
    return walk(assertion, at) as Assertion;
  }

  async #flow(
    call: { flow: string; with?: Record<string, string | number | boolean> },
    at: FieldPath,
    bindings: Bindings,
    source: YamlSource,
    stack: readonly Frame[],
    device: string | undefined,
    limit: Platform | undefined,
  ): Promise<ResolvedStep[]> {
    if (!this.flows) {
      this.#issue(source, [...at, 'flow'], 'flows need a workspace (.apollo/flows/) or a flows directory', stack);
      return [];
    }
    const name = this.text(call.flow, [...at, 'flow'], { ...bindings, memory: false }, source, stack).trim().replace(/\.ya?ml$/i, '');
    // `with:` values are substituted exactly once, here at the call site; the flow body inserts
    // them as they are.
    const given: Record<string, string> = {};
    for (const [k, v] of Object.entries(call.with ?? {})) {
      const p = [...at, 'with', k];
      given[k] = this.text(source.scalarString(p, v), p, { ...bindings, value: true }, source, stack);
    }
    let flow;
    try {
      flow = await this.flows.load(name);
    } catch (err) {
      if (err instanceof SpecError) err.issues.forEach((i) => this.report(withCallSites(i, [...stack, callFrame(name, '', source, at)])));
      else this.#issue(source, [...at, 'flow'], (err as Error).message, stack);
      return [];
    }
    // Cycles are found by real path, so `Login` and `login` (one file on a case-insensitive file
    // system) or a symlinked flow cannot slip past the check.
    const repeat = stack.findIndex((f) => f.realPath === flow.realPath);
    if (repeat !== -1) {
      this.#issue(source, [...at, 'flow'], `flow cycle: ${[...stack.slice(repeat).map((f) => f.name), flow.name].join(' -> ')}`, stack);
      return [];
    }
    const { name: title, description } = flow.flow;
    this.usedFlows.set(flow.name, { flow: flow.name, ...(title ? { name: title } : {}), ...(description ? { description } : {}) });
    const frame = callFrame(flow.name, flow.realPath, source, at);
    const inner = [...stack, frame];
    // Defaults are written in the flow file: substitute them there, without params.
    let params = flow.params;
    if (params) {
      params = new Map(
        [...params].map(([k, v]) => [
          k,
          v === undefined || Object.hasOwn(given, k)
            ? v
            : this.text(v, ['params', k], { variables: bindings.variables, secrets: bindings.secrets, paramsLabel: 'flow param defaults cannot use params', memory: false, value: true }, flow.source, inner),
        ]),
      );
    }
    const bound = bindFlowParams({ name: flow.name, params }, given);
    for (const problem of bound.problems) this.#issue(source, at, problem, stack);
    if (bound.problems.length) return [];
    const flowBindings: Bindings = {
      variables: bindings.variables,
      secrets: bindings.secrets,
      params: bound.params,
      paramsLabel: `flow "${flow.name}" params`,
      memory: true,
    };
    return this.steps(flow.flow.steps, ['steps'], flowBindings, flow.source, inner, device, limit);
  }
}

function callFrame(name: string, realPath: string, source: YamlSource, at: FieldPath): Frame {
  const line = source.locate(at)?.line;
  return { name, realPath, calledAt: line === undefined ? source.file : `${source.file}:${line}` };
}

/** Append the call sites (innermost first) to an issue found inside a flow. */
function withCallSites(issue: SpecIssue, stack: readonly Frame[]): SpecIssue {
  if (stack.length === 0) return issue;
  const chain = [...stack].reverse().map((f) => `flow "${f.name}" called at ${f.calledAt}`).join(', ');
  return { ...issue, message: `${issue.message} (in ${chain})` };
}
