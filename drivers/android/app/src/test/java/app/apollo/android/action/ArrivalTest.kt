// Written for apollo-run (Apache-2.0).

package app.apollo.android.action

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertTrue
import org.junit.Test

class ArrivalTest {
    /** A screen on a clock: what is looked for is on it while [there] holds, and it is quiet from [quietAt] on. */
    private class FakeScreen(val there: (Long) -> Boolean, val quietAt: Long = 0) {
        var clock = 0L
        val quietLimits = mutableListOf<Long>()

        fun arrives(timeoutMs: Long = 10_000) = awaitArrival(
            timeoutMs,
            now = { clock },
            sleep = { clock += it },
            waitForQuiet = { limit ->
                quietLimits += limit
                clock += minOf(limit, maxOf(0, quietAt - clock))
            },
            isThere = { there(clock) },
        )
    }

    @Test
    fun whatIsThereOnAScreenThatIsNeverIdleIsReportedAfterFiveSeconds() {
        val screen = FakeScreen({ true }, quietAt = Long.MAX_VALUE)
        assertTrue(screen.arrives())
        assertEquals(5_000L, screen.clock)
        assertEquals(listOf(5_000L), screen.quietLimits)
    }

    @Test
    fun aScreenThatGoesQuietIsReportedThen() {
        val screen = FakeScreen({ true }, quietAt = 1_300)
        assertTrue(screen.arrives())
        assertEquals(1_300L, screen.clock)
    }

    @Test
    fun nothingIsReportedBeforeItIsThere() {
        val screen = FakeScreen({ it >= 9_000 }, quietAt = Long.MAX_VALUE)
        assertTrue(screen.arrives())
        assertEquals(14_000L, screen.clock)
    }

    @Test
    fun whatNeverShowsIsNotReported() {
        val screen = FakeScreen({ false })
        assertFalse(screen.arrives(timeoutMs = 3_000))
        assertEquals(3_000L, screen.clock)
        assertEquals(emptyList<Long>(), screen.quietLimits)
    }

    @Test
    fun whatGoesAgainWhileTheScreenSettlesIsNotReported() {
        // An app that shows and crashes a second later.
        val screen = FakeScreen({ it < 1_000 }, quietAt = 2_000)
        assertFalse(screen.arrives(timeoutMs = 3_000))
    }

    @Test
    fun whatComesBackIsReported() {
        val screen = FakeScreen({ it < 500 || it >= 4_000 }, quietAt = 1_000)
        assertTrue(screen.arrives())
        assertEquals(4_000L, screen.clock)
    }
}
