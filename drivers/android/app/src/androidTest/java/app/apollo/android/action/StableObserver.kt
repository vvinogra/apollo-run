// Written for apollo-run (Apache-2.0).

package app.apollo.android.action

import android.graphics.Bitmap
import android.graphics.Color
import android.os.SystemClock
import androidx.test.uiautomator.Configurator
import app.apollo.android.data.DeviceCache
import app.apollo.android.data.hierarchy.AccessibilityStreamer
import app.apollo.android.debugLog
import org.json.JSONArray
import java.util.concurrent.TimeoutException
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.min
import kotlin.math.roundToInt

/**
 * Waits on the device until the screen has settled, then reads the observation (ObserveWhenStable).
 *
 * Settled means: the UI sent no accessibility event for [SettledRead.IDLE_MS], and then two frames in a
 * row match with no event since the first ([SettledRead] holds that loop). Frames are compared
 * as small greyscale thumbnails ([THUMB_LONG_EDGE] px on the long edge, filtered): a cell counts as
 * changed when its brightness moved by more than [CELL_THRESHOLD], and up to [allowedCells] changed
 * cells still count as the same frame. That lets a blinking text caret (a few cells) through but not
 * a spinner, a transition or new content. The host's exact-hash check never settled on a screen with
 * a caret and waited out its whole cap.
 *
 * The settled frame itself is returned as the screenshot. The hierarchy is read between the two
 * matching frames, so both show the same screen, and without the 500 ms idle wait the plain
 * observation does (the wait here already covered it). The wait for a quiet screen that UiAutomator
 * makes of its own before every read lasts at most as long as the cap leaves.
 */
object StableObserver {
    const val DEFAULT_POLL_MS = 100L
    const val DEFAULT_CAP_MS = 5_000L
    const val THUMB_LONG_EDGE = 160
    const val CELL_THRESHOLD = 24
    private const val QUIET_CHECK_MS = 10L
    private const val QUIET_ANSWER_MS = 100L

    /** UiAutomator's own limit on its wait for a quiet screen (10 s), read before it is first changed. */
    private val idleTimeoutMs by lazy { Configurator.getInstance().waitForIdleTimeout }

    class Result(
        val screenshot: String,
        val hierarchy: JSONArray,
        val stable: Boolean,
        val waitedMs: Long,
        val polls: Int,
        val hierarchyMs: Long,
    )

    /** Changed cells still taken as the same frame: 0.1% of the thumbnail, at least 4 (a caret is 2 to 6). */
    fun allowedCells(cells: Int): Int = max(4, cells / 1000)

    /** Greyscale thumbnail of [bitmap], long edge [THUMB_LONG_EDGE], one byte of brightness per cell. */
    fun thumbnail(bitmap: Bitmap): IntArray {
        val longEdge = max(bitmap.width, bitmap.height).coerceAtLeast(1)
        val f = THUMB_LONG_EDGE.toFloat() / longEdge
        val w = (bitmap.width * f).roundToInt().coerceAtLeast(1)
        val h = (bitmap.height * f).roundToInt().coerceAtLeast(1)
        val small = Bitmap.createScaledBitmap(bitmap, w, h, true)
        try {
            val px = IntArray(w * h)
            small.getPixels(px, 0, w, 0, 0, w, h)
            for (i in px.indices) {
                val c = px[i]
                px[i] = (Color.red(c) * 299 + Color.green(c) * 587 + Color.blue(c) * 114) / 1000
            }
            return px
        } finally {
            if (small !== bitmap) small.recycle()
        }
    }

    /** Whether two thumbnails show the same screen (see the class comment). Different sizes never match. */
    fun same(a: IntArray, b: IntArray): Boolean {
        if (a.size != b.size) return false
        val allowed = allowedCells(a.size)
        var changed = 0
        for (i in a.indices) {
            if (abs(a[i] - b[i]) > CELL_THRESHOLD && ++changed > allowed) return false
        }
        return true
    }

    private class Frame(val bitmap: Bitmap, val thumb: IntArray)

    /** The device's screen for [SettledRead]. */
    private class DeviceScreen(
        private val quality: Int,
        private val width: Int,
        private val height: Int,
        private val isCancelled: () -> Boolean,
    ) : SettledScreen<Frame, JSONArray, String> {
        override fun now() = SystemClock.uptimeMillis()
        override fun sleep(ms: Long) = SystemClock.sleep(ms)
        override fun cancelled() = isCancelled()

        override fun waitForIdle(idleMs: Long, timeoutMs: Long): Boolean = try {
            DeviceCache.uiAutomation.waitForIdle(idleMs, timeoutMs)
            true
        } catch (_: TimeoutException) {
            false
        } catch (e: Exception) {
            debugLog("StableObserver: waitForIdle failed: ${e.message}")
            true
        }

        /**
         * UiAutomation keeps the time of the last event but shows it only through waitForIdle, which
         * returns at once when the last event is at least the idle time ago. Asking for
         * [QUIET_CHECK_MS] more than has passed since [since] is met only if nothing came since. When
         * something did, the call can sleep far past its timeout ([answerWithin]): it is not waited for.
         */
        override fun quietSince(since: Long) =
            answerWithin(QUIET_ANSWER_MS) { waitForIdle(now() - since + QUIET_CHECK_MS, QUIET_CHECK_MS) }

        override fun capture(): Frame? = DeviceActions.takeScreenshotWithRetry()?.let { Frame(it, thumbnail(it)) }
        override fun same(a: Frame, b: Frame) = StableObserver.same(a.thumb, b.thumb)
        override fun release(frame: Frame) = frame.bitmap.recycle()

        /** UiDevice.getWindowRoots, which the read uses, waits for a quiet screen whoever calls it. */
        override fun readTree(maxWaitMs: Long): JSONArray {
            val configurator = Configurator.getInstance()
            configurator.setWaitForIdleTimeout(min(maxWaitMs, idleTimeoutMs))
            try {
                return AccessibilityStreamer.getHierarchyForStreamingRefreshed(width, height, waitForIdle = false)
            } finally {
                configurator.setWaitForIdleTimeout(idleTimeoutMs)
            }
        }

        override fun encode(frame: Frame) = DeviceActions.encodeScreenshot(frame.bitmap, quality)
    }

    /**
     * Waits for the screen to settle (at most [capMs]), then returns the settled frame and the
     * hierarchy. [cancelled] is checked between frames: a cancelled call stops early. Throws when no
     * screenshot could be taken at all.
     */
    fun observe(pollMs: Long, capMs: Long, quality: Int, screenWidth: Int, screenHeight: Int, cancelled: () -> Boolean): Result {
        val r = SettledRead(DeviceScreen(quality, screenWidth, screenHeight, cancelled)).run(pollMs, capMs)
        return Result(r.screenshot, r.tree, r.stable, r.waitedMs, r.polls, r.treeMs)
    }
}
