import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { emptyEnv } from '@apollo-run/spec';
import { withBuildAppIds } from './build-app-ids.js';

const plist = (bundleId: string): string => `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0"><dict>
<key>CFBundleIdentifier</key><string>${bundleId}</string>
<key>CFBundleSupportedPlatforms</key><array><string>iPhoneSimulator</string></array>
</dict></plist>`;

test('withBuildAppIds: an env with app_file and no app id takes the id from the build; a given id is kept', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-build-ids-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const app = path.join(dir, 'Runner.app');
  await mkdir(app);
  await writeFile(path.join(app, 'Info.plist'), plist('com.example.flutter'));

  const filled = withBuildAppIds({ ...emptyEnv(), appFile: { ios: app } });
  assert.deepEqual(filled.env.app, { ios: 'com.example.flutter' });
  assert.deepEqual(filled.notes, []);

  const given = { ...emptyEnv(), app: { ios: 'com.example.given' }, appFile: { ios: app } };
  assert.equal(withBuildAppIds(given).env, given, 'an env that names its id is returned as it is');
});

test('withBuildAppIds: an unreadable build leaves the id unset and says why', async (t) => {
  const dir = await mkdtemp(path.join(tmpdir(), 'apollo-build-ids-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const apk = path.join(dir, 'app.apk');
  await writeFile(apk, 'not a zip');
  const out = withBuildAppIds({ ...emptyEnv(), appFile: { android: apk, ios: path.join(dir, 'missing.app') } });
  assert.deepEqual(out.env.app, {});
  assert.equal(out.notes.length, 2);
  assert.match(out.notes[0]!, /^app\.android is not set and could not be read from app_file\.android: /);
  assert.match(out.notes[1]!, /^app\.ios is not set and could not be read from app_file\.ios: .*not found/);
});
