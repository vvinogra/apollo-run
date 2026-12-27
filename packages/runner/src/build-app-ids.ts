import { statSync } from 'node:fs';
import { AppMetadataError, readAndroidAppMetadata, readIosAppMetadata, type Platform } from '@apollo-run/devices';
import type { LoadedEnv } from '@apollo-run/spec';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The app id inside a build: an APK's package name, an `.app` or `.ipa`'s bundle id. */
export function appIdOfBuild(platform: Platform, file: string): string {
  return platform === 'android' ? readAndroidAppMetadata(file).packageName : readIosAppMetadata(file).bundleId;
}

/** Ids read so far, by platform, path, size and modification time: a long-lived server reads each build once. */
const readIds = new Map<string, string>();

/**
 * The id in the build at `file`, read only from a regular file (an `.apk` or `.ipa`) or, on iOS, a
 * directory (an `.app`): a FIFO, socket or device could block the read forever.
 */
function cachedAppIdOfBuild(platform: Platform, file: string): string | undefined {
  const st = statSync(file, { throwIfNoEntry: false });
  if (!st) return undefined;
  if (!st.isFile() && !(platform === 'ios' && st.isDirectory())) throw new Error(`${file} is not a build file`);
  const key = `${platform}\0${file}\0${st.size}\0${st.mtimeMs}`;
  let id = readIds.get(key);
  if (id === undefined) {
    id = appIdOfBuild(platform, file);
    if (readIds.size >= 64) readIds.clear();
    readIds.set(key, id);
  }
  return id;
}

/** Why a run could not install the build at `file` as the app `expected`; undefined when nothing here says so. */
export function buildProblem(platform: Platform, file: string, expected: string | undefined): string | undefined {
  let id: string | undefined;
  try {
    id = cachedAppIdOfBuild(platform, file);
  } catch (err) {
    return err instanceof AppMetadataError ? `${file}: ${err.problems.join('; ')}` : messageOf(err);
  }
  if (id === undefined) return `${file}: file not found`;
  return expected && id !== expected ? `${file} holds ${id}, but app.${platform} is ${expected}` : undefined;
}

/**
 * `env` with `app.<platform>` taken from `app_file.<platform>` wherever the env file names a build
 * but no app id, so a Flutter or React Native project (or any other) need not repeat the id that
 * is already in its build. An id the env file gives is kept: the install checks that the build has
 * it. A build that cannot be read leaves the id unset and says why in `notes`; nothing throws.
 * With `platforms`, only those platforms' builds are read (a run on iOS has no use for the APK).
 */
export function withBuildAppIds(env: LoadedEnv, platforms: readonly Platform[] = ['android', 'ios']): { env: LoadedEnv; notes: string[] } {
  const notes: string[] = [];
  let app: LoadedEnv['app'] | undefined;
  for (const platform of platforms) {
    const file = env.appFile?.[platform];
    if (!file || env.app[platform]) continue;
    try {
      const id = cachedAppIdOfBuild(platform, file);
      if (id !== undefined) app = { ...(app ?? env.app), [platform]: id };
    } catch (err) {
      notes.push(`app.${platform} is not set and could not be read from app_file.${platform}: ${messageOf(err)}`);
    }
  }
  return { env: app ? { ...env, app } : env, notes };
}
