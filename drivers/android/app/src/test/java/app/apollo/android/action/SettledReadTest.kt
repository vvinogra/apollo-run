// Written for apollo-run (Apache-2.0).

package app.apollo.android.action

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class SettledReadTest {
    /**
     * A display on a fake clock. [pixels] and [tree] give what each shows at a time, [events] the times
     * of the accessibility events. Capturing takes 40 ms, reading the tree 60 ms and encoding 80 ms.
     */
    private class FakeScreen(
        val pixels: (Long) -> String,
        val tree: (Long) -> String = pixels,
        val events: List<Long> = emptyList(),
        val cancelAt: Long = Long.MAX_VALUE,
        val captures: Boolean = true,
    ) : SettledScreen<FakeScreen.Frame, String, String> {
        class Frame(val shows: String, var released: Boolean = false)

        var clock = 0L
        val frames = mutableListOf<Frame>()

        private fun lastEvent() = events.filter { it <= clock }.maxOrNull() ?: -1_000_000L
        override fun now() = clock
        override fun sleep(ms: Long) { clock += ms }
        override fun cancelled() = clock >= cancelAt
        override fun waitForIdle(idleMs: Long, timeoutMs: Long): Boolean {
            val end = clock + timeoutMs
            while (clock - lastEvent() < idleMs) {
                if (clock >= end) return false
                clock++
            }
            return true
        }
        override fun quietSince(since: Long) = lastEvent() < since
        override fun capture(): Frame? {
            if (!captures) return null
            val frame = Frame(pixels(clock))
            clock += 40
            frames += frame
            return frame
        }
        override fun same(a: Frame, b: Frame): Boolean {
            check(!a.released && !b.released) { "compared a released frame" }
            return a.shows == b.shows
        }
        override fun release(frame: Frame) {
            check(!frame.released) { "released twice" }
            frame.released = true
        }
        override fun readTree(): String = tree(clock).also { clock += 60 }
        override fun encode(frame: Frame): String {
            check(!frame.released) { "encoded a released frame" }
            clock += 80
            return frame.shows
        }
    }

    private fun observe(screen: FakeScreen, capMs: Long = 5_000, pollMs: Long = 100): SettledRead.Result<String, String> {
        val result = SettledRead(screen).run(pollMs, capMs)
        assertTrue("every frame is released", screen.frames.all { it.released })
        return result
    }

    private fun switchAt(at: Long): (Long) -> String = { if (it < at) "old" else "new" }

    @Test
    fun aStillScreenSettlesWithTwoFrames() {
        val r = observe(FakeScreen({ "home" }))
        assertTrue(r.stable)
        assertEquals("home", r.screenshot)
        assertEquals("home", r.tree)
        assertEquals(2, r.polls)
        assertEquals(60, r.treeMs)
    }

    @Test
    fun aScreenThatOpensAtAnyMomentIsNeverMixedWithTheOldOne() {
        // The new screen's elements are there up to 150 ms before it is drawn, and an event says so.
        for (at in 0L..600L step 10) for (drawDelay in listOf(0L, 50L, 150L)) {
            val r = observe(FakeScreen(switchAt(at + drawDelay), switchAt(at), listOf(at, at + drawDelay)))
            assertTrue("stable, opened at $at", r.stable)
            assertEquals("opened at $at, drawn $drawDelay ms later", r.tree, r.screenshot)
        }
    }

    @Test
    fun aScreenThatOpensWhileTheScreenshotIsEncodedIsReadAgain() {
        // Both frames and the tree are from before 180 ms; encoding runs until 260 ms.
        val r = observe(FakeScreen(switchAt(200), events = listOf(200)))
        assertEquals("new", r.screenshot)
        assertEquals("new", r.tree)
    }

    @Test
    fun aChangeWithoutEventsIsSeenInTheFrames() {
        for (at in 0L..150L step 10) {
            val r = observe(FakeScreen(switchAt(at)))
            assertEquals("changed at $at", r.tree, r.screenshot)
        }
    }

    @Test
    fun aScreenThatReportsSmallUpdatesAllTheTimeStillSettles() {
        for (every in listOf(50L, 250L, 1_000L)) {
            val screen = FakeScreen({ "clock" }, events = (0L..60_000L step every).toList())
            val r = observe(screen)
            assertTrue("events every $every ms", r.stable)
            assertTrue("events every $every ms took ${screen.clock} ms", screen.clock < 5_500)
        }
    }

    @Test
    fun aScreenThatNeverStopsChangingEndsAtTheCap() {
        val screen = FakeScreen({ "frame $it" })
        val r = observe(screen, capMs = 1_000)
        assertFalse(r.stable)
        assertTrue("took ${screen.clock} ms", screen.clock < 1_500)
    }

    @Test
    fun aPollLongerThanTheCapDoesNotCarryTheWaitPastIt() {
        for (pixels in listOf<(Long) -> String>({ "home" }, { "frame $it" })) {
            val screen = FakeScreen(pixels)
            observe(screen, capMs = 1_000, pollMs = 60_000)
            assertTrue("took ${screen.clock} ms", screen.clock < 1_500)
        }
    }

    @Test
    fun aChangingScreenIsNotSettledByFramesTakenBackToBack() {
        // Events never pause, so the first idle wait uses up the cap and the frames alone decide.
        for (phase in 0L until 130L step 10) {
            val screen = FakeScreen({ "step ${(it + phase) / 130}" }, events = (0L..60_000L step 50).toList())
            assertFalse("stable at phase $phase", observe(screen, capMs = 1_000).stable)
        }
    }

    @Test
    fun aCancelledCallStopsEarly() {
        val screen = FakeScreen({ "frame $it" }, cancelAt = 300)
        assertFalse(observe(screen).stable)
        assertTrue("took ${screen.clock} ms", screen.clock < 700)
    }

    @Test
    fun noFrameAtAllIsAnError() {
        assertThrows(IllegalStateException::class.java) { SettledRead(FakeScreen({ "x" }, captures = false)).run(100, 1_000) }
    }
}
