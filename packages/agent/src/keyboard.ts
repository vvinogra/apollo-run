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

/** A node of the on-screen keyboard: in a keyboard's window on Android, the keyboard role on iOS. */
export const isKeyboardNode = (n: UiNode): boolean => (n.package !== undefined && IME_PACKAGE.test(n.package)) || n.role === 'keyboard';

/**
 * The top edge of the on-screen keyboard, or undefined when none is shown. Only a keyboard docked
 * in the lower part of the screen counts: one whose top is below a quarter of the screen's height.
 */
export function keyboardTop(hierarchy: readonly UiNode[], screen: ScreenSize): number | undefined {
  let top: number | undefined;
  for (const n of hierarchy) {
    const b = n.bounds;
    if (!isKeyboardNode(n) || b.width <= 0 || b.height <= 0 || b.y >= screen.height || b.y + b.height <= 0) continue;
    top = top === undefined ? b.y : Math.min(top, b.y);
  }
  return top !== undefined && top > screen.height / 4 ? top : undefined;
}
