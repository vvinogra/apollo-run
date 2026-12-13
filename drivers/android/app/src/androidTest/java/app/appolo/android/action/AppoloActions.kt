// Written for appolo-run (Apache-2.0). Uses the same UiAutomation/UiDevice
// handles as the finalrun-derived DeviceActions.

package app.appolo.android.action

import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.os.Build
import android.os.LocaleList
import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import android.os.Bundle
import app.appolo.android.data.DeviceCache
import app.appolo.android.data.DeviceCache.getScreenHeight
import app.appolo.android.data.DeviceCache.getScreenWidth
import app.appolo.android.data.hierarchy.AccessibilityStreamer
import app.appolo.android.debugLog
import kotlinx.coroutines.runBlocking
import kotlin.math.max
import kotlin.math.min

/**
 * Gestures and environment actions added by appolo-run: drag with hold,
 * two-finger pinch, long press, explicit orientation, keyboard, keys, deep
 * links, appearance, locale and runtime permissions. Gestures are injected
 * as MotionEvents through UiAutomation so multi-touch works on every API
 * level the driver supports.
 */
object AppoloActions {
    private const val FRAME_MS = 16L

    private fun now() = SystemClock.uptimeMillis()

    private fun inject(event: MotionEvent) {
        try {
            if (!DeviceCache.uiAutomation.injectInputEvent(event, true)) {
                throw IllegalStateException("UiAutomation refused input event ${MotionEvent.actionToString(event.action)}")
            }
        } finally {
            event.recycle()
        }
    }

    private fun singleTouch(downTime: Long, action: Int, x: Float, y: Float): MotionEvent =
        MotionEvent.obtain(downTime, now(), action, x, y, 0).apply { source = InputDevice.SOURCE_TOUCHSCREEN }

    private fun checkOnScreen(vararg points: Pair<Int, Int>) {
        val w = getScreenWidth(); val h = getScreenHeight()
        for ((x, y) in points) {
            require(x in 0 until w && y in 0 until h) { "point ($x, $y) is outside the screen ${w}x$h" }
        }
    }

    fun longPress(x: Int, y: Int, durationMs: Int) {
        checkOnScreen(x to y)
        val down = now()
        inject(singleTouch(down, MotionEvent.ACTION_DOWN, x.toFloat(), y.toFloat()))
        SystemClock.sleep(durationMs.toLong())
        inject(singleTouch(down, MotionEvent.ACTION_UP, x.toFloat(), y.toFloat()))
    }

    /** Press at start, hold so the target picks the item up, move in frames, release at end. */
    fun drag(startX: Int, startY: Int, endX: Int, endY: Int, durationMs: Int, holdMs: Int) {
        checkOnScreen(startX to startY, endX to endY)
        val down = now()
        inject(singleTouch(down, MotionEvent.ACTION_DOWN, startX.toFloat(), startY.toFloat()))
        SystemClock.sleep(holdMs.toLong())
        val steps = max(2, (durationMs / FRAME_MS).toInt())
        for (i in 1..steps) {
            val t = i.toFloat() / steps
            inject(singleTouch(down, MotionEvent.ACTION_MOVE, startX + (endX - startX) * t, startY + (endY - startY) * t))
            SystemClock.sleep(FRAME_MS)
        }
        SystemClock.sleep(150)
        inject(singleTouch(down, MotionEvent.ACTION_UP, endX.toFloat(), endY.toFloat()))
    }

    /** Two fingers on a horizontal line through the centre; scale > 1 spreads them (zoom in). */
    fun pinch(cx: Int, cy: Int, scale: Double, durationMs: Int) {
        require(scale > 0 && !scale.isNaN()) { "scale must be > 0" }
        checkOnScreen(cx to cy)
        val w = getScreenWidth(); val h = getScreenHeight()
        val maxR = max(20.0, min(min(cx, w - cx - 1), min(cy, h - cy - 1)) * 0.9)
        val s = scale.coerceIn(0.1, 10.0)
        val (r0, r1) = if (s >= 1) Pair(maxR / s, maxR) else Pair(maxR, maxR * s)
        val props = Array(2) { i -> MotionEvent.PointerProperties().apply { id = i; toolType = MotionEvent.TOOL_TYPE_FINGER } }
        fun coords(r: Double) = arrayOf(
            MotionEvent.PointerCoords().apply { x = (cx - r).toFloat(); y = cy.toFloat(); pressure = 1f; size = 1f },
            MotionEvent.PointerCoords().apply { x = (cx + r).toFloat(); y = cy.toFloat(); pressure = 1f; size = 1f },
        )
        fun event(down: Long, action: Int, count: Int, r: Double) = MotionEvent.obtain(
            down, now(), action, count, props, coords(r), 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0,
        )
        val pointer1 = 1 shl MotionEvent.ACTION_POINTER_INDEX_SHIFT
        val down = now()
        inject(event(down, MotionEvent.ACTION_DOWN, 1, r0))
        inject(event(down, MotionEvent.ACTION_POINTER_DOWN or pointer1, 2, r0))
        val steps = max(3, (durationMs / FRAME_MS).toInt())
        for (i in 1..steps) {
            inject(event(down, MotionEvent.ACTION_MOVE, 2, r0 + (r1 - r0) * i / steps))
            SystemClock.sleep(FRAME_MS)
        }
        inject(event(down, MotionEvent.ACTION_POINTER_UP or pointer1, 2, r1))
        inject(event(down, MotionEvent.ACTION_UP, 1, r1))
    }

    fun setOrientation(landscape: Boolean) {
        val device = DeviceCache.uiDevice
        if (landscape) device.setOrientationLeft() else device.setOrientationNatural()
        device.waitForIdle(2_000)
    }

    /**
     * UiAutomation.getWindows() is empty unless the connection has
     * FLAG_RETRIEVE_INTERACTIVE_WINDOWS; without it the keyboard was never
     * "shown" and hideKeyboard reported success without doing anything.
     */
    private fun ensureInteractiveWindows() {
        val automation = DeviceCache.uiAutomation
        val info = automation.serviceInfo ?: return
        if (info.flags and AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS == 0) {
            info.flags = info.flags or AccessibilityServiceInfo.FLAG_RETRIEVE_INTERACTIVE_WINDOWS
            automation.serviceInfo = info
        }
    }

    private fun keyboardShown(): Boolean {
        val windows = try {
            ensureInteractiveWindows()
            DeviceCache.uiAutomation.windows
        } catch (_: Exception) {
            emptyList<AccessibilityWindowInfo>()
        }
        if (windows.isNotEmpty()) return windows.any { it.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD }
        // No window list at all: ask the input method service instead of assuming "hidden".
        val ime = DeviceCache.uiDevice.executeShellCommand("dumpsys input_method")
        return Regex("mInputShown=true").containsMatchIn(ime)
    }

    fun hideKeyboard() {
        if (!keyboardShown()) return
        DeviceCache.uiDevice.pressBack()
        val deadline = now() + 2_000
        while (keyboardShown() && now() < deadline) SystemClock.sleep(100)
        check(!keyboardShown()) { "keyboard is still shown" }
    }

    private val KEYS = mapOf(
        "enter" to KeyEvent.KEYCODE_ENTER, "return" to KeyEvent.KEYCODE_ENTER, "backspace" to KeyEvent.KEYCODE_DEL,
        "delete" to KeyEvent.KEYCODE_DEL, "back" to KeyEvent.KEYCODE_BACK, "home" to KeyEvent.KEYCODE_HOME,
        "tab" to KeyEvent.KEYCODE_TAB, "escape" to KeyEvent.KEYCODE_ESCAPE, "search" to KeyEvent.KEYCODE_SEARCH,
        "up" to KeyEvent.KEYCODE_DPAD_UP, "down" to KeyEvent.KEYCODE_DPAD_DOWN, "left" to KeyEvent.KEYCODE_DPAD_LEFT,
        "right" to KeyEvent.KEYCODE_DPAD_RIGHT, "menu" to KeyEvent.KEYCODE_MENU, "power" to KeyEvent.KEYCODE_POWER,
        "volume_up" to KeyEvent.KEYCODE_VOLUME_UP, "volume_down" to KeyEvent.KEYCODE_VOLUME_DOWN,
    )

    fun pressKey(key: String) {
        val code = KEYS[key.lowercase().replace(' ', '_').replace('-', '_')]
            ?: throw IllegalArgumentException("key not supported: $key")
        check(DeviceCache.uiDevice.pressKeyCode(code)) { "pressKeyCode($code) returned false" }
    }

    fun clearFocusedField() = runBlocking {
        val node = AccessibilityStreamer.getStableFocusedNode()
            ?: throw IllegalStateException("no focused text field")
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "") }
        check(node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) { "ACTION_SET_TEXT was refused" }
    }

    fun openDeepLink(url: String, packageName: String?) {
        val intent = Intent(Intent.ACTION_VIEW, Uri.parse(url)).addFlags(Intent.FLAG_ACTIVITY_NEW_TASK)
        if (!packageName.isNullOrEmpty()) intent.setPackage(packageName)
        DeviceCache.context.startActivity(intent)
    }

    /** Runs as the shell user through UiAutomation; arguments are split on spaces, never interpreted by a shell. */
    private fun shell(vararg args: String): String {
        for (a in args) require(a.isNotEmpty() && a.none { it.isWhitespace() }) { "invalid shell argument: '$a'" }
        return DeviceCache.uiDevice.executeShellCommand(args.joinToString(" "))
    }

    fun killApp(packageName: String) {
        shell("am", "force-stop", packageName)
    }

    fun setAppearance(dark: Boolean) {
        val out = shell("cmd", "uimode", "night", if (dark) "yes" else "no")
        check(!out.contains("Error", ignoreCase = true)) { out.trim() }
    }

    /**
     * Change the system locale. Needs CHANGE_CONFIGURATION, which the driver
     * borrows from the shell identity (API 29+), then updates the persistent
     * configuration through ActivityManager (a hidden API; on devices that
     * block it this reports a failure instead of pretending it worked).
     */
    fun setLocale(tag: String) {
        require(Regex("^[A-Za-z]{2,3}([-_][A-Za-z0-9]{2,8})*$").matches(tag)) { "invalid locale: $tag" }
        check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) { "set_locale needs Android 10 or newer" }
        val automation = DeviceCache.uiAutomation
        automation.adoptShellPermissionIdentity("android.permission.CHANGE_CONFIGURATION")
        try {
            val am = Class.forName("android.app.ActivityManager").getMethod("getService").invoke(null)
                ?: throw IllegalStateException("ActivityManager service unavailable")
            val config = am.javaClass.getMethod("getConfiguration").invoke(am) as Configuration
            config.setLocales(LocaleList.forLanguageTags(tag.replace('_', '-')))
            Configuration::class.java.getField("userSetLocale").setBoolean(config, true)
            am.javaClass.getMethod("updatePersistentConfiguration", Configuration::class.java).invoke(am, config)
            debugLog("SetLocale: system locale set to $tag")
        } finally {
            automation.dropShellPermissionIdentity()
        }
    }

    private val PERMISSIONS = mapOf(
        "camera" to listOf("android.permission.CAMERA"),
        "microphone" to listOf("android.permission.RECORD_AUDIO"),
        "location" to listOf("android.permission.ACCESS_FINE_LOCATION", "android.permission.ACCESS_COARSE_LOCATION"),
        "contacts" to listOf("android.permission.READ_CONTACTS", "android.permission.WRITE_CONTACTS"),
        "notifications" to listOf("android.permission.POST_NOTIFICATIONS"),
        "calendar" to listOf("android.permission.READ_CALENDAR", "android.permission.WRITE_CALENDAR"),
    )

    /**
     * `allow` grants, `deny` revokes, `unset` resets the permission to its
     * default: revoked, with the user-set/user-fixed flags cleared so the app
     * may ask again (flags need Android 10+; older devices get a plain revoke
     * and the result says so). Any other state is an error, not a revoke.
     */
    fun setPermissions(packageName: String, permissions: Map<String, String>) {
        val errors = mutableListOf<String>()
        for ((name, state) in permissions) {
            val targets = PERMISSIONS[name] ?: if (name.startsWith("android.permission.")) listOf(name) else null
            if (targets == null) { errors.add("unknown permission $name"); continue }
            if (state != "allow" && state != "deny" && state != "unset") { errors.add("$name: unknown state $state"); continue }
            for (perm in targets) {
                val out = shell("pm", if (state == "allow") "grant" else "revoke", packageName, perm)
                if (out.contains("Exception") && !out.contains("has not requested permission")) { errors.add("$perm: ${out.trim()}"); continue }
                if (state == "unset") {
                    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                        val flags = shell("pm", "clear-permission-flags", packageName, perm, "user-set", "user-fixed")
                        if (flags.contains("Exception") || flags.contains("Unknown command")) errors.add("$perm: reset flags: ${flags.trim()}")
                    } else {
                        debugLog("SetPermissions: $perm unset as revoke (permission flags need Android 10+)")
                    }
                }
            }
        }
        check(errors.isEmpty()) { errors.joinToString("; ") }
    }
}
