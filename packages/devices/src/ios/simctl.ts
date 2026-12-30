// Modified by apollo-run: injected runner, argument arrays only (the
// `bash -c "xcrun simctl listapps <id> | plutil"` pipeline is replaced by two runs with
// stdin), and failures surface as errors.
//
// Licensed under the Apache License, Version 2.0.
import { join } from 'node:path';
import type { RunOptions, RunResult } from '@apollo-run/security';
import { defaultRunner, type Runner } from '../core/process.js';
import { assertAppId } from '../core/quote.js';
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

  async terminate(udid: string, bundleId: string, signal?: AbortSignal): Promise<void> {
    const r = await this.run(['terminate', udid, bundleId], { signal, timeoutMs: 15_000 });
    // "found nothing to terminate" is success for our purposes.
    if (r.code !== 0 && !/found nothing to terminate|not running/i.test(r.stderr)) {
      throw new Error(`simctl terminate ${bundleId} failed: ${r.stderr.trim()}`);
    }
  }

  /**
   * Finishes `privacy grant photos`, which with Xcode 27 reports success while the app still reads
   * "not determined" and asks: it writes version 1 of the grant, and Allow Full Access in the dialog
   * writes version 2. simctl has no command for that, so the grant is raised in the simulator's TCC
   * database, a file on this Mac. Throws when the app's grant is not version 2 afterwards.
   */
  async completePhotosGrant(udid: string, bundleId: string, signal?: AbortSignal): Promise<void> {
    assertAppId(bundleId); // it goes into the SQL text, and an app id holds no quote
    const env = await this.run(['getenv', udid, 'SIMULATOR_SHARED_RESOURCES_DIRECTORY'], { signal, timeoutMs: 15_000 });
    const data = env.stdout.trim();
    if (env.code !== 0 || !data.startsWith('/')) throw new Error(`the simulator's data directory is not known: ${env.stderr.trim().slice(0, 200)}`);
    const grant = `service = 'kTCCServicePhotos' and client = '${bundleId}' and client_type = 0`;
    // No ~/.sqliterc: headers or echo set there would be read as the answer.
    const r = await this.runFn('sqlite3', ['-batch', '-init', '/dev/null', '-cmd', '.timeout 5000', join(data, 'Library/TCC/TCC.db'),
      `update access set auth_version = 2 where ${grant} and auth_value = 2 and auth_version < 2; select auth_value = 2 and auth_version >= 2 from access where ${grant}`,
    ], { signal, timeoutMs: 15_000 });
    if (r.code !== 0) throw new Error(`sqlite3 failed (${r.code}): ${r.stderr.trim().slice(0, 200)}`);
    if (r.stdout.trim() !== '1') throw new Error('the simulator\'s TCC database holds no such grant');
  }

  async listAppIds(udid: string, signal?: AbortSignal): Promise<string[]> {
    const plist = await this.checked(['listapps', udid], { signal, timeoutMs: 30_000 });
    const r = await this.runFn('plutil', ['-convert', 'json', '-', '-o', '-'], { signal, input: plist, timeoutMs: 15_000 });
    if (r.code !== 0) throw new Error(`plutil failed: ${r.stderr.trim()}`);
    return Object.keys(JSON.parse(r.stdout) as Record<string, unknown>);
  }

  /** The pid of the simulator's SpringBoard, or null while none runs. */
  async springboardPid(udid: string, signal?: AbortSignal): Promise<number | null> {
    const list = await this.checked(['spawn', udid, 'launchctl', 'list'], { signal, timeoutMs: 15_000 });
    const m = /^\s*(\d+)\s+\S+\s+com\.apple\.SpringBoard\s*$/m.exec(list);
    return m ? Number(m[1]) : null;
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

  /**
   * The answers apps got to their permission dialogs: `<TCC service>|<app id>` -> auth value (0:
   * denied); a permission no one answered yet is not in it. Null when it cannot be read. simctl has
   * no command for this, so it comes from the simulator's TCC database, a file on this Mac.
   */
  async permissionAnswers(udid: string, signal?: AbortSignal): Promise<Map<string, string> | null> {
    const env = await this.run(['getenv', udid, 'SIMULATOR_SHARED_RESOURCES_DIRECTORY'], { signal, timeoutMs: 15_000 });
    const data = env.stdout.trim();
    if (env.code !== 0 || !data.startsWith('/')) return null;
    const r = await this.runFn('sqlite3', ['-readonly', '-separator', '|', join(data, 'Library/TCC/TCC.db'),
      'select service, client, auth_value from access where client_type = 0'], { signal, timeoutMs: 10_000 });
    if (r.code !== 0) return null;
    const answers = new Map<string, string>();
    for (const line of r.stdout.split('\n')) {
      const [service, app, value] = line.trim().split('|');
      if (service && app && value) answers.set(`${service}|${app}`, value);
    }
    return answers;
  }

  async appDataContainer(udid: string, bundleId: string, signal?: AbortSignal): Promise<string> {
    return (await this.checked(['get_app_container', udid, bundleId, 'data'], { signal, timeoutMs: 15_000 })).trim();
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
