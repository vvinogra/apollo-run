// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
// Modified by apollo-run: injected runner, argument arrays only (finalrun's
// `bash -c "xcrun simctl listapps <id> | plutil"` is replaced by two runs with
// stdin), and failures surface as errors.
//
// Copyright 2025 FinalRun authors. Licensed under the Apache License, Version 2.0.
import type { RunOptions, RunResult } from '@apollo-run/security';
import { defaultRunner, type Runner } from '../core/process.js';
import { parseLaunchctlPid, parseVmmapFootprintKb } from './app-data.js';

export interface SimDevice { udid: string; name: string; state: string; runtime: string; osVersion: string; isAvailable: boolean }

/** Portable permission names -> `simctl privacy` services. */
export const SIMCTL_PRIVACY: Record<string, string> = {
  calendar: 'calendar',
  contacts: 'contacts',
  location: 'location-always',
  location_when_in_use: 'location',
  medialibrary: 'media-library',
  microphone: 'microphone',
  motion: 'motion',
  photos: 'photos',
  reminders: 'reminders',
  siri: 'siri',
  camera: 'camera',
};

export class Simctl {
  constructor(private readonly runFn: Runner = defaultRunner, private readonly xcrun = 'xcrun') {}

  run(args: readonly string[], opts?: RunOptions): Promise<RunResult> {
    return this.runFn(this.xcrun, ['simctl', ...args], { timeoutMs: 60_000, ...opts });
  }

  async checked(args: readonly string[], opts?: RunOptions): Promise<string> {
    const r = await this.run(args, opts);
    if (r.code !== 0) throw new Error(`simctl ${args.slice(0, 2).join(' ')} failed (${r.code}): ${(r.stderr || r.stdout).trim().slice(0, 500)}`);
    return r.stdout;
  }

  async list(opts?: RunOptions): Promise<SimDevice[]> {
    return parseSimctlList(await this.checked(['list', 'devices', '--json'], opts));
  }

  install(udid: string, appPath: string, signal?: AbortSignal): Promise<string> {
    return this.checked(['install', udid, appPath], { signal, timeoutMs: 180_000 });
  }

  async terminate(udid: string, bundleId: string): Promise<void> {
    const r = await this.run(['terminate', udid, bundleId], { timeoutMs: 15_000 });
    // "found nothing to terminate" is success for our purposes.
    if (r.code !== 0 && !/found nothing to terminate|not running/i.test(r.stderr)) {
      throw new Error(`simctl terminate ${bundleId} failed: ${r.stderr.trim()}`);
    }
  }

  async listAppIds(udid: string): Promise<string[]> {
    const plist = await this.checked(['listapps', udid], { timeoutMs: 30_000 });
    const r = await this.runFn('plutil', ['-convert', 'json', '-', '-o', '-'], { input: plist, timeoutMs: 15_000 });
    if (r.code !== 0) throw new Error(`plutil failed: ${r.stderr.trim()}`);
    return Object.keys(JSON.parse(r.stdout) as Record<string, unknown>);
  }

  /**
   * Resident memory (KB) of `bundleId`'s running app on simulator `udid`, or null when it is not
   * running: its pid from `simctl spawn <udid> launchctl list`, then the host's `ps -o rss= -p <pid>`
   * (simulator apps are host processes).
   */
  async appRssKb(udid: string, bundleId: string, signal?: AbortSignal): Promise<{ pid: number; rssKb: number } | null> {
    const list = await this.checked(['spawn', udid, 'launchctl', 'list'], { signal, timeoutMs: 15_000 });
    const pid = parseLaunchctlPid(list, bundleId);
    if (pid === null) return null;
    const r = await this.runFn('ps', ['-o', 'rss=', '-p', String(pid)], { signal, timeoutMs: 10_000 });
    const kb = /^\s*(\d+)\s*$/.exec(r.stdout);
    return r.code === 0 && kb ? { pid, rssKb: Number(kb[1]) } : null;
  }

  /** The physical footprint (KB) of host process `pid` (`vmmap --summary <pid>`), or null when vmmap cannot tell. */
  async footprintKb(pid: number, signal?: AbortSignal): Promise<number | null> {
    const r = await this.runFn('vmmap', ['--summary', String(pid)], { signal, timeoutMs: 20_000 });
    return r.code === 0 ? parseVmmapFootprintKb(r.stdout) : null;
  }

  async appDataContainer(udid: string, bundleId: string): Promise<string> {
    return (await this.checked(['get_app_container', udid, bundleId, 'data'], { timeoutMs: 15_000 })).trim();
  }
}

export function parseSimctlList(json: string): SimDevice[] {
  const parsed = JSON.parse(json) as { devices?: Record<string, { udid: string; name: string; state: string; isAvailable?: boolean }[]> };
  const out: SimDevice[] = [];
  for (const [runtime, devices] of Object.entries(parsed.devices ?? {})) {
    if (!/iOS/i.test(runtime)) continue;
    const m = /iOS[-.](\d+)[-.](\d+)/i.exec(runtime);
    const osVersion = m ? `${m[1]}.${m[2]}` : runtime;
    for (const d of devices) {
      out.push({ udid: d.udid, name: d.name, state: d.state, runtime, osVersion, isAvailable: d.isAvailable !== false });
    }
  }
  return out;
}
