// Written for apollo-run (Apache-2.0).

package app.apollo.android.action

/**
 * Keeps input away from the moment, 500 ms after a Home key, when Android may throw it away.
 *
 * When a Home key is released, Android's InputDispatcher notes a deadline 500 ms later. If that
 * deadline comes while input is waiting, it drops the next event ("Dropped event because of pending
 * overdue app switch") and cancels the gesture the event belongs to, even though the Home key was
 * handled long before. With no input waiting the deadline passes and nothing happens. So a swipe
 * that is still moving 500 ms after Home was sometimes refused.
 */
class AppSwitchGuard(private val now: () -> Long, private val sleep: (Long) -> Unit) {
    @Volatile private var keyFrom = NEVER
    @Volatile private var keyTo = NEVER

    /** Runs [press], which presses the Home key, and notes when it did. */
    fun <T> homeKey(press: () -> T): T {
        val from = now()
        try {
            return press()
        } finally {
            keyFrom = from
            keyTo = now()
        }
    }

    /**
     * Call right before injecting input that takes up to [inputMs]: waits until the deadline of the
     * last Home key has passed, but only when the input would still be going on when it comes.
     */
    fun beforeInput(inputMs: Long) {
        val at = now()
        val end = keyTo + DEADLINE_MS + MARGIN_MS
        if (at >= end || at + inputMs < keyFrom + DEADLINE_MS) return
        sleep(end - at)
    }

    companion object {
        /** InputDispatcher's APP_SWITCH_TIMEOUT. */
        const val DEADLINE_MS = 500L
        /** For the dispatcher to wake up and clear the deadline on a busy device. */
        const val MARGIN_MS = 100L
        /** Input whose length is not known: it always waits out a pending deadline. */
        const val ANY_LENGTH = 60_000L
        private const val NEVER = -1_000_000L
    }
}
