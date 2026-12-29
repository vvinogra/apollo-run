// `record_screen`: host screen recordings under the workspace's .apollo/recordings/, one at a time, stopped
// at stop, at the length cap and at release, never over a file.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, readlink, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { SHOP_APP, type FakeApp } from '@apollo-run/agent/testing';
import { HostRecordings } from './host-recording.js';
import { acquire, call, DEV_ENV, PASSWORD, refused, until, world, type Observed } from './test-support/host-world.js';

interface Recorded {
  session: string;
  recording: string;
  running: boolean;
  durationMs: number | null;
  stoppedBy: string | null;
  warnings: string[];
}

/** A fake recorder: start writes a file at the path it is given, stop adds to it. */
function fakeRecorder(): { decorate: (app: FakeApp) => void; starts: string[]; stops: () => number } {
  const starts: string[] = [];
  let stops = 0;
  let current: string | undefined;
  return {
    decorate: (app) =>
      Object.assign(app, {
        startRecording: async (p: string) => {
          starts.push(p);
          current = p;
          await writeFile(p, 'mp4-start ');
        },
        stopRecording: async () => {
          stops++;
          if (current) await writeFile(current, 'mp4-end', { flag: 'a' });
          current = undefined;
        },
      }),
    starts,
    stops: () => stops,
  };
}

test('record_screen: start, act_on_device and stop leave a video under .apollo/recordings and return its path; one at a time; never over a file', async (t) => {
  const rec = fakeRecorder();
  const w = await world(t, {}, { driver: rec.decorate });
  const session = await acquire(w);
  await refused(w, 'record_screen', { session, command: 'stop' }, /no recording is running/);

  const { out: started } = await call<Recorded>(w, 'record_screen', { session, command: 'start' });
  assert.equal(started.recording, `.apollo/recordings/${session}-1.mp4`);
  assert.equal(started.running, true);
  assert.equal(started.durationMs, null);
  assert.equal(rec.starts[0], path.join(w.root, started.recording));
  await refused(w, 'record_screen', { session, command: 'start' }, /already running .*one at a time/);

  const { out: obs } = await call<Observed>(w, 'observe_device', { session, includeScreenshot: false });
  assert.ok(obs.observation.listed > 0);
  await call(w, 'act_on_device', { session, action: { type: 'wait', seconds: 0.01 } });

  const { out: stopped } = await call<Recorded>(w, 'record_screen', { session, command: 'stop' });
  assert.equal(stopped.recording, started.recording);
  assert.equal(stopped.running, false);
  assert.equal(stopped.stoppedBy, 'stop');
  assert.deepEqual(stopped.warnings, []);
  assert.ok((stopped.durationMs ?? -1) >= 0);
  assert.equal(await readFile(path.join(w.root, stopped.recording), 'utf8'), 'mp4-start mp4-end');
  await refused(w, 'record_screen', { session, command: 'stop' }, /no recording is running/);

  // A file already at the next name is left alone: the recording takes the next free one.
  const taken = path.join(w.root, '.apollo', 'recordings', `${session}-2.mp4`);
  await writeFile(taken, 'not ours');
  const { out: again } = await call<Recorded>(w, 'record_screen', { session, command: 'start' });
  assert.equal(again.recording, `.apollo/recordings/${session}-3.mp4`);
  assert.equal(await readFile(taken, 'utf8'), 'not ours');
  await call(w, 'record_screen', { session, command: 'stop' });
  await call(w, 'release_device', { session });
  assert.equal(rec.stops(), 2, 'release stops nothing more');
});

test('record_screen: release while recording stops the recording and keeps it', async (t) => {
  const rec = fakeRecorder();
  const w = await world(t, {}, { driver: rec.decorate });
  const session = await acquire(w);
  const { out } = await call<Recorded>(w, 'record_screen', { session, command: 'start' });
  await call(w, 'release_device', { session });
  assert.equal(rec.stops(), 1);
  assert.equal(await readFile(path.join(w.root, out.recording), 'utf8'), 'mp4-start mp4-end');
  assert.ok(w.stderr.some((l) => l.includes(`recording ${out.recording} stopped (release) and kept`)), w.stderr.join(''));
});

test('record_screen: the length cap stops a recording, and the next stop returns it', async (t) => {
  const rec = fakeRecorder();
  const w = await world(t, {}, { driver: rec.decorate });
  const session = await acquire(w);
  await refused(w, 'record_screen', { session, command: 'start', maxDurationS: 601 }, /600|too_big|less than/i);
  const { out } = await call<Recorded>(w, 'record_screen', { session, command: 'start', maxDurationS: 1 });
  await until('the length cap', () => rec.stops() === 1);
  const { out: stopped } = await call<Recorded>(w, 'record_screen', { session, command: 'stop' });
  assert.equal(stopped.recording, out.recording);
  assert.equal(stopped.stoppedBy, 'length cap');
  assert.ok((stopped.durationMs ?? 0) >= 900);
  await refused(w, 'record_screen', { session, command: 'stop' }, /no recording is running/);
  // The cap stopped it: a new one may start.
  await call(w, 'record_screen', { session, command: 'start' });
  await call(w, 'release_device', { session });
});

test('record_screen: a driver that cannot record is refused with its reason and leaves no file; a recordings dir outside the workspace is refused', async (t) => {
  const w = await world(t, {}, {
    driver: (app) => Object.assign(app, { startRecording: () => Promise.reject(new Error('not supported on real iOS devices: there is no supported screen capture path')) }),
  });
  const session = await acquire(w);
  await refused(w, 'record_screen', { session, command: 'start' }, /did not start on emulator-5554: not supported on real iOS devices/);
  await assert.rejects(stat(path.join(w.root, '.apollo', 'recordings', `${session}-1.mp4`)), /ENOENT/);
  await call(w, 'release_device', { session });

  const rec = fakeRecorder();
  const w2 = await world(t, {}, { driver: rec.decorate });
  const outside = await mkdtemp(path.join(tmpdir(), 'apollo-rec-out-'));
  t.after(() => rm(outside, { recursive: true, force: true }));
  await mkdir(path.join(w2.root, '.apollo'), { recursive: true });
  await symlink(outside, path.join(w2.root, '.apollo', 'recordings'));
  const s2 = await acquire(w2, { app: SHOP_APP });
  await refused(w2, 'record_screen', { session: s2, command: 'start' }, /must stay inside/);
  assert.deepEqual(rec.starts, []);
  await call(w2, 'release_device', { session: s2 });
});

test('record_screen: a secret value on screen during a recording makes its stop warn, and export_bug_report marks the video unmasked', async (t) => {
  const rec = fakeRecorder();
  const w = await world(t, { '.apollo/env/dev.yaml': DEV_ENV }, { env: { APP_PASSWORD: PASSWORD }, driver: rec.decorate });
  const session = await acquire(w);
  // A secret shown before the recording does not mark it.
  w.drivers[0]!.fields.email = PASSWORD;
  await call(w, 'observe_device', { session, includeScreenshot: false });
  const { out: started } = await call<Recorded>(w, 'record_screen', { session, command: 'start' });
  assert.deepEqual(started.warnings, []);
  w.drivers[0]!.fields.email = '';
  await call(w, 'observe_device', { session, includeScreenshot: false });
  const { out: clean } = await call<Recorded>(w, 'record_screen', { session, command: 'stop' });
  assert.deepEqual(clean.warnings, [], 'no secret was on screen while it ran');

  await call(w, 'record_screen', { session, command: 'start' });
  w.drivers[0]!.fields.email = PASSWORD;
  await call(w, 'observe_device', { session, includeScreenshot: false });
  w.drivers[0]!.fields.email = '';
  const { out: stopped, result } = await call<Recorded>(w, 'record_screen', { session, command: 'stop' });
  assert.equal(stopped.warnings.length, 1);
  assert.match(stopped.warnings[0]!, /a secret value was on screen during this recording/);
  assert.ok(!JSON.stringify(result).includes(PASSWORD));

  const { out: report } = await call<{ file: string; warnings: string[] }>(w, 'export_bug_report', { session, title: 'Secret video', file: 'secret.md' });
  const md = await readFile(path.join(w.root, report.file), 'utf8');
  assert.match(md, /Videos are not masked/);
  assert.match(md, new RegExp(`- \\.apollo/recordings/${session}-2\\.mp4 \\(\\d+ s, stopped by stop; unmasked video: a secret value was on screen\\)`));
  assert.match(md, new RegExp(`- \\.apollo/recordings/${session}-1\\.mp4 \\(\\d+ s, stopped by stop\\)`));
  assert.ok(report.warnings.some((x) => x.startsWith(`recording .apollo/recordings/${session}-2.mp4: a secret value was on screen`)), report.warnings.join('\n'));
  assert.ok(!report.warnings.some((x) => x.includes(`${session}-1.mp4`)));
  await call(w, 'release_device', { session });
});

test('record_screen: a recorder whose stop throws, or hangs past the stop timeout, is listed with a problem; start is refused until the hung stop returns', async (t) => {
  const saved = HostRecordings.stopTimeoutMs;
  HostRecordings.stopTimeoutMs = 50;
  t.after(() => {
    HostRecordings.stopTimeoutMs = saved;
  });
  let mode: 'throw' | 'hang' = 'throw';
  let finish: (() => void) | undefined;
  let stops = 0;
  const w = await world(t, {}, {
    driver: (app) =>
      Object.assign(app, {
        startRecording: async (p: string) => writeFile(p, 'mp4'),
        stopRecording: async () => {
          stops++;
          if (mode === 'throw') throw new Error('scrcpy exited with code 1');
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        },
      }),
  });
  const session = await acquire(w);
  await call(w, 'record_screen', { session, command: 'start' });
  const { out: thrown } = await call<Recorded>(w, 'record_screen', { session, command: 'stop' });
  assert.match(thrown.warnings.join('; '), /scrcpy exited with code 1; the video may be cut short or unplayable/);

  mode = 'hang';
  await call(w, 'record_screen', { session, command: 'start' });
  const { out: hung } = await call<Recorded>(w, 'record_screen', { session, command: 'stop' });
  assert.match(hung.warnings.join('; '), /did not stop within 50 ms/);
  await refused(w, 'record_screen', { session, command: 'start' }, /did not stop in time and its stop has not returned yet: no new recording until it does/);
  assert.equal(stops, 2);
  finish!();
  await new Promise((r) => setTimeout(r, 10));
  mode = 'throw';
  const { out: again } = await call<Recorded>(w, 'record_screen', { session, command: 'start' });
  assert.equal(again.recording, `.apollo/recordings/${session}-3.mp4`);
  await call(w, 'release_device', { session });
});

test('record_screen: a stop that takes 52 s, the most a driver takes, is waited for', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-slow-stop-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'video.mp4');
  await writeFile(file, 'mp4');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  const recordings = new HostRecordings({ driver: { stopRecording: () => new Promise<void>((r) => setTimeout(r, 52_000)) } } as never);
  recordings.current = { rel: 'video.mp4', file, startedMs: Date.now(), secretSeen: false } as never;
  const stopped = recordings.stopRunning('stop');
  await new Promise((r) => setImmediate(r)); // the driver's stop has begun
  t.mock.timers.tick(52_000);
  assert.equal((await stopped)!.problem, null);
});

test('record_screen: release while the driver start is still pending stops and keeps the recording', async (t) => {
  const starts: string[] = [];
  let stops = 0;
  let started: (() => void) | undefined;
  const w = await world(t, {}, {
    driver: (app) =>
      Object.assign(app, {
        startRecording: (p: string) => {
          starts.push(p);
          return new Promise<void>((resolve) => {
            started = resolve;
          });
        },
        stopRecording: async () => {
          stops++;
          started?.();
        },
      }),
  });
  const session = await acquire(w);
  const pending = w.client.callTool({ name: 'record_screen', arguments: { session, command: 'start' } });
  await until('the driver start', () => starts.length === 1);
  await call(w, 'release_device', { session });
  const result = await pending;
  assert.equal(result.isError, true);
  assert.equal(stops, 1, 'release stopped the recorder that may have started');
  assert.ok(w.stderr.some((l) => l.includes(`recording .apollo/recordings/${session}-1.mp4 stopped (release) and kept`)), w.stderr.join(''));
});

test('record_screen: a stop while the length cap stops it returns that stop; start meanwhile is refused as stopping', async (t) => {
  let stops = 0;
  let finish: (() => void) | undefined;
  const w = await world(t, {}, {
    driver: (app) =>
      Object.assign(app, {
        startRecording: async (p: string) => writeFile(p, 'mp4'),
        stopRecording: async () => {
          stops++;
          await new Promise<void>((resolve) => {
            finish = resolve;
          });
        },
      }),
  });
  const session = await acquire(w);
  await call(w, 'record_screen', { session, command: 'start', maxDurationS: 1 });
  await until('the length cap', () => stops === 1);
  await refused(w, 'record_screen', { session, command: 'start' }, /is stopping: try again in a moment/);
  const pending = call<Recorded>(w, 'record_screen', { session, command: 'stop' });
  await new Promise((r) => setTimeout(r, 20));
  finish!();
  const { out } = await pending;
  assert.equal(out.stoppedBy, 'length cap');
  assert.deepEqual(out.warnings.filter((w) => !/secret value/.test(w)), []);
  assert.equal(stops, 1, 'one driver stop');
  await refused(w, 'record_screen', { session, command: 'stop' }, /no recording is running/);
  await call(w, 'release_device', { session });
});

test('record_screen: a dangling symlink at the next recording name is left alone and the next free name is taken', async (t) => {
  const rec = fakeRecorder();
  const w = await world(t, {}, { driver: rec.decorate });
  const session = await acquire(w);
  const dir = path.join(w.root, '.apollo', 'recordings');
  await mkdir(dir, { recursive: true });
  const target = path.join(w.root, 'elsewhere.mp4');
  await symlink(target, path.join(dir, `${session}-1.mp4`));
  const { out } = await call<Recorded>(w, 'record_screen', { session, command: 'start' });
  assert.equal(out.recording, `.apollo/recordings/${session}-2.mp4`);
  assert.equal(await readlink(path.join(dir, `${session}-1.mp4`)), target);
  await assert.rejects(stat(target), /ENOENT/);
  await call(w, 'record_screen', { session, command: 'stop' });
  await call(w, 'release_device', { session });
});

test('record_screen stop and release_device send progress while a slow recorder or driver is given time', async (t) => {
  const slow = (app: FakeApp): void => {
    Object.assign(app, {
      startRecording: async (p: string) => { await writeFile(p, 'mp4'); },
      stopRecording: async () => delay(600),
    });
  };
  const w = await world(t, {}, { driver: slow, host: { progressMs: 50 }, beforeRelease: () => delay(600) });
  const session = await acquire(w);
  await call(w, 'record_screen', { session, command: 'start' });
  // A client whose own limit is shorter than the wait, and which starts it again at each notification.
  for (const [name, args, what] of [
    ['record_screen', { session, command: 'stop' }, /^stopping the recording \(\d+ s\)$/],
    ['release_device', { session }, /^giving the device back \(\d+ s\)$/],
  ] as const) {
    const progress: { progress: number; message?: string }[] = [];
    const result = await w.client.callTool({ name, arguments: args }, { onprogress: (p) => { progress.push(p); }, timeout: 500, resetTimeoutOnProgress: true });
    assert.equal(result.isError, undefined, JSON.stringify(result.content));
    assert.ok(progress.some((p) => what.test(p.message ?? '')), `${name}: ${progress.map((p) => p.message).join(', ')}`);
    const seen = progress.length;
    await delay(150);
    assert.equal(progress.length, seen, `${name}: none after the call returned`);
  }
});
