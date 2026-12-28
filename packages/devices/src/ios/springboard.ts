import type { Observation, UiNode } from '../types.js';

/** iOS's home screen app, which also owns the system's alerts (permission prompts among them). */
export const SPRINGBOARD = 'com.apple.springboard';

/**
 * Roles of the SpringBoard alerts, sheets and popovers the driver adds to the hierarchy after
 * the app's tree, each as a root of its own (XCViewHierarchyManager getSystemAlertHierarchy and
 * getSystemOverlayHierarchy): XCUIElementTypeAlert (7), and Sheet (5) and Popover (18) as the
 * parser names unmapped types. The driver still reports the app as the foreground. An app's own
 * alert is inside the app's tree, never a root.
 */
export const IOS_SYSTEM_ALERT_ROLE = /^(alert|sheet|popover|element_5|element_18)$/;

/**
 * iOS: the SpringBoard alerts, sheets and popovers `obs` shows: nodes of IOS_SYSTEM_ALERT_ROLE that
 * are roots (no node lists them as a child) and have an area.
 */
export function iosSystemAlerts(obs: Pick<Observation, 'hierarchy'>): UiNode[] {
  const parented = new Set(obs.hierarchy.flatMap((n) => n.children));
  return obs.hierarchy.filter((n) => !parented.has(n.index) && IOS_SYSTEM_ALERT_ROLE.test(n.role) && n.bounds.width > 0 && n.bounds.height > 0);
}

/**
 * The app the user has to deal with: SpringBoard while one of its alerts lies over the app (iOS still
 * reports the app below it, where Android reports the dialog's own package), else the foreground app.
 */
export function frontApp(obs: Pick<Observation, 'hierarchy' | 'foregroundApp'>): string {
  return iosSystemAlerts(obs).length > 0 ? SPRINGBOARD : obs.foregroundApp;
}

/**
 * Installed app ids in the order the runner asks them whether they are in the foreground, taking the
 * first that is: SpringBoard last, because it can say so while an app is open.
 */
export function foregroundLookupOrder(ids: readonly string[]): string[] {
  const apps = ids.filter((id) => id !== SPRINGBOARD);
  return apps.length < ids.length ? [...apps, SPRINGBOARD] : apps;
}
