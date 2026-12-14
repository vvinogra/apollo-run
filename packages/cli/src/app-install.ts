import type { Driver, InstalledApp, Platform } from '@appolo/devices';
import { DeviceSetupError } from '@appolo/runner';

/**
 * Installs the env's app build (`app_file.<platform>`) on the devices a run leases, through the
 * driver's optional `installApp`, at most once per device per run: the first lease of a device
 * installs, later leases of it reuse that outcome (a failure included, so its warning is printed
 * once). The pool creates a new driver for every lease, so a later lease's driver is told about
 * the install (`adoptInstalledApp`, where the driver has it: a real iOS device's `clearState`
 * reinstalls from the file). "Once per run" assumes nothing else reinstalls or removes the app on
 * the device between two leases (another process, a person): appolo does not check it again.
 * A driver without `installApp` (Android today) is skipped silently: the app is expected to be
 * installed already. The driver checks the file against the device, and against the expected app
 * id (`app.<platform>`) when the env sets one, before any device command runs.
 */
export interface AppInstallerOptions {
  /** `app_file` per platform, absolute paths. */
  appFile: Partial<Record<Platform, string>>;
  /** `app` per platform: the id the build must have. A platform without one is not checked. */
  appIds: Partial<Record<Platform, string>>;
  /** The run's secret scrubber; every message passes through it. */
  scrub(text: string): string;
  /** Called once for each device the install failed on. */
  warn(message: string): void;
  /** Called once for each device the build was installed on. */
  info(message: string): void;
}

/**
 * The install failed on this device (now or earlier in the run). The message is already scrubbed.
 * A DeviceSetupError, so the test's result says why it did not run instead of "no device".
 */
export class AppInstallError extends DeviceSetupError {
  override readonly name = 'AppInstallError';
}

export interface AppInstaller {
  /**
   * Install the platform's build on `driver`'s device unless that device already had its install
   * in this run; then a new driver of the device adopts that install. Resolves at once when there
   * is no build for the platform or the driver cannot install. Rejects with AppInstallError when
   * the install failed on this device, or with the driver's error when `signal` aborted it.
   */
  ensure(driver: Driver, signal?: AbortSignal): Promise<void>;
}

const messageOf = (err: unknown): string => (err instanceof Error ? err.message : String(err));

/** `version (build)`, `version` alone when there is no build or it is the same, undefined without a version. */
export function versionLabel(app: Pick<InstalledApp, 'version' | 'build'>): string | undefined {
  if (!app.version) return undefined;
  return app.build && app.build !== app.version ? `${app.version} (${app.build})` : app.version;
}

export function appInstaller(opts: AppInstallerOptions): AppInstaller {
  /** Per device (platform and id): the driver that installed, and its install, settled or running. */
  const installs = new Map<string, { driver: Driver; app: Promise<InstalledApp> }>();

  const install = async (driver: Driver, installApp: NonNullable<Driver['installApp']>, file: string, signal?: AbortSignal): Promise<InstalledApp> => {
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
    opts.info(opts.scrub(`installed ${app.appId}${version !== undefined ? ` ${version}` : ''} on ${where}`));
    return app;
  };

  return {
    async ensure(driver, signal) {
      const { platform, id } = driver.device;
      const file = opts.appFile[platform];
      const installApp = driver.installApp;
      if (!file || typeof installApp !== 'function') return;
      const key = `${platform}\0${id}`;
      const earlier = installs.get(key);
      if (!earlier) {
        const app = install(driver, installApp, file, signal);
        installs.set(key, { driver, app });
        await app;
        return;
      }
      const app = await earlier.app;
      // A later lease: its driver is a new one that has not seen the install.
      if (earlier.driver !== driver) driver.adoptInstalledApp?.({ ...app, path: file });
    },
  };
}
