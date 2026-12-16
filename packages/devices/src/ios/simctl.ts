// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
// Modified by apollo-run: injected runner, argument arrays only (finalrun's
// `bash -c "xcrun simctl listapps <id> | plutil"` is replaced by two runs with
// stdin), and failures surface as errors.
//
// Copyright 2025 FinalRun authors. Licensed under the Apache License, Version 2.0.
import type { RunOptions, RunResult } from '@apollo-run/security';
import { defaultRunner, type Runner } from '../core/process.js';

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
