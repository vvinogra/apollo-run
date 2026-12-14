import type { Driver, InstalledApp, Platform } from '@appolo/devices';
import type { ReplayCache } from '@appolo/runner';

/**
 * Installs the env's app build (`app_file.<platform>`) on the devices a run leases, through the
 * driver's optional `installApp`, at most once per device per run: the first lease of a device
 * installs, later leases of it reuse that outcome (a failure included, so its warning is printed
 * once). A driver without `installApp` (Android today) is skipped silently: the app is expected to
 * be installed already. The driver checks the file against the device and the expected app id
 * (`app.<platform>`) before any device command runs.
 */
export interface AppInstallerOptions {
  /** `app_file` per platform, absolute paths. */
  appFile: Partial<Record<Platform, string>>;
  /** `app` per platform: the id the build must have. */
  appIds: Partial<Record<Platform, string>>;
  /** The run's secret scrubber; every message passes through it. */
  scrub(text: string): string;
  /** Called once for each device the install failed on. */
  warn(message: string): void;
  /** Called once for each device the build was installed on. */
  info(message: string): void;
}

/** The install failed on this device (now or earlier in the run). The message is already scrubbed. */
export class AppInstallError extends Error {
  override readonly name = 'AppInstallError';
}

export interface AppInstaller {
  /**
   * Install the platform's build on `driver`'s device unless that device already had its install
   * in this run. Resolves at once when there is no build for the platform or the driver cannot
   * install. Rejects with AppInstallError when the install failed on this device, or with the
   * driver's error when `signal` aborted it.
   */
  ensure(driver: Driver, signal?: AbortSignal): Promise<void>;
  /** The installed build's version per platform (`1.2.3 (45)`), from the first install that reported one. */
  readonly versions: Partial<Record<Platform, string>>;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** `version (build)`, `version` alone when there is no build or it is the same, undefined without a version. */
export function versionLabel(app: Pick<InstalledApp, 'version' | 'build'>): string | undefined {
  if (!app.version) return undefined;
  return app.build && app.build !== app.version ? `${app.version} (${app.build})` : app.version;
}

export function appInstaller(opts: AppInstallerOptions): AppInstaller {
  /** Per device (platform and id): the install, settled or running. */
  const installs = new Map<string, Promise<void>>();
  const versions: Partial<Record<Platform, string>> = {};

  const install = async (driver: Driver, installApp: NonNullable<Driver['installApp']>, file: string, signal?: AbortSignal): Promise<void> => {
    const { platform, id, name } = driver.device;
    const where = `${name} (${id})`;
    const expectedAppId = opts.appIds[platform];
    let app: InstalledApp;
    try {
      app = await installApp.call(driver, file, { ...(expectedAppId ? { expectedAppId } : {}), ...(signal ? { signal } : {}) });
    } catch (err) {
      // A cancelled run says nothing about the device: no warning; runSuite reports the cancel.
      if (signal?.aborted) throw err;
      const message = opts.scrub(`app_file.${platform} could not be installed on ${where}: ${messageOf(err)}`);
      opts.warn(`${message}; tests on this device are not run`);
      throw new AppInstallError(message, { cause: err });
    }
    const version = versionLabel(app);
    if (version !== undefined) versions[platform] ??= opts.scrub(version);
    opts.info(opts.scrub(`installed ${app.appId}${version !== undefined ? ` ${version}` : ''} on ${where}`));
  };

  return {
    versions,
    ensure(driver, signal) {
      const { platform, id } = driver.device;
      const file = opts.appFile[platform];
      const installApp = driver.installApp;
      if (!file || typeof installApp !== 'function') return Promise.resolve();
      const key = `${platform}\0${id}`;
      let pending = installs.get(key);
      if (!pending) {
        pending = install(driver, installApp, file, signal);
        installs.set(key, pending);
      }
      return pending;
    },
  };
}

/**
 * `store` with each scope's app version set to the version installed for the scope's platform,
 * when one is known. The runner's `cache.appVersion` is one value for the whole run while the
 * builds are per platform, so the CLI sets it here, per scope; the step keys already carry the
 * build's sha256 (`appBinaryHash`). The version labels the cache file, and entries recorded on
 * another version are dropped when the file is next written.
 */
export function versionedStore(store: ReplayCache, versions: Partial<Record<Platform, string>>): ReplayCache {
  const scoped = <S extends { platform: Platform; appVersion: string }>(scope: S): S => {
    const version = versions[scope.platform];
    return version === undefined ? scope : { ...scope, appVersion: version };
  };
  return {
    get: (scope, key) => store.get(scoped(scope), key),
    put: (scope, steps) => store.put(scoped(scope), steps),
    invalidateFrom: (scope, index) => store.invalidateFrom(scoped(scope), index),
  };
}
