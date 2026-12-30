// Written for apollo-run (Apache-2.0).

package app.apollo.android.action

import kotlin.concurrent.thread
import kotlin.math.max
import kotlin.math.min

/**
 * The screen as [SettledRead] sees it. StableObserver implements it with UiAutomation; the unit tests
 * implement it with a script. [F] is a captured frame, [T] the element tree, [S] the encoded screenshot.
 */
interface SettledScreen<F : Any, T, S> {
    /** Milliseconds on the clock that accessibility events are stamped with. */
    fun now(): Long
    fun sleep(ms: Long)
    fun cancelled(): Boolean

    /** Waits until no accessibility event came for [idleMs]; false when that did not happen in [timeoutMs]. */
    fun waitForIdle(idleMs: Long, timeoutMs: Long): Boolean

    /** Whether no accessibility event came since [since]. Must answer within [limitMs]. */
    fun quietSince(since: Long, limitMs: Long): Boolean

    /** The current frame, or null when it could not be captured. */
    fun capture(): F?
    fun same(a: F, b: F): Boolean
    fun release(frame: F)

    /** Reads the elements. It may wait for a quiet screen first, but no longer than [maxWaitMs]. */
    fun readTree(maxWaitMs: Long): T
    fun encode(frame: F): S
}

/**
 * The answer of [ask], or false when it has none within [limitMs].
 *
 * UiAutomation.waitForIdle looks at its global timeout only between sleeps, and each sleep lasts the
 * idle time still missing. Asked whether the screen has been quiet since a while ago, it can so sleep
 * for as long as that is ago, whatever its timeout says. The interrupt ends that sleep; the call then
 * sees that its timeout is over and returns.
 */
fun answerWithin(limitMs: Long, ask: () -> Boolean): Boolean {
    var answer = false
    val asking = thread(isDaemon = true, name = "quiet-check") { answer = ask() }
    asking.join(limitMs)
    if (asking.isAlive) {
        asking.interrupt()
        return false
    }
    return answer
}

/**
 * Waits for the screen to settle and reads a screenshot and an element tree that show the same screen.
 *
 * The tree is read between two frames. The pair counts only when both frames match and no accessibility
 * event arrived from the first frame until the screenshot was encoded. Frames alone are not enough: a
 * screen that opens slowly leaves the old one unchanged on the display for a while, and its elements can
 * be in the tree before it is drawn.
 */
class SettledRead<F : Any, T, S>(private val screen: SettledScreen<F, T, S>) {
    class Result<T, S>(
        val screenshot: S,
        val tree: T,
        val stable: Boolean,
        /** Time spent settling, without the last read of the tree. */
        val waitedMs: Long,
        val polls: Int,
        val treeMs: Long,
    )

    /** Throws when no frame could be captured at all. The settling ends at [capMs] with `stable: false`. */
    fun run(pollMs: Long, capMs: Long): Result<T, S> {
        val started = screen.now()
        val elapsed = { screen.now() - started }
        val treeWait = { max(capMs - elapsed(), MIN_TREE_WAIT_MS) }
        // Patient: the answer may be waited for, with what the cap leaves beyond a second for another pair.
        val quiet = { since: Long, patient: Boolean ->
            val spare = if (patient) capMs - elapsed() - RETRY_RESERVE_MS else 0
            screen.quietSince(since, max(spare, MIN_QUIET_ANSWER_MS))
        }
        // False once events never stopped (an animation that reports itself): then frames alone decide.
        var useEvents = screen.waitForIdle(IDLE_MS, capMs)
        var rejectedByEvents = 0
        var polls = 0
        var held: F? = null
        var heldSince = 0L
        try {
            while (!screen.cancelled()) {
                val first = held ?: run {
                    heldSince = screen.now()
                    screen.capture()?.also { held = it; polls++ }
                } ?: break
                val firstTaken = screen.now()
                val tree = screen.readTree(treeWait())
                val treeMs = screen.now() - firstTaken
                // No longer than the time left, so a long poll does not carry the wait past the cap. But
                // not nothing once that is used up: two frames taken back to back match while changing.
                val pause = min(pollMs - treeMs, max(capMs - elapsed(), MIN_PAUSE_MS))
                if (pause > 0) screen.sleep(pause)

                val secondSince = screen.now()
                val second = screen.capture() ?: break
                polls++
                val matches = try {
                    screen.same(first, second)
                } finally {
                    held = second
                    screen.release(first)
                }
                // Only the first matching pair that events spoil is waited for. A screen that repaints in
                // steps, or reports small updates all the time, would use up the cap the same way again. Both
                // questions about that pair wait: with one wait, more screens drawn late slip through.
                val patient = matches && rejectedByEvents == 0
                if (matches) {
                    val screenshot = screen.encode(second)
                    // Matching frames with an event in every round are a screen that keeps reporting
                    // small updates, such as a clock: after a few rounds the frames are proof enough.
                    if (!useEvents || rejectedByEvents >= MAX_EVENT_REJECTIONS || quiet(heldSince, patient)) {
                        return Result(screenshot, tree, true, elapsed() - treeMs, polls, treeMs)
                    }
                    rejectedByEvents++
                }
                val changing = useEvents && !quiet(heldSince, patient)
                heldSince = secondSince
                val left = capMs - elapsed()
                if (left < pollMs) break
                if (changing) {
                    useEvents = screen.waitForIdle(IDLE_MS, min(left, REIDLE_CAP_MS))
                    // That frame is from before the wait: start the next pair with a new one.
                    screen.release(second)
                    held = null
                }
            }
            // Not settled: the newest frame, and the tree as it is now.
            val last = held ?: screen.capture()?.also { held = it; polls++ }
                ?: throw IllegalStateException("screenshot capture returned nothing")
            val waitedMs = elapsed()
            val screenshot = screen.encode(last)
            val treeStarted = screen.now()
            // Nothing is promised about this pair, so its tree read waits for a quiet screen no longer than
            // the cap leaves: a single reading has no time to settle, and its caller gives it about a second.
            val tree = screen.readTree(max(capMs - elapsed(), 0))
            return Result(screenshot, tree, false, waitedMs, polls, screen.now() - treeStarted)
        } finally {
            held?.let { screen.release(it) }
        }
    }

    companion object {
        const val IDLE_MS = 200L
        const val MAX_EVENT_REJECTIONS = 3
        const val MIN_PAUSE_MS = 100L

        /**
         * What a tree read between two frames may always wait for a quiet screen, even with the cap
         * used up: the quiet UiAutomator asks for. With none, both frames can fall between a new
         * screen's last event and its drawing, and the old screen is returned as settled next to the
         * new elements.
         */
        const val MIN_TREE_WAIT_MS = 500L

        /**
         * What a quiet check is given to answer. When something did come, the check takes as long as it
         * came after the moment asked about, and a screen that is drawn late is drawn in that time.
         */
        const val MIN_QUIET_ANSWER_MS = 100L

        /**
         * What a patient quiet check leaves of the cap for the pair after it: an idle wait, two frames
         * and a tree read. With a cap of about a second, as at the end of an assertion, none is patient.
         */
        const val RETRY_RESERVE_MS = 1_000L

        /** Limit of a repeated idle wait, so a screen that starts animating does not use up the whole cap. */
        const val REIDLE_CAP_MS = 1_000L
    }
}
