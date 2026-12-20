import type { Driver, InstalledApp, Platform } from '@apollo-run/devices';
import { DeviceSetupError } from './run-suite.js';

/**
 * Installs the env's app build (`app_file.<platform>`) on the devices a run leases, through the
 * driver's optional `installApp`, at most once per device per run: the first lease of a device
 * installs, later leases of it reuse that outcome (a failure included, so its warning is printed
 * once, and a later lease fails as soon as its driver is handed over, without a second install).
 * The pool creates a new driver for every lease, so a later lease's driver is told about the
 * install (`adoptInstalledApp`, where the driver has it: a real iOS device's `clearState`
 * reinstalls from the file); a driver that refuses it fails that lease like a failed install.
 * "Once per run" assumes nothing else reinstalls or removes the app on the device between two
 * leases (another `apollo-run run` on this host sharing the device, another job, a person): the
 * Driver API cannot list a device's installed apps, so apollo does not check it again.
 * Every platform takes this path: an Android build (`app_file.android`) is installed through
 * `Driver.installApp` when the device's driver implements it, as an iOS one is. Only a driver
 * without `installApp` is skipped, silently: the app is expected to be installed already. The
 * driver checks the file against the device, and against the expected app id (`app.<platform>`)
 * when the env sets one, before any device command runs.
 */
export interface AppInstallerOptions {
  /** `app_file` per platform, absolute paths. */
  appFile: Partial<Record<Platform, string>>;
  /** `app` per platform: the id the build must have. A platform without one is not checked. */
  appIds: Partial<Record<Platform, string>>;
  /** The run's secret scrubber; every message passes through it. */
  scrub(text: string): string;
  /** Called once for each device the install failed on, and once for each device whose later drivers refused to adopt it. */
  warn(message: string): void;
  /** Called once for each device the build was installed on. */
  info(message: string): void;
}

/**
 * The install failed on this device (now or earlier in the run), or this lease's driver could not
 * adopt it. The message is already scrubbed. A DeviceSetupError, so the test's result says why it
 * did not run instead of "no device".
 */
export class AppInstallError extends DeviceSetupError {
  override readonly name = 'AppInstallError';
}

export interface AppInstaller {
  /**
   * Install the platform's build on `driver`'s device unless that device already had its install
   * in this run; then a new driver of the device adopts that install. Resolves at once when there
   * is no build for the platform or the driver cannot install. Rejects with AppInstallError when
   * the install failed on this device or this driver could not adopt it, or with the driver's error
   * when `signal` aborted it.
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
  /** Per device (platform and id): its install, settled or running. */
  const installs = new Map<string, Promise<InstalledApp>>();
  /** The drivers that ran their device's install themselves, so need not adopt it; weak, so released drivers can be collected. */
  const installers = new WeakSet<Driver>();
  /** Devices whose refused adoption was already warned about. */
  const adoptWarned = new Set<string>();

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

  /** A later lease's new driver takes over the run's install; a refusal (an invalid app id, say) fails the lease like a failed install. */
  const adopt = (driver: Driver, key: string, app: InstalledApp, file: string): void => {
    const adoptInstalledApp = driver.adoptInstalledApp;
    if (typeof adoptInstalledApp !== 'function') return;
    try {
      adoptInstalledApp.call(driver, { ...app, path: file });
    } catch (err) {
      const { platform, id, name } = driver.device;
      const message = opts.scrub(`app_file.${platform} was installed on ${name} (${id}) earlier in this run, but this lease's driver could not adopt that install: ${messageOf(err)}`);
      if (!adoptWarned.has(key)) {
        adoptWarned.add(key);
        opts.warn(`${message}; later tests on this device are not run`);
      }
      throw new AppInstallError(message, { cause: err });
    }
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
        installs.set(key, app);
        installers.add(driver);
        await app;
        return;
      }
      // Rejects when the install failed: such a lease never adopts it.
      const app = await earlier;
      // A later lease: its driver is a new one that has not seen the install.
      if (!installers.has(driver)) adopt(driver, key, app, file);
    },
  };
}
