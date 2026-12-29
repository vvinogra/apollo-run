/**
 * @apollo-run/devices: one `Driver` contract for Android and iOS, the adapters
 * that implement it over `proto/apollo/driver.proto`, device discovery and a
 * pool with per-device leases.
 */
export * from './types.js';
export { AndroidDriver, ANDROID_DRIVER_PACKAGE, ANDROID_TEST_PACKAGE, resolveAndroidArtifacts, isWirelessAdbSerial } from './android/AndroidDriver.js';
export type { AndroidDriverOptions, AndroidDriverArtifacts } from './android/AndroidDriver.js';
export { Adb, parseAdbDevices, resolveAdbPath, ANDROID_HELPER_PACKAGES } from './android/adb.js';
export type { AdbOptions, AdbDevice } from './android/adb.js';
export { IosSimulatorDriver, IOS_DRIVER_RUNNER_BUNDLE_ID, IOS_SIMULATOR_RUNNER_BUNDLE_ID, IOS_LAUNCH_TIMEOUT_MS, IOS_RECORDING_STOP_MAX_MS, resolveIosArtifacts } from './ios/IosSimulatorDriver.js';
export type { IosSimulatorDriverOptions, IosDriverArtifacts } from './ios/IosSimulatorDriver.js';
export { IOS_SYSTEM_ALERT_ROLE, SPRINGBOARD, frontApp, iosSystemAlerts } from './ios/springboard.js';
export { Simctl, parseSimctlList } from './ios/simctl.js';
export { IosDeviceDriver, isRunnerBundleId, runnerBundleIdFromXctestrun, resolveIosDeviceArtifacts, xcodebuildHint, DEFAULT_DEVICE_READINESS_TIMEOUT_MS, DEVICE_PORT_RANGE } from './ios/IosDeviceDriver.js';
export type { IosDeviceDriverOptions, IosDeviceArtifacts } from './ios/IosDeviceDriver.js';
export { readIosAppMetadata, validateIosApp, iosAppProblems, compareVersions, AppMetadataError } from './ios/app-metadata.js';
export type { IosAppMetadata, ValidateIosAppOptions } from './ios/app-metadata.js';
export { readAndroidAppMetadata, validateAndroidApp, androidAppProblems } from './android/app-metadata.js';
export type { AndroidAppMetadata, AndroidTarget, ValidateAndroidAppOptions } from './android/app-metadata.js';
export { parseAxml, axmlAttr, AxmlError } from './core/axml.js';
export type { AxmlElement, AxmlAttribute, AxmlValue } from './core/axml.js';
export { parsePlist, parseBinaryPlist, parseXmlPlist, serializeXmlPlist, PlistError } from './core/plist.js';
export { writeSessionXctestrun, rewriteXctestrun, testTargets, XctestrunError } from './ios/xctestrun.js';
export type { PlistValue } from './core/plist.js';
export { ZipReader, ZipError, withZip } from './core/zip.js';
export type { ZipEntry } from './core/zip.js';
export { discoverDevices, discoverAndroid, discoverIos, discoverIosDevices } from './discovery.js';
export { Devicectl, DevicectlError, MIN_IOS_DEVICE_MAJOR, assertUdid, deviceStateOf, notReadyReason, isDevicectlMissing, parseDevicectlDevices, parseDeviceApps, parseDeviceProcesses } from './ios/devicectl.js';
export type { CoreDevice, DeviceApp, DeviceProcess, DevicectlOptions } from './ios/devicectl.js';
export { LocalDevicePool, DeviceLock, DeviceLockLostError, PoolClosedError, defaultLockDir, processStartTime, leasable, LEASABLE_STATES, preferNear, shownDevice, usableDevices } from './pool.js';
export type { LocalDevicePoolOptions, DeviceLockOptions, DeviceLease } from './pool.js';
export { GrpcDriverBase } from './core/base-driver.js';
export { CleanupStack, SignalCleanup, sharedSignalCleanup } from './core/cleanup.js';
export { PortAllocator, sharedPortAllocator } from './core/ports.js';
export { pollUntilStable, hashScreenshot, DEFAULT_STABLE_CAP_MS, DEFAULT_STABLE_POLL_MS } from './core/stable.js';
export { awaitDriverReady, DEFAULT_READINESS_TIMEOUT_MS, readinessTimeoutFromEnv } from './core/readiness.js';
export { systemClock } from './core/clock.js';
export type { Clock } from './core/clock.js';
export { parseHierarchy } from './core/hierarchy.js';
export { quoteDeviceArg } from './core/quote.js';
export type { Runner, Spawner, ChildHandle, HostProcess, SpawnOptions } from './core/process.js';
export { defaultRunner, defaultSpawner } from './core/process.js';
export { GrpcDriverClient } from './grpc/client.js';
export type { DriverRpc, DriverConnectOptions, RpcMap, RpcMethod } from './grpc/messages.js';
export { SESSION_TOKEN_METADATA_KEY } from './grpc/messages.js';
export { createDevicePool } from './default-pool.js';
export type { CreateDevicePoolOptions } from './default-pool.js';
export { sha256Artifact, expectedChecksum, helperInstallFromEnv, CHECKSUM_MANIFEST } from './core/integrity.js';
export type { HelperInstallOptions } from './core/integrity.js';
export { assertImageFile, ImageStage, MAX_INJECTED_IMAGE_BYTES, readImageFile } from './core/image.js';
export { parseLsLa, parseGfxinfo, parseMeminfo } from './android/app-data.js';
export { parseLaunchctlPid } from './ios/app-data.js';
