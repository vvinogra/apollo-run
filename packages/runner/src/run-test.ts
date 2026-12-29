import { runFlashStep, scrubEvents, secretsForStep, untilAborted, type ActionPolicy, type ActionScreens, type EarlierSteps, type FlashEvent, type Profile, type ResolvedAction, type StepResult, type StructuredLlm } from '@apollo-run/agent';
import type { Driver, Observation, Platform } from '@apollo-run/devices';
import { UNKNOWN_APP_VERSION, stepKeys, type CacheScope, type CachedStep, type StepEntryInput } from '@apollo-run/replay';
import { usdOver, usdReached, type CostMeter, type Role } from '@apollo-run/providers';
import { addTiming, type PhaseTimings } from './timings.js';
import { containsSecretPlaceholder, type Assertion, type CompiledTest, type DeviceStepAction, type ResolvedStep, type SecretVault, type SourceRef, noStepLeft, testForPlatforms } from '@apollo-run/spec';
import { evaluateAssertion, readText } from '@apollo-run/assertions';
import { checkAssertionDuration, createAssertionRunner, createTextReader, type AssertionDiff, type AssertionRunner, type TextReader } from './assertion-runner.js';
import { MemoryError, redactDeep, TestMemory } from './memory.js';
import { TestAbortedError, type AbortReason, type BudgetAbortScope, type Clock, type TestBudget } from './budget.js';
import { appBinaryHashFor, cacheStepText, healEntry, writeTestCache, type RecordedStep, type TestCacheOptions } from './recorder.js';
import { replayStep } from './replayer.js';
import { describeDeviceStep, runDeviceStep } from './device-step.js';
import type { InboxConfig, InboxProvider } from '@apollo-run/otp';
import { DEFAULT_RECORDING_STOP_TIMEOUT_MS, DEFAULT_RECORDING_TIMEOUT_MS, SECRET_TEST_NOT_RECORDED, SINK_KEEPS_NO_VIDEO, startRecordings, usesSecrets, type RecordingEvent, type RecordingTarget, type Recordings, type VideoEvent } from './video.js';

/**
 * A minimal test executor: runs a compiled test's setup and steps through the Flash loop under its
 * TestBudget, then its teardown, and turns a budget abort (timeout, cost limit, run cancel) into an
 * `error` result that still reaches the artifact sink.
 *
 * Action budget: each step gets `min(maxActionsPerStep, what the test has left of
 * maxActionsPerTest)`. A step that uses up its own per-step cap is a step failure, as before. When
 * the test's total is what ran out (a step would start with none left, or Flash stopped a step at
 * `max-actions` while the test's remainder was no larger than the per-step cap) the test ends as
 * `error` with reason `budget` and scope `actions`: it was stopped by its budget, not judged. The
 * check-only step is the exception: it only looks (FlashStepInput.observeOnly), so it runs with
 * nothing left too. Its waits count against nothing, whatever is left, and a sixth fails the step.
 *
 * Abort and the step in flight: when the budget signal fires, runTest stops waiting for the step at
 * once but keeps its promise and waits up to `graceMs` (default 2 s) for it to settle, so the
 * partial StepResult (actions, actionsUsed, usage) is recorded. Verdicts:
 *
 *   - a step that settled with a verdict before the abort fired keeps it;
 *   - a `failed` verdict always stays failed, annotated with `reason`/`budgetScope` when the budget
 *     also tripped;
 *   - a `passed` verdict reached by the call that tripped a cost limit is kept only when that call
 *     was within budget: spend reached the limit exactly (`usdReached` uses >=) without going over
 *     it. A pass from a call that went over the limit, or a pass after a timeout or cancel, is
 *     `error` with the abort's reason;
 *   - anything else (the step's own `aborted` error, no settle within the grace) is `error`.
 *
 * If the step has still not settled after the grace period, a driver call may yet land on the
 * device after runTest returns: the result says `deviceSettled: false`, and a device pool MUST
 * reset or discard that device before giving it to another test. Teardown is skipped then too.
 * The grace and teardown timers run on the budget's Clock (unref'd in the real clock, injectable
 * in tests).
 *
 * Teardown runs after the main sequence whatever the outcome (pass, fail, setup error, timeout or
 * cost abort), except after a run cancel: then it is skipped (`error`, `skipped: true`, reason
 * `cancelled`), since the run is shutting down. It always runs under its own budget, never the
 * test's: charged to the meter under `<testId>#teardown` with its own dollar cap, the test's
 * `teardown_max_cost_usd`, else `teardownMaxCostUsd` (default: the test's `maxCostUsd`), its own timer, `teardownTimeoutMs`
 * (default 30 s), and the run's cancel signal (`budget.runSignal`). Whichever fires first stops
 * teardown and is its `reason` (`timeout`, `budget`, `cancelled`), so a run cancel mid-teardown
 * stops it too. A test stopped at its cost limit can still clean up, teardown cannot spend without
 * bound, and a test that finished normally never has teardown's spend counted against its own
 * limit. Each teardown step gets the per-step action cap. Teardown actions, usage and spend are
 * reported in `teardown` (`steps`, `usage`, `costUsd`) and are not part of the test's own
 * `actionsUsed`, `usage` or `meteredCostUsd`. Every teardown step runs, also
 * after one that did not pass (only teardown's own stop, or a step still on the device, ends it
 * early); it never changes the test's verdict.
 *
 * Earlier steps: each action step (and teardown step) is told the text of the action and device
 * steps of this attempt that ran before it, and what their planners kept
 * (`StepResult.keep`), so that it can refer to them; the pro verifier gets the same. A replay makes
 * no model call, so a step that was given something kept, or that kept something itself, runs live
 * and is not cached.
 *
 * Expected state: the text entries of `expected_state` are judged in both profiles, after every
 * step of `steps` has run. In pro, when the last step is an action, they go to it as the
 * verifier's `expected`. Else (always in flash, whose planner would be judging its own actions; in
 * pro when `steps` ends with `device:`, `assert:` or `remember:`, or is empty) a check-only step
 * (goal "Verify (observe only): …") runs after the steps to judge them. After a plain-language last
 * step it is also shown the screens around that step's last action (FlashStepInput.ended), so a
 * toast that action produced still counts. `assert` entries run after all of that.
 *
 * Assertions: every `assert:` (in setup, steps, expected_state or teardown) runs where it appears
 * in the sequence, through `input.assertions` (default: `createAssertionRunner`, which polls
 * `driver.waitForStable` until the check passes or `assertionTimeoutMs`, default 5 s, runs out, on
 * the budget's clock and signal). Assertions beat model verdicts: a failing assertion makes the test
 * `failed` with `cause: 'assertion'`, the assertion's message and a scrubbed `diff`, whatever the
 * planner or verifier said about earlier steps. A passing assertion never rescues a failed or error
 * step, since the sequence stops at the first step that does not pass. An assertion that cannot be
 * evaluated (invalid selector, no reading from the driver, a runner that throws) is `error` with
 * `cause: 'assertion'`. An abort during an assertion is a budget stop like any other (reason
 * `timeout`, `budget` or `cancelled`). Each assertion is listed in `TestResult.assertions` (teardown's
 * in `teardown.steps` only) and emitted as an `assertion` event after its `step-end`. Assertions in
 * teardown never change the test's verdict. A bad `assertionTimeoutMs` is a RangeError before
 * anything runs.
 *
 * Secrets: with a vault, every message runTest builds (step messages, thrown errors, assertion
 * messages, the test's message) goes through `vault.scrub`, which masks every vault value. The
 * `${secrets.x}` placeholders in an assertion are resolved with `vault.forTest(test.secrets)` just
 * before it is evaluated (a placeholder the test may not use is an assertion error); the runner
 * gets `scrub` too, so it can mask screen text before normalizing it.
 *
 * Replay cache: with `cache`, a test that passed has its action steps' resolved actions stored
 * (see recorder.ts) after `sink.finish` (and only when it succeeded), the write bounded by
 * `cache.writeTimeoutMs`; a test that did not pass stores nothing but its self-heals (below).
 * Recording never changes the result. A step whose run took a detour (an `action-failed` event whose cause says something may
 * have reached the device or the screen left the app: `driver` (refused, failed or timed-out
 * action) or `foreground` (not performed because another app came in front); or a `launch_app` of a
 * test app after the step had been in the app and left it) is not stored and its old entry is
 * removed. An action that was never sent (`grounding`, `validation`, `policy`) is not a detour.
 * Nothing is recorded when `budget.dispose()` threw. The screen in the key is the one the
 * driver reports with the observation (`Observation.screen`); without one nothing is recorded.
 *
 * Replay: in the cache's `replay` mode (the default; never with `--cache off` or `--cache update`,
 * nor with `cache.requireAppBinaryHash` and no build hash for the test's platform),
 * before each action step of the main sequence (setup and steps; never the check-only step,
 * assertions or teardown) runTest builds the recorder's scope and chained key and looks the step
 * up. The scope's screen is the first one the driver reported in the test (an earlier step's, else
 * a stable observation taken at the step's start, which is also the step's first observation); no
 * reported screen, no replay. On a hit the entry's actions are replayed with no model call (see
 * replayer.ts: visible-only selector re-find with context, settled-screen and on-screen checks,
 * cached actions limited to what the live planner can emit, its policy and outside-app rule,
 * secrets resolved only for the driver), their `observe` and `act` events emitted as `agent`
 * events with `source: 'cache'` (scrubbed with the vault like live ones), and the step passes
 * with the replayed actions as its result (so a green run records exactly them). A step whose entry
 * says it asks for a check, and in pro the step the expected state is judged with, replays its
 * actions and then looks live, as a check-only step ("Verify (observe only): …", pro: with the
 * verifier), whose verdict is the step's; if it does not pass, its message says the actions were
 * replayed from the cache and suggests `--cache update`. A miss at any action (no entry, selector
 * missing or ambiguous, screen mismatch, policy, unresolved secret, driver failure, too few actions
 * left) stops the replay and the step runs live from the current screen with what is left of its
 * action cap; its result holds the replayed actions, then the live ones. Caveat: after a partial
 * replay the planner starts from a screen part-way through the step (it sees the step's goal and
 * that screen, not the replayed actions). A driver failure during replay marks the step detoured,
 * and so do keys that nothing was seen to take (a miss too: the planner is also told that).
 * Replayed actions count toward the step's and the test's action budgets and cost nothing; the
 * signal is checked before each action. Each looked-up step gets one `replay` result event (`hit`
 * or `miss`) and `StepRecord.replay`, preceded, when an entry was found, by a `replay` `attempt`
 * event before the replayed actions' events; `TestResult.cache` counts steps replayed (`hits`) and
 * not replayed (`misses`: run live, or aborted during the lookup or the replay). Every text a
 * replay puts in a reason, miss reason or message goes through the vault's scrub.
 *
 * Self-heal: a step whose cached entry was found but missed (at the first action or part-way) and
 * that then passed live (before the budget signal fired) is queued to replace that one entry,
 * under the same scope and chained key the lookup used, with the step's whole result (replayed
 * actions, then live ones). When `expected_state` has text, the last action step is queued only once
 * the expected-state check (its own or the check-only step) and the expected_state asserts have all
 * passed. Queued heals are written after the test, in the
 * recorder's place: after `budget.dispose` and `sink.finish`, in the same write as a green run's
 * recorder (one `put`, bounded by `cache.writeTimeoutMs`), whatever the test's outcome, so a later
 * step failing keeps the heal and a slow write never touches the test's clock or result; a test
 * that then timed out or hit a cost limit still writes its earlier heals. Nothing is written when
 * `budget.dispose()` threw or when the sink's `finish` threw. No heal is written when the run was
 * cancelled at any point (`budget.reason === 'cancelled'` or the run signal fired, the check
 * teardown uses; also a cancel during teardown or `finish`); a test that passed before such a
 * cancel is still recorded as a green run. A write that times out may still land later. Only a
 * step the store would keep heals (it acted, took no detour, every action replayable, no string the
 * vault's scrub would change; see `healEntry`); otherwise nothing is queued. In a test that does
 * not pass the old entry then stays; in a passing test the recorder still sends the step to `put`,
 * which removes the old entry of a step it does not store (as for any green run). A step that does
 * not pass writes nothing: the old entry stays (the spec says replace only on a pass; a step that
 * misses and then fails live is likely a broken test, so its last good path is kept). A step with
 * no entry is not healed: it is stored only by a green run. Reporting: a
 * `replay` `heal-queued` event when the heal is queued, `TestResult.cache.healQueued` in the result
 * the sink gets, and `cache.healed` (how many the write stored) only in the result runTest returns,
 * since the write runs after `finish`; a `StepRecord` is never changed after its `step-end`. A
 * failed check after a replay hit is not retried live: it fails the step with the `--cache update`
 * hint (re-running the step's actions from a screen they already changed is not safe).
 *
 * Multi-device tests (`test.devices`, see the add-multi-device-flows change): `input.devices` gives
 * a driver (and optionally its platform and app ids) per role, and `input.driver` is the default
 * (first) role's. Steps run in lockstep: one at a time, in plan order, each on its `step.device`'s
 * driver, platform and app ids; the check-only step runs on the device of the last action in
 * `steps` (the default role's if there is none). Without a device for every role the test is
 * `error` with reason `infra` and nothing runs. Every role's driver feeds the same in-flight
 * tracking, so the grace wait and `deviceSettled` cover all of them. Step records and
 * `step-start` events carry `device`.
 *
 * Shared memory: a `remember` step reads the text of the one element its selector matches on its
 * device (`textReader`, default `createTextReader`: polled like an assertion, same timeout) and
 * keeps it for this attempt; it takes no device action. A read with no single element or no text
 * fails the step (`error` when nothing could be read); a value holding `${` fails it too, so screen
 * text never forms a placeholder. Each step's `${memory.x}` (in its goal, expected text, assertion
 * or selector) is filled in when it starts; an unset name or a value that joins the text next to
 * it into a `${...}` reference fails the step before anything reaches the agent, the vault or the
 * device. Records and events keep the placeholders. The replay cache is neither read nor written
 * for a multi-device test or one with memory.
 *
 * Remembered values are masked like secrets: every value stored (3 or more characters; a replaced
 * one too) is replaced by its `${memory.x}` placeholder in everything runTest reports (step, test
 * and teardown messages, assertion diffs, agent events), with or without a vault. A `remember`
 * message names the selector and the value's length, never the text, and a failed read lists the
 * matches' roles and ids only. The model still sees the values in the goals it is given. A value
 * can be on screen before its `remember` step reads it: the final result is redacted again with
 * every stored value. Events sent before the read (agent events such as an `observe` of that
 * screen, and the earlier steps' `step-start`, `step-end` and `assertion` events) were sent with
 * it, since an event cannot be recalled once the sink has it; so `finish` gives the sink the
 * memory's redact (`SinkFinish.redactMemory`, only when memory holds values) to mask what it
 * stored: jsonlSink rewrites the attempt's events.jsonl and network.har through it (see sink.ts).
 * An `onEvent` observer that saw those events live (a progress feed) keeps them. Events from the
 * read on are masked as they are sent. A value one attempt read can be on screen in another (an
 * attempt that failed before its `remember` step): runSuite masks every attempt's saved files
 * with the values of all attempts of the test (`ArtifactSink.remask`, `RunTestInput.memory`).
 *
 * Video (`recordVideo`): each device's screen is recorded into `artifactsDir` (`video.mp4`, or
 * `video-<role>.mp4` per role of a multi-device test), started once the test will run, before its
 * first step (setup included), and stopped after teardown, also after a failure, timeout or cancel.
 * A test that uses secrets (`${secrets.x}`, device secrets, saved one-time codes) is not recorded:
 * one `recording` warning, "not recorded: the test uses secrets"; nor is any test whose sink does
 * not declare `handlesVideo` (a warning too). Each recording is written under a
 * dot-name (`.video.mp4.part`) that a sink renames when it keeps the video (see video.ts); one that
 * gets no `video` event has its file deleted. Each start and stop call is bounded by
 * `recordingTimeoutMs` (default 10 s for a start, 55 s for a stop) and made on the raw driver, so a recorder never counts as a
 * step's driver call still running; a start also gives up when the test's signal fires (a run
 * cancel). Recording never changes the result: a device that cannot record (a real iOS device), a
 * recorder that fails or does not answer, or no `artifactsDir` is a `recording` warning event. A
 * recording that stopped cleanly gets a `video` event (its file, role, `startedAt`,
 * `stopRequestedAt`, `stoppedAt`) before the result; every `step-start` carries `at`, on the same
 * clock, so a viewer can find a step's time in the video. The test's timeout clock is paused while
 * recordings start and stop (TestBudget.pauseTimeout), so a slow recorder never times a test out;
 * that time still counts in `durationMs`. Remembered values (`${memory.x}`) do not stop a recording,
 * as they do not stop screenshots: they are not secrets. But an attempt one of whose screenshots
 * the sink withholds for showing a remembered value (see sink.ts) keeps no video either: the same
 * pixels are in it.
 *
 * Sink: an `onEvent` that throws does not affect the test: the error is swallowed and counted in
 * `eventErrors`. `finish` is called exactly once; if it throws, runTest rejects with a SinkError
 * that carries the result and the cause.
 *
 * Network capture (`networkCapture`, `apollo-run run --capture-network`): started on the test's
 * device (every role's, in a multi-device test) before the first step, so setup, steps and
 * teardown are all captured. A start that fails makes the test an `infra` error and no step runs
 * (nor teardown); the device is reported unsettled, since a failed attach may have left its proxy. After teardown, and also after an abort or an unexpected error, the session's
 * `finish` stops the capture and writes the HAR redacted with the test's own scrub (the vault, its
 * runtime codes and remembered values); its summary is `TestResult.network`. A `finish` that
 * throws, or that has not returned within `NETWORK_FINISH_TIMEOUT_MS` (then its `abort` is called),
 * becomes `network.problem`: capture never changes the test's status (runSuite reports the problem
 * as a `network` run problem). A proxy that may not have been reset (`proxyReset: false`, also on a
 * timeout) makes `deviceSettled` false.
 */

export type Usage = StepResult['usage'];

/** One of a capture's slowest requests (from the redacted HAR). */
export interface NetworkRequestSummary { method: string; url: string; status: number; timeMs: number }

/** `TestResult.network`: what the test's network capture recorded. */
export interface NetworkSummary {
  /** The redacted HAR's path relative to the test's artifacts dir (`network.har`); absent when none was written. */
  har?: string;
  /** Requests captured. */
  total: number;
  /** Responses with status >= 400, or no response at all (status 0). */
  failed: number;
  /** The slowest requests, slowest first (at most five). */
  slowest: NetworkRequestSummary[];
  /** Request count per `host[:port]`. */
  byHost: Record<string, number>;
  /** Why the capture is incomplete or missing (scrubbed). */
  problem?: string;
  /**
   * False when the device's proxy may still point at the capture (its reset failed or did not
   * finish): runTest then reports the device as not settled, so a pool resets it before reuse.
   */
  proxyReset?: false;
  /**
   * TLS connections the capture forwarded without decrypting, so not in the HAR, per `host:port`.
   * Expected on Android, whose apps do not trust the capture's certificate: not a `problem`.
   */
  httpsNotCaptured?: Record<string, number>;
  /** Roles of a multi-device test whose device could not be captured. */
  devicesNotCaptured?: string[];
}

/** A started capture (see "Network capture" at the top of this file). */
export interface NetworkCaptureSession {
  /**
   * Stops the capture, resets the device's proxy and writes the HAR redacted with `scrub`. Called
   * exactly once. It gets no signal: it must bound its own waits.
   */
  finish(scrub: (text: string) => string): Promise<NetworkSummary>;
  /**
   * Called when `finish` has not returned within NETWORK_FINISH_TIMEOUT_MS: kill the capture and
   * remove its files, and write no artifact afterwards. Must not throw.
   */
  abort?(): Promise<void>;
}

/** Per-test network capture (`RunTestInput.networkCapture`). */
export interface NetworkCaptureHook {
  /**
   * Routes `driver`'s traffic through a capture proxy. `signal` is the test's budget signal. A
   * throw makes the test an `infra` error; the hook must release whatever it started first.
   * A multi-device test also passes every role's driver (`driver` being the first role's).
   */
  start(driver: Driver, signal: AbortSignal, devices?: readonly { role: string; driver: Driver }[]): Promise<NetworkCaptureSession>;
}

/** How long runTest waits for `NetworkCaptureSession.finish` before giving up on it. */
export const NETWORK_FINISH_TIMEOUT_MS = 60_000;

/** Where an executed step came from. */
export type StepPhase = 'setup' | 'steps' | 'check' | 'expected' | 'teardown';

/** One evaluated `assert:` entry. */
export interface AssertionRecord {
  /** The step's `StepRecord.index`. */
  index: number;
  phase: StepPhase;
  /** The assertion as JSON (scrubbed). */
  text: string;
  source: SourceRef;
  status: 'passed' | 'failed' | 'error';
  message: string;
  durationMs: number;
  /** Observations taken, when the runner reported it. */
  attempts?: number;
  /** On a failure: selector, expected and actual (scrubbed). */
  diff?: AssertionDiff;
}

export interface StepRecord {
  /**
   * Position in the executed sequence: setup steps first, then steps, then the check-only
   * expected-state step (if any), then expected_state assertions, then teardown steps.
   */
  index: number;
  kind: ResolvedStep['kind'];
  /** The step text, or the assertion as JSON. */
  text: string;
  source: SourceRef;
  /** The device role the step ran on, in a multi-device test. */
  device?: string;
  status: 'passed' | 'failed' | 'inconclusive' | 'error';
  message: string;
  /** Why a step that passed may not have done what the test reads like (scrubbed). */
  warning?: string;
  /** The agent's own result, for action steps that returned one (also after an abort, if it settled within the grace period). */
  result?: StepResult;
  /** Tokens and cost the step reported. */
  usage: Usage;
  /** For assert steps: attempts and, on failure, the diff. */
  assertion?: Pick<AssertionRecord, 'attempts' | 'diff'>;
  /**
   * Set when the replay cache was read for this step: `hit` (its actions were replayed, no model
   * call for them) or `miss` (it ran live; `reason` says why, scrubbed), with how many actions were replayed.
   */
  replay?: { status: 'hit' | 'miss'; actions: number; reason?: string };
  /** What the run's meter charged this test while the step ran (includes calls the step could not report, e.g. after an abort). */
  meteredCostUsd: number;
  actionsUsed: number;
  durationMs: number;
}

/**
 * Why a test ended without a verdict: its budget signal fired, (`setup`) a setup step did not pass,
 * or (`infra`) the suite runner could not run it at all (no device, the sink or the test's budget
 * config failed). runTest itself never sets `infra`; runSuite does.
 */
export type TestResultReason = AbortReason | 'setup' | 'infra';

/** For reason `budget`: the test's or the run's cost limit, or the test's action total (`actions`). */
export type TestBudgetScope = BudgetAbortScope | 'actions';

export interface TeardownResult {
  status: 'passed' | 'failed' | 'error';
  /** Teardown did not run: the run was cancelled, or a step was still running on the device. */
  skipped: boolean;
  /** A step did not pass on its own account, not because teardown was stopped. */
  stepFailed?: boolean;
  /**
   * Why teardown's own signal fired, when it did: its timer (`timeout`), its dollar cap or the
   * run's (`budget`, with `budgetScope` `test` for teardown's own cap, `run` for the run's), or a
   * run cancel (`cancelled`, also set when teardown was skipped because of one).
   */
  reason?: AbortReason;
  budgetScope?: BudgetAbortScope;
  message: string;
  /** Teardown's steps, with their actions. These actions are not in `TestResult.actionsUsed`. */
  steps: StepRecord[];
  /**
   * What the meter charged while teardown ran, under `<testId>#teardown` (never the test's own id,
   * so never against the test's cost limit). Not part of `TestResult.meteredCostUsd`.
   */
  costUsd: number;
  /** Sum of what the teardown steps reported. Not part of `TestResult.usage`. */
  usage: Usage;
  /** How long teardown ran (0 when skipped). Included in `TestResult.durationMs`. */
  durationMs: number;
}

export interface TestResult {
  testId: string;
  status: 'passed' | 'failed' | 'error';
  /** `assertion` when an `assert:` decided the outcome: it failed, or could not be evaluated. */
  cause?: 'assertion';
  /** On an assertion failure: what the assertion wanted and what the screen showed (scrubbed). */
  diff?: AssertionDiff;
  /** Every assertion the test's own sequence evaluated, in order (teardown's are in `teardown.steps`). */
  assertions: AssertionRecord[];
  /**
   * Set when the test's budget signal fired (and on a `failed` verdict when the budget also
   * tripped), when the action total ran out (`budget`), or when a setup step did not pass (`setup`).
   */
  reason?: TestResultReason;
  /** Set when `reason` is `budget`: the test's or the run's cost limit, or the test's action total. */
  budgetScope?: TestBudgetScope;
  message: string;
  steps: StepRecord[];
  /** Sum of what the steps reported (teardown excluded: see `teardown.usage`). */
  usage: Usage;
  /**
   * This test's spend on the run meter before teardown (authoritative for the cost limit).
   * Teardown spend is in `teardown.costUsd`.
   */
  meteredCostUsd: number;
  /**
   * `meteredCostUsd` split by model role (planner, grounder, verifier, ...), from the meter's
   * per-role summary for this test before teardown. Roles with no calls are omitted.
   */
  costByRole: Partial<Record<Role, number>>;
  /** Device actions of the test's own steps. Teardown actions are in `teardown.steps`, not here. */
  actionsUsed: number;
  /** Wall time from the budget's start to the end of teardown. The test's own time is `durationMs - (teardown?.durationMs ?? 0)`. */
  durationMs: number;
  /**
   * False when a step (or teardown step) was still running when runTest gave up on it after the
   * grace period: a driver call may still land on the device. A pool must reset or discard the
   * device before reusing it.
   */
  deviceSettled: boolean;
  /** Set when the test has teardown steps. Never changes `status`. */
  teardown?: TeardownResult;
  /** Set when the test ran with network capture and the capture started. Never changes `status`. */
  network?: NetworkSummary;
  /** How many `sink.onEvent` calls threw (they are swallowed). Omitted when none did. */
  eventErrors?: number;
  /** Where the test's time went, per phase of an action (teardown included); omitted when no step reported any. */
  timings?: PhaseTimings;
  /**
   * Set when the replay cache was read: action steps replayed from it (`hits`) and run live
   * (`misses`); of the misses, steps queued to self-heal (`healQueued`, one `replay` `heal-queued`
   * event each) and how many of those the write after the test stored (`healed`). That write runs
   * after `sink.finish`, so `healed` is set only on the result runTest returns (0 when nothing was
   * stored: a run cancel, a refused, failed or timed-out write), never on the one the sink got (nor
   * on a SinkError's, since nothing is written then). For a retried test, runSuite's result sums
   * each count over every attempt that ran.
   */
  cache?: { hits: number; misses: number; healQueued: number; healed?: number };
  /**
   * Set by runSuite when the test was retried: how many attempts ran. This result is the last,
   * unless the last retry ended in an error (then the failed attempt before it stands; see the run's `retry` problem).
   */
  attempts?: number;
  /** Set by runSuite: an earlier attempt failed and this one passed. */
  flaky?: boolean;
  /** Set by runSuite when the test was retried: the earlier attempts' messages (scrubbed), oldest first. */
  flakyFailures?: string[];
  /**
   * Set by runSuite when the test was retried: what the meter charged for every other attempt
   * (their `meteredCostUsd` plus teardown `costUsd`). Not part of `meteredCostUsd`, which stays
   * this attempt's spend against its own cost limit.
   */
  retriedCostUsd?: number;
  /** Set by runSuite when the test was retried: the other attempts' `durationMs` (teardown included). Not part of `durationMs`. */
  retriedDurationMs?: number;
  /**
   * Set by runSuite when the test was retried: the other attempts' device actions (teardown
   * included). Not part of `actionsUsed`, which stays this attempt's count against its own limit.
   */
  retriedActions?: number;
  /** Set by runSuite when the test's last retry was stopped by the run's cost limit (the failed result before it stands). */
  retryStoppedByRunLimit?: boolean;
}

export type TestEvent =
  /** `at`: when the step started, on the budget's clock (epoch ms with the real clock); a `video` event's times are on the same clock. */
  | { type: 'step-start'; index: number; kind: ResolvedStep['kind']; text: string; source: SourceRef; device?: string; at?: number }
  /** `source: 'cache'`: an observation or action of a replayed step (no model involved). */
  | { type: 'agent'; index: number; event: FlashEvent; source?: 'cache' }
  /**
   * The replay cache for an action step. `attempt`: an entry was found and its actions are about to
   * be replayed (before their `agent` events). Then exactly one result for every looked-up step:
   * replayed (`hit`) or run live (`miss`, with the scrubbed reason; no entry, a miss part-way, or an
   * abort during the replay), after the replayed actions' events and before any live ones.
   */
  | { type: 'replay'; index: number; status: 'attempt' }
  | { type: 'replay'; index: number; status: 'hit' | 'miss'; actions: number; reason?: string }
  /**
   * Self-heal: the step missed, passed live, and its entry (`actions` long) is queued to replace the
   * old one in the cache write after the test. After the step's `step-end`; for the step carrying
   * the expected-state check, after the last expected_state assertion passed. Whether the write
   * stored it is only in the result runTest returns (`cache.healed`).
   */
  | { type: 'replay'; index: number; status: 'heal-queued'; actions: number }
  | { type: 'step-end'; step: StepRecord }
  | { type: 'assertion'; assertion: AssertionRecord }
  /** `recordVideo`: a device's recording that ended cleanly (see video.ts), emitted after teardown. */
  | VideoEvent
  /** `recordVideo`: a recording that did not start or stop cleanly. A warning: the result does not change. */
  | RecordingEvent;

/** Where a test's events and final result go (report, logs, JUnit). */
export interface ArtifactSink {
  /**
   * Events arriving after `finish` was called (from a step still unwinding after an abort) are
   * dropped. A throw here is swallowed (counted in `TestResult.eventErrors`): it never fails the test.
   */
  onEvent?(event: TestEvent): void;
  /**
   * Called exactly once, also after an abort or an unexpected error. A throw becomes a SinkError.
   * `saved` is what the sink must still do to what it already stored (see SinkFinish).
   */
  finish(result: TestResult, saved?: SinkFinish): void | Promise<void>;
  /**
   * The files this sink wrote for the test (screenshots, logs, video), as CI should resolve them.
   * runSuite reads it once, after `finish`, and puts the paths in the test's report entry (JUnit
   * attachments, `summary.json`). A throw is a sink problem; the test keeps its result.
   */
  artifacts?(): readonly string[];
  /**
   * The sink keeps or deletes the recordings of `recordVideo` (see video.ts): it renames a `video`
   * event's part file to its `file` when it keeps it, deletes it otherwise, and deletes every part
   * file of the attempt at `finish`. Without it, runTest records nothing (a `recording` warning):
   * no one would ever rename or delete the files.
   */
  readonly handlesVideo?: true;
  /**
   * Called by runSuite once every attempt of the test has ended, after `finish`, when another
   * attempt remembered a value this attempt's memory does not hold (a value one attempt read can be
   * on screen in another, such as one that failed before its `remember` step): `redact` masks every
   * value any attempt of the test remembered. The sink masks what it stored again, as `finish` does
   * with `SinkFinish.redactMemory` (jsonlSink rewrites events.jsonl and the HAR, withholds
   * screenshots and the video). runSuite reads `artifacts()` again after it. `keys` names the values
   * `redact` masks, sorted (as `SinkFinish.memoryKeys`). A throw is a sink problem; the test keeps
   * its result.
   */
  remask?(redact: (text: string) => string, keys: readonly string[]): void | Promise<void>;
}

/** What runTest asks of a sink at `finish`, about the events it already got. */
export interface SinkFinish {
  /**
   * Set when the attempt's memory holds values: TestMemory.redact, which replaces every stored
   * value with its `${memory.x}` placeholder. Events sent before the `remember` step that read a
   * value (an observation of the screen that showed it, the model's reasoning about it) still hold
   * it; a sink that stored them masks them with this (jsonlSink rewrites its events.jsonl).
   */
  redactMemory?: (text: string) => string;
  /**
   * The names of the values `redactMemory` masks, sorted (TestMemory.names), never the values:
   * jsonlSink records them on the rewritten result line (`memoryMasked`), so a reader knows which
   * keys the file was masked for. Without it, a rewrite records an empty list.
   */
  memoryKeys?: readonly string[];
}

/** `sink.finish` threw: the test's result is kept on the error. */
export class SinkError extends Error {
  readonly result: TestResult;
  constructor(result: TestResult, cause: unknown) {
    super(`artifact sink failed for test ${result.testId}: ${cause instanceof Error ? cause.message : String(cause)}`, { cause });
    this.name = 'SinkError';
    this.result = result;
  }
}

/** The device of one role of a multi-device test. */
export interface RoleDevice {
  driver: Driver;
  /** Default: `driver.device.platform`. */
  platform?: Platform;
  /** App ids of this role's platform; default `RunTestInput.appIds` when the role is on the default device's platform (or either is unknown). */
  appIds?: readonly string[];
}

/** What a model client made for a test may use besides the meter. */
export interface LlmHooks {
  /**
   * Stops the test's timeout clock until the returned function is called (TestBudget.pauseTimeout).
   * For a client whose answers come from outside the run, such as the agent that started it over
   * MCP: how long that agent takes is not the test's time. Teardown has its own timer, which this
   * does not stop (`teardownTimeoutMs`). Absent when the budget cannot pause.
   */
  pauseTimeout?(): () => void;
}

export interface RunTestInput {
  test: CompiledTest;
  /** The device of a one-device test; of a multi-device test, the default (first) role's. */
  driver: Driver;
  /**
   * A multi-device test's devices, one per role of `test.devices` (see the top of this file).
   * Without an entry for every role the test is an `infra` error and nothing runs.
   */
  devices?: Readonly<Record<string, RoleDevice>>;
  /** Reads `remember` steps' values; default `createTextReader` with `assertionTimeoutMs`. */
  textReader?: TextReader;
  /**
   * The model client, or a factory given the budget's meter. Calls must be charged to
   * `budget.meter` (the factory form guarantees it), or the cost limit never trips.
   */
  llm: StructuredLlm | ((meter: CostMeter, hooks: LlmHooks) => StructuredLlm);
  /** Started for this test (`RunBudget.startTest`). runTest disposes it. */
  budget: TestBudget;
  sink: ArtifactSink;
  profile?: Profile;
  /**
   * In flash, have the verifier judge `expected_state` text too, as pro does: the check-only step
   * then needs a second model call to pass, so the model that did the steps does not judge alone.
   */
  verifyExpected?: boolean;
  /** The test's app ids, the app under test first. */
  appIds?: readonly string[];
  platform?: Platform;
  /**
   * The env vault; the test's declared secrets (`test.secrets`) are typed from it, and every runner
   * message is scrubbed with it. A test with `runtimeSecrets` (one-time codes saved by `device:`
   * steps) runs on `vault.forTest(test.secrets, { runtime })`, whose scrub also covers those codes.
   */
  vault?: SecretVault;
  /** `inboxes:` of the env file, for `device: {otp: {email}}` steps. */
  inboxes?: Readonly<Record<string, InboxConfig>>;
  /** HTTP for inbox calls; tests pass a fake. Default: global fetch. */
  inboxFetch?: typeof fetch;
  /** Evaluates `assert:` entries. Default: `createAssertionRunner({ timeoutMs: assertionTimeoutMs })`. */
  assertions?: AssertionRunner;
  /** How long the default assertion runner waits for an assertion to hold; must be > 0. Default 5000 ms. */
  assertionTimeoutMs?: number;
  /** How long to wait for an aborted step to settle before giving up on it. Default 2000 ms. */
  graceMs?: number;
  /** Teardown's own time limit. Default 30000 ms. */
  teardownTimeoutMs?: number;
  /** Teardown's own dollar cap (under `<testId>#teardown`), unless the test sets one. Default: the test's `maxCostUsd`. */
  teardownMaxCostUsd?: number;
  /** The replay cache. Omitted: nothing is recorded (`--cache off`). */
  cache?: TestCacheOptions;
  /** `driver.waitForStable` settings for every step: the live loop's, replay's and the replay scope's first observation. */
  stable?: { pollMs?: number; capMs?: number };
  /**
   * The live agent's opt-ins beyond the test's app ids (ActionPolicy, such as `allowClearState`);
   * default none. Replay keeps the default policy, so a cached action that needs one is a miss and
   * its step runs live. `allowLeaveApp` is not read here: a test may leave its app (answer a
   * permission dialog, open Settings) unless it sets `stay_in_app`, live and replayed alike.
   */
  allow?: Omit<ActionPolicy, 'appIds'>;
  /** Most actions one planner turn may give (FlashStepInput.maxBatch; models config `batch_actions`). Default 1. */
  maxBatch?: number;
  /** Network capture for this test (see "Network capture" at the top of this file). Default: none. */
  networkCapture?: NetworkCaptureHook;
  /**
   * Record each device's screen for this attempt (`--record-video`) into `artifactsDir`:
   * `video.mp4`, or `video-<role>.mp4` per role of a multi-device test. See "Video" at the top.
   */
  recordVideo?: boolean;
  /** The attempt's artifacts dir, next to its events.jsonl (runSuite sets it); videos go there. */
  artifactsDir?: string;
  /** How long one startRecording or stopRecording call may take. Default 10000 ms, and 55000 ms for a stop. */
  recordingTimeoutMs?: number;
  /**
   * The attempt's shared memory: empty, one per attempt. Default a new one. runSuite passes its
   * own, so that it still holds the values after runTest returns or throws: it masks the other
   * attempts' saved files with them (ArtifactSink.remask), and a sink it has to finish itself after
   * a runner error gets them as `SinkFinish.redactMemory`.
   */
  memory?: TestMemory;
}

export const DEFAULT_GRACE_MS = 2_000;
export const DEFAULT_TEARDOWN_TIMEOUT_MS = 30_000;

const zero = (): Usage => ({ inputTokens: 0, outputTokens: 0, costUsd: 0 });
const addUsage = (to: Usage, u: Usage): void => {
  to.inputTokens += u.inputTokens;
  to.outputTokens += u.outputTokens;
  to.costUsd += u.costUsd;
};
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** A copy of `value` with every string passed through `f`. */
function someString(value: unknown, f: (s: string) => boolean): boolean {
  if (typeof value === 'string') return f(value);
  if (Array.isArray(value)) return value.some((v: unknown) => someString(v, f));
  if (value && typeof value === 'object') return Object.values(value).some((v: unknown) => someString(v, f));
  return false;
}

function mapStrings<T>(value: T, f: (s: string) => string): T {
  if (typeof value === 'string') return f(value) as T;
  if (Array.isArray(value)) return value.map((v: unknown) => mapStrings(v, f)) as T;
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, mapStrings(v as unknown, f)])) as T;
  }
  return value;
}

/** The expected_state text entries, joined; assert entries are left to the assertion runner. */
export function expectedText(test: Pick<CompiledTest, 'expected_state'>): string | undefined {
  const text = test.expected_state.flatMap((s) => (s.kind === 'action' ? [s.text] : [])).join('\n');
  return text || undefined;
}

type Settled<T> =
  | { settled: true; ok: true; value: T; beforeAbort: boolean }
  | { settled: true; ok: false; error: unknown; beforeAbort: boolean }
  | { settled: false };

/**
 * The driver, with every call that returns a promise tracked until it settles. The Flash loop
 * stops waiting for a driver call when its signal fires (untilAborted), so a step can settle while
 * the call it abandoned is still running on the device: `inFlight` is how runTest sees that.
 */
function trackDriver(driver: Driver, inFlight = new Set<Promise<void>>()): { driver: Driver; inFlight: Set<Promise<void>> } {
  const tracked = new Proxy(driver, {
    get(target, prop) {
      const value: unknown = Reflect.get(target, prop, target);
      if (typeof value !== 'function') return value;
      return (...args: unknown[]): unknown => {
        const out: unknown = (value as (...a: unknown[]) => unknown).apply(target, args);
        if (out && typeof (out as PromiseLike<unknown>).then === 'function') {
          const p: Promise<void> = Promise.resolve(out as PromiseLike<unknown>).then(() => {}, () => {});
          inFlight.add(p);
          void p.then(() => inFlight.delete(p));
        }
        return out;
      };
    },
  });
  return { driver: tracked, inFlight };
}

const EMPTY_NETWORK = (): NetworkSummary => ({ total: 0, failed: 0, slowest: [], byHost: {} });

/** `session.finish`, bounded by NETWORK_FINISH_TIMEOUT_MS; a throw or a timeout becomes `problem`. */
async function finishCapture(session: NetworkCaptureSession, scrub: (text: string) => string, clock: Clock): Promise<NetworkSummary> {
  let timer: unknown;
  const timedOut = new Promise<'timeout'>((resolve) => { timer = clock.setTimeout(() => resolve('timeout'), NETWORK_FINISH_TIMEOUT_MS); });
  try {
    const out = await Promise.race([session.finish(scrub), timedOut]);
    if (out === 'timeout') {
      // The session may still be resetting the device or writing: stop it, and keep the device for a reset.
      void session.abort?.().catch(() => undefined);
      return { ...EMPTY_NETWORK(), problem: `network capture did not finish within ${NETWORK_FINISH_TIMEOUT_MS / 1000} s`, proxyReset: false };
    }
    return out.problem !== undefined ? { ...out, problem: scrub(out.problem) } : out;
  } catch (err) {
    return { ...EMPTY_NETWORK(), problem: scrub(`network capture failed: ${messageOf(err)}`) };
  } finally {
    clock.clearTimeout(timer);
  }
}

/** Resolves once no tracked driver call is in flight. */
async function drained(inFlight: Set<Promise<void>>): Promise<void> {
  while (inFlight.size) await Promise.all([...inFlight]);
}

/**
 * Wait for `promise`, or for `signal`; after an abort keep waiting up to `graceMs` for it to
 * settle and for the driver calls in `inFlight` to finish. `beforeAbort` says whether it settled
 * before the signal fired.
 */
async function settle<T>(
  promise: Promise<T>,
  signal: AbortSignal,
  graceMs: number,
  inFlight: Set<Promise<void>>,
  clock: Clock,
): Promise<Settled<T>> {
  const box: { s: Settled<T> } = { s: { settled: false } };
  const tracked = promise.then(
    (value) => { box.s = { settled: true, ok: true, value, beforeAbort: !signal.aborted }; },
    (error: unknown) => { box.s = { settled: true, ok: false, error, beforeAbort: !signal.aborted }; },
  );
  await new Promise<void>((resolve) => {
    if (signal.aborted) return resolve();
    const onAbort = (): void => resolve();
    signal.addEventListener('abort', onAbort, { once: true });
    void tracked.then(() => { signal.removeEventListener('abort', onAbort); resolve(); });
  });
  if (signal.aborted && (!box.s.settled || inFlight.size)) {
    let timer: unknown;
    await Promise.race([tracked.then(() => drained(inFlight)), new Promise<void>((r) => { timer = clock.setTimeout(r, graceMs); })]);
    if (timer !== undefined) clock.clearTimeout(timer);
  }
  return box.s;
}

/** One entry of the executed sequence. */
interface Planned {
  step: ResolvedStep;
  phase: StepPhase;
  /** The goal given to the agent, when it differs from the step text. */
  goal?: string;
  /** Pro: shown to the verifier. */
  expected?: string;
  /**
   * What reads the screen after this action step, on its device, before the next step whose agent can
   * act. The model is never told what these are: they only decide FlashStepInput.needsApp.
   */
  unattended?: readonly ResolvedStep[];
  /** Flash: the expected_state text the step's cache key holds, as pro's does; a later step checks it. */
  keyExpected?: string;
  /** The check-only step right after an action step: it is shown what that step's last action produced. */
  sees?: true;
}

interface StepRun {
  record: StepRecord;
  /** False when the step, or a driver call it started, was still running after the grace period. */
  settled: boolean;
  /** The test's action total is what stopped this step. */
  actionsExhausted: boolean;
  /** What the planner kept for later steps (not redacted with remembered values: only the model gets it). */
  keep?: string;
  /** What the step was told to do, remembered values filled in; unset when it never started. */
  told?: string;
}

/**
 * Run `test` and report it to `sink`. Never rejects because of the test itself: a budget abort,
 * a step error or an unexpected throw all become a result, and `sink.finish` is always called.
 * Only a `finish` failure rejects, as a SinkError carrying the result. After the budget signal
 * fires the test completes within the grace period (plus teardown), even if a driver or model call
 * ignores the signal. See the top of this file for verdicts, actions, teardown and secrets.
 */
export async function runTest(input: RunTestInput): Promise<TestResult> {
  const { budget, sink } = input;
  // Steps limited to another platform (`platform:`) are no part of this attempt.
  const test = testForPlatforms(input.test, (role) => {
    const device = role === undefined ? input : input.devices?.[role];
    return device?.platform ?? device?.driver.device?.platform;
  });
  /** The test's own wait (`assert_timeout_s`) wins over the run's. */
  const assertionTimeoutMs = test.assert_timeout_s !== undefined ? Math.max(1, Math.round(test.assert_timeout_s * 1000)) : input.assertionTimeoutMs;
  if (input.assertionTimeoutMs !== undefined) {
    try {
      checkAssertionDuration('assertionTimeoutMs', input.assertionTimeoutMs, true);
    } catch (err) {
      // A caller error, not a test outcome: nothing runs and the sink is not called.
      budget.dispose();
      throw err;
    }
  }
  const { driver, inFlight } = trackDriver(input.driver);
  // ---- Devices of a multi-device test: every role's driver feeds the same in-flight set ----
  const multi = !!test.devices;
  const roleDevices = new Map<string, { driver: Driver; platform?: Platform; appIds?: readonly string[] }>();
  const tracked = new Map<Driver, Driver>([[input.driver, driver]]);
  for (const d of test.devices ?? []) {
    const given = input.devices?.[d.role];
    if (!given) continue;
    let t = tracked.get(given.driver);
    if (!t) {
      t = trackDriver(given.driver, inFlight).driver;
      tracked.set(given.driver, t);
    }
    const platform = given.platform ?? given.driver.device?.platform;
    // The run's app ids belong to the default device's platform: another platform's role needs its own.
    const defaultPlatform = input.platform ?? input.driver.device?.platform;
    const appIds = given.appIds ?? (!platform || !defaultPlatform || platform === defaultPlatform ? input.appIds : undefined);
    roleDevices.set(d.role, { driver: t, ...(platform ? { platform } : {}), ...(appIds ? { appIds } : {}) });
  }
  const missingRoles = (test.devices ?? []).map((d) => d.role).filter((r) => !roleDevices.has(r));
  const single = { driver, ...(input.platform ? { platform: input.platform } : {}), ...(input.appIds ? { appIds: input.appIds } : {}) };
  /** The device a step runs on: its role's; a step that names none uses the default role's. */
  const deviceOf = (step: ResolvedStep): { driver: Driver; platform?: Platform; appIds?: readonly string[] } => {
    if (!multi) return single;
    const role = step.device ?? test.devices![0]!.role;
    const d = roleDevices.get(role);
    // Unreachable: the compiler checks roles and a missing device stops the test before any step.
    if (!d) throw new Error(`no device for role ${role}`);
    return d;
  };
  /** What the steps of this attempt that have run were told and kept, shown to each later action step. */
  const earlier: { steps: EarlierSteps['steps'][number][]; kept: EarlierSteps['kept'][number][] } = { steps: [], kept: [] };
  /** Keep a finished step for the later ones: what it was told to do, and what it kept for them. */
  const keepForLater = (run: StepRun): void => {
    const { record, told, keep } = run;
    const where = { number: record.index + 1, ...(record.device ? { device: record.device } : {}) };
    if (told !== undefined && (record.kind === 'action' || record.kind === 'device')) {
      earlier.steps.push({ ...where, text: told, ...(record.status === 'passed' ? {} : { failed: true }) });
    }
    if (keep) earlier.kept.push({ ...where, text: keep });
  };
  /** Shared memory of this attempt: values `remember` steps read, filled into later steps. */
  const memory = input.memory ?? new TestMemory();
  const textReader = input.textReader
    ?? createTextReader(assertionTimeoutMs !== undefined ? { timeoutMs: assertionTimeoutMs } : {});
  /** No replay cache for a multi-device test or one with memory (see the top of this file). */
  const cacheInput = multi || test.memory ? undefined : input.cache;
  const signal = budget.signal;
  const graceMs = input.graceMs ?? DEFAULT_GRACE_MS;
  // The test's own teardown time replaces the default; a caller that asks for more (the keyless MCP host) keeps it.
  const ownTeardownMs = budget.limits.teardownTimeoutMs;
  const teardownTimeoutMs = ownTeardownMs === undefined
    ? input.teardownTimeoutMs ?? DEFAULT_TEARDOWN_TIMEOUT_MS
    : Math.max(ownTeardownMs, input.teardownTimeoutMs ?? 0);
  const profile = input.profile ?? 'flash';
  const assertionRunner = input.assertions
    ?? createAssertionRunner(assertionTimeoutMs !== undefined ? { timeoutMs: assertionTimeoutMs } : {});
  // A test that saves one-time codes runs on its own scoped vault: the codes live (and are
  // scrubbed) only there, and are gone with this attempt.
  let runtimeVault: SecretVault | undefined;
  let runtimeVaultError: string | undefined;
  if (input.vault && test.runtimeSecrets?.length) {
    try {
      runtimeVault = input.vault.forTest(test.secrets, { runtime: test.runtimeSecrets });
    } catch (err) {
      runtimeVaultError = messageOf(err);
    }
  }
  const vault = runtimeVault ?? input.vault;
  /** The vault's scrub, then the remembered values (see "Shared memory" at the top of this file). */
  const scrub = (text: string): string => memory.redact(vault ? vault.scrub(text) : text);
  /** Email codes count only if they arrived after the attempt started, or after the previous email code. */
  let otpSince = new Date(budget.clock.now());
  /** One client per inbox for the attempt, so a code it already returned is never returned again. */
  const inboxClients = new Map<string, InboxProvider>();
  /**
   * The vault push text is typed with: the test's scope (with its runtime codes). TOTP seeds and
   * inbox credentials (`test.deviceSecrets`) are resolved through their own scope, never this one,
   * so no agent step can type them.
   */
  const typingVault = (): SecretVault | undefined => runtimeVault ?? input.vault?.forTest(test.secrets);
  const deviceSecret = (name: string): string => {
    if (!input.vault) throw new Error('this step needs an environment for its secrets');
    return input.vault.forTest(test.deviceSecrets ?? []).resolve(`\${secrets.${name}}`);
  };
  /**
   * The assertion, or the `remember` selector, with its `${secrets.x}` placeholders typed in, for
   * the runner only (never shown). One without placeholders is used as is: the vault is not scoped,
   * so a declared secret it lacks does not turn a plain assertion into an error.
   */
  const withSecrets = <T>(value: T): T => {
    if (!input.vault || !someString(value, containsSecretPlaceholder)) return value;
    const scoped = runtimeVault ?? input.vault.forTest(test.secrets);
    return mapStrings(value, (s) => scoped.resolve(s));
  };
  /** Whether a step that only reads the screen would pass on `obs`; false when that cannot be told (the check-only step needs a model). */
  const holdsOn = (step: ResolvedStep, obs: Observation, platform?: Platform): boolean => {
    try {
      if (step.kind === 'assert') return evaluateAssertion(withSecrets(mapStrings(step.assert, (t) => memory.fill(t))), obs, platform ? { platform } : {}).passed;
      return step.kind === 'remember' && readText(withSecrets(memory.fill(step.selector)), obs).passed;
    } catch {
      return false;
    }
  };
  const { maxActionsPerStep: perStep, maxActionsPerTest: perTest } = budget.limits;
  let llm: StructuredLlm | undefined;
  const llmHooks: LlmHooks = budget.pauseTimeout ? { pauseTimeout: () => budget.pauseTimeout!() } : {};
  const steps: StepRecord[] = [];
  const assertions: AssertionRecord[] = [];
  /** Record an assert step's result and emit it, after its step-end. */
  const noteAssertion = (record: StepRecord, phase: StepPhase): AssertionRecord | undefined => {
    if (record.kind !== 'assert') return undefined;
    const a: AssertionRecord = {
      index: record.index, phase, text: record.text, source: record.source,
      status: record.status === 'passed' || record.status === 'failed' ? record.status : 'error',
      message: record.message, durationMs: record.durationMs, ...record.assertion,
    };
    emit({ type: 'assertion', assertion: a });
    return a;
  };
  /**
   * A live step's agent event, deep-scrubbed with the remembered values when the test has memory
   * (the vault's values are already masked by the agent). The agent itself is not given them: the
   * planner scrubs the goal it sends, and the model has to see a value to type it.
   */
  const emitAgent = test.memory
    ? (index: number, event: FlashEvent): void => emit({ type: 'agent', index, event: memory.size ? redactDeep(event, (t) => memory.redact(t)) : event })
    : (index: number, event: FlashEvent): void => emit({ type: 'agent', index, event });
  /** Screen size the driver reported with each step's first observation, for the replay cache. */
  const screens = new Map<number, { width: number; height: number }>();
  /** Steps whose run took a detour replay should not repeat (see the top of this file). */
  const detoured = new Set<number>();
  /** Per step: the last foreground app observed, and whether the step was ever seen inside a test app. */
  const foreground = new Map<number, { app: string; wasInside: boolean }>();
  /**
   * With a vault, observation events reach the runner deep-scrubbed, foregroundApp included: an
   * app id is compared in the same form, so a test app whose id holds a vault value still matches.
   */
  const testApps = new Set((input.appIds ?? []).map(scrub));
  const isTestApp = (app: string): boolean => !!app && testApps.has(app);
  /** Watch an agent event of step `index` for the replay cache. */
  const noteForCache = (index: number, event: FlashEvent): void => {
    if (event.type === 'observe') {
      const reported = event.observation.screen;
      if (!screens.has(index) && reported && reported.width > 0 && reported.height > 0) {
        screens.set(index, { width: reported.width, height: reported.height });
      }
      const app = event.observation.foregroundApp;
      const prev = foreground.get(index);
      foreground.set(index, { app, wasInside: (prev?.wasInside ?? false) || isTestApp(app) });
    } else if (event.type === 'action-failed') {
      // Only when something may have reached the device or the screen left the app: an action that
      // was never sent (grounding, validation, policy) leaves the step's path as it was.
      if (event.cause === 'driver' || event.cause === 'foreground') detoured.add(index);
    } else if (event.type === 'act' && event.action.type === 'launch_app' && input.appIds?.length) {
      // A relaunch after the step had been in the app and left it is a recovery, not the step's path.
      // (A step that starts outside the app, e.g. after kill_app, and launches it is its own path.)
      const seen = foreground.get(index);
      if (seen && seen.wasInside && !isTestApp(seen.app)) detoured.add(index);
    }
  };
  /** The main sequence as the recorder sees it (teardown excluded). */
  const recorded: RecordedStep[] = [];
  /** The cache is read (replay mode): never with `--cache off` (no cache) or `--cache update`. */
  const cachePlatform = input.platform ?? input.driver.device?.platform;
  const cacheReads = !!cacheInput && (cacheInput.mode ?? 'replay') === 'replay'
    && (!cacheInput.requireAppBinaryHash || (!!cachePlatform && !!appBinaryHashFor(cacheInput, cachePlatform)));
  const cacheCount = { hits: 0, misses: 0 };
  /** Steps whose cached entry was found (a replay was attempted): only those self-heal. */
  const attempted = new Set<number>();
  /** Self-heal entries queued while the test runs; written after it (see the top of this file). */
  const heals: StepEntryInput[] = [];
  /** The heal of the last action step, held until the expected state was checked (see `heldIndex`). */
  let heldHeal: StepEntryInput | undefined;
  const queueHeal = (entry: StepEntryInput): void => {
    heals.push(entry);
    emit({ type: 'replay', index: entry.index, status: 'heal-queued', actions: entry.actions.length });
  };
  /** The scope and the plan's chained keys, once known; null when they cannot be (no reported screen): no replay. */
  let replayScope: { scope: CacheScope; keys: string[] } | null | undefined;
  const usage = zero();
  let actionsUsed = 0;
  let deviceSettled = true;
  let eventErrors = 0;
  let finished = false;
  const timings: PhaseTimings = {};
  const emit = (e: TestEvent): void => {
    if (finished) return;
    if (e.type === 'agent') addTiming(timings, e.event);
    try {
      sink.onEvent?.(e);
    } catch {
      eventErrors++;
    }
  };

  /** reason/budgetScope of the budget abort, when the signal fired. */
  const abortInfo = (): Pick<TestResult, 'reason' | 'budgetScope'> => (signal.aborted
    ? { ...(budget.reason ? { reason: budget.reason } : {}), ...(budget.budgetScope ? { budgetScope: budget.budgetScope } : {}) }
    : {});
  type Outcome = Pick<TestResult, 'status' | 'message' | 'reason' | 'budgetScope' | 'cause' | 'diff'>;
  const aborted = (): Outcome => ({
    status: 'error',
    message: scrub(signal.reason instanceof TestAbortedError ? signal.reason.message : `test ${test.id} aborted`),
    ...abortInfo(),
  });
  /**
   * A pass that arrived after the budget signal fired is kept only when the abort was a cost limit
   * that spend reached without going over (the call that reached it was within budget).
   */
  const passWithinBudget = (): boolean => {
    if (budget.reason !== 'budget') return false;
    if (budget.budgetScope === 'test') return !usdOver(budget.spentUsd(), budget.limits.maxCostUsd);
    if (budget.budgetScope === 'run') return !usdOver(budget.meter.total().costUsd, budget.meter.getRunLimits().usd ?? Infinity);
    return false;
  };

  /** The cache scope and keys for step `index` (see the top of this file), or undefined: no replay. */
  const scopeFor = async (index: number, signal: AbortSignal): Promise<{ scope: CacheScope; keys: string[]; first?: Observation } | undefined> => {
    if (replayScope === null) return undefined;
    if (replayScope) return replayScope;
    let screen: { width: number; height: number } | undefined;
    let first: Observation | undefined;
    for (let i = 0; i < index && !screen; i++) screen = screens.get(i);
    if (!screen) {
      // The step's first observation: the one the recorder would take the screen from.
      signal.throwIfAborted();
      first = await untilAborted(driver.waitForStable({ ...input.stable, signal }), signal);
      const reported = first.screen;
      if (reported && reported.width > 0 && reported.height > 0) screen = { width: reported.width, height: reported.height };
    }
    if (!screen || !cachePlatform) {
      replayScope = null;
      return undefined;
    }
    const cache = input.cache!;
    const scope: CacheScope = {
      testId: test.id,
      platform: cachePlatform,
      appVersion: cache.appVersion ?? UNKNOWN_APP_VERSION,
      ...(appBinaryHashFor(cache, cachePlatform) ? { appBinaryHash: appBinaryHashFor(cache, cachePlatform)! } : {}),
      screen,
    };
    replayScope = { scope, keys: stepKeys(scope, plan.map((p) => cacheStepText(p.step, p.expected ?? p.keyExpected))) };
    return { ...replayScope, ...(first ? { first } : {}) };
  };

  /**
   * An action step with the cache read: replay its entry, then (on a miss) run it live from where
   * the replay stopped; the step carrying the expected-state check runs that check live after a hit.
   */
  const replayThenLive = async (
    planned: Planned,
    index: number,
    stepSignal: AbortSignal,
    maxActions: number,
    record: StepRecord,
    live: (maxActions: number, check?: string, performed?: readonly ResolvedAction[], performedNote?: string) => Promise<StepResult>,
    text: string,
  ): Promise<StepResult> => {
    const note = (status: 'hit' | 'miss', actions: number, reason?: string): void => {
      if (status === 'hit') cacheCount.hits++;
      else cacheCount.misses++;
      record.replay = { status, actions, ...(reason !== undefined ? { reason: scrub(reason) } : {}) };
      emit({ type: 'replay', index, ...record.replay });
    };
    let entry: CachedStep | undefined;
    let first: Observation | undefined;
    let why = 'no cached entry for this step';
    try {
      const found = await scopeFor(index, stepSignal);
      if (!found) why = 'no cache scope: the driver reported no screen size';
      else {
        first = found.first;
        entry = await input.cache!.store.get(found.scope, found.keys[index]!);
      }
    } catch (err) {
      if (stepSignal.aborted) {
        note('miss', 0, 'aborted before the replay');
        throw err;
      }
      why = `cache lookup failed: ${messageOf(err)}`;
    }
    if (!entry) {
      note('miss', 0, why);
      return live(maxActions);
    }
    let resolve: ((text: string) => string) | undefined;
    if (input.vault) {
      try {
        resolve = secretsForStep(input.vault, test.secrets, runtimeVault).resolve;
      } catch (err) {
        resolve = () => { throw err; };
      }
    }
    const onEvent = (event: FlashEvent): void => {
      noteForCache(index, event);
      emit({ type: 'agent', index, event, source: 'cache' });
    };
    // What the recorded run judged and the actions alone do not show again: what the step itself
    // asks to check, and (pro) the expected state.
    const asked = [
      ...(planned.expected !== undefined ? [memory.fill(planned.expected)] : []),
      ...(entry.checks ? [`what this step asks to check holds once its actions are done. They are already done: ${text}`] : []),
    ].join('\nAlso: ');
    emit({ type: 'replay', index, status: 'attempt' });
    attempted.add(index);
    const outcome = await replayStep({
      entry,
      driver,
      signal: stepSignal,
      maxActions,
      ...(input.appIds ? { appIds: input.appIds } : {}),
      leaveApp: !test.stay_in_app,
      ...(resolve ? { resolve } : {}),
      ...(input.vault ? { scrub } : {}),
      ...(first ? { first } : {}),
      ...(input.stable ? { stable: input.stable } : {}),
      onEvent: input.vault ? scrubEvents(onEvent, scrub)! : onEvent,
      onActionScreens,
      clock: budget.clock,
    });
    const used = outcome.used;
    if (outcome.kind === 'aborted') {
      note('miss', outcome.actions.length, 'aborted during the replay');
      return { status: 'error', reason: 'aborted', actions: outcome.actions, actionsUsed: used, usage: zero() };
    }
    if (outcome.kind === 'hit') {
      note('hit', outcome.actions.length);
      const recorded = entry.checks ? { checks: entry.checks } : {};
      if (!asked) {
        return { status: 'passed', reason: `replayed ${outcome.actions.length} cached action(s)`, actions: outcome.actions, actionsUsed: used, usage: zero() };
      }
      // It only looks: its waits are no part of the step's path, and what it was asked is no part of
      // the step's own text, so only the entry's own flag is carried on.
      // What a look writes down is no value the step was given: the step kept none when it was recorded,
      // and a `keep` here would make every later step run live.
      const { checks: _looked, keep: _kept, ...check } = await live(maxActions - used, `Verify (observe only): ${asked}`);
      const reason = check.status === 'passed'
        ? check.reason
        : `${check.reason} (the step's actions were replayed from the replay cache without the model, then this check ran live; if the app or the step changed, rerun with --cache update to record the step live again)`;
      return { ...check, ...recorded, reason: scrub(reason), actions: outcome.actions, actionsUsed: used };
    }
    note('miss', outcome.actions.length, outcome.reason);
    if (outcome.detoured) detoured.add(index);
    if (used === 0) return live(maxActions);
    const left = maxActions - used;
    const capped = scrub(`max actions (${maxActions}) reached while replaying: ${outcome.reason}`);
    // Keys nothing was seen to take were sent, and only a look tells whether they had an effect: the
    // planner gets that look also with no action left, as after the last action of a live step.
    if (left < 1 && !outcome.unseen) {
      return { status: 'failed', cause: 'max-actions', reason: capped, actions: outcome.actions, actionsUsed: used, usage: zero() };
    }
    // Told what the replay did, the planner does not do it again (a second tap can dismiss a permission dialog).
    const rest = await live(left, undefined, outcome.actions, outcome.note);
    return {
      ...rest, ...(left < 1 && rest.cause === 'max-actions' ? { reason: capped } : {}),
      actions: [...outcome.actions, ...rest.actions], actionsUsed: used + (rest.actionsUsed ?? rest.actions.length),
    };
  };

  /**
   * The screens around the latest action step's last device action, for a look made after it: a
   * short-lived message it produced (a toast, a snackbar) may be gone by the time the look is made.
   */
  let ended: ActionScreens | undefined;
  const onActionScreens = (screens: ActionScreens): void => { ended = screens; };

  const runStep = async (
    planned: Planned,
    index: number,
    ctx: { signal: AbortSignal; testId: string; maxActions: number; testCapBinding: boolean; spent: () => number },
  ): Promise<StepRun> => {
    const { step } = planned;
    const stepSignal = ctx.signal;
    const text = scrub(step.kind === 'action'
      ? (planned.phase === 'check' ? planned.goal! : step.text)
      : step.kind === 'assert' ? JSON.stringify(step.assert)
        : step.kind === 'device' ? describeDeviceStep(step.action)
          : `remember ${step.as}: text of ${step.selector}`);
    const dev = deviceOf(step);
    const device = multi ? (step.device ?? test.devices![0]!.role) : undefined;
    emit({ type: 'step-start', index, kind: step.kind, text, source: step.source, ...(device ? { device } : {}), at: budget.clock.now() });
    const spentBefore = ctx.spent();
    const startedAt = budget.elapsedMs();
    const record: StepRecord = {
      index, kind: step.kind, text, source: step.source, status: 'error', message: '', usage: zero(), meteredCostUsd: 0, actionsUsed: 0, durationMs: 0,
      ...(device ? { device } : {}),
    };
    let settled = true;
    let actionsExhausted = false;
    let keep: string | undefined;
    let told: string | undefined;
    const done = (): StepRun => {
      if (!settled && !record.message.includes('still running')) record.message += `; a driver call was still running ${graceMs} ms later`;
      record.message = scrub(record.message);
      if (record.warning) record.warning = scrub(record.warning);
      // A remember step's selector can be the value it reads: its text is masked from step-end on.
      record.text = scrub(record.text);
      if (record.result && memory.size) record.result = redactDeep(record.result, (t) => memory.redact(t));
      record.meteredCostUsd = ctx.spent() - spentBefore;
      record.durationMs = budget.elapsedMs() - startedAt;
      return { record, settled, actionsExhausted, ...(keep ? { keep } : {}), ...(told !== undefined ? { told } : {}) };
    };
    /** The verdict of a step that settled after the signal fired. */
    const afterAbort = (status: StepRecord['status']): StepRecord['status'] => {
      if (status === 'failed') return 'failed';
      if (status === 'passed' && stepSignal === signal && passWithinBudget()) return 'passed';
      return 'error';
    };

    // `${memory.x}` filled in now, as the step starts (see the top of this file).
    let filled: { goal?: string; expected?: string; assert?: Assertion; selector?: string; action?: DeviceStepAction };
    try {
      filled = step.kind === 'assert' ? { assert: mapStrings(step.assert, (v) => memory.fill(v)) }
        : step.kind === 'device' ? { action: mapStrings(step.action, (v) => memory.fill(v)) }
        : step.kind === 'remember' ? { selector: memory.fill(step.selector) }
          : {
            goal: memory.fill(planned.goal ?? step.text),
            ...(planned.expected !== undefined ? { expected: memory.fill(planned.expected) } : {}),
          };
    } catch (err) {
      if (!(err instanceof MemoryError)) throw err;
      record.status = 'failed';
      record.message = err.message;
      return done();
    }

    let promise: Promise<{ status: StepRecord['status']; message: string; result?: StepResult; warning?: string }>;
    if (step.kind === 'assert') {
      promise = Promise.resolve()
        .then(() => assertionRunner(withSecrets(filled.assert!), {
          driver: dev.driver, signal: stepSignal, source: step.source, clock: budget.clock, scrub,
        }))
        .then((r) => {
          record.assertion = {
            ...(r.attempts !== undefined ? { attempts: r.attempts } : {}),
            ...(r.diff ? { diff: { ...(r.diff.selector !== undefined ? { selector: scrub(r.diff.selector) } : {}), expected: scrub(r.diff.expected), actual: scrub(r.diff.actual) } } : {}),
          };
          return { status: r.error ? 'error' : r.passed ? 'passed' : 'failed', message: r.message };
        });
    } else if (step.kind === 'device') {
      const action = filled.action!;
      promise = Promise.resolve().then(async () => {
        if (runtimeVaultError && (action.type === 'totp' || action.type === 'email_otp')) {
          return { status: 'error' as const, message: `device ${action.type}: ${runtimeVaultError}` };
        }
        const r = await runDeviceStep(action, {
          driver: dev.driver,
          ...(dev.platform ? { platform: dev.platform } : {}),
          ...(dev.appIds ? { appIds: dev.appIds } : {}),
          ...(runtimeVault ? { runtimeVault } : {}),
          typingVault,
          deviceSecret,
          inboxClients,
          ...(input.inboxes ? { inboxes: input.inboxes } : {}),
          ...(input.inboxFetch ? { fetch: input.inboxFetch } : {}),
          clock: budget.clock,
          signal: stepSignal,
          since: otpSince,
        });
        if (action.type === 'email_otp' && r.status === 'passed') otpSince = new Date(budget.clock.now());
        return r;
      });
    } else if (step.kind === 'remember') {
      const as = step.as;
      promise = Promise.resolve()
        .then(() => textReader(withSecrets(filled.selector!), { driver: dev.driver, signal: stepSignal, clock: budget.clock, scrub }))
        .then((r) => {
          if (r.value === undefined) return { status: r.error ? 'error' : 'failed', message: scrub(`remember ${as}: ${r.message}`) };
          // Screen text must never turn into a placeholder the vault (or memory) would fill in.
          if (r.value.includes('${')) {
            return { status: 'failed', message: `remember ${as}: the text read contains "\${", which is not allowed (it could form a placeholder)` };
          }
          // A read that lands after the abort is not kept: the step is not a pass (see afterAbort).
          if (stepSignal.aborted) return { status: 'error', message: `remember ${as}: aborted` };
          memory.set(as, r.value);
          // The value itself stays out of reports.
          return { status: 'passed', message: `remembered ${as} (${r.value.length} characters) from ${JSON.stringify(filled.selector)}` };
        });
    } else {
      // The check-only step only looks, so it runs also when the steps before it used every action.
      const maxActions = Math.max(0, ctx.maxActions);
      if (maxActions < 1 && planned.phase !== 'check') {
        actionsExhausted = true;
        record.message = `the test's action budget of ${perTest} is used up before this step`;
        return done();
      }
      const goal = filled.goal!;
      /** The check after a replay saw none of the replayed turns: to it, this step is the latest earlier one. */
      const replayed = (): EarlierSteps['steps'][number] => (
        { number: index + 1, ...(record.device ? { device: record.device } : {}), text: step.kind === 'action' ? memory.fill(step.text) : goal });
      /** The step's own turn or, with `check`, the goal of a look at the screen after its replayed actions. */
      const live = (maxActions: number, check?: string, performed?: readonly ResolvedAction[], performedNote?: string): Promise<StepResult> => {
        // Only the expected state is judged with the step among the earlier ones: a check of the step's
        // own text would read as a new step to carry out again.
        const behind = check !== undefined && filled.expected !== undefined ? [...earlier.steps, replayed()] : [...earlier.steps];
        return runFlashStep({
        goal: check ?? goal,
        ...(check !== undefined || planned.phase === 'check' ? { observeOnly: true } : {}),
        // The look after this step's replayed actions, and the check right after the last step, are
        // shown what that step's last action produced; no other look follows its action step.
        ...((check !== undefined || planned.sees) && ended ? { ended } : {}),
        // What a replay performed before this turn took over: a wait in it adds to those screens.
        ...(performed?.length && check === undefined && ended ? { acted: ended } : {}),
        onActionScreens,
        ...(filled.expected !== undefined ? { expected: filled.expected } : {}),
        ...(behind.length || earlier.kept.length ? { earlier: { steps: behind, kept: [...earlier.kept] } } : {}),
        driver: dev.driver,
        llm: llm!,
        signal: stepSignal,
        // An observe-only step takes no action, so a test with none left still has its check. A turn after
        // a replay that used every action is given none: it judges, and can act no more.
        maxActions: performed?.length ? maxActions : Math.max(1, maxActions),
        ...(performed?.length ? { performed } : {}),
        ...(performedNote !== undefined ? { performedNote } : {}),
        ...(planned.unattended && check === undefined ? { needsApp: (obs) => planned.unattended!.some((s) => !holdsOn(s, obs, dev.platform)) } : {}),
        testId: ctx.testId,
        step: String(index),
        profile: planned.phase === 'check' && input.verifyExpected ? 'pro' : profile,
        ...(dev.appIds ? { appIds: dev.appIds } : {}),
        ...(dev.platform ? { platform: dev.platform } : {}),
        ...(input.stable ? { stable: input.stable } : {}),
        allow: { ...input.allow, allowLeaveApp: !test.stay_in_app },
        ...(input.maxBatch !== undefined && input.maxBatch > 1 ? { maxBatch: input.maxBatch } : {}),
        ...(input.vault ? { secrets: { vault: input.vault, testSecrets: test.secrets, ...(runtimeVault ? { scoped: runtimeVault } : {}) } } : {}),
        onEvent: (event) => {
          noteForCache(index, event);
          emitAgent(index, event);
        },
      });
      };
      // What an earlier step's action produced is no part of what this step is judged by.
      if (planned.phase !== 'check') ended = undefined;
      // A replay cannot use what earlier steps kept, so a step that was given something runs live.
      const cacheable = cacheReads && planned.phase !== 'check' && planned.phase !== 'teardown';
      const replays = cacheable && !earlier.kept.length;
      if (cacheable && !replays) {
        // Counted and reported like any other step that ran live, so the totals say why it did not replay.
        cacheCount.misses++;
        record.replay = { status: 'miss', actions: 0, reason: 'earlier steps of this test kept values, which a replay cannot use' };
        emit({ type: 'replay', index, ...record.replay });
      }
      // A check-only step after replayed steps: like a check made on a replayed step, say how to re-record.
      const hint = (result: StepResult): string => (planned.phase === 'check' && result.status === 'failed' && cacheCount.hits > 0
        ? scrub(`${result.reason} (earlier steps were replayed from the replay cache without the model, then this check ran live; if the app or a step changed, rerun with --cache update to record them live again)`)
        : result.reason);
      const stepText = step.kind === 'action' ? memory.fill(step.text) : goal;
      promise = (replays ? replayThenLive(planned, index, stepSignal, maxActions, record, live, stepText) : live(maxActions))
        .then((result) => ({ status: result.status, message: hint(result), result }));
    }

    // Later steps are told what this one was given (see keepForLater); a step that never started tells nothing.
    if (step.kind === 'device') told = describeDeviceStep(filled.action!);
    else if (step.kind === 'action') told = memory.fill(step.text);
    const s = await settle(promise, stepSignal, graceMs, inFlight, budget.clock);
    // A driver call the step abandoned may still be running on the device.
    if (inFlight.size) settled = false;
    if (!s.settled) {
      settled = false;
      record.message = `aborted; the step was still running ${graceMs} ms later`;
      return done();
    }
    if (!s.ok) {
      record.message = stepSignal.aborted ? 'aborted' : step.kind === 'assert' ? `assertion could not be evaluated: ${messageOf(s.error)}` : messageOf(s.error);
      return done();
    }
    const { status, message, result, warning } = s.value;
    if (result) {
      keep = result.keep;
      record.result = result;
      record.usage = { ...result.usage };
      record.actionsUsed = result.actionsUsed ?? result.actions.length;
    }
    record.status = s.beforeAbort ? status : afterAbort(status);
    if (warning !== undefined && record.status === 'passed') record.warning = warning;
    record.message = record.status === 'error' && status !== 'error' && stepSignal.aborted ? `aborted (the step had reached ${status}: ${message})` : message;
    if (result?.cause === 'max-actions' && ctx.testCapBinding && record.status === 'failed') {
      // The test's total, not the step's own cap, cut this step short: a budget stop, not a verdict.
      actionsExhausted = true;
      record.status = 'error';
      record.message = `the test's action budget of ${perTest} ran out: ${message}`;
    }
    return done();
  };

  // ---- Plan the sequence ----
  const expected = expectedText(test);
  // The action step the expected state is judged with: only a last one, so that nothing runs after the
  // check, and only in pro, whose verifier judges it and cannot act. In flash the planner that acted
  // would be the one to judge, free to bring the expected state about itself, so the check is always a
  // step of its own that only looks. The key of that last step holds the text either way.
  const last = test.steps.at(-1)?.kind === 'action' ? test.steps.length - 1 : -1;
  const judged = profile === 'pro' ? last : -1;
  const withExpected = (step: ResolvedStep): Planned => {
    return { step, phase: 'steps', expected: expected! };
  };
  const plan: Planned[] = [
    ...test.setup.map((step): Planned => ({ step, phase: 'setup' })),
    ...test.steps.map((step, i): Planned => {
      if (i !== last || expected === undefined) return { step, phase: 'steps' };
      return i === judged ? withExpected(step) : { step, phase: 'steps', keyExpected: expected };
    }),
  ];
  if (expected !== undefined && judged < 0) {
    const first = test.expected_state.find((s) => s.kind === 'action')!;
    // On the device of the last action, as when that step judged it.
    const on = test.steps.findLast((s) => s.kind === 'action')?.device;
    plan.push({ step: { kind: 'action', text: expected, source: first.source, ...(on !== undefined ? { device: on } : {}) }, phase: 'check', goal: `Verify (observe only): ${expected}`, expected, ...(last >= 0 ? { sees: true as const } : {}) });
  }
  plan.push(...test.expected_state.filter((s) => s.kind === 'assert').map((step): Planned => ({ step, phase: 'expected' })));
  const roleOf = (s: ResolvedStep): string | undefined => s.device ?? test.devices?.[0]?.role;
  for (const [i, p] of plan.entries()) {
    if (p.step.kind !== 'action' || p.phase === 'check') continue;
    const after = plan.slice(i + 1).filter((n) => roleOf(n.step) === roleOf(p.step));
    const nextAgent = after.findIndex((n) => n.step.kind === 'action' && n.phase !== 'check');
    const reads = (nextAgent < 0 ? after : after.slice(0, nextAgent)).map((n) => n.step).filter((s) => s.kind !== 'device');
    if (reads.length) p.unattended = reads;
  }
  // With expected-state text, the last action step's heal waits until everything after it has passed:
  // a wrong action there is what the check (on a later, check-only step) is there to catch.
  const lastAction = test.steps.findLastIndex((s) => s.kind === 'action');
  const heldIndex = expected !== undefined && lastAction >= 0 ? test.setup.length + lastAction : -1;

  // ---- Main sequence ----
  let outcome: Outcome = { status: 'passed', message: 'all steps passed' };
  // A multi-device test needs a driver for every role: never run a role's steps on another device.
  // Devices that leave every step out are no pass either.
  const emptied = missingRoles.length ? undefined : noStepLeft(input.test, test);
  const unsupported = missingRoles.length > 0 || emptied !== undefined;
  if (unsupported) {
    outcome = {
      status: 'error', reason: 'infra',
      message: emptied !== undefined
        ? `test ${test.id}: ${emptied}`
        : `test ${test.id} declares devices: (${test.devices!.map((d) => d.role).join(', ')}) but has no device for ${missingRoles.join(', ')}`,
    };
  }
  // ---- Network capture: on the test's device (every role's), before the first step ----
  let capture: NetworkCaptureSession | undefined;
  let captureFailed = false;
  if (!unsupported && input.networkCapture) {
    try {
      if (signal.aborted) throw signal.reason;
      capture = await input.networkCapture.start(driver, signal, multi ? test.devices!.map((d) => ({ role: d.role, driver: roleDevices.get(d.role)!.driver })) : undefined);
    } catch (err) {
      captureFailed = true;
      // A failed start may have left the proxy set (a rollback that failed too): reset before reuse.
      deviceSettled = false;
      outcome = signal.aborted
        ? aborted()
        : { status: 'error', reason: 'infra', message: scrub(`network capture could not start: ${messageOf(err)}`) };
    }
  }
  const blocked = unsupported || captureFailed;
  // ---- Video (recordVideo): started before the first step, stopped after teardown ----
  // The raw drivers, not the tracked ones: a recorder that hangs is not a driver call of a step.
  // (Every role has a device here: a missing one is `unsupported`; nothing runs when `blocked`.)
  const recordTargets = (): RecordingTarget[] => (multi
    ? test.devices!.map((d) => ({ driver: input.devices![d.role]!.driver, role: d.role }))
    : [{ driver: input.driver }]);
  // A test that uses secrets is not recorded at all: every frame would be kept, and pixels cannot be scrubbed.
  // Nor is one whose sink does not handle videos: nothing would rename or delete its part files.
  const recordsVideo = input.recordVideo && !blocked && !usesSecrets(test) && input.sink?.handlesVideo === true;
  if (input.recordVideo && !blocked && !recordsVideo) {
    emit({ type: 'recording', phase: 'start', message: usesSecrets(test) ? SECRET_TEST_NOT_RECORDED : SINK_KEEPS_NO_VIDEO });
  }
  const recordings: Recordings | undefined = recordsVideo
    ? await startRecordings({
      targets: recordTargets(),
      dir: input.artifactsDir,
      clock: budget.clock,
      timeoutMs: input.recordingTimeoutMs ?? DEFAULT_RECORDING_TIMEOUT_MS,
      stopTimeoutMs: input.recordingTimeoutMs ?? DEFAULT_RECORDING_STOP_TIMEOUT_MS,
      signal,
      ...(budget.pauseTimeout ? { pauseTimeout: () => budget.pauseTimeout!() } : {}),
      emit,
      scrub,
    })
    : undefined;
  let meteredCostUsd = 0;
  const costByRole: Partial<Record<Role, number>> = {};
  let teardown: TeardownResult | undefined;
  try {
    if (!blocked) try {
      llm = typeof input.llm === 'function' ? input.llm(budget.meter, llmHooks) : input.llm;
      // A real iPhone sees only the apps it is told about: the ones under test may be in no list it reads.
      for (const d of multi ? roleDevices.values() : [single]) {
        if (d.appIds?.length) await d.driver.expectApps?.(d.appIds, signal);
      }
      for (const [index, planned] of plan.entries()) {
        if (signal.aborted) {
          outcome = aborted();
          break;
        }
        const remaining = perTest - actionsUsed;
        const given = earlier.kept.length > 0;
        const run = await runStep(planned, index, {
          signal,
          testId: budget.testId,
          maxActions: Math.min(perStep, remaining),
          // Equal limits: a step that uses its whole cap has also used up the test's total.
          testCapBinding: remaining <= perStep,
          spent: () => budget.spentUsd(),
        });
        const { record, settled, actionsExhausted } = run;
        keepForLater(run);
        // A replay makes no model call: it keeps nothing and never sees what was kept. So a step that was
        // given something, or that kept something itself, is not stored (and its old entry goes). What the
        // check after a cache hit keeps says nothing about the replayed actions.
        if (given || (run.keep && record.replay?.status !== 'hit')) detoured.add(index);
        if (!settled) deviceSettled = false;
        steps.push(record);
        const screen = screens.get(index);
        const noted: RecordedStep = {
          index,
          // The compiled step text, never the profile's goal: flash and pro share keys.
          text: cacheStepText(planned.step, planned.expected ?? planned.keyExpected),
          cacheable: planned.step.kind === 'action' && planned.phase !== 'check',
          ...(record.result ? { actions: record.result.actions } : {}),
          ...(record.result?.checks ? { checks: record.result.checks } : {}),
          ...(screen ? { screen } : {}),
          ...(detoured.has(index) ? { detoured: true } : {}),
        };
        recorded.push(noted);
        addUsage(usage, record.usage);
        actionsUsed += record.actionsUsed;
        emit({ type: 'step-end', step: record });
        const assertion = noteAssertion(record, planned.phase);
        if (assertion) assertions.push(assertion);
        if (record.status === 'passed' && !signal.aborted) {
          if (record.replay?.status === 'miss' && attempted.has(index) && replayScope) {
            // Self-heal: queue this step's entry under the key the lookup used; it is written after the test.
            const entry = healEntry({ step: noted, key: replayScope.keys[index]!, profile, redact: scrub });
            if (entry && index === heldIndex && index < plan.length - 1) heldHeal = entry;
            else if (entry) queueHeal(entry);
          }
          if (heldHeal && index === plan.length - 1) {
            // The last planned step passed (the sequence stops at the first that does not): so did the check.
            queueHeal(heldHeal);
            heldHeal = undefined;
          }
        }
        if (record.status === 'passed') continue;
        const where = `step ${index + 1} (${record.text}): ${record.message}`;
        // An assert decided the outcome (unless the budget stopped it): it failed or could not be evaluated.
        const byAssertion = record.kind === 'assert' && (record.status === 'failed' || !signal.aborted)
          ? { cause: 'assertion' as const, ...(record.assertion?.diff ? { diff: record.assertion.diff } : {}) }
          : {};
        if (actionsExhausted) {
          outcome = { status: 'error', reason: 'budget', budgetScope: 'actions', message: where };
        } else if (record.status === 'failed') {
          // A failed verdict stays failed; the budget abort, if any, is noted beside it.
          outcome = planned.phase === 'setup'
            ? { status: 'error', reason: 'setup', message: `setup ${where}`, ...byAssertion }
            : { status: 'failed', message: where, ...abortInfo(), ...byAssertion };
        } else if (signal.aborted) {
          outcome = { ...aborted(), message: scrub(`${aborted().message}; ${where}`) };
        } else if (planned.phase === 'setup') {
          outcome = { status: 'error', reason: 'setup', message: `setup ${where}`, ...byAssertion };
        } else {
          // Inconclusive or error: no verdict.
          outcome = { status: 'error', message: where, ...byAssertion };
        }
        break;
      }
    } catch (err) {
      outcome = signal.aborted ? aborted() : { status: 'error', message: scrub(`unexpected error: ${messageOf(err)}`) };
    }

    // ---- Teardown ----
    // The test's own spend, before teardown. Teardown is charged to `<testId>#teardown`, never to the test's id.
    meteredCostUsd = budget.spentUsd();
    for (const [role, u] of Object.entries(budget.meter.summary(budget.testId).byRole) as [Role, { costUsd: number }][]) costByRole[role] = u.costUsd;
    if (test.teardown.length && !blocked) {
      const runSignal = budget.runSignal;
      const skipped = (message: string, reason?: AbortReason): TeardownResult => ({
        status: 'error', skipped: true, message, ...(reason ? { reason } : {}), steps: [], costUsd: 0, usage: zero(), durationMs: 0,
      });
      if (budget.reason === 'cancelled' || runSignal?.aborted) {
        teardown = skipped('skipped: run cancelled', 'cancelled');
      } else if (!deviceSettled) {
        teardown = skipped('skipped: a step was still running on the device');
      } else {
        const tdStartedAt = budget.elapsedMs();
        teardown = { status: 'passed', skipped: false, message: 'teardown passed', steps: [], costUsd: 0, usage: zero(), durationMs: 0 };
        // Teardown always runs under its own budget: its own id, dollar cap and timer, plus the run's
        // cancel signal. Whichever fires first is teardown's stop reason.
        const tdTestId = `${budget.testId}#teardown`;
        const capUsd = budget.limits.teardownMaxCostUsd ?? input.teardownMaxCostUsd ?? budget.limits.maxCostUsd;
        const timerCtrl = new AbortController();
        const costCtrl = new AbortController();
        const tdSignal = AbortSignal.any([...(runSignal ? [runSignal] : []), timerCtrl.signal, costCtrl.signal]);
        type TeardownStop = { reason: AbortReason; scope?: BudgetAbortScope; message: string };
        let tdStop: TeardownStop | undefined;
        const stopTeardown = (ctrl: AbortController, reason: AbortReason, message: string, scope?: BudgetAbortScope): void => {
          if (tdSignal.aborted) return;
          tdStop = { reason, message, ...(scope ? { scope } : {}) };
          ctrl.abort(new TestAbortedError(tdTestId, reason, message, scope ? { scope } : {}));
        };
        /** Why teardown's signal fired: its timer or a cost limit (recorded), else the run's cancel. */
        const tdStopped = (): TeardownStop => tdStop ?? { reason: 'cancelled', message: `teardown of ${test.id} cancelled` };
        budget.meter.setTestLimits(tdTestId, { usd: capUsd });
        const offRecord = budget.meter.onRecord((r) => {
          if (r.testId !== tdTestId || tdSignal.aborted) return;
          const spent = budget.meter.total(tdTestId).costUsd;
          const runUsd = budget.meter.getRunLimits().usd ?? Infinity;
          if (usdReached(spent, capUsd)) {
            stopTeardown(costCtrl, 'budget', `teardown of ${test.id} reached its cost limit: $${spent.toFixed(4)} of $${capUsd.toFixed(4)}`, 'test');
          } else if (usdReached(budget.meter.total().costUsd, runUsd)) {
            stopTeardown(costCtrl, 'budget', `teardown of ${test.id} stopped: run reached its cost limit of $${runUsd.toFixed(4)}`, 'run');
          }
        });
        const timer = budget.clock.setTimeout(
          () => stopTeardown(timerCtrl, 'timeout', `teardown of ${test.id} timed out after ${teardownTimeoutMs} ms`),
          teardownTimeoutMs,
        );
        const tdSpent = (): number => budget.meter.total(tdTestId).costUsd;
        const spentBefore = tdSpent();
        const tdUsage = zero();
        const withStop = (t: TeardownResult): TeardownResult => {
          if (!tdSignal.aborted) return t;
          const stop = tdStopped();
          return { ...t, reason: stop.reason, ...(stop.scope ? { budgetScope: stop.scope } : {}) };
        };
        // Every step runs, also after one that did not pass: a failed log out must not keep the data from being cleared.
        const failures: string[] = [];
        const failWith = (t: TeardownResult, status: 'failed' | 'error', message: string): TeardownResult => {
          failures.push(message);
          // A verdict, or an error before any stop: a later cancel does not make it the cancel's.
          const own = status === 'failed' || !tdSignal.aborted;
          return withStop({ ...t, status: t.status === 'error' ? 'error' : status, message: scrub(failures.join('; ')), ...(own ? { stepFailed: true } : {}) });
        };
        try {
          llm ??= typeof input.llm === 'function' ? input.llm(budget.meter, llmHooks) : input.llm;
          for (const [i, step] of test.teardown.entries()) {
            const index = plan.length + i;
            if (tdSignal.aborted) {
              teardown = failWith(teardown, 'error', `teardown aborted before step ${i + 1}: ${tdStopped().message}`);
              break;
            }
            const run = await runStep({ step, phase: 'teardown' }, index, {
              signal: tdSignal,
              testId: tdTestId,
              maxActions: perStep,
              testCapBinding: false,
              spent: tdSpent,
            });
            const { record, settled } = run;
            keepForLater(run);
            if (!settled) deviceSettled = false;
            teardown.steps.push(record);
            addUsage(tdUsage, record.usage);
            emit({ type: 'step-end', step: record });
            noteAssertion(record, 'teardown');
            if (record.status !== 'passed') {
              const why = tdSignal.aborted ? `${tdStopped().message}; ` : '';
              teardown = failWith(teardown, record.status === 'failed' ? 'failed' : 'error', `${why}teardown step ${i + 1} (${record.text}): ${record.message}`);
              // Teardown's own stop, or a step still on the device, ends it here.
              if (tdSignal.aborted || !settled) break;
            }
          }
        } catch (err) {
          teardown = failWith(teardown, 'error', `teardown unexpected error: ${messageOf(err)}`);
        } finally {
          budget.clock.clearTimeout(timer);
          offRecord();
        }
        teardown = { ...teardown, costUsd: tdSpent() - spentBefore, usage: tdUsage, durationMs: budget.elapsedMs() - tdStartedAt };
      }
    }
  } finally {
    // Also after a failure, timeout or cancel; each stop is bounded and at worst a warning.
    await recordings?.stop();
  }

  // ---- Network capture: stopped after teardown, the HAR redacted with this test's scrub ----
  let network: NetworkSummary | undefined;
  if (capture) {
    network = await finishCapture(capture, scrub, budget.clock);
    if (network.proxyReset === false) deviceSettled = false;
  }

  // A value can show on screen (and so in a step's records) before the `remember` step reads it:
  // the result is redacted again with every value stored, so no report written from it holds one.
  // Events already sent are the sink's to mask, at `finish` (see "Shared memory" at the top).
  // The network summary too: the capture writes its HAR with `scrub` (which masks remembered
  // values), but a request URL it quotes must not depend on that.
  if (memory.size) {
    const redact = (t: string): string => memory.redact(t);
    outcome = redactDeep(outcome, redact);
    steps.splice(0, steps.length, ...redactDeep(steps, redact));
    assertions.splice(0, assertions.length, ...redactDeep(assertions, redact));
    if (teardown) teardown = redactDeep(teardown, redact);
    if (network) network = redactDeep(network, redact);
  }
  const result: TestResult = {
    testId: test.id,
    ...outcome,
    assertions,
    steps,
    usage,
    meteredCostUsd,
    costByRole,
    actionsUsed,
    durationMs: budget.elapsedMs(),
    deviceSettled,
    ...(teardown ? { teardown } : {}),
    ...(network ? { network } : {}),
  };
  if (eventErrors) result.eventErrors = eventErrors;
  if (Object.keys(timings).length) result.timings = timings;
  if (cacheReads) result.cache = { ...cacheCount, healQueued: heals.length };
  let disposeError: unknown;
  try {
    budget.dispose();
  } catch (err) {
    disposeError = err;
  }
  finished = true;
  try {
    await sink.finish(result, memory.size ? { redactMemory: (t) => memory.redact(t), memoryKeys: memory.names() } : undefined);
  } catch (err) {
    throw new SinkError(result, err);
  }
  // After the result is reported and the budget released: one write, bounded by
  // `cache.writeTimeoutMs`, that delays nothing the test reports and never changes or fails it.
  // A budget that could not be released (disposeError) leaves the run in doubt: nothing is written.
  // A run cancelled at any point (during the steps, teardown or `finish`; the check teardown uses)
  // writes no heal: the run is shutting down.
  const platform = input.platform ?? input.driver.device?.platform;
  const records = result.status === 'passed' && !!platform && recorded.length === plan.length;
  const runCancelled = budget.reason === 'cancelled' || !!budget.runSignal?.aborted;
  const healing = heals.length > 0 && !!replayScope && !runCancelled;
  let healed = 0;
  if (cacheInput && disposeError === undefined && (records || healing)) {
    const out = await writeTestCache({
      cache: cacheInput,
      testId: test.id,
      profile,
      ...(healing ? { heals: { scope: replayScope!.scope, entries: heals } } : {}),
      ...(records ? { record: { platform: platform!, steps: recorded } } : {}),
    });
    healed = out.healed.length;
  }
  if (disposeError !== undefined) throw disposeError;
  // A copy: the object the sink got is not changed after `finish`.
  return result.cache ? { ...result, cache: { ...result.cache, healed } } : result;
}
