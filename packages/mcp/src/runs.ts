/**
 * Test runs started by MCP tools. One `RunService` per server process: it owns the device pool
 * (created on first need, shared by every run, released at shutdown), the run limits and the runs
 * themselves, which outlive the tool call that started them. A run is `runFromOptions` from
 * @appolo/runner, the same run `appolo run` makes, with its own artifacts directory under
 * `artifacts/mcp/<run id>` in the workspace.
 */
import { randomBytes } from 'node:crypto';
import path from 'node:path';
import type { Profile, StructuredLlm } from '@appolo/agent';
import { createDevicePool, type DevicePool } from '@appolo/devices';
import type { CostMeter, Env, ProvidersConfig } from '@appolo/providers';
import {
  defaultUserConfigPath,
  runFromOptions,
  type RunFromOptions,
  type RunFromOptionsResult,
  type SuiteTestOptions,
  type TestEvent,
  type TestResult,
} from '@appolo/runner';
import { findWorkspace, isWithin, toPosix, type CompiledTest, type RunPlan, type Workspace } from '@appolo/spec';
import { z } from 'zod';
import type { InflightCalls } from './registry.js';
import { loadRunLimits, type LoadedRunLimits, type RunLimits } from './run-config.js';

/** A device pool; `releaseAll` (LocalDevicePool) is called when the server shuts down. */
export type McpPool = DevicePool & { releaseAll?(): Promise<void> };

/** How runs are made; tests inject fakes. */
export interface RunServiceOptions {
  /** Called once, when the first test of any run needs a device. Default: `createDevicePool()`. */
  createPool?(): McpPool;
  /** The model client for one test, charged to `meter`. Default: a real LlmClient over the models config. */
  llm?(config: ProvidersConfig, meter: CostMeter, test: CompiledTest): StructuredLlm;
  /** Extra runSuite test options (tests shorten grace periods). */
  testOptions?: Partial<SuiteTestOptions>;
  /** The user-level config (models, `mcp:` limits). Default: as `appolo run` finds it. */
  userConfigPath?: string;
  /** Replace these limits whatever the user config says (tests). */
  limits?: Partial<RunLimits>;
}

export interface RunServiceDeps {
  /** Where the workspace is searched from. */
  cwd: string;
  home: string;
  /** The process environment: model credentials and the env files' secrets are read from it. */
  env: Env;
  /** Aborted when the server shuts down: every run is cancelled, then the pool is released. */
  shutdown: AbortSignal;
  /** Runs, and the pool's release at shutdown, are tracked here, so shutdown waits for them (bounded). */
  inflight: InflightCalls;
  log(line: string): void;
  options?: RunServiceOptions;
}

/** What a run tool asks for, validated. */
export interface RunRequest {
  tool: 'run_test' | 'run_suite';
  /** Test ids, files, directories or globs relative to the tests dir; none runs every test (or the suite's). */
  tests: string[];
  suite?: string;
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
  /** Install the env's app_file on each leased device whose driver can (default true; `appolo run --no-install` is false). */
  install?: boolean;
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
/** Longest message, step text or log line in a status. */
export const MAX_TEXT = 2_000;

const TestVerdict = z.object({
  id: z.string(),
  name: z.string(),
  /** Relative to the workspace root. */
  file: z.string().nullable(),
  status: z.enum(['passed', 'flaky', 'failed', 'error', 'skipped']),
  /** Failure or error type (`assertion`, `budget`, `infra`, ...), or why the test did not start. */
  type: z.string().nullable(),
  message: z.string().nullable(),
  durationMs: z.number().nullable(),
  costUsd: z.number().nullable(),
  /** Relative to the workspace root. */
  artifacts: z.array(z.string()),
});

/** What run_test, run_suite, get_run and stop_run return. */
export const RunStatus = z.object({
  runId: z.string(),
  /** `stopping`: cancelled, finishing the current step and writing the reports. */
  state: z.enum(['running', 'stopping', 'done']),
  /** Once done: passed (exit 0), failed (exit 1), error (exit 2: config, device or budget problem), cancelled. */
  outcome: z.enum(['passed', 'failed', 'error', 'cancelled']).nullable(),
  /** `appolo run`'s exit code, once done. */
  exitCode: z.number().int().nullable(),
  request: z.object({
    tool: z.enum(['run_test', 'run_suite']),
    tests: z.array(z.string()),
    suite: z.string().nullable(),
    profile: z.string(),
    platform: z.string().nullable(),
    device: z.string().nullable(),
    env: z.string().nullable(),
  }),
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
  /** Once done (from summary.json). */
  totals: z
    .object({ tests: z.number(), passed: z.number(), flaky: z.number(), failed: z.number(), errors: z.number(), skipped: z.number() })
    .nullable(),
  /** Spend so far (once done: the run's total, teardown and retries included) against the run's cost limit. */
  cost: z.object({ usedUsd: z.number(), limitUsd: z.number() }),
  /** Finished tests (once done: every test, in suite order, then those that did not start). */
  tests: z.array(TestVerdict),
  omittedTests: z.number().int(),
  problems: z.array(z.object({ kind: z.string(), testId: z.string().nullable(), message: z.string() })),
  /** The run's reports and per-test artifacts, relative to the workspace root. */
  artifactsDir: z.string(),
  reports: z.object({ junit: z.string(), summary: z.string(), json: z.string() }).nullable(),
  /** The last lines `appolo run` would have printed (models source, skipped tests, warnings, budget summary). */
  log: z.array(z.string()),
  /** What to do next. */
  next: z.string(),
});
export type RunStatus = z.input<typeof RunStatus>;

type Verdict = z.input<typeof TestVerdict>;

const clip = (text: string): string => (text.length > MAX_TEXT ? `${text.slice(0, MAX_TEXT)}...` : text);
const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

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
  ) {}

  get ended(): boolean {
    return this.endedAt !== undefined;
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
    this.#total = plan.selected.length;
    for (const { test, reason } of plan.skipped) this.#skipped.push(this.#verdictOf(test, { status: 'skipped', type: 'platform', message: reason }));
    this.#changed();
  }

  onEvent(test: CompiledTest, event: TestEvent): void {
    if (event.type !== 'step-start') return;
    this.#running.set(test.id, { name: test.name, step: event.index, text: event.text });
    this.#changed();
  }

  onResult(test: CompiledTest, result: TestResult): void {
    this.#running.delete(test.id);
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

  status(): RunStatus {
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
        artifacts: t.artifacts.map(rel),
      }));
      tests.push(...this.#skipped);
    } else {
      tests = [...this.#finished.values()].map(({ spent: _spent, ...v }) => v);
    }
    const listed = tests.slice(0, MAX_TESTS_LISTED).map((t) => ({
      ...t,
      name: scrub(t.name),
      message: t.message === null ? null : scrub(t.message),
    }));
    const exitCode = result ? result.exitCode : this.#error !== undefined ? 2 : null;
    const outcome = !this.ended ? null : result?.cancelled ? 'cancelled' : exitCode === 0 ? 'passed' : exitCode === 1 ? 'failed' : 'error';
    const state = this.ended ? 'done' : this.controller.signal.aborted ? 'stopping' : 'running';
    const usedUsd = result ? result.budget.cost.used : [...this.#finished.values()].reduce((sum, v) => sum + v.spent, 0);
    const problems = [
      ...(result?.problems ?? []).map((p) => ({ kind: p.kind, testId: p.testId ?? null, message: scrub(p.message) })),
      ...(this.#error !== undefined ? [{ kind: 'runner', testId: null, message: scrub(this.#error) }] : []),
    ];
    const r = this.request;
    return {
      runId: this.id,
      state,
      outcome,
      exitCode,
      request: {
        tool: r.tool,
        tests: [...r.tests],
        suite: r.suite ?? null,
        profile: r.profile ?? 'flash',
        platform: r.platform ?? null,
        device: r.device ?? null,
        env: r.env ?? null,
      },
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
        ? `Done. Read ${this.artifactsDir}/summary.md, or each test's events.jsonl under ${this.artifactsDir}/tests/.`
        : state === 'stopping'
          ? `Stopping: call get_run with runId "${this.id}" (and waitS) until state is done.`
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

/** Starts, tracks and stops runs; owns the device pool. See the top of this file. */
export class RunService {
  readonly #deps: RunServiceDeps;
  readonly #runs = new Map<string, Run>();
  #pool: McpPool | undefined;

  constructor(deps: RunServiceDeps) {
    this.#deps = deps;
    if (deps.shutdown.aborted) this.#close();
    else deps.shutdown.addEventListener('abort', () => this.#close(), { once: true });
  }

  /** The user config the run limits (and the models config) come from. */
  get userConfigPath(): string | undefined {
    return this.#deps.options?.userConfigPath ?? defaultUserConfigPath(this.#deps.env, this.#deps.home);
  }

  async limits(workspace: Workspace | undefined): Promise<LoadedRunLimits> {
    const loaded = await loadRunLimits(this.userConfigPath, workspace);
    const override = this.#deps.options?.limits;
    return override ? { ...loaded, limits: { ...loaded.limits, ...override } } : loaded;
  }

  /**
   * Start a run in the background and return it at once. Refused (throws) when the server is
   * shutting down, there is no workspace, the run cost limit asked for is over the server's limit,
   * or `maxConcurrentRuns` runs are still running.
   * `addSecret` gets the value of every secret of the run's env file, once the run is planned.
   */
  async start(request: RunRequest, addSecret: (value: string) => void): Promise<Run> {
    const refuseIfStopping = (): void => {
      if (this.#deps.shutdown.aborted) throw new Error('the server is shutting down; no new run starts');
    };
    refuseIfStopping();
    const workspace = await findWorkspace(this.#deps.cwd, { home: this.#deps.home });
    const { limits, source } = await this.limits(workspace);
    const raise = source === 'defaults'
      ? `the user can raise it with mcp.max_run_cost_usd in ${this.userConfigPath ?? '~/.config/appolo/config.yaml'}`
      : `set by mcp.max_run_cost_usd in ${source}`;
    if (request.maxRunCostUsd !== undefined && request.maxRunCostUsd > limits.maxRunCostUsd) {
      throw new Error(`maxRunCostUsd ${request.maxRunCostUsd} is over this server's run cost limit of ${limits.maxRunCostUsd} USD (${raise}); ask for ${limits.maxRunCostUsd} or less`);
    }
    // No await from here to the run's registration: two calls at once cannot both pass the check.
    refuseIfStopping();
    const active = [...this.#runs.values()].filter((r) => !r.ended);
    if (active.length >= limits.maxConcurrentRuns) {
      throw new Error(
        `${active.length === 1 ? `run ${active[0]!.id} is` : `${active.length} runs are`} still running and this server runs at most ` +
          `${limits.maxConcurrentRuns} at a time; wait for it with get_run, or cancel it with stop_run`,
      );
    }
    const limitUsd = request.maxRunCostUsd ?? limits.maxRunCostUsd;
    const run = new Run(newRunId(new Date()), request, workspace, limitUsd);
    this.#runs.set(run.id, run);
    this.#forgetOldRuns();
    run.done = this.#deps.inflight.track(this.#execute(run, addSecret));
    this.#deps.log(`run ${run.id} started (${request.tool}, cost limit ${limitUsd} USD)`);
    return run;
  }

  /** A run by id, or the latest one started when `id` is undefined. */
  get(id: string | undefined): Run | undefined {
    if (id !== undefined) return this.#runs.get(id);
    return [...this.#runs.values()].at(-1);
  }

  /** Cancel a run gracefully: its current step finishes, no other test starts, the reports are written. */
  stop(run: Run, reason = 'stopped by stop_run'): void {
    if (run.ended || run.controller.signal.aborted) return;
    run.controller.abort(new Error(reason));
    this.#deps.log(`run ${run.id}: ${reason}`);
  }

  /**
   * Resolve when the run has ended, `ms` have passed or `signal` aborts. `onProgress` is called with
   * the run's increasing `seq` and a one-line message on every change while it waits.
   */
  wait(run: Run, ms: number, signal: AbortSignal, onProgress?: (seq: number, message: string) => void): Promise<void> {
    if (run.ended || ms <= 0 || signal.aborted) return Promise.resolve();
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
        if (run.ended) finish();
        else onProgress?.(run.seq, run.progressMessage());
      });
      signal.addEventListener('abort', finish, { once: true });
    });
  }

  #pooled(): McpPool {
    this.#pool ??= (this.#deps.options?.createPool ?? createDevicePool)();
    return this.#pool;
  }

  async #execute(run: Run, addSecret: (value: string) => void): Promise<void> {
    const { env, home, options } = this.#deps;
    const r = run.request;
    const opts: RunFromOptions = {
      paths: r.tests,
      ...(r.suite !== undefined ? { suite: r.suite } : {}),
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
      ...(r.device !== undefined ? { device: r.device } : {}),
      cache: r.cache ?? 'replay',
      install: r.install ?? true,
    };
    try {
      const result = await runFromOptions(opts, {
        // From the root: artifact paths in the reports are relative to it, and the run finds the same workspace.
        cwd: run.workspace.root,
        env,
        home,
        ...(this.userConfigPath !== undefined ? { userConfigPath: this.userConfigPath } : {}),
        stdout: run.output('stdout'),
        stderr: run.output('stderr'),
        pool: () => this.#pooled(),
        ...(options?.llm ? { llm: options.llm } : {}),
        ...(options?.testOptions ? { testOptions: options.testOptions } : {}),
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
      run.end({ result });
      this.#deps.log(`run ${run.id} ended: exit code ${result.exitCode}${result.cancelled ? ' (cancelled)' : ''}`);
    } catch (err) {
      run.end({ error: err });
      this.#deps.log(`run ${run.id} failed: ${messageOf(err)}`);
    }
  }

  #forgetOldRuns(): void {
    const ended = [...this.#runs.values()].filter((r) => r.ended);
    for (const run of ended.slice(0, Math.max(0, ended.length - MAX_ENDED_RUNS))) this.#runs.delete(run.id);
  }

  /** Shutdown: cancel every run, wait for them to end (shutdown's own bound applies), then release the pool. */
  #close(): void {
    const reason = this.#deps.shutdown.reason instanceof Error ? this.#deps.shutdown.reason.message : 'the server is shutting down';
    const running = [...this.#runs.values()].filter((r) => !r.ended);
    for (const run of running) this.stop(run, reason);
    if (!running.length && !this.#pool) return;
    this.#deps.inflight.track(
      (async () => {
        await Promise.allSettled(running.map((r) => r.done));
        const pool = this.#pool;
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
