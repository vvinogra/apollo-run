/**
 * One driver contract for every platform. Android and iOS adapters implement it
 * over the gRPC protocol in `proto/appolo/driver.proto`.
 */
export type Platform = 'android' | 'ios';

export interface DeviceInfo {
  id: string;
  platform: Platform;
  kind: 'emulator' | 'simulator' | 'physical';
  name: string;
  osVersion: string;
}

export interface Point { x: number; y: number }

/** Accessibility node, normalised across platforms. */
export interface UiNode {
  index: number;
  id?: string;
  text?: string;
  label?: string;
  role: string;
  bounds: { x: number; y: number; width: number; height: number };
  enabled: boolean;
  checked?: boolean;
  focused?: boolean;
  children: number[];
}

export interface Observation {
  screenshot: Uint8Array;
  hierarchy: UiNode[];
  foregroundApp: string;
  takenAt: number;
}

export type DriverAction =
  | { type: 'tap'; target: Point; repeat?: number }
  | { type: 'long_press'; target: Point; durationMs?: number }
  | { type: 'input_text'; text: string; clear?: boolean }
  | { type: 'erase_text'; count?: number }
  | { type: 'swipe'; from: Point; to: Point; durationMs?: number }
  | { type: 'drag'; from: Point; to: Point; durationMs?: number }
  | { type: 'pinch'; center: Point; scale: number }
  | { type: 'back' }
  | { type: 'home' }
  | { type: 'hide_keyboard' }
  | { type: 'press_key'; key: string }
  | { type: 'rotate'; orientation: 'portrait' | 'landscape' }
  | { type: 'deep_link'; url: string }
  | { type: 'launch_app'; appId: string; clearState?: boolean; permissions?: Record<string, 'grant' | 'deny'>; args?: Record<string, string> }
  | { type: 'kill_app'; appId: string }
  | { type: 'set_location'; lat: number; lon: number }
  | { type: 'set_appearance'; mode: 'light' | 'dark' }
  | { type: 'set_locale'; locale: string };

export interface Driver {
  readonly device: DeviceInfo;
  observe(signal?: AbortSignal): Promise<Observation>;
  /** Wait until consecutive screenshots stop changing, or the cap is hit. */
  waitForStable(opts?: { pollMs?: number; capMs?: number }): Promise<Observation>;
  perform(action: DriverAction, signal?: AbortSignal): Promise<void>;
  startRecording(path: string): Promise<void>;
  stopRecording(): Promise<void>;
  dispose(): Promise<void>;
}

/** Hands out drivers; one lease per device at a time. */
export interface DevicePool {
  list(): Promise<DeviceInfo[]>;
  acquire(filter: { platform?: Platform; id?: string }, signal?: AbortSignal): Promise<Driver>;
  release(driver: Driver): Promise<void>;
}
