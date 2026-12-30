import { constants } from 'node:fs';
import { access, stat } from 'node:fs/promises';
import path from 'node:path';
import { shownDevice, usableDevices, type Platform } from '@apollo-run/devices';
import { ROLES, resolveRoleModel } from '@apollo-run/providers';
import { MAX_RETRIES, toPosix, type CompiledTest } from '@apollo-run/spec';
import { DEFAULT_BUDGETS } from './budget.js';
import { RUN_PLAN_SCHEMA_VERSION, type RunPlanJson, type RunPlanTest } from './cli-output-schema.js';
import { buildProblem } from './build-app-ids.js';
import { codedError } from './error-codes.js';
import { EXIT_OK, EXIT_STOPPED, problemExitCode, worseExit, type ExitCode, type RunProblem } from './exit-codes.js';
import { deviceCheck, deviceNeeds, resolveRun, type DeviceCheck, type ResolvedRun, type RunFromOptions, type RunFromOptionsDeps } from './run-from-options.js';
import { resultProblem, shownPath } from './run-result.js';
import { openRunBudget } from './run-suite.js';

/**
 * `apollo-run run --dry-run` (openspec/specs/cli-setup, "Dry run"): everything a run resolves
 * before its first test asks for a device, as a plan, and whether the run could start.
 *
 * It is the run's own code up to that point: `resolveRun` (the workspace, the env, the plan,
 * `--last-failed`, the models, the tests skipped for lack of a device, the limits, the opt-ins,
 * the capture precondition) and `openRunBudget` (the settings runSuite checks first). So a problem
 * a run would report before its first test is the problem reported here, with the same code and
 * message. On top of that it says, for each test the run would start, the limits in effect
 * (`RunBudget.resolve`, as runSuite resolves them) and whether a usable device is connected now.
 *
 * Nothing is leased, installed, called or written: no device is acquired (the pool is only
 * listed), no model client is made, the artifacts dir is not created, the replay cache is not
 * opened, and `--capture-network` checks mitmdump's version without starting it.
 *
 * Two things a run finds out only later are checked too: the app builds it would install are read
 * (that each fits its device is still only known by installing it), and the artifacts dir must be
 * one that can be made and written.
 *
 * The exit code is 0 when a run could start, else what that run would end with before its first
 * test: 2 for a configuration problem; 3 when no selected test has a usable device (a run would
 * start and end 3, each test `not run: no device`) or the devices cannot be listed; 4 when the dry
 * run itself was cancelled. When some tests have a device and some do not, the run can start: exit
 * 0, and each test's `device` says which it is.
 */
export interface DryRunResult {
  /** The plan, as `--json` prints it: every text in it is scrubbed with the env's secrets. */
  plan: RunPlanJson;
  exitCode: ExitCode;
}

const finite = (n: number | undefined): number | null => (n !== undefined && Number.isFinite(n) ? n : null);
const count = (n: number, one: string, many = `${one}s`): string => `${n} ${n === 1 ? one : many}`;

/** The platforms of the devices the run could lease for `tests`: those a test names, else those of the usable devices. */
function installPlatforms(tests: readonly CompiledTest[], platform: Platform | undefined, only: readonly string[] | undefined, listed: ResolvedRun['listed']): Set<Platform> {
  const usable = listed && usableDevices(listed.devices, { quarantinedDevices: () => listed.quarantined })
    .filter((d) => !only?.length || only.includes(d.id))
    .map((d) => d.platform);
  const out = new Set<Platform>();
  for (const test of tests) {
    for (const need of deviceNeeds(test, platform)) {
      for (const on of need.platform ? [need.platform] : usable ?? (['android', 'ios'] as const)) out.add(on);
    }
  }
  return out;
}

/** Why `dir` cannot be made or written, from the nearest path of it that exists; undefined when it can. Writes nothing. */
async function dirProblem(dir: string): Promise<string | undefined> {
  for (let at = dir; ; at = path.dirname(at)) {
    try {
      if (!(await stat(at)).isDirectory()) return `${at} is not a directory`;
      await access(at, constants.W_OK | constants.X_OK);
      return undefined;
    } catch (err) {
      const { code, message } = err as NodeJS.ErrnoException;
      if ((code !== 'ENOENT' && code !== 'ENOTDIR') || path.dirname(at) === at) return message;
    }
  }
}

/** Resolve the run `opts` select without starting it. Never throws for a spec, config or device problem: those are the plan's `problems`. */
export async function dryRunFromOptions(opts: RunFromOptions, deps: RunFromOptionsDeps): Promise<DryRunResult> {
  const { cwd, env } = deps;
  const r = await resolveRun(opts, deps, { dryRun: true });
  const { scrub, workspace, plan, platform } = r;
  // As a user is told of the devices: one behind an adb server that counts as remote is not usable,
  // though a run still tries it (`shownDevice`).
  const listed = r.listed && { ...r.listed, devices: r.listed.devices.map(shownDevice) };
  const problems: RunProblem[] = [...r.problems];
  let tests: readonly CompiledTest[] = r.tests;

  // What runSuite checks before anything else: the shards and the run's budget config.
  const opened = openRunBudget({ ...(opts.shards !== undefined ? { shards: opts.shards } : {}), budget: r.budget });
  if ('configError' in opened) {
    problems.push({ kind: 'config', code: 'settings_invalid', message: opened.configError });
    tests = [];
  }
  const cancelled = deps.signal?.aborted === true;

  // For each test the run would start: can it get its devices now?
  const checks = new Map<CompiledTest, DeviceCheck>();
  if (tests.length && !cancelled) {
    if (listed) {
      for (const test of tests) checks.set(test, deviceCheck(test, platform, opts.devices, listed));
      const first = [...checks.values()].find((c) => !c.usable);
      if (first && [...checks.values()].every((c) => !c.usable)) {
        problems.push({
          kind: 'no-device',
          code: 'no_usable_device',
          message: `no test can run: no usable device is connected for ${tests.length === 1 ? 'the selected test' : `any of the ${tests.length} selected tests`} (${first.reason})`,
        });
      }
    } else {
      const why = `the devices could not be listed${r.listError !== undefined ? `: ${r.listError}` : ''}`;
      for (const test of tests) checks.set(test, { usable: false, ids: [], reason: why });
      problems.push({ kind: 'no-device', code: 'device_listing_failed', message: why });
    }
  }

  if (tests.length && !cancelled) {
    if (opts.install && plan) {
      for (const on of installPlatforms(tests, platform, opts.devices, listed)) {
        const file = plan.env.appFile?.[on];
        const why = file ? buildProblem(on, file, plan.env.app[on]) : undefined;
        if (why) problems.push({ kind: 'device', code: 'app_file_invalid', message: scrub(`app_file.${on} cannot be installed: ${why}`) });
      }
    }
    const unwritable = await dirProblem(r.artifactsDir);
    if (unwritable) problems.push({ kind: 'reports', code: 'reports_write_failed', message: scrub(`the reports cannot be written: ${unwritable}`) });
  }

  let exitCode: ExitCode = EXIT_OK;
  for (const p of problems) if (!p.warning) exitCode = worseExit(exitCode, p.exitCode ?? problemExitCode(p.kind));
  if (cancelled) exitCode = worseExit(exitCode, EXIT_STOPPED);

  const fromRoot = (file: string): string => (workspace ? toPosix(path.relative(workspace.root, file)) : file);
  const planned = tests.map((test): RunPlanTest => {
    let limits: RunPlanTest['limits'] = null;
    if ('run' in opened) {
      try {
        const b = opened.run.resolve(test);
        limits = { timeoutS: b.timeoutMs / 1000, maxCostUsd: b.maxCostUsd, maxActions: b.maxActionsPerTest };
      } catch {
        // Its own values are invalid: a run reports the test as an error (`not run: invalid budget config`).
      }
    }
    const retries = opts.retries ?? test.retries;
    const check = checks.get(test) ?? { usable: false, ids: [], reason: 'not checked' };
    return {
      id: scrub(test.id),
      name: scrub(test.name),
      file: scrub(fromRoot(test.file)),
      tags: test.tags.map(scrub),
      platforms: test.platforms ? [...test.platforms] : null,
      retries: Number.isSafeInteger(retries) && retries > 0 ? Math.min(retries, MAX_RETRIES) : 0,
      limits,
      needs: deviceNeeds(test, platform).map((n) => ({ role: n.role ?? null, platform: n.platform ?? null })),
      device: { usable: check.usable, ids: [...check.ids], reason: check.reason === null ? null : scrub(check.reason) },
    };
  });

  const roles: RunPlanJson['models']['roles'] = {};
  for (const role of ROLES) {
    roles[role] = null;
    if (!r.models) continue;
    try {
      const m = resolveRoleModel(role, r.models, env);
      roles[role] = { model: m.id, provider: m.provider };
    } catch {
      // No model for this role: null.
    }
  }

  const usable = listed ? new Set(usableDevices(listed.devices, { quarantinedDevices: () => listed.quarantined }).map((d) => d.id)) : undefined;
  const e = plan?.env;
  const coded = problems.map((p) => resultProblem(p, scrub));
  if (cancelled) coded.push({ ...codedError('cancelled_by_signal', 'the dry run was cancelled'), testId: null, warning: false });
  const withoutDevice = planned.filter((t) => !t.device.usable).length;
  const skipped = plan?.skipped ?? [];
  const errors = coded.filter((p) => !p.warning).length;
  const wouldRun = `${count(planned.length, 'test')} would run${skipped.length ? `, ${skipped.length} skipped` : ''}${withoutDevice ? `; ${withoutDevice} of them ${withoutDevice === 1 ? 'has' : 'have'} no usable device now` : ''}`;
  // With --fail-on-no-device as the only error, the run would start and then end with its exit code.
  const message = exitCode === EXIT_OK ? wouldRun
    : r.noDeviceFailure && errors === 1 ? `${wouldRun}; the run would exit ${exitCode}, as --fail-on-no-device is given`
      : `a run could not start: ${count(errors, 'problem')} to fix`;

  return {
    exitCode,
    plan: {
      schemaVersion: RUN_PLAN_SCHEMA_VERSION,
      dryRun: true,
      message,
      ready: exitCode === EXIT_OK,
      exitCode: exitCode as RunPlanJson['exitCode'],
      workspace: workspace
        ? {
            root: workspace.root,
            testsDir: toPosix(path.relative(workspace.root, workspace.testsDir)),
            config: workspace.configPath ? toPosix(path.relative(workspace.root, workspace.configPath)) : null,
          }
        : null,
      env: e
        ? {
            name: e.name,
            file: e.file ? shownPath(e.file, cwd) : null,
            app: { android: e.app.android ?? null, ios: e.app.ios ?? null },
            appFile: { android: e.appFile?.android ? shownPath(e.appFile.android, cwd) : null, ios: e.appFile?.ios ? shownPath(e.appFile.ios, cwd) : null },
          }
        : null,
      platform: platform ?? null,
      tests: planned,
      skipped: skipped.map((s) => ({ id: scrub(s.test.id), file: scrub(fromRoot(s.test.file)), reason: scrub(s.reason) })),
      excludedByTags: plan?.excluded.length ?? 0,
      models: {
        source: r.modelsSource ? { kind: r.modelsSource.kind, file: r.modelsSource.file ?? null, trusted: r.modelsSource.trusted } : null,
        roles,
      },
      limits: {
        maxRunCostUsd: finite(r.caps.maxRunCostUsd ?? DEFAULT_BUDGETS.maxCostUsdPerRun),
        maxCostUsd: finite(r.caps.maxCostUsd),
        timeoutS: finite(r.caps.timeoutS),
        maxActions: finite(r.caps.maxActions),
      },
      options: {
        profile: opts.profile,
        strict: opts.strict,
        shards: opts.shards ?? 1,
        cache: opts.cache,
        install: opts.install,
        captureNetwork: opts.captureNetwork === true,
        recordVideo: opts.recordVideo === true,
        allow: [...r.allow],
        lastFailed: opts.lastFailed !== undefined,
      },
      artifactsDir: shownPath(r.artifactsDir, cwd),
      devices: listed
        ? listed.devices.map((d) => ({ id: d.id, platform: d.platform, kind: d.kind, name: d.name, state: d.state ?? 'ready', usable: usable!.has(d.id) }))
        : null,
      problems: coded,
    },
  };
}

/**
 * The plan of a dry run with nothing to resolve: `--last-failed` after a run in which every test
 * passed. A run of the same command ends there, before it resolves anything, with exit code 0; so
 * does its dry run: no test, and nothing else is looked at (`workspace`, `env`, the models' source
 * and `devices` are null, and the limits are the flags' own).
 */
export function emptyRunPlan(opts: RunFromOptions, input: { message: string; cwd: string }): DryRunResult {
  return {
    exitCode: EXIT_OK,
    plan: {
      schemaVersion: RUN_PLAN_SCHEMA_VERSION,
      dryRun: true,
      message: input.message,
      ready: true,
      exitCode: EXIT_OK,
      workspace: null,
      env: null,
      platform: opts.platform ?? null,
      tests: [],
      skipped: [],
      excludedByTags: 0,
      models: { source: null, roles: Object.fromEntries(ROLES.map((role) => [role, null])) },
      limits: {
        maxRunCostUsd: finite(opts.maxRunCostUsd ?? DEFAULT_BUDGETS.maxCostUsdPerRun),
        maxCostUsd: finite(opts.maxCostUsd),
        timeoutS: finite(opts.timeoutS),
        maxActions: finite(opts.maxActions),
      },
      options: {
        profile: opts.profile,
        strict: opts.strict,
        shards: opts.shards ?? 1,
        cache: opts.cache,
        install: opts.install,
        captureNetwork: opts.captureNetwork === true,
        recordVideo: opts.recordVideo === true,
        allow: [...(opts.allow ?? [])],
        lastFailed: opts.lastFailed !== undefined,
      },
      artifactsDir: shownPath(path.resolve(input.cwd, opts.artifacts), input.cwd),
      devices: null,
      problems: [],
    },
  };
}
