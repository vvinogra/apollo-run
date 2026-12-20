import { readAndroidAppMetadata, readIosAppMetadata, type Platform } from '@apollo-run/devices';
import type { LoadedEnv } from '@apollo-run/spec';

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** The app id inside a build: an APK's package name, an `.app` or `.ipa`'s bundle id. */
export function appIdOfBuild(platform: Platform, file: string): string {
  return platform === 'android' ? readAndroidAppMetadata(file).packageName : readIosAppMetadata(file).bundleId;
}

/**
 * `env` with `app.<platform>` taken from `app_file.<platform>` wherever the env file names a build
 * but no app id, so a Flutter or React Native project (or any other) need not repeat the id that
 * is already in its build. An id the env file gives is kept: the install checks that the build has
 * it. A build that cannot be read leaves the id unset and says why in `notes`; nothing throws.
 */
export function withBuildAppIds(env: LoadedEnv): { env: LoadedEnv; notes: string[] } {
  const notes: string[] = [];
  let app: LoadedEnv['app'] | undefined;
  for (const platform of ['android', 'ios'] as const) {
    const file = env.appFile?.[platform];
    if (!file || env.app[platform]) continue;
    try {
      app = { ...(app ?? env.app), [platform]: appIdOfBuild(platform, file) };
    } catch (err) {
      notes.push(`app.${platform} is not set and could not be read from app_file.${platform}: ${messageOf(err)}`);
    }
  }
  return { env: app ? { ...env, app } : env, notes };
}
