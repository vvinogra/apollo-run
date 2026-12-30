/**
 * Test runs started by MCP tools. One `RunService` per server process: it owns the device pool
 * (created on first need, shared by every run, released at shutdown), the run limits and the runs
 * themselves, which outlive the tool call that started them. A run is `runFromOptions` from
 * @apollo-run/runner, the same run `apollo-run run` makes, with its own artifacts directory under
 * `artifacts/mcp/<run id>` in the workspace, created (reserved) before the run starts. A run whose
 * configuration failed writes nothing (runFromOptions), so its reserved directory is removed again;
 * get_run still reports its outcome and problems, from memory.
 */
import { ToolError } from './errors.js';
import { randomBytes } from 'node:crypto';
import { mkdir, rmdir } from 'node:fs/promises';
import path from 'node:path';
import type { Profile, StructuredLlm } from '@apollo-run/agent';
import { createDevicePool, preferNear, usableDevices, type DeviceInfo, type DevicePool } from '@apollo-run/devices';
import { createLlmClient, type CostMeter, type Env, type ProvidersConfig } from '@apollo-run/providers';
import {
  defaultUserConfigPath,
  EXIT_INFRA,
  type ExitCode,
  outcomeFor,
  deviceNeeds,
  type DoctorOptions,
  EVENTS_FILE,
  loadModelsConfig,
  runFromOptions,
  type RunFromOptions,
  type RunFromOptionsDeps,
  type RunFromOptionsResult,
  type SuiteTestOptions,
  type TestEvent,
  type TestResult,
  withBuildAppIds,
} from '@apollo-run/runner';
import { isWithin, planRun, toPosix, type CompiledTest, type RunPlan, type Workspace } from '@apollo-run/spec';
import { z } from 'zod';
import { HostSessions, type HostSessionsDeps } from './host.js';
import { HOST_ANSWER_IDLE_MS, HOST_TEARDOWN_TIMEOUT_MS, HostModel, RunQuestion } from './host-model.js';
import { ProjectDir } from './project-dir.js';
import { DEFAULT_CLOSE_TIMEOUT_MS, type InflightCalls } from './registry.js';
import { loadRunLimits, type LoadedRunLimits, type RunLimits } from './run-config.js';

/**
 * A device pool; `releaseAll` (LocalDevicePool) is called when the server shuts down, `leased`
 * (LocalDevicePool) tells host sessions which devices this process's runs hold, and
 * `quarantinedDevices` (DevicePool, LocalDevicePool) which devices it never leases again: the pool
 * lives as long as the server, so a device whose reset failed stays unusable for runs and sessions.
 */
export type McpPool = DevicePool & { releaseAll?(): Promise<void>; leased?(): string[] };

/** How runs are made; tests inject fakes. */
export interface RunServiceOptions {
  /**
   * Called once, when a run or host session first needs the device pool (to list its devices or
   * lease one), with the pool's own close timeout (`poolCloseTimeoutMs`). Default:
   * `createDevicePool(options)`.
   */
  createPool?(options: { closeTimeoutMs: number }): McpPool;
  /** The model client for one test, charged to `meter`. Default: a real LlmClient over the models config. */
  llm?(config: ProvidersConfig, meter: CostMeter, test: CompiledTest): StructuredLlm;
  /** How long a question to the calling agent waits before its run is stopped (`model: host`). Default HOST_ANSWER_IDLE_MS. */
  answerIdleMs?: number;
  /** Extra runSuite test options (tests shorten grace periods). */
  testOptions?: Partial<SuiteTestOptions>;
  /** The user-level config (models, `limits:`). Default: as `apollo-run run` finds it. */
  userConfigPath?: string;
  /** Replace these limits whatever the user config says (tests). */
  limits?: Partial<RunLimits>;
  /** New run ids, each matching RUN_ID (tests force a collision). Default: UTC start time and random hex. */
  runId?(): string;
  /** Makes a run. Default: `runFromOptions` (tests replace it to reach what a real run cannot, such as a throw). */
  runner?(opts: RunFromOptions, deps: RunFromOptionsDeps): Promise<RunFromOptionsResult>;
  /** Host-agent sessions (`HostSessionsDeps`): idle timeout, acquire timeout, stability polling. Tests shorten them. */
  host?: Pick<HostSessionsDeps, 'idleMs' | 'acquireTimeoutMs' | 'startTimeoutMs' | 'progressMs' | 'stable' | 'callTimeoutMs' | 'pendingWaitMs' | 'networkCapture' | 'iosNetwork'>;
  /** `diagnose_setup`: how its host commands run and what host it believes it is on, and its time limits. Tests inject fakes. */
  doctor?: Pick<DoctorOptions, 'run' | 'hostPlatform' | 'nodeVersion' | 'timeoutMs' | 'deadlineMs' | 'helperInstall'>;
}

export interface RunServiceDeps {
  /** Where the workspace is searched from. */
  cwd: string;
  /** The agent names the project with `set_workspace`; `cwd` is not searched (`ServerBaseDeps.chooseWorkspace`). */
  chooseWorkspace?: boolean;
  home: string;
  /** The process environment: model credentials and the env files' secrets are read from it. */
  env: Env;
  /** Aborted when the server shuts down: every run is cancelled, then the pool is released. */
  shutdown: AbortSignal;
  /** Runs, and the pool's release at shutdown, are tracked here, so shutdown waits for them (bounded). */
  inflight: InflightCalls;
  /**
   * The bound on that wait (runStdio's `closeTimeoutMs`), after which the process exits. The pool's
   * release starts when every run has ended, or `poolReleaseDelayMs(closeTimeoutMs)` after shutdown
   * began if runs are still ending, so it starts before the exit; its wait for drivers still being
   * created is `poolCloseTimeoutMs(closeTimeoutMs)`, shorter than what is left. Default:
   * DEFAULT_CLOSE_TIMEOUT_MS.
   */
  closeTimeoutMs?: number;
  /** Aborted by a signal during the shutdown: the pool's release no longer waits for the runs. */
  hurry?: AbortSignal;
  log(line: string): void;
  options?: RunServiceOptions;
}

/** What a run tool asks for, validated. */
export interface RunRequest {
  /** Test ids, files, directories or globs relative to the tests dir; none runs every test (or the suite's). */
  tests: string[];
  suite?: string;
  /** Only tests with at least one of these tags (`--tag`); with a suite, a test must also match one of the suite's. */
  tags?: string[];
  /** Leave out tests with any of these tags (`--exclude-tag`); wins over `tags`. */
  excludeTags?: string[];
  profile?: Profile;
  strict?: boolean;
  retries?: number;
  shards?: number;
  env?: string;
  maxCostUsd?: number;
  maxRunCostUsd?: number;
  timeoutS?: number;
  maxActions?: number;
  platform?: 'android' | 'ios';
  device?: string;
  cache?: 'replay' | 'update' | 'off';
  /** Install the env's app_file on each leased device whose driver can (default true; `apollo-run run --no-install` is false). */
  install?: boolean;
  /**
   * Who makes the model's decisions: the `configured` model, or the calling agent (`host`, see
   * host-model.ts), which needs no API key. Left out: the configured one when it can be called,
   * else the agent.
   */
  model?: 'configured' | 'host';
}

/** Run ids: UTC start time and 6 random hex digits, e.g. `20261214-093000-a1b2c3`. Safe as a directory name. */
export const RUN_ID = /^\d{8}-\d{6}-[0-9a-f]{6}$/;
/** Where a run's reports and per-test artifacts go, relative to the workspace root. */
export const RUNS_DIR = 'artifacts/mcp';
/** Ended runs kept for get_run; older ones are forgotten (their artifacts stay on disk). */
export const MAX_ENDED_RUNS = 20;
/** Lines of the run's output kept for `log`. */
export const MAX_LOG_LINES = 100;
/** Tests listed in a status; the rest are counted in `omittedTests`. */
export const MAX_TESTS_LISTED = 500;
/**
 * Artifact paths listed per test in a status: its `events.jsonl` files (one per attempt) only, the
 * first attempt's and the last ones' (the last decides the verdict). The rest (screenshots next to
 * them, attempts in between) are counted in `omittedArtifacts`.
 */
export const MAX_ARTIFACTS_LISTED = 3;
/** Tries at a run id whose directory does not exist yet. */
export const MAX_RUN_ID_ATTEMPTS = 5;
/** At shutdown, how long before `closeTimeoutMs` the pool's release starts if runs are still ending. */
export const POOL_RELEASE_MARGIN_MS = 1_500;
/** Longest message, step text or log line in a status. */
export const MAX_TEXT = 2_000;

/**
 * When the pool's release starts, after shutdown began, if runs are still ending: `closeTimeoutMs`
 * less POOL_RELEASE_MARGIN_MS, but never before half of `closeTimeoutMs` (a short bound).
 */
export function poolReleaseDelayMs(closeTimeoutMs: number): number {
  return Math.max(closeTimeoutMs / 2, closeTimeoutMs - POOL_RELEASE_MARGIN_MS);
}

/**
 * The device pool's own close timeout: how long its release waits for drivers still being created.
 * Two thirds of the time between the latest start of that release (`poolReleaseDelayMs`) and
 * `closeTimeoutMs`, so the wait ends before the exit: 1 s for the default 5 s bound.
 */
export function poolCloseTimeoutMs(closeTimeoutMs: number): number {
  return Math.floor(((closeTimeoutMs - poolReleaseDelayMs(closeTimeoutMs)) * 2) / 3);
}

const TestVerdict = z.object({
  id: z.string(),
  name: z.string(),
  /** Relative to the workspace root. */
  file: z.string().nullable(),
  status: z.enum(['passed', 'flaky', 'failed', 'error', 'skipped']),
  /**
   * Failure or error type (`assertion`, `budget`, `infra`, ...), or why the test did not run:
   * `budget`, `cancelled`, `aborted` (not started), or `platform` (skipped for its platform: the
   * run's excludes it, or no usable device of it is connected; why in `message`).
   */
  type: z.string().nullable(),
  message: z.string().nullable(),
  durationMs: z.number().nullable(),
  costUsd: z.number().nullable(),
  /**
   * The test's `events.jsonl` (one per attempt, at most MAX_ARTIFACTS_LISTED: the first attempt's
   * and the last ones'), relative to the workspace root; its screenshots are next to it.
   */
  artifacts: z.array(z.string()),
  /** The test's other artifact files (screenshots, attempts in between), not listed. */
  omittedArtifacts: z.number().int(),
});

/** What run_tests, get_run and stop_run return. */
export const RunStatus = z.object({
  runId: z.string(),
  /** `stopping`: cancelled, cutting the current step short and writing the reports. */
  state: z.enum(['running', 'stopping', 'done']),
  /**
   * Once done, as `apollo-run run`'s exit code says: passed (0), failed (1), config_error (2: the
   * tests, env or config are wrong), infra_error (3: a device, driver, install or provider problem),
   * stopped (4: the run's cost limit, or stop_run).
   */
  outcome: z.enum(['passed', 'failed', 'config_error', 'infra_error', 'stopped']).nullable(),
  /** `apollo-run run`'s exit code, once done. */
  exitCode: z.number().int().nullable(),
  request: z.object({
    tests: z.array(z.string()),
    suite: z.string().nullable(),
    /** The `tags` and `excludeTags` asked for (empty: none). */
    tags: z.array(z.string()),
    excludeTags: z.array(z.string()),
    profile: z.string(),
    platform: z.string().nullable(),
    device: z.string().nullable(),
    env: z.string().nullable(),
    /** Who decides: the `configured` model, or `host`, the agent that answers `question`. */
    model: z.enum(['configured', 'host']),
  }),
  /** With model `host`: what the run waits for the agent to answer (answer_run); null when nothing. */
  question: RunQuestion.nullable(),
  startedAt: z.string(),
  endedAt: z.string().nullable(),
  durationMs: z.number(),
  progress: z.object({
    /** Tests selected; null until the run is planned. */
    total: z.number().int().nullable(),
    /** Tests with a result so far (a retried test counts once). */
    finished: z.number().int(),
    running: z.array(z.object({ id: z.string(), name: z.string(), step: z.number().int().nullable(), text: z.string().nullable() })),
  }),
  /**
   * Once done (from summary.json). `skipped` counts the tests not started and the `platformSkipped`
   * ones, skipped for their platform (those never change the exit code).
   */
  totals: z
    .object({
      tests: z.number(),
      passed: z.number(),
      flaky: z.number(),
      failed: z.number(),
      errors: z.number(),
      skipped: z.number(),
      platformSkipped: z.number(),
    })
    .nullable(),
  /** Spend so far (once done: the run's total, teardown and retries included) against the run's cost limit. */
  cost: z.object({ usedUsd: z.number(), limitUsd: z.number() }),
  /**
   * Finished tests (once done: every test, in suite order, then those that did not start, then
   * those skipped for their platform, each with why in `message`).
   */
  tests: z.array(TestVerdict),
  omittedTests: z.number().int(),
  /** The run's problems; a `warning` (a device quarantined after its reset failed) did not change the exit code. */
  problems: z.array(z.object({ kind: z.string(), testId: z.string().nullable(), message: z.string(), warning: z.boolean() })),
  /** The run's reports and per-test artifacts, relative to the workspace root. It does not exist when the run's configuration failed. */
  artifactsDir: z.string(),
  /** Null until the run is done, and when it wrote none: its configuration failed (outcome config_error), or writing them failed. */
  reports: z.object({ junit: z.string(), summary: z.string(), json: z.string() }).nullable(),
  /** The last lines `apollo-run run` would have printed (models source, skipped tests, warnings, budget summary). */
  log: z.array(z.string()),
  /** What to do next. */
  next: z.string(),
});
export type RunStatus = z.input<typeof RunStatus>;

type Verdict = z.input<typeof TestVerdict>;

const clip = (text: string): string => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}...` : text);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));
/** USD for messages: at most 4 decimals. */
const usd = (n: number): string => String(Math.round(n * 10_000) / 10_000);
/**
 * USD rounded down to 4 decimals, for an amount a call may ask for. It is over `n` by less than
 * USD_TOLERANCE at most: the 1e-6 (of a ten-thousandth) only absorbs float error, such as
 * 448.99999999999994 for 449.
 */
const usdDown = (n: number): number => Math.floor(n * 10_000 + 1e-6) / 10_000;
/** How far over what is left an asked limit may be and still be accepted (it is lowered to what is left anyway). */
const USD_TOLERANCE = 1e-9;

/**
 * A test's artifacts as a status lists them: its events.jsonl files, at most MAX_ARTIFACTS_LISTED
 * (the first attempt's and the last ones', in order), and how many others.
 */
function compactArtifacts(all: readonly string[]): { artifacts: string[]; omittedArtifacts: number } {
  const events = all.filter((file) => path.posix.basename(toPosix(file)) === EVENTS_FILE);
  const artifacts = events.length <= MAX_ARTIFACTS_LISTED ? events : [events[0]!, ...events.slice(events.length - (MAX_ARTIFACTS_LISTED - 1))];
  return { artifacts, omittedArtifacts: all.length - artifacts.length };
}

/** What to do about a question. */
export const answerNext = (runId: string, q: RunQuestion): string =>
  `You are this run's model. Answer the question yourself: call answer_run with runId "${runId}", questionId "${q.id}" and the JSON its instructions ask for. The result brings the next question.`;

function newRunId(now: Date): string {
  const iso = now.toISOString(); // 2026-12-14T09:30:00.000Z
  return `${iso.slice(0, 10).replaceAll('-', '')}-${iso.slice(11, 19).replaceAll(':', '')}-${randomBytes(3).toString('hex')}`;
}

/** One run: its request, live progress, and once ended its result. */
export class Run {
  readonly controller = new AbortController();
  readonly startedAt = Date.now();
  endedAt: number | undefined;
  /** Settles when the run has ended (never rejects). */
  done: Promise<void> = Promise.resolve();
  #total: number | undefined;
  readonly #skipped: Verdict[] = [];
  readonly #finished = new Map<string, Verdict & { spent: number }>();
  readonly #running = new Map<string, { name: string; step: number | null; text: string | null }>();
  readonly #log: string[] = [];
  readonly #partial = { stdout: '', stderr: '' };
  #result: RunFromOptionsResult | undefined;
  #error: string | undefined;
  #scrub: (text: string) => string = (text) => text;
  /** Bumped on every change; progress notifications use it as their (increasing) progress value. */
  seq = 0;
  readonly #listeners = new Set<() => void>();

  constructor(
    readonly id: string,
    readonly request: RunRequest,
    readonly workspace: Workspace,
    readonly limitUsd: number,
    /** The calling agent's questions, when it is the model. */
    readonly host?: HostModel,
  ) {}

  /** The run waits for the agent's answer. */
  get waiting(): boolean {
    return !this.ended && this.host?.waiting === true;
  }

  /** The question to the agent changed: whoever waits for the run looks again. */
  questionChanged(): void {
    this.#changed();
  }

  get ended(): boolean {
    return this.endedAt !== undefined;
  }

  /** The run's configuration failed before any test started: it wrote nothing, so it has no reports and no trace. */
  get configFailed(): boolean {
    return this.#result?.configFailed === true;
  }

  /** Spend so far; once ended with a result, the run's total (teardown and retries included). */
  get usedUsd(): number {
    return this.#result ? this.#result.budget.cost.used : [...this.#finished.values()].reduce((sum, v) => sum + v.spent, 0);
  }

  /** `<RUNS_DIR>/<id>`, relative to the workspace root. */
  get artifactsDir(): string {
    return `${RUNS_DIR}/${this.id}`;
  }

  /** Calls `listener` after every change, until the returned function is called. */
  subscribe(listener: () => void): () => void {
    this.#listeners.add(listener);
    return () => this.#listeners.delete(listener);
  }

  /** A line sink for runFromOptions' stdout or stderr. */
  output(stream: 'stdout' | 'stderr'): { write(text: string): boolean } {
    return {
      write: (text) => {
        const lines = (this.#partial[stream] + text).split('\n');
        this.#partial[stream] = lines.pop() ?? '';
        for (const line of lines) if (line.trim() !== '') this.#push(line);
        return true;
      },
    };
  }

  planned(plan: RunPlan): void {
    this.#scrub = (text) => plan.env.vault.scrub(text);
    this.host?.planned(plan.env.vault.names.length > 0);
    this.#total = plan.selected.length;
    for (const { test, reason } of plan.skipped) this.#skipped.push(this.#verdictOf(test, { status: 'skipped', type: 'platform', message: reason }));
    this.#changed();
  }

  onEvent(test: CompiledTest, event: TestEvent): void {
    if (event.type === 'agent' && event.event.type === 'observe') this.host?.observed(test.id, event.event.observation);
    if (event.type !== 'step-start') return;
    this.#running.set(test.id, { name: test.name, step: event.index, text: event.text });
    this.#changed();
  }

  onResult(test: CompiledTest, result: TestResult): void {
    this.#running.delete(test.id);
    this.host?.finished(test.id);
    const spent = result.meteredCostUsd + (result.teardown?.costUsd ?? 0);
    const before = this.#finished.get(test.id)?.spent ?? 0;
    this.#finished.set(test.id, {
      ...this.#verdictOf(test, {
        status: result.status,
        type: result.reason ?? result.cause ?? null,
        message: result.message,
        durationMs: result.durationMs,
        costUsd: before + spent,
      }),
      spent: before + spent,
    });
    this.#changed();
  }

  /** The run ended: `result` from runFromOptions, or the error it rejected with (a runner bug). */
  end(outcome: { result: RunFromOptionsResult } | { error: unknown }): void {
    if ('result' in outcome) {
      this.#result = outcome.result;
      this.#scrub = outcome.result.scrub;
    } else {
      this.#error = messageOf(outcome.error);
      this.#push(`run failed: ${this.#error}`);
    }
    for (const stream of ['stdout', 'stderr'] as const) {
      if (this.#partial[stream].trim() !== '') this.#push(this.#partial[stream]);
      this.#partial[stream] = '';
    }
    this.#running.clear();
    this.endedAt = Date.now();
    this.#changed();
  }

  /** One line for a progress notification. */
  progressMessage(): string {
    const running = [...this.#running.entries()].map(([id, r]) => (r.step === null ? id : `${id} (step ${r.step + 1}: ${r.text ?? ''})`));
    const head = `${this.#finished.size}/${this.#total ?? '?'} tests finished`;
    const text = running.length ? `${head}; running ${running.join(', ')}` : head;
    return clip(this.#scrub(text)).slice(0, 300);
  }

  /** The run as a tool result; `question` is what it waits for the agent to answer (HostModel.question). */
  status(question: RunQuestion | null = null): RunStatus {
    const scrub = (text: string): string => clip(this.#scrub(text));
    const result = this.#result;
    const root = this.workspace.root;
    const rel = (file: string): string => {
      const abs = path.resolve(root, file);
      return isWithin(root, abs) ? toPosix(path.relative(root, abs)) : file;
    };
    let tests: Verdict[];
    if (result) {
      tests = result.summary.tests.map((t) => ({
        id: t.id,
        name: t.name,
        file: t.file,
        status: t.status,
        type: t.type,
        message: t.message,
        durationMs: t.durationMs,
        costUsd: t.costUsd,
        ...compactArtifacts(t.artifacts.map(rel)),
      }));
      // summary.json lists the tests skipped for the platform; a runner that did not is completed from the plan.
      const listed = new Set(tests.map((t) => t.id));
      tests.push(...this.#skipped.filter((t) => !listed.has(t.id)));
    } else {
      tests = [...this.#finished.values()].map(({ spent: _spent, ...v }) => v);
    }
    const listed = tests.slice(0, MAX_TESTS_LISTED).map((t) => ({
      ...t,
      name: scrub(t.name),
      message: t.message === null ? null : scrub(t.message),
    }));
    // A run that threw instead of returning a result is an infrastructure error (3).
    const exitCode: ExitCode | null = result ? result.exitCode : this.#error !== undefined ? EXIT_INFRA : null;
    const outcome = !this.ended || exitCode === null ? null : outcomeFor(exitCode);
    const state = this.ended ? 'done' : this.controller.signal.aborted ? 'stopping' : 'running';
    const usedUsd = this.usedUsd;
    const problems = [
      ...(result?.problems ?? []).map((p) => ({ kind: p.kind, testId: p.testId ?? null, message: scrub(p.message), warning: p.warning ?? false })),
      ...(this.#error !== undefined ? [{ kind: 'runner', testId: null, message: scrub(this.#error), warning: false }] : []),
    ];
    const r = this.request;
    return {
      runId: this.id,
      state,
      outcome,
      exitCode,
      request: {
        tests: [...r.tests],
        suite: r.suite ?? null,
        tags: [...(r.tags ?? [])],
        excludeTags: [...(r.excludeTags ?? [])],
        profile: r.profile ?? 'flash',
        platform: r.platform ?? null,
        device: r.device ?? null,
        env: r.env ?? null,
        model: this.host ? 'host' : 'configured',
      },
      question,
      startedAt: new Date(this.startedAt).toISOString(),
      endedAt: this.endedAt === undefined ? null : new Date(this.endedAt).toISOString(),
      durationMs: (this.endedAt ?? Date.now()) - this.startedAt,
      progress: {
        total: this.#total ?? null,
        finished: this.#finished.size,
        running: [...this.#running.entries()].map(([id, x]) => ({ id, name: scrub(x.name), step: x.step, text: x.text === null ? null : scrub(x.text) })),
      },
      totals: result ? { ...result.summary.totals } : null,
      cost: { usedUsd, limitUsd: this.limitUsd },
      tests: listed,
      omittedTests: tests.length - listed.length,
      problems,
      artifactsDir: this.artifactsDir,
      reports: result?.reports
        ? { junit: rel(result.reports.junit), summary: rel(result.reports.summary), json: rel(result.reports.json) }
        : null,
      log: this.#log.map(scrub),
      next: this.ended
        ? result?.reports
          ? `Done. Read ${this.artifactsDir}/summary.md, or each test's events.jsonl under ${this.artifactsDir}/tests/.`
          : this.configFailed
            ? 'Done: the run\'s configuration failed before any test started, so it wrote no reports. Fix what problems says, then start it again with run_tests.'
            : 'Done, with no reports: problems says why.'
        : state === 'stopping'
          ? `Stopping: call get_run with runId "${this.id}" (and waitS) until state is done.`
          : question
            ? answerNext(this.id, question)
          : `Running: call get_run with runId "${this.id}" (waitS up to 60 waits for progress), or stop_run to cancel it.`,
    };
  }

  #verdictOf(test: CompiledTest, v: Pick<Verdict, 'status' | 'type' | 'message'> & Partial<Verdict>): Verdict {
    return {
      id: test.id,
      name: test.name,
      file: toPosix(path.relative(this.workspace.root, test.file)),
      durationMs: null,
      costUsd: null,
      artifacts: [],
      omittedArtifacts: 0,
      ...v,
    };
  }

  #push(line: string): void {
    this.#log.push(clip(line));
    if (this.#log.length > MAX_LOG_LINES) this.#log.splice(0, this.#log.length - MAX_LOG_LINES);
  }

  #changed(): void {
    this.seq++;
    for (const listener of [...this.#listeners]) {
      try {
        listener();
      } catch {
        // A waiting call's listener never changes the run.
      }
    }
  }
}

/** Starts, tracks and stops runs; owns the device pool and the host-agent sessions. See the top of this file. */
export class RunService {
  readonly #deps: RunServiceDeps;
  /** Where the workspace is searched from, for every tool of the server. */
  readonly project: ProjectDir;
  /** Host-agent sessions (observe / act): they lease from this service's pool, so a run and a session never share a device. */
  readonly host: HostSessions;
  readonly #runs = new Map<string, Run>();
  #pool: McpPool | undefined;
  /** Set when the pool's release starts at shutdown: no pool is created after it. */
  #poolClosed = false;
  /** What the ended runs of this server spent, forgotten ones included (`limits.max_server_cost_usd`). */
  #endedSpentUsd = 0;

  constructor(deps: RunServiceDeps) {
    this.#deps = deps;
    this.project = new ProjectDir(deps.cwd, deps.home, deps.chooseWorkspace);
    this.host = new HostSessions({
      pool: () => this.#pooled(),
      limits: (workspace) => this.limits(workspace),
      env: deps.env,
      inflight: deps.inflight,
      log: deps.log,
      ...deps.options?.host,
    });
    if (deps.shutdown.aborted) this.#close();
    else deps.shutdown.addEventListener('abort', () => this.#close(), { once: true });
  }

  /** The user config the run limits (and the models config) come from. */
  get userConfigPath(): string | undefined {
    return this.#deps.options?.userConfigPath ?? defaultUserConfigPath(this.#deps.env, this.#deps.home);
  }

  /** Look for the workspace from `dir` from now on (`set_workspace`). Refused while a run or a host session uses the current project. */
  async setProject(dir: string): Promise<void> {
    await this.project.choose(dir, () => {
      const run = [...this.#runs.values()].find((r) => !r.ended);
      if (run) throw new ToolError('busy', `run ${run.id} is still running in the current project; wait for it with get_run, or cancel it with stop_run`);
      if (this.host.active) throw new ToolError('busy', `host session ${this.host.active.id} is open in the current project; call release_device first`);
    });
  }

  /** What `runDoctor` (`diagnose_setup`) needs to check the machine as this server's runs see it. */
  doctorOptions(): Omit<DoctorOptions, 'platform' | 'signal'> {
    const { home, env, options } = this.#deps;
    return { cwd: this.project.dir, home, env, ...(this.userConfigPath !== undefined ? { userConfigPath: this.userConfigPath } : {}), ...options?.doctor };
  }

  async limits(workspace: Workspace | undefined): Promise<LoadedRunLimits> {
    // Without a workspace (none, or its config does not load) trust is judged from where it is looked for.
    const loaded = await loadRunLimits(this.userConfigPath, workspace, { cwd: this.project.dir, home: this.#deps.home });
    const override = this.#deps.options?.limits;
    return override ? { ...loaded, limits: { ...loaded.limits, ...override } } : loaded;
  }

  /**
   * What this server's runs have spent or may still spend: the spend of ended runs, plus each
   * running run's cost limit (or its spend, if higher). The server's total (`maxServerCostUsd`)
   * caps it.
   */
  committedUsd(): number {
    let committed = this.#endedSpentUsd;
    for (const run of this.#runs.values()) if (!run.ended && !run.host) committed += Math.max(run.limitUsd, run.usedUsd);
    return committed;
  }

  /**
   * Start a run in the background and return it at once. Refused (throws) when the server is
   * shutting down, there is no workspace, the run cost limit asked for is over the server's limit
   * or over what is left of the server's total, nothing is left of that total,
   * `maxConcurrentRuns` runs are still running, or every device one of its tests could use is the
   * one the host session holds (that test would wait for it in silence). The run's artifacts
   * directory is created first, never reused: an id whose directory exists is replaced by a new one.
   * `addSecret` gets the value of every secret of the run's env file, once the run is planned.
   */
  async start(request: RunRequest, addSecret: (value: string) => void): Promise<Run> {
    const refuseIfStopping = (): void => {
      if (this.#deps.shutdown.aborted) throw new ToolError('unavailable', 'the server is shutting down; no new run starts');
    };
    refuseIfStopping();
    const workspace = await this.project.workspace();
    const { limits, source } = await this.limits(workspace);
    const raise = source === 'defaults'
      ? `the user can raise it with limits.max_run_cost_usd in ${this.userConfigPath ?? '~/.config/apollo/config.yaml'}`
      : `set by limits.max_run_cost_usd in ${source}`;
    if (request.maxRunCostUsd !== undefined && request.maxRunCostUsd > limits.maxRunCostUsd) {
      throw new ToolError('not_allowed', `maxRunCostUsd ${request.maxRunCostUsd} is over this server's run cost limit of ${limits.maxRunCostUsd} USD (${raise}); ask for ${limits.maxRunCostUsd} or less`);
    }
    await this.#refuseIfHostHolds(request, workspace);
    const noModel = request.model === undefined ? await this.#noModel(workspace) : undefined;
    const byHost = request.model === 'host' || noModel !== undefined;
    const id = await this.#reserveRunDir(workspace.root);
    const dir = path.join(workspace.root, RUNS_DIR, id);
    let limitUsd: number;
    try {
      // No await from here to the run's registration: two calls at once cannot both pass the checks.
      refuseIfStopping();
      const active = [...this.#runs.values()].filter((r) => !r.ended);
      if (active.length >= limits.maxConcurrentRuns) {
        throw new ToolError(
          'busy',
          `${active.length === 1 ? `run ${active[0]!.id} is` : `${active.length} runs are`} still running and this server runs at most ` +
            `${limits.maxConcurrentRuns} at a time; wait for it with get_run, or cancel it with stop_run`,
        );
      }
      // The agent's own answers cost this server nothing, so they need nothing of its total.
      limitUsd = byHost ? (request.maxRunCostUsd ?? limits.maxRunCostUsd) : this.#runLimitUsd(request, limits, source);
    } catch (err) {
      await rmdir(dir).catch(() => undefined);
      throw err;
    }
    const host = byHost
      ? new HostModel({
          idleMs: this.#deps.options?.answerIdleMs ?? HOST_ANSWER_IDLE_MS,
          onIdle: () => this.stop(run, 'stopped: nobody answered the run\'s question in time (answer_run)'),
          onChange: () => run.questionChanged(),
        })
      : undefined;
    const run: Run = new Run(id, request, workspace, limitUsd, host);
    if (noModel !== undefined) run.output('stdout').write(`model: the agent that started this run answers for it (${noModel})\n`);
    this.#runs.set(run.id, run);
    this.#forgetOldRuns();
    run.done = this.#deps.inflight.track(this.#execute(run, addSecret));
    this.#deps.log(`run ${run.id} started (${host ? 'the calling agent is its model' : `cost limit ${usd(limitUsd)} USD`})`);
    return run;
  }

  /**
   * Why no configured model can plan a run (none is set, or its key is), or undefined when one can.
   * A models config that does not load is not a reason: the run reports it.
   */
  async #noModel(workspace: Workspace): Promise<string | undefined> {
    const { env, home, options } = this.#deps;
    if (options?.llm) return undefined;
    let config: ProvidersConfig;
    try {
      const loaded = await loadModelsConfig({
        ...(this.userConfigPath !== undefined ? { userConfigPath: this.userConfigPath } : {}),
        workspace,
        env,
        cwd: workspace.root,
        home,
      });
      config = loaded.config;
    } catch {
      return undefined;
    }
    try {
      createLlmClient({ config, env, runtime: { warn: () => {} } }).model('planner');
      return undefined;
    } catch (err) {
      return messageOf(err);
    }
  }

  /**
   * Refuse a run when the host session holds the device it names, or every device one of its tests
   * could use. The run is planned as it will be (its tests, suite, tags, platform and env) and each
   * device a selected test leases is looked at as the run leases it (deviceNeeds): of the run's
   * platform, else of the test's one platform (its single `platforms:` entry, or a role's), else of
   * the platforms its env names an app for (a device of another platform has no app to test), else
   * of any platform. Only a device the pool would lease or wait for counts (`usableDevices`): a
   * shut-down simulator or an unauthorized phone is no alternative, as an acquire never waits for
   * it, nor a device the pool quarantined after a failed reset, as it never leases it again. When
   * the held device is the only such device, the test would queue for it until release_device or
   * the idle timeout, with nothing to say why. A platform with no usable device at all is not refused: the run skips that test (or, with a platform, fails it at once). A run
   * that cannot be planned is not refused either: it ends at once with the problem.
   */
  async #refuseIfHostHolds(request: RunRequest, workspace: Workspace): Promise<void> {
    const held = this.host.active;
    if (!held) return;
    const id = held.device.id;
    const release = `call release_device with session "${held.id}" first (or wait for its idle timeout)`;
    if (request.device === id) throw new ToolError('busy', `device ${id} is held by host session ${held.id} (acquire_device); ${release}, or run on another device`);
    if (request.device !== undefined) return;
    let devices: readonly DeviceInfo[];
    let plan: RunPlan;
    try {
      const pool = this.#pooled();
      devices = usableDevices(await pool.list(), pool);
      plan = await planRun({
        workspace,
        selectors: request.tests,
        ...(request.suite !== undefined ? { suite: request.suite } : {}),
        ...(request.tags?.length ? { tags: request.tags } : {}),
        ...(request.excludeTags?.length ? { excludeTags: request.excludeTags } : {}),
        ...(request.env !== undefined ? { env: request.env } : {}),
        ...(request.platform ? { platform: request.platform } : {}),
        cwd: workspace.root,
        processEnv: this.#deps.env,
      });
    } catch {
      return; // The run reports what is wrong with the devices or the tests.
    }
    // As the run will see it: an app id missing from the env file is read from its build.
    const app = withBuildAppIds(plan.env, request.platform ? [request.platform] : undefined).env.app;
    const appPlatforms = (['android', 'ios'] as const).filter((p) => !!app[p]);
    for (const test of plan.selected) {
      for (const need of deviceNeeds(test, request.platform)) {
        const platforms: readonly string[] | undefined = need.platform ? [need.platform] : appPlatforms.length ? appPlatforms : undefined;
        // As the pool chooses: a device behind a remote adb server is no alternative to a nearer one.
        const all = devices.filter((d) => !platforms || platforms.includes(d.platform));
        const matching = preferNear(all);
        if (matching.length === 0 || !matching.every((d) => d.id === id)) continue;
        const which = platforms?.length === 1 ? `${platforms[0]} ` : '';
        const why = need.from === 'test'
          ? ` (test ${test.id} runs on ${need.platform} only)`
          : need.from === 'role'
            ? ` (device role "${need.role}" of test ${test.id} runs on ${need.platform})`
            : !need.platform && platforms?.length === 1 ? ` (the env's app is ${platforms[0]} only)` : '';
        const where = matching.length < all.length ? ' not behind a remote adb server' : '';
        // A test id or role comes from a test file: scrubbed with the env's vault, as the run's reports are.
        throw new Error(plan.env.vault.scrub(
          `the only ${which}device${where}${why}, ${id}, is held by host session ${held.id} (acquire_device), ` +
            `so the run would wait for it; ${release}`,
        ));
      }
    }
  }

  /**
   * The device pool runs and host sessions share, created on first need (`createPool`). Throws once
   * it was released at shutdown.
   */
  pool(): McpPool {
    return this.#pooled();
  }

  /** A run by id, or the latest one started when `id` is undefined. */
  get(id: string | undefined): Run | undefined {
    if (id !== undefined) return this.#runs.get(id);
    return [...this.#runs.values()].at(-1);
  }

  /** Cancel a run gracefully: its current step is cut short, no other test starts, the reports are written. */
  stop(run: Run, reason = 'stopped by stop_run'): void {
    if (run.ended || run.controller.signal.aborted) return;
    run.controller.abort(new Error(reason));
    this.#deps.log(`run ${run.id}: ${reason}`);
  }

  /**
   * Resolve when the run has ended or waits for the agent's answer, `ms` have passed or `signal` aborts. `onProgress` is called with
   * the run's increasing `seq` and a one-line message on every change while it waits.
   */
  wait(run: Run, ms: number, signal: AbortSignal, onProgress?: (seq: number, message: string) => void): Promise<void> {
    if (run.ended || run.waiting || ms <= 0 || signal.aborted) return Promise.resolve();
    return new Promise<void>((resolve) => {
      let unsubscribe = (): void => {};
      const finish = (): void => {
        clearTimeout(timer);
        unsubscribe();
        signal.removeEventListener('abort', finish);
        resolve();
      };
      const timer = setTimeout(finish, ms);
      unsubscribe = run.subscribe(() => {
        if (run.ended || run.waiting) finish();
        else onProgress?.(run.seq, run.progressMessage());
      });
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  /** The run's cost limit: as asked (or the server's run limit), within what is left of the server's total. */
  #runLimitUsd(request: RunRequest, limits: RunLimits, source: string): number {
    const limitUsd = request.maxRunCostUsd ?? limits.maxRunCostUsd;
    const total = limits.maxServerCostUsd;
    if (total === undefined) return limitUsd;
    const committed = this.committedUsd();
    const left = total - committed;
    const where = `limits.max_server_cost_usd in ${source}`;
    if (left < 0.01) {
      const running = [...this.#runs.values()].filter((r) => !r.ended && !r.host);
      if (running.length && total - this.#endedSpentUsd >= 0.01) {
        // Used up only by what running runs may still spend: what they do not spend comes back.
        const reserved = usd(committed - this.#endedSpentUsd);
        const which = running.length === 1
          ? `run ${running[0]!.id} may still spend ${reserved} USD of it (up to its cost limit); wait for it to end (get_run with runId "${running[0]!.id}"): `
          : `runs ${running.map((r) => r.id).join(', ')} may still spend ${reserved} USD of it (up to their cost limits); wait for one to end (get_run with its runId): `;
        throw new ToolError(
          'busy',
          `this server's total cost limit of ${total} USD (${where}) is used up for now: its ended runs spent ${usd(this.#endedSpentUsd)} USD and ${which}` +
            'what a run does not spend becomes available again',
        );
      }
      throw new ToolError(
        'not_allowed',
        `this server's total cost limit of ${total} USD (${where}) is used up: its runs have spent or may still spend ${usd(committed)} USD; ` +
          'the user can raise it, or restart the server',
      );
    }
    if (request.maxRunCostUsd !== undefined && request.maxRunCostUsd > left + USD_TOLERANCE) {
      const most = usdDown(left);
      throw new ToolError(
        'not_allowed',
        `maxRunCostUsd ${request.maxRunCostUsd} is over what is left of this server's total cost limit of ${total} USD (${where}): ` +
          `${most} USD; ask for ${most} or less, or leave maxRunCostUsd out to get the smaller of this server's run cost limit ` +
          `(${limits.maxRunCostUsd} USD) and what is left`,
      );
    }
    return Math.min(limitUsd, left);
  }

  /**
   * Create `<root>/RUNS_DIR/<new run id>` and return the id. The run's directory is made without
   * `recursive`, so it is new: on EEXIST (an earlier server's run, or a clash) another id is tried.
   */
  async #reserveRunDir(root: string): Promise<string> {
    const parent = path.join(root, RUNS_DIR);
    await mkdir(parent, { recursive: true });
    const next = this.#deps.options?.runId ?? ((): string => newRunId(new Date()));
    for (let attempt = 1; ; attempt++) {
      const id = next();
      if (!RUN_ID.test(id)) throw new Error(`invalid run id "${id}"`);
      try {
        await mkdir(path.join(parent, id));
        return id;
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        if (attempt >= MAX_RUN_ID_ATTEMPTS) throw new Error(`no free run directory under ${RUNS_DIR} after ${attempt} tries (the last was ${id})`);
      }
    }
  }

  #pooled(): McpPool {
    if (this.#poolClosed) throw new ToolError('unavailable', 'the device pool was released: the server is shutting down');
    this.#pool ??= (this.#deps.options?.createPool ?? createDevicePool)({ closeTimeoutMs: poolCloseTimeoutMs(this.#closeTimeoutMs) });
    return this.#pool;
  }

  get #closeTimeoutMs(): number {
    return this.#deps.closeTimeoutMs ?? DEFAULT_CLOSE_TIMEOUT_MS;
  }

  async #execute(run: Run, addSecret: (value: string) => void): Promise<void> {
    const { env, home, options } = this.#deps;
    const r = run.request;
    const opts: RunFromOptions = {
      paths: r.tests,
      ...(r.suite !== undefined ? { suite: r.suite } : {}),
      ...(r.tags?.length ? { tags: r.tags } : {}),
      ...(r.excludeTags?.length ? { excludeTags: r.excludeTags } : {}),
      profile: r.profile ?? 'flash',
      strict: r.strict ?? false,
      ...(r.retries !== undefined ? { retries: r.retries } : {}),
      ...(r.shards !== undefined ? { shards: r.shards } : {}),
      artifacts: run.artifactsDir,
      ...(r.env !== undefined ? { env: r.env } : {}),
      ...(r.maxCostUsd !== undefined ? { maxCostUsd: r.maxCostUsd } : {}),
      maxRunCostUsd: run.limitUsd,
      ...(r.timeoutS !== undefined ? { timeoutS: r.timeoutS } : {}),
      ...(r.maxActions !== undefined ? { maxActions: r.maxActions } : {}),
      ...(r.platform !== undefined ? { platform: r.platform } : {}),
      ...(r.device !== undefined ? { devices: [r.device] } : {}),
      cache: r.cache ?? 'replay',
      install: r.install ?? true,
    };
    try {
      const result = await (options?.runner ?? runFromOptions)(opts, {
        // From the root: artifact paths in the reports are relative to it, and the run finds the same workspace.
        cwd: run.workspace.root,
        env,
        home,
        ...(this.userConfigPath !== undefined ? { userConfigPath: this.userConfigPath } : {}),
        stdout: run.output('stdout'),
        stderr: run.output('stderr'),
        pool: () => this.#pooled(),
        ...(run.host ? { llm: (_config, _meter, test, hooks) => run.host!.client(test.id, hooks) } : options?.llm ? { llm: options.llm } : {}),
        ...(run.host || options?.testOptions
          ? { testOptions: { ...(run.host ? { teardownTimeoutMs: HOST_TEARDOWN_TIMEOUT_MS } : {}), ...options?.testOptions } }
          : {}),
        signal: run.controller.signal,
        onPlan: (plan) => {
          // The values the vault scrubs, so the server's redactor also masks them everywhere.
          for (const name of plan.env.vault.names) {
            const envVar = plan.env.secretRefs[name];
            const value = envVar === undefined ? undefined : env[envVar];
            if (value) addSecret(value);
          }
          run.planned(plan);
        },
        observer: { onEvent: (test, event) => run.onEvent(test, event), onResult: (test, result) => run.onResult(test, result) },
      });
      // A run whose configuration failed wrote nothing: the directory reserved for it goes too
      // (rmdir removes it only while it is empty), before the run is reported as done.
      if (result.configFailed) await rmdir(path.join(run.workspace.root, RUNS_DIR, run.id)).catch(() => undefined);
      run.end({ result });
      this.#endedSpentUsd += run.usedUsd;
      this.#deps.log(`run ${run.id} ended: exit code ${result.exitCode} (${outcomeFor(result.exitCode)}${result.cancelled ? ', cancelled' : ''})`);
    } catch (err) {
      run.end({ error: err });
      // Without a result the run's spend is unknown (tests may have spent without a result yet):
      // count its whole cost limit, or what it is known to have spent if that is more.
      if (!run.host) this.#endedSpentUsd += Math.max(run.limitUsd, run.usedUsd);
      this.#deps.log(`run ${run.id} failed: ${messageOf(err)}`);
    }
  }

  #forgetOldRuns(): void {
    const ended = [...this.#runs.values()].filter((r) => r.ended);
    for (const run of ended.slice(0, Math.max(0, ended.length - MAX_ENDED_RUNS))) this.#runs.delete(run.id);
  }

  /**
   * Shutdown: cancel every run and end the host session, wait for them, then release the pool. If
   * runs are still ending `poolReleaseDelayMs(closeTimeoutMs)` after shutdown began, or when `hurry`
   * aborts and the host session has ended, the release starts anyway, so it starts before the
   * process ends; from then on no pool is created.
   */
  #close(): void {
    const reason = this.#deps.shutdown.reason instanceof Error ? this.#deps.shutdown.reason.message : 'the server is shutting down';
    const running = [...this.#runs.values()].filter((r) => !r.ended);
    for (const run of running) this.stop(run, reason);
    const hostReleased = this.host.close(reason);
    if (!running.length && !this.#pool) return;
    const delayMs = poolReleaseDelayMs(this.#closeTimeoutMs);
    this.#deps.inflight.track(
      (async () => {
        let timer: NodeJS.Timeout | undefined;
        const hurry = this.#deps.hurry;
        const late = await Promise.race([
          Promise.allSettled([...running.map((r) => r.done), hostReleased]).then(() => false),
          new Promise<boolean>((resolve) => {
            timer = setTimeout(() => resolve(true), delayMs);
            // Hurried, the runs are not waited for. The host session still is: it releases its own
            // device, maybe with a reset that a release of the whole pool would skip.
            const now = (): void => void hostReleased.then(() => resolve(running.some((r) => !r.ended)));
            if (hurry?.aborted) now();
            else hurry?.addEventListener('abort', now, { once: true });
          }),
        ]);
        clearTimeout(timer);
        this.#poolClosed = true;
        const pool = this.#pool;
        if (late) {
          const ending = running.filter((r) => !r.ended).length;
          this.#deps.log(
            `${ending} run(s) still ending ${hurry?.aborted ? 'at a signal during the shutdown' : `${delayMs} ms after shutdown began`}; ` +
              (pool?.releaseAll ? 'releasing the device pool now' : 'no device pool to release, and none is created from now on'),
          );
        }
        if (!pool?.releaseAll) return;
        try {
          await pool.releaseAll();
          this.#deps.log('device pool released');
        } catch (err) {
          this.#deps.log(`releasing the device pool failed: ${messageOf(err)}`);
        }
      })(),
    );
  }
}

