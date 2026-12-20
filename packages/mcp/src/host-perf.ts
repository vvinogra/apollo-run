/**
 * `get_app_performance`: the host session app's frame statistics (Android `dumpsys gfxinfo`: frames rendered,
 * janky frames and their share, 50th/90th/95th/99th percentile frame times) and memory (Android
 * total PSS from `dumpsys meminfo`; the iOS simulator the app process's RSS, and no frame
 * statistics), through the driver's appPerf. `reset` clears the frame statistics first, so a later
 * call measures what happened since (a scroll). Whether the statistics still count from that reset
 * or from a new app start is told by gfxinfo's `Stats since`, remembered at the reset.
 */
import type { Driver, FrameStats, Platform } from '@apollo-run/devices';
import { HostRefusal } from './host.js';
import type { DeviceCall } from './host-appstate.js';

export interface PerfResult {
  app: string;
  platform: Platform;
  frames: Omit<FrameStats, 'statsSince'> | null;
  memory: { totalPssKb: number | null; rssKb: number | null; footprintKb?: number | null } | null;
  /** What the frame statistics count from: the last reset of this session, or the app's start. */
  since: 'reset' | 'app_start';
  note: string | null;
}

/** Per session (by its driver): the `Stats since` of the last reset (null when gfxinfo printed none). */
const resets = new WeakMap<Driver, { statsSince: string | null }>();

export async function readPerf(driver: Driver, platform: Platform, app: string, reset: boolean, device: DeviceCall): Promise<PerfResult> {
  const appPerf = driver.appPerf?.bind(driver);
  if (!appPerf) throw new HostRefusal(`get_app_performance is not supported on this device (${driver.device.kind} ${platform}): it reads Android dumpsys and an iOS simulator's app process`);
  const perf = await device((signal) => appPerf(app, { reset, signal }));
  const statsSince = perf.frames?.statsSince ?? null;
  let since: PerfResult['since'] = 'app_start';
  if (reset) {
    resets.set(driver, { statsSince });
    since = 'reset';
  } else {
    const last = resets.get(driver);
    if (last && perf.frames && last.statsSince !== null && last.statsSince === statsSince) since = 'reset';
  }
  let frames: PerfResult['frames'] = null;
  if (perf.frames) {
    const { statsSince: _drop, ...rest } = perf.frames;
    frames = rest;
  }
  const notes = [...perf.notes];
  if (!reset && since === 'app_start' && resets.has(driver) && perf.frames) notes.push('the app restarted since the last reset: the frame statistics count from its start');
  return { app, platform, frames, memory: perf.memory, since, note: notes.length ? notes.join('; ') : null };
}
