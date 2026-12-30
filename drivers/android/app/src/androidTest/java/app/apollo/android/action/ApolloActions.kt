// Written for apollo-run (Apache-2.0). Uses the same UiAutomation/UiDevice
// handles as DeviceActions.

package app.apollo.android.action

import android.accessibilityservice.AccessibilityServiceInfo
import android.content.Intent
import android.content.res.Configuration
import android.net.Uri
import android.graphics.Bitmap
import android.os.Build
import android.os.LocaleList
import android.os.ParcelFileDescriptor
import android.os.SystemClock
import android.view.InputDevice
import android.view.KeyCharacterMap
import android.view.KeyEvent
import android.view.MotionEvent
import android.view.accessibility.AccessibilityEvent
import android.view.accessibility.AccessibilityNodeInfo
import android.view.accessibility.AccessibilityWindowInfo
import android.os.Bundle
import app.apollo.android.data.DeviceCache
import app.apollo.android.data.DeviceCache.getScreenHeight
import app.apollo.android.data.DeviceCache.getScreenWidth
import app.apollo.android.debugLog
import java.util.concurrent.TimeoutException
import kotlin.math.max
import kotlin.math.min

/**
 * Gestures and environment actions added by apollo-run: drag with hold,
 * two-finger pinch, long press, explicit orientation, keyboard, keys, deep
 * links, appearance, locale and runtime permissions. Gestures are injected
 * as MotionEvents through UiAutomation so multi-touch works on every API
 * level the driver supports.
 */
object ApolloActions {
    private const val FRAME_MS = 16L
    /** At most this long from injecting a key press until Android has handled it. */
    private const val KEY_MS = 150L
    /** The default cap of a settle wait: what Home and hiding the keyboard wait at most for a quiet screen. */
    private const val QUIET_BEFORE_KEY_MS = 5_000L

    private fun now() = SystemClock.uptimeMillis()

    /** Every Home key goes through it, and every gesture and key asks it before it starts. */
    val appSwitchGuard = AppSwitchGuard(::now, SystemClock::sleep)

    private fun inject(event: MotionEvent) {
        try {
            if (!DeviceCache.uiAutomation.injectInputEvent(event, true)) {
                throw IllegalStateException("UiAutomation refused input event ${MotionEvent.actionToString(event.action)}")
            }
        } finally {
            event.recycle()
        }
    }

    // A finger, like `input` sends: the short obtain() leaves TOOL_TYPE_UNKNOWN, and androidx
    // RecyclerView selection (e.g. the Files app) ignores a long press from an unknown tool.
    private fun singleTouch(downTime: Long, action: Int, x: Float, y: Float): MotionEvent {
        val props = arrayOf(MotionEvent.PointerProperties().apply { id = 0; toolType = MotionEvent.TOOL_TYPE_FINGER })
        val coords = arrayOf(MotionEvent.PointerCoords().apply { this.x = x; this.y = y; pressure = 1f; size = 1f })
        return MotionEvent.obtain(downTime, now(), action, 1, props, coords, 0, 0, 1f, 1f, 0, 0, InputDevice.SOURCE_TOUCHSCREEN, 0)
    }

    /**
     * UiDevice.pressKeyCode, clear of the Home key's deadline (see [AppSwitchGuard]). It waits up to
     * 10 s for a quiet screen first, which lets an app that ignores a key while it loads finish. No app
     * sees Home, which the system takes itself, so that key waits less.
     */
    fun pressKeyCode(code: Int): Boolean {
        if (code == KeyEvent.KEYCODE_HOME) {
            DeviceCache.uiDevice.waitForIdle(QUIET_BEFORE_KEY_MS)
            return appSwitchGuard.homeKey { injectKey(code) }
        }
        appSwitchGuard.beforeInput(KEY_MS)
        return DeviceCache.uiDevice.pressKeyCode(code)
    }

    /** A key down and up as UiDevice.pressKeyCode sends them, without its wait. */
    private fun injectKey(code: Int): Boolean {
        val downTime = now()
        return listOf(KeyEvent.ACTION_DOWN, KeyEvent.ACTION_UP).all { action ->
            val event = KeyEvent(
                downTime, now(), action, code, 0, 0, KeyCharacterMap.VIRTUAL_KEYBOARD, 0, 0, InputDevice.SOURCE_KEYBOARD,
            )
            DeviceCache.uiAutomation.injectInputEvent(event, true)
        }
    }

    private fun checkOnScreen(vararg points: Pair<Int, Int>) {
        val w = getScreenWidth(); val h = getScreenHeight()
        for ((x, y) in points) {
            require(x in 0 until w && y in 0 until h) { "point ($x, $y) is outside the screen ${w}x$h" }
        }
    }

    fun longPress(x: Int, y: Int, durationMs: Int) {
        checkOnScreen(x to y)
        appSwitchGuard.beforeInput(AppSwitchGuard.ANY_LENGTH)
        val down = now()
        inject(singleTouch(down, MotionEvent.ACTION_DOWN, x.toFloat(), y.toFloat()))
        SystemClock.sleep(durationMs.toLong())
        inject(singleTouch(down, MotionEvent.ACTION_UP, x.toFloat(), y.toFloat()))
    }

    /**
     * Swipe (scroll / fling): press at start, move to end in frames over durationMs, release at once.
     * Unlike drag there is no hold, so lists scroll instead of picking an item up.
     */
    fun swipe(startX: Int, startY: Int, endX: Int, endY: Int, durationMs: Int) {
        checkOnScreen(startX to startY, endX to endY)
        appSwitchGuard.beforeInput(AppSwitchGuard.ANY_LENGTH)
        val down = now()
        inject(singleTouch(down, MotionEvent.ACTION_DOWN, startX.toFloat(), startY.toFloat()))
        val steps = max(2, (durationMs / FRAME_MS).toInt())
        for (i in 1..steps) {
            val t = i.toFloat() / steps
            inject(singleTouch(down, MotionEvent.ACTION_MOVE, startX + (endX - startX) * t, startY + (endY - startY) * t))
            SystemClock.sleep(FRAME_MS)
        }
        inject(singleTouch(down, MotionEvent.ACTION_UP, endX.toFloat(), endY.toFloat()))
    }

    /** Press at start, hold so the target picks the item up, move in frames, release at end. */
    fun drag(startX: Int, startY: Int, endX: Int, endY: Int, durationMs: Int, holdMs: Int) {
        checkOnScreen(startX to startY, endX to endY)
        appSwitchGuard.beforeInput(AppSwitchGuard.ANY_LENGTH)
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
        appSwitchGuard.beforeInput(AppSwitchGuard.ANY_LENGTH)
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
        // Not UiDevice.pressBack and its 10 s: the keyboard takes this key, and whether it closed is
        // checked below. It may close by itself during the wait; Back would then leave the screen.
        DeviceCache.uiDevice.waitForIdle(QUIET_BEFORE_KEY_MS)
        if (!keyboardShown()) return
        appSwitchGuard.beforeInput(KEY_MS)
        injectKey(KeyEvent.KEYCODE_BACK)
        // pressBack also waited up to 1 s for the screen to change, so as long as before in all.
        val deadline = now() + 3_000
        while (keyboardShown() && now() < deadline) SystemClock.sleep(100)
        check(!keyboardShown()) { "keyboard is still shown" }
        // The keyboard's window goes before the app has laid itself out again; without this the
        // next observation can report positions from mid-animation and a tap on them misses.
        DeviceCache.uiDevice.waitForIdle(1_000)
    }

    /**
     * Waits until typed keys are likely to reach the focused field in order. Right after the tap
     * that focuses a field the on-screen keyboard is still connecting; keys sent in that window are
     * delivered partly straight to the view and partly through the keyboard, and arrive out of order
     * ("qa@example.com" typed as "qxa@eample.com"). Returns once a text field has focus and the
     * keyboard is up, then lets the app go idle. Never fails: a focused field gets 1s for its
     * keyboard (a hardware keyboard shows none), and with no focused field it gives up after 2s.
     * [typeChecked] is the backstop when the keys still arrive out of order.
     */
    fun awaitTextInputReady() {
        val start = now()
        var keyboard = false
        while (now() - start < 2_000) {
            if (focusedTextField() != null) {
                keyboard = keyboardShown()
                if (keyboard || now() - start >= 1_000) break
            }
            SystemClock.sleep(100)
        }
        // Logged to explain keys lost later: typing may have started before the keyboard was up.
        debugLog("awaitTextInputReady: keyboard ${if (keyboard) "shown" else "not shown"} after ${now() - start} ms")
        DeviceCache.uiDevice.waitForIdle(500)
    }

    /** The text field that has input focus now, or null. */
    fun focusedField(): AccessibilityNodeInfo? = focusedTextField()

    /**
     * Puts [text] into [field] in one go with ACTION_SET_TEXT: no keyboard, no clipboard. For a long
     * text in an empty field, where `input text` (key by key) lost the end of the text and the
     * clipboard path would leave the user's clipboard empty.
     */
    fun setFieldText(field: AccessibilityNodeInfo, text: String) {
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
        check(field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) {
            "ACTION_SET_TEXT was refused by the focused field (${field.className})"
        }
    }

    /**
     * Types [value] into [field], the one with focus before typing, and checks what arrived: see
     * [typeIntoField], or [typeIntoClearedField] when it was just [cleared]. [type] types at the cursor
     * or selection; told that this is all the field holds, it may set the text instead. Nothing is
     * checked once focus has moved to another field (auto-advance).
     */
    fun typeChecked(field: AccessibilityNodeInfo, value: String, cleared: Boolean, type: (text: String, replacesAll: Boolean) -> Unit) {
        val typed = typedField(field, type)
        if (cleared) {
            // A default comes back once the app has seen the field emptied.
            awaitQuiet()
            typeIntoClearedField(typed, value, ::debugLog)
        } else {
            typeIntoField(typed, value, ::debugLog)
        }
    }

    /**
     * Types [value] with [type] while no field has focus, then checks where it went: see
     * [app.apollo.android.action.checkBlindTyping], whose note is returned.
     */
    fun typeBlind(value: String, type: () -> Unit): String? {
        val before = textFields().map { it.second }
        val picture = screenPicture()
        type()
        awaitQuiet()
        val screen = object : BlindScreen {
            private val nodes = mutableMapOf<Any, AccessibilityNodeInfo>()

            override val tellsHint = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O

            override fun fields() = textFields().map { (node, field) -> field.also { nodes[it.id] = node } }

            override fun changed(): Boolean {
                val now = screenPicture()
                return picture == null || now == null || !now.sameAs(picture)
            }

            override fun set(id: Any, text: String): Boolean {
                val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
                return nodes[id]?.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args) == true
            }

            override fun pause() = SystemClock.sleep(100)
        }
        return checkBlindTyping(screen, before, value, ::debugLog)
    }

    /** Every text field on screen, in screen order, the on-screen keyboard's own aside. */
    private fun textFields(): List<Pair<AccessibilityNodeInfo, FieldText>> {
        val automation = DeviceCache.uiAutomation
        ensureInteractiveWindows()
        val windows = try { automation.windows } catch (_: Exception) { emptyList<AccessibilityWindowInfo>() }
        val roots = if (windows.isEmpty()) {
            listOf(automation.rootInActiveWindow)
        } else {
            windows.filter { it.type != AccessibilityWindowInfo.TYPE_INPUT_METHOD }.map { it.root }
        }
        val found = mutableListOf<Pair<AccessibilityNodeInfo, FieldText>>()
        fun scan(node: AccessibilityNodeInfo?) {
            if (node == null) return
            if (isTextField(node)) {
                found.add(node to FieldText(node, shownText(node), node.isPassword, node.maxTextLength, node.isFocused))
            }
            for (i in 0 until node.childCount) scan(node.getChild(i))
        }
        roots.forEach(::scan)
        return found
    }

    /**
     * The screen without the status and navigation bars, whose clock and icons change by themselves. Null
     * when it cannot tell one screen from another: no picture, or one colour, as a secure window gives.
     */
    private fun screenPicture(): Bitmap? {
        val full = DeviceActions.takeScreenshotWithRetry() ?: return null
        val resources = DeviceCache.context.resources
        fun bar(name: String): Int {
            val id = resources.getIdentifier(name, "dimen", "android")
            return if (id > 0) resources.getDimensionPixelSize(id) else 0
        }
        val top = bar("status_bar_height")
        val height = full.height - top - bar("navigation_bar_height")
        if (height <= 0) return null
        val picture = Bitmap.createBitmap(full, 0, top, full.width, height)
        val row = IntArray(picture.width)
        val colour = picture.getPixel(0, 0)
        val plain = (0 until picture.height).all { y ->
            picture.getPixels(row, 0, row.size, 0, y, row.size, 1)
            row.all { it == colour }
        }
        return picture.takeUnless { plain }
    }

    private fun typedField(field: AccessibilityNodeInfo, type: (text: String, replacesAll: Boolean) -> Unit): TypedField =
        object : TypedField {
            override val maxLength get() = field.maxTextLength // -1: none declared (TextView reports its LengthFilter)
            override val masked = field.isPassword
            override val tellsHint = Build.VERSION.SDK_INT >= Build.VERSION_CODES.O

            private fun current() = focusedTextField()?.takeIf { it == field }

            override fun now() = current()?.let(::shownText)

            override fun read(expected: String) = awaitFieldText(field, expected, 1_000L + minOf(2_000L, expected.length * 10L))

            override fun selection() = current()?.let { it.textSelectionStart to it.textSelectionEnd } ?: (-1 to -1)

            override fun select(start: Int, end: Int) = selectText(field, start, end)

            override fun set(text: String): Boolean {
                val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, text) }
                return field.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)
            }

            // The keyboard may still be up from before, so this is mostly the wait for the app to go idle.
            override fun settle() = awaitTextInputReady()

            override fun type(text: String, replacesAll: Boolean) = reportsChange(field) { type(text, replacesAll) }
        }

    /** What [node] reads; "" while it shows its hint, where Android tells (API 26). */
    private fun shownText(node: AccessibilityNodeInfo): String =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && node.isShowingHintText) "" else node.text?.toString() ?: ""

    /**
     * [field]'s text once it reads [expected] or [timeoutMs] passed. A password field shows dots, so
     * there only their number is waited for. Null when focus moved to another field.
     */
    private fun awaitFieldText(field: AccessibilityNodeInfo, expected: String, timeoutMs: Long): String? {
        val deadline = now() + timeoutMs
        while (true) {
            val node = focusedTextField()?.takeIf { it == field } ?: return null
            val actual = shownText(node)
            val there = if (node.isPassword) actual.length == expected.length else actual == expected
            if (there || now() >= deadline) return actual
            SystemClock.sleep(100)
        }
    }

    /** Selects [start] until [end] in [field]; false when it does not take that, as an empty field showing its hint does not. */
    private fun selectText(field: AccessibilityNodeInfo, start: Int, end: Int): Boolean {
        val args = Bundle().apply {
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_START_INT, start)
            putInt(AccessibilityNodeInfo.ACTION_ARGUMENT_SELECTION_END_INT, end)
        }
        if (field.performAction(AccessibilityNodeInfo.ACTION_SET_SELECTION, args)) {
            // A cursor asked for must not come out as a selection (old Android may take a word).
            return start != end || !field.refresh() || field.textSelectionStart == field.textSelectionEnd
        }
        // It also says no when that is already selected.
        return field.refresh() && field.textSelectionStart == start && field.textSelectionEnd == end
    }

    /** Runs [type] and says whether [field]'s app reported a change of text, waiting up to 1s for one. */
    private fun reportsChange(field: AccessibilityNodeInfo, type: () -> Unit): Boolean = try {
        DeviceCache.uiAutomation.executeAndWaitForEvent(
            { type() },
            {
                // A field whose filter kept nothing of a key reports a change of no characters.
                it.eventType == AccessibilityEvent.TYPE_VIEW_TEXT_CHANGED && it.packageName == field.packageName &&
                    (it.addedCount != 0 || it.removedCount != 0)
            },
            1_000,
        )
        true
    } catch (e: TimeoutException) {
        false
    }

    /** Waits briefly for the app to go quiet; a busy one is not waited for. */
    private fun awaitQuiet() {
        try {
            DeviceCache.uiAutomation.waitForIdle(100, 1_000)
        } catch (e: TimeoutException) {
            debugLog("awaitQuiet: the app is still busy")
        }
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
        check(pressKeyCode(code)) { "pressKeyCode($code) returned false" }
    }

    /**
     * Empties the text field that has input focus with one ACTION_SET_TEXT. The field is looked up
     * fresh on each try (it may re-render right after the tap that focused it), for up to 2s. Each
     * lookup or action can block on the accessibility timeout, so a missing field may take longer
     * than 2s to report; the host's write timeout allows for that.
     */
    fun clearFocusedField() {
        val args = Bundle().apply { putCharSequence(AccessibilityNodeInfo.ACTION_ARGUMENT_SET_TEXT_CHARSEQUENCE, "") }
        val deadline = now() + 2_000
        var last: AccessibilityNodeInfo? = null
        while (true) {
            val node = focusedTextField()
            if (node != null) {
                if (node.performAction(AccessibilityNodeInfo.ACTION_SET_TEXT, args)) return
                last = node
            }
            if (now() >= deadline) break
            SystemClock.sleep(100)
        }
        if (last == null) throw IllegalStateException("no focused text field: tap the field first")
        throw IllegalStateException("ACTION_SET_TEXT was refused by the focused field (${last.className})")
    }

    /**
     * The text field that has input focus, or null. Asks the system first: it resolves input focus to
     * the window that has it, which is not the on-screen keyboard's (an answer from the client-side
     * cache that lies in a keyboard window is ignored). Falls back to scanning the interactive
     * windows, the focused window first, skipping input-method windows. The keyboard's window sits
     * above the app's and can hold a focused node of its own (a key), which cannot take
     * ACTION_SET_TEXT: the first focused node in window order is not the field.
     */
    private fun focusedTextField(): AccessibilityNodeInfo? {
        val automation = DeviceCache.uiAutomation
        try {
            ensureInteractiveWindows()
            automation.findFocus(AccessibilityNodeInfo.FOCUS_INPUT)?.let {
                if (isTextField(it) && it.window?.type != AccessibilityWindowInfo.TYPE_INPUT_METHOD) return it
            }
        } catch (_: Exception) {
            // Fall through to the window scan.
        }
        val windows = try { automation.windows } catch (_: Exception) { emptyList<AccessibilityWindowInfo>() }
        for (window in windows.sortedByDescending { it.isFocused }) {
            if (window.type == AccessibilityWindowInfo.TYPE_INPUT_METHOD) continue
            focusedTextField(window.root)?.let { return it }
        }
        return if (windows.isEmpty()) focusedTextField(automation.rootInActiveWindow) else null
    }

    private fun focusedTextField(node: AccessibilityNodeInfo?): AccessibilityNodeInfo? {
        if (node == null) return null
        if (node.isFocused && isTextField(node)) return node
        for (i in 0 until node.childCount) focusedTextField(node.getChild(i))?.let { return it }
        return null
    }

    /** Editable, or a custom view that offers ACTION_SET_TEXT without reporting itself editable. */
    private fun isTextField(node: AccessibilityNodeInfo): Boolean =
        node.isEditable || node.actionList.contains(AccessibilityNodeInfo.AccessibilityAction.ACTION_SET_TEXT)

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
    fun setLocale(tags: String) {
        // One tag, or the comma-separated list the host puts back after a session.
        require(tags.split(',').all { Regex("^[A-Za-z]{2,3}([-_][A-Za-z0-9]{1,8})*$").matches(it) }) { "invalid locale: $tags" }
        check(Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) { "set_locale needs Android 10 or newer" }
        val automation = DeviceCache.uiAutomation
        // updatePersistentConfiguration also checks WRITE_SETTINGS (seen on Android 14).
        automation.adoptShellPermissionIdentity("android.permission.CHANGE_CONFIGURATION", "android.permission.WRITE_SETTINGS")
        try {
            val am = Class.forName("android.app.ActivityManager").getMethod("getService").invoke(null)
                ?: throw IllegalStateException("ActivityManager service unavailable")
            val config = am.javaClass.getMethod("getConfiguration").invoke(am) as Configuration
            config.setLocales(LocaleList.forLanguageTags(tags.replace('_', '-')))
            Configuration::class.java.getField("userSetLocale").setBoolean(config, true)
            am.javaClass.getMethod("updatePersistentConfiguration", Configuration::class.java).invoke(am, config)
            debugLog("SetLocale: system locale set to $tags")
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

    /** Output of a shell command: stdout, and stderr where the platform gives it (API 31+). */
    private class ShellResult(val out: String, val err: String?)

    /**
     * Like [shell], but also returns stderr on API 31+ (UiAutomation.executeShellCommandRwe).
     * `pm` reports failures on stderr, which [shell] never sees. Older devices give stdout only;
     * callers must then verify the effect another way (see [permissionStates]).
     */
    private fun shellRwe(vararg args: String): ShellResult {
        for (a in args) require(a.isNotEmpty() && a.none { it.isWhitespace() }) { "invalid shell argument: '$a'" }
        val cmd = args.joinToString(" ")
        if (Build.VERSION.SDK_INT < Build.VERSION_CODES.S) return ShellResult(DeviceCache.uiDevice.executeShellCommand(cmd), null)
        val fds = DeviceCache.uiAutomation.executeShellCommandRwe(cmd)
        fds[1].close() // no stdin
        var err = ""
        val errReader = Thread {
            err = ParcelFileDescriptor.AutoCloseInputStream(fds[2]).bufferedReader().use { it.readText() }
        }
        errReader.start()
        val out = ParcelFileDescriptor.AutoCloseInputStream(fds[0]).bufferedReader().use { it.readText() }
        errReader.join(10_000)
        return ShellResult(out, err)
    }

    private val PM_FAILURE = Regex("Exception|Error|Unknown command|Unknown option|not a changeable permission|SecurityException", RegexOption.IGNORE_CASE)
    private const val NOT_REQUESTED = "has not requested permission"
    private const val UNKNOWN_PERMISSION = "Unknown permission"

    /** A failure `pm` reported on stdout or stderr, or null. "has not requested permission" is not one. */
    private fun pmFailure(r: ShellResult): String? {
        val text = listOfNotNull(r.out, r.err).joinToString("\n").trim()
        if (text.contains(NOT_REQUESTED)) return null
        return if (PM_FAILURE.containsMatchIn(text)) text else null
    }

    private class PermissionState(val granted: Boolean, val flags: Set<String>)

    /**
     * Runtime permission state of a package as the system reports it
     * (`dumpsys package`: `android.permission.CAMERA: granted=false, flags=[ USER_SET|USER_FIXED ]`).
     * Used to check that a `pm` command took effect, since stderr is not readable before API 31.
     * Permissions the app never requested are absent.
     */
    private fun permissionStates(packageName: String): Map<String, PermissionState> {
        val dump = shell("dumpsys", "package", packageName)
        // Nothing comes back once the UiAutomation connection is gone: that is no answer, not a
        // package that requested no permission.
        check(dump.contains("Package [$packageName]")) { "could not read the permissions of $packageName back: dumpsys package did not list it" }
        val line = Regex("""^\s*([A-Za-z0-9_.]+): granted=(true|false)(?:, flags=\[\s*([^\]]*)\])?""")
        val out = mutableMapOf<String, PermissionState>()
        var inRuntime = false
        for (l in dump.lineSequence()) {
            val t = l.trim()
            if (t.endsWith("permissions:")) { inRuntime = t == "runtime permissions:"; continue }
            if (!inRuntime) continue
            val m = line.find(l) ?: continue
            val name = m.groupValues[1]
            if (name in out) continue // first user (the current one) wins
            val flags = m.groupValues[3].split('|').map { it.trim() }.filter { it.isNotEmpty() }.toSet()
            out[name] = PermissionState(m.groupValues[2] == "true", flags)
        }
        return out
    }

    /**
     * `allow` grants, `deny` revokes, `unset` resets the permission to its
     * default: revoked, with the user-set/user-fixed flags cleared so the app
     * may ask again. `pm clear-permission-flags` exists from Android 11 (API 30);
     * on older devices `unset` fails with that reason instead of pretending.
     * Any other state is an error, not a revoke.
     *
     * Failures are detected from `pm`'s stderr (API 31+) and, on every API
     * level, by reading the permission state back from `dumpsys package`.
     */
    fun setPermissions(packageName: String, permissions: Map<String, String>) {
        val errors = mutableListOf<String>()
        val expected = mutableMapOf<String, String>()
        for ((name, state) in permissions) {
            val targets = PERMISSIONS[name] ?: if (name.startsWith("android.permission.")) listOf(name) else null
            if (targets == null) { errors.add("unknown permission $name"); continue }
            if (state != "allow" && state != "deny" && state != "unset") { errors.add("$name: unknown state $state"); continue }
            if (state == "unset" && Build.VERSION.SDK_INT < Build.VERSION_CODES.R) {
                errors.add("$name: unset needs Android 11 or newer (pm clear-permission-flags); use deny to revoke")
                continue
            }
            // A portable name may expand to permissions this API level does not define
            // (POST_NOTIFICATIONS before 33): those are skipped. A full name the system does not know is an error.
            val fromAlias = PERMISSIONS.containsKey(name)
            for (perm in targets) {
                val failed = pmFailure(shellRwe("pm", if (state == "allow") "grant" else "revoke", packageName, perm))
                if (failed != null && fromAlias && failed.contains(UNKNOWN_PERMISSION)) continue
                if (failed != null) { errors.add("$perm: $failed"); continue }
                if (state == "unset") {
                    val flagsFailed = pmFailure(shellRwe("pm", "clear-permission-flags", packageName, perm, "user-set", "user-fixed"))
                    if (flagsFailed != null) { errors.add("$perm: reset flags: $flagsFailed"); continue }
                }
                expected[perm] = state
            }
        }
        // Read back what the system now reports; stdout alone does not show pm failures before API 31.
        if (expected.isNotEmpty()) {
            val now = permissionStates(packageName)
            for ((perm, state) in expected) {
                val s = now[perm] ?: continue // not requested by the app: nothing to set
                when (state) {
                    "allow" -> if (!s.granted) errors.add("$perm: still not granted after pm grant")
                    "deny" -> if (s.granted) errors.add("$perm: still granted after pm revoke")
                    "unset" -> {
                        if (s.granted) errors.add("$perm: still granted after pm revoke")
                        val left = s.flags.intersect(setOf("USER_SET", "USER_FIXED"))
                        if (left.isNotEmpty()) errors.add("$perm: flags ${left.joinToString("|")} still set after pm clear-permission-flags")
                    }
                }
            }
        }
        check(errors.isEmpty()) { errors.joinToString("; ") }
    }
}
