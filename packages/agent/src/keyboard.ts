// Where an on-screen keyboard is, from the hierarchy (no screenshot reading).

import type { UiNode } from '@apollo-run/devices';
import type { ScreenSize } from './grounding-converter.js';

/**
 * Android: packages of keyboards (input methods), whose window may lie over the app's. Gboard,
 * AOSP, Samsung, SwiftKey, Baidu (`com.baidu.input` and its OEM builds, `com.baidu.input_huawei`,
 * ...: a prefix), OpenWnn (`jp.co.omronsoft.openwnn`), and any package naming itself an input
 * method or a keyboard. The device's default input method is not read: the driver does not report it.
 */
export const IME_PACKAGE = /inputmethod|honeyboard|swiftkey|keyboard|(^|\.)ime($|\.)|^com\.baidu\.input|^jp\.co\.omronsoft\.openwnn($|\.)/i;

/**
 * A node of the on-screen keyboard: in a keyboard's window on Android, the keyboard role on iOS.
 * The role is trusted only without a package (iOS): Android names a role after the view's class,
 * and an app's own keypad class may be called Keyboard.
 */
export const isKeyboardNode = (n: UiNode): boolean =>
  n.package !== undefined ? IME_PACKAGE.test(n.package) : n.role === 'keyboard';

/**
 * The top edge of the on-screen keyboard, or undefined when none is docked. A docked keyboard spans
 * at least half the screen's width, reaches the bottom tenth of the screen, and starts below its top
 * quarter. Nodes hidden from the user, nodes of the foreground app, and nodes taller than three
 * quarters of the screen (a keyboard window that is mostly transparent) do not set the edge; a
 * floating keyboard does not count.
 */
export function keyboardTop(hierarchy: readonly UiNode[], screen: ScreenSize, foregroundApp?: string): number | undefined {
  let top: number | undefined;
  let bottom = 0;
  let wide = false;
  for (const n of hierarchy) {
    const b = n.bounds;
    // The app under test is never the keyboard, even when its package names one (a keyboard app's own screens).
    if (!isKeyboardNode(n) || (foregroundApp && n.package === foregroundApp) || n.visibleToUser === false || b.width <= 0 || b.height <= 0) continue;
    if (b.y >= screen.height || b.y + b.height <= 0 || b.height > (screen.height * 3) / 4) continue;
    top = top === undefined ? b.y : Math.min(top, b.y);
    bottom = Math.max(bottom, b.y + b.height);
    wide ||= b.width >= screen.width / 2;
  }
  if (top === undefined || !wide || bottom < screen.height * 0.9 || top <= screen.height / 4) return undefined;
  return top;
}
