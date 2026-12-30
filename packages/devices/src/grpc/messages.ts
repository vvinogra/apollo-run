/**
 * TypeScript shapes of the `apollo.driver` messages as delivered by
 * @grpc/proto-loader (camelCase, defaults on, enums as strings, bytes as
 * Buffer). Kept by hand next to `proto/apollo/driver.proto`; the proto-shape
 * test loads the real proto and checks every method below exists.
 */
export interface Ack { success: boolean; message?: string }
export interface PointMsg { x: number; y: number }

export interface ScreenshotResponse extends Ack {
  screenshot?: string;
  screenWidth: number;
  screenHeight: number;
  hierarchy?: string;
  deviceTime?: string;
  timezone?: string;
  foregroundApp?: string;
  /** The hierarchy holds only part of the screen (iOS, a very large deep screen). */
  hierarchyTruncated?: boolean;
}
export interface RawScreenshotResponse extends Ack { screenshot?: Uint8Array; screenWidth: number; screenHeight: number }
/** apollo-run: ObserveWhenStable. `observation` carries its own success and message. */
export interface ObserveWhenStableResponse { observation?: ScreenshotResponse; stable: boolean; waitedMs: number; polls: number; hierarchyMs: number }
export interface TapResponse extends Ack { x: number; y: number }
export interface RotateResponse extends Ack { orientation: string }
export interface ScaleResponse extends Ack { scale: number }
export interface DimensionResponse extends Ack { screenWidth: number; screenHeight: number }
export interface DriverInfoResponse extends Ack {
  protocolVersion: string;
  platform: string;
  osVersion: string;
  hierarchyReady: boolean;
  capabilities: string[];
  /** adb serial (Android, as passed at launch) or simulator udid (iOS, from SIMULATOR_UDID). */
  deviceId?: string;
}
export interface AppListResponse extends Ack { apps: { packageName: string; name: string; version?: string }[] }

/** UNSPECIFIED (iOS driver): put back what it was before this driver first changed it. */
export type Appearance = 'APPEARANCE_UNSPECIFIED' | 'APPEARANCE_LIGHT' | 'APPEARANCE_DARK';
export type Orientation = 'ORIENTATION_UNSPECIFIED' | 'ORIENTATION_PORTRAIT' | 'ORIENTATION_LANDSCAPE';

/** method name (lowerCamel, as proto-loader exposes it) -> [request, response] */
export interface RpcMap {
  tap: [{ point: PointMsg; repeat?: number; delay?: number }, TapResponse];
  tapPercent: [{ point: { xPercent: number; yPercent: number }; repeat?: number }, TapResponse];
  longPress: [{ point: PointMsg; durationMs: number }, TapResponse];
  enterText: [{ value: string; shouldEraseText: boolean; eraseCount?: number }, Ack];
  eraseText: [{ count?: number }, Ack];
  back: [Record<string, never>, Ack];
  home: [Record<string, never>, Ack];
  hideKeyboard: [Record<string, never>, Ack];
  pressKey: [{ key: string }, Ack];
  swipe: [{ startX: number; startY: number; endX: number; endY: number; durationMs: number }, Ack];
  drag: [{ startX: number; startY: number; endX: number; endY: number; durationMs: number; holdMs: number }, Ack];
  pinch: [{ center: PointMsg; scale: number; durationMs: number }, Ack];
  setOrientation: [{ orientation: Orientation }, RotateResponse];
  openDeepLink: [{ url: string; packageName?: string }, Ack];
  launchApp: [{ appUpload: { packageName: string }; allowAllPermissions: boolean; arguments: Record<string, { type: string; value: string }>; permissions: Record<string, string>; shouldUninstallBeforeLaunch: boolean }, Ack];
  killApp: [{ packageName: string }, Ack];
  checkAppInForeground: [{ packageName: string; timeoutSeconds: number }, Ack];
  getAppList: [Record<string, never>, AppListResponse];
  updateAppIds: [{ appIds: string[] }, Ack];
  getDeviceScale: [Record<string, never>, ScaleResponse];
  getScreenDimension: [Record<string, never>, DimensionResponse];
  setLocation: [{ latitude: number; longitude: number; reset?: boolean }, Ack];
  setAppearance: [{ appearance: Appearance }, Ack];
  setLocale: [{ locale: string }, Ack];
  setPermissions: [{ packageName: string; permissions: Record<string, string> }, Ack];
  getDriverInfo: [Record<string, never>, DriverInfoResponse];
  getScreenshot: [{ quality?: number }, ScreenshotResponse];
  getRawScreenshot: [{ quality?: number }, RawScreenshotResponse];
  getHierarchy: [Record<string, never>, ScreenshotResponse];
  getScreenshotAndHierarchy: [{ quality?: number }, ScreenshotResponse];
  observeWhenStable: [{ pollMs: number; capMs: number; quality?: number }, ObserveWhenStableResponse];
  stopExecution: [Record<string, never>, Ack];
}
export type RpcMethod = keyof RpcMap;

export interface CallOptions {
  /** Deadline for this call. Default 30 s. */
  timeoutMs?: number;
  signal?: AbortSignal;
}

/** What the adapters need from a driver connection. Real: GrpcDriverClient. Tests: a fake. */
export interface DriverConnectOptions {
  /** Session token sent as `x-apollo-token` metadata on every call. */
  token?: string;
}

/** Metadata key the on-device drivers check. */
export const SESSION_TOKEN_METADATA_KEY = 'x-apollo-token';

export interface DriverRpc {
  connect(host: string, port: number, opts?: DriverConnectOptions): void;
  close(): void;
  call<M extends RpcMethod>(method: M, request: RpcMap[M][0], opts?: CallOptions): Promise<RpcMap[M][1]>;
}
