// Written for apollo-run (Apache-2.0).

package app.apollo.android.action

import android.graphics.Bitmap
import android.graphics.Color
import android.os.SystemClock
import app.apollo.android.data.DeviceCache
import app.apollo.android.data.hierarchy.AccessibilityStreamer
import app.apollo.android.debugLog
import org.json.JSONArray
import java.util.concurrent.TimeoutException
import kotlin.math.abs
import kotlin.math.max
import kotlin.math.roundToInt

/**
 * Waits on the device until the screen has settled, then reads the observation (ObserveWhenStable).
 *
 * Settled means: the UI sent no accessibility event for [A11Y_IDLE_MS] (a screen change that has not
 * started drawing yet already shows there), and then two frames in a row match. Frames are compared
 * as small greyscale thumbnails ([THUMB_LONG_EDGE] px on the long edge, filtered): a cell counts as
 * changed when its brightness moved by more than [CELL_THRESHOLD], and up to [allowedCells] changed
 * cells still count as the same frame. That lets a blinking text caret (a few cells) through but not
 * a spinner, a transition or new content. The host's exact-hash check never settled on a screen with
 * a caret and waited out its whole cap.
 *
 * The settled frame itself is returned as the screenshot; the hierarchy is read right after, without
 * the 500 ms idle wait the plain observation does (the wait here already covered it).
 */
object StableObserver {
    const val DEFAULT_POLL_MS = 100L
    const val DEFAULT_CAP_MS = 5_000L
    const val A11Y_IDLE_MS = 200L
    const val THUMB_LONG_EDGE = 160
    const val CELL_THRESHOLD = 24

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

    /**
     * Waits for the screen to settle (at most [capMs]), then returns the settled frame and the
     * hierarchy. [cancelled] is checked between frames: a cancelled call stops early. Throws when no
     * screenshot could be taken at all.
     */
    fun observe(pollMs: Long, capMs: Long, quality: Int, screenWidth: Int, screenHeight: Int, cancelled: () -> Boolean): Result {
        val started = SystemClock.uptimeMillis()
        val elapsed = { SystemClock.uptimeMillis() - started }
        try {
            DeviceCache.uiAutomation.waitForIdle(A11Y_IDLE_MS, capMs)
        } catch (_: TimeoutException) {
            // Events never stopped within the cap (an animation that reports itself): frames decide.
        } catch (e: Exception) {
            debugLog("StableObserver: waitForIdle failed: ${e.message}")
        }
        var last: Bitmap? = null
        var lastThumb: IntArray? = null
        var polls = 0
        var stable = false
        try {
            while (true) {
                if (cancelled()) break
                val frame = DeviceActions.takeScreenshotWithRetry() ?: break
                val thumb = thumbnail(frame)
                polls++
                val previous = lastThumb
                last?.recycle()
                last = frame
                lastThumb = thumb
                if (previous != null && same(previous, thumb)) {
                    stable = true
                    break
                }
                if (elapsed() + pollMs > capMs) break
                SystemClock.sleep(pollMs)
            }
            val waitedMs = elapsed()
            val settled = last ?: throw IllegalStateException("screenshot capture returned nothing")
            val screenshot = DeviceActions.encodeScreenshot(settled, quality)
            val treeStarted = SystemClock.uptimeMillis()
            val hierarchy = AccessibilityStreamer.getHierarchyForStreamingRefreshed(screenWidth, screenHeight, waitForIdle = false)
            return Result(screenshot, hierarchy, stable, waitedMs, polls, SystemClock.uptimeMillis() - treeStarted)
        } finally {
            last?.recycle()
        }
    }
}
