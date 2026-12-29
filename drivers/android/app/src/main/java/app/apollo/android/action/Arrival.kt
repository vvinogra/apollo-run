// Written for apollo-run (Apache-2.0).

package app.apollo.android.action

/**
 * What a key press, and the check that an app or the launcher has arrived, wait at most for a quiet
 * screen: the default cap of a settle wait, which is as long as the screen that led to the action was
 * waited for. UiAutomator's own wait lasts up to 10 s on a screen that is never idle.
 */
const val QUIET_BEFORE_ACTING_MS = 5_000L

/** How often [awaitArrival] looks again for what is not there yet. */
const val ARRIVAL_POLL_MS = 100L

/**
 * Waits up to [timeoutMs] until [isThere] holds, then for a quiet screen, and looks again: true only
 * for what showed and was still there. Looking waits for nothing, so a screen that is never idle is
 * found as soon as it shows.
 */
fun awaitArrival(
    timeoutMs: Long,
    now: () -> Long,
    sleep: (Long) -> Unit,
    waitForQuiet: (limitMs: Long) -> Unit,
    isThere: () -> Boolean,
): Boolean {
    val deadline = now() + timeoutMs
    while (true) {
        if (isThere()) {
            waitForQuiet(QUIET_BEFORE_ACTING_MS)
            if (isThere()) return true
        }
        if (now() >= deadline) return false
        sleep(ARRIVAL_POLL_MS)
    }
}
