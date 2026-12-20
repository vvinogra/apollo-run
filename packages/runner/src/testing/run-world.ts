/**
 * A temp workspace, a fake device pool and a scripted fake planner (@apollo-run/agent/testing) for
 * the runner's own tests of a run made from options: `runFromOptions`, a dry run, and the result
 * built from either. Not part of `@apollo-run/runner/testing`: it needs the agent's test doubles.
 */
import { EventEmitter } from 'node:events';
import { lstat, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { FakeApp, SHOP_APP, fakeLlm, reply, type FakeAppSpec, type FakeStep } from '@apollo-run/agent/testing';
import type { DeviceInfo, DevicePool } from '@apollo-run/devices';
import { dryRunFromOptions, type DryRunResult } from '../dry-run.js';
import { runFromOptions, type RunFromOptions, type RunFromOptionsDeps, type RunFromOptionsResult } from '../run-from-options.js';

export function counterApp(): FakeAppSpec {
  return {
    appId: SHOP_APP,
    start: 'main',
    screens: {
      main: {
        render: () => [
          { key: 'next', className: 'android.widget.Button', id: 'next', text: 'Next', bounds: { x: 60, y: 600, width: 960, height: 140 } },
        ],
      },
    },
  };
}
const NEXT = new FakeApp(counterApp()).find('next').index;
const base = { plan: '[→ step]', think: 'thinking' };
export const tap = (): FakeStep => reply({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } });
/** The same tap, as a model reply that reports `inputTokens` input tokens (a test prices them to reach a cost limit). */
export const pricedTap = (inputTokens: number): FakeStep => ({
  text: JSON.stringify({ ...base, decision: { status: 'act', action: { type: 'tap', target: { description: 'the Next button', index: NEXT } } } }),
  inputTokens,
});
export const done = (): FakeStep => reply({ ...base, decision: { status: 'done', reason: 'done' } });
export const failed = (reason = 'error banner shown'): FakeStep => reply({ ...base, decision: { status: 'failed', reason } });

export class Capture {
  text = '';
  write(s: string): void { this.text += s; }
}

export const TEST_YAML = (name: string, extra = ''): string => `name: ${name}\n${extra}steps:\n  - Tap Next\n`;

export const EMU: DeviceInfo = { id: 'emu-1', platform: 'android', kind: 'emulator', name: 'Pixel', osVersion: '14', state: 'ready' };
export const SIM: DeviceInfo = { id: 'sim-1', platform: 'ios', kind: 'simulator', name: 'iPhone', osVersion: '18', state: 'ready' };

export const OPTIONS: RunFromOptions = { paths: [], profile: 'flash', strict: false, artifacts: 'artifacts', cache: 'off', install: true };

export interface RunWorld {
  /** The directory that holds the workspace and the home: everything a run could touch. */
  dir: string;
  /** The workspace root; `artifacts/` is the default artifacts dir in it. */
  root: string;
  home: string;
  userConfigPath: string;
  stdout: Capture;
  stderr: Capture;
  /** What the pool was asked: `list`, `acquire`, `release`, in order. */
  poolCalls: string[];
  /** How many model clients were made: one per attempt of a test that got a device. */
  llmCalls(): number;
  /** Per test id, one planner script per attempt (the last repeats). Default: tap, then done. */
  scripts: Record<string, FakeStep[][]>;
  deps: RunFromOptionsDeps;
  run(opts?: Partial<RunFromOptions>, deps?: Partial<RunFromOptionsDeps>): Promise<RunFromOptionsResult>;
  dryRun(opts?: Partial<RunFromOptions>, deps?: Partial<RunFromOptionsDeps>): Promise<DryRunResult>;
}

/**
 * A temp workspace with `files` (relative to the root), a home outside it, a pool that lists
 * `listed` and leases a fake device whatever it lists, and a scripted planner.
 */
export async function runWorld(t: { after(fn: () => Promise<void>): void }, files: Record<string, string>, listed: DeviceInfo[] | (() => Promise<DeviceInfo[]>) = [EMU]): Promise<RunWorld> {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-run-world-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const root = path.join(dir, 'proj');
  const home = path.join(dir, 'home');
  const tmpRoot = path.join(dir, 'tmp');
  const userConfigPath = path.join(home, '.config', 'apollo', 'config.yaml');
  await mkdir(root, { recursive: true });
  for (const [rel, text] of Object.entries(files)) {
    await mkdir(path.dirname(path.join(root, rel)), { recursive: true });
    await writeFile(path.join(root, rel), text);
  }
  await mkdir(path.dirname(userConfigPath), { recursive: true });
  await mkdir(tmpRoot, { recursive: true });
  const stdout = new Capture();
  const stderr = new Capture();
  const poolCalls: string[] = [];
  const pool: DevicePool = {
    list: async () => {
      poolCalls.push('list');
      return typeof listed === 'function' ? listed() : listed;
    },
    acquire: async () => {
      poolCalls.push('acquire');
      return new FakeApp(counterApp());
    },
    release: async () => {
      poolCalls.push('release');
    },
  };
  let llmCalls = 0;
  const scripts: Record<string, FakeStep[][]> = {};
  const attempts = new Map<string, number>();
  const deps: RunFromOptionsDeps = {
    cwd: root,
    env: {},
    home,
    userConfigPath,
    stdout,
    stderr,
    pool: () => pool,
    llm: (_config, meter, test) => {
      llmCalls++;
      const n = attempts.get(test.id) ?? 0;
      attempts.set(test.id, n + 1);
      const list = scripts[test.id] ?? [[tap(), done()]];
      return fakeLlm({ planner: [...list[Math.min(n, list.length - 1)]!] }, { meter }).llm;
    },
    testOptions: { graceMs: 50 },
    // A mitmdump that is not installed, and a temp root outside the dirs the tests compare.
    networkCapture: { command: path.join(dir, 'no-such-mitmdump'), commandArgs: [], env: {}, tmpRoot, exitTarget: new EventEmitter() as never },
  };
  return {
    dir,
    root,
    home,
    userConfigPath,
    stdout,
    stderr,
    poolCalls,
    llmCalls: () => llmCalls,
    scripts,
    deps,
    run: (opts = {}, extra = {}) => {
      attempts.clear();
      return runFromOptions({ ...OPTIONS, ...opts }, { ...deps, ...extra });
    },
    dryRun: (opts = {}, extra = {}) => dryRunFromOptions({ ...OPTIONS, ...opts }, { ...deps, ...extra }),
  };
}

/** Every entry under `dir` with its type, size, modification time (ns) and content: what "nothing was written" compares. */
export async function snapshot(dir: string): Promise<Record<string, string>> {
  const out: Record<string, string> = {};
  const walk = async (at: string): Promise<void> => {
    const st = await lstat(at, { bigint: true });
    const rel = path.relative(dir, at) || '.';
    if (st.isDirectory()) {
      out[rel] = `dir mtime=${st.mtimeNs}`;
      for (const name of (await readdir(at)).sort()) await walk(path.join(at, name));
    } else {
      out[rel] = `file mtime=${st.mtimeNs} size=${st.size} ${(await readFile(at)).toString('base64')}`;
    }
  };
  await walk(dir);
  return out;
}
