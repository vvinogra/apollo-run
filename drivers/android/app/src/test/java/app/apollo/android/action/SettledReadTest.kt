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
     * With [treeWaitsForQuiet] a tree read first waits, as UiAutomator does, for 500 ms without an
     * event, as long as it is allowed to and 10 s at most.
     */
    private class FakeScreen(
        val pixels: (Long) -> String,
        val tree: (Long) -> String = pixels,
        val events: List<Long> = emptyList(),
        val cancelAt: Long = Long.MAX_VALUE,
        val captures: Boolean = true,
        val treeWaitsForQuiet: Boolean = false,
        val treeMs: Long = 60,
    ) : SettledScreen<FakeScreen.Frame, String, String> {
        class Frame(val shows: String, var released: Boolean = false)

        var clock = 0L
        val frames = mutableListOf<Frame>()
        val treeLimits = mutableListOf<Long>()
        /** When each quiet check was asked, and how long it was given to answer. */
        val quietLimits = mutableListOf<Pair<Long, Long>>()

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
        /**
         * As StableObserver asks UiAutomation: the answer comes at once when nothing came since, and
         * else after sleeping for as long as the last event came after [since], cut at the limit.
         */
        override fun quietSince(since: Long, limitMs: Long): Boolean {
            quietLimits += clock to limitMs
            val last = lastEvent()
            if (last < since) return true
            clock += minOf(last - since + 10, limitMs)
            return false
        }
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
        override fun readTree(maxWaitMs: Long): String {
            treeLimits += maxWaitMs
            if (treeWaitsForQuiet) waitForIdle(500, minOf(maxWaitMs, 10_000))
            return tree(clock).also { clock += treeMs }
        }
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
    fun aScreenThatNeverGoesQuietDoesNotHoldTheTreeReadsPastTheCap() {
        for (pixels in listOf<(Long) -> String>({ "home" }, { "frame $it" })) {
            val screen = FakeScreen(pixels, events = (0L..120_000L step 100).toList(), treeWaitsForQuiet = true)
            observe(screen, capMs = 5_000)
            // The read between the frames waits its half second; a last read does not wait.
            assertTrue("took ${screen.clock} ms", screen.clock < 6_500)
        }
    }

    @Test
    fun aScreenDrawnLateNearTheCapIsNotSettledWithTheOldPictureAndTheNewElements() {
        // Events until just before the cap, when the new screen's elements are there; drawn 400 ms later.
        for (cap in listOf(1_000L, 5_000L)) {
            val last = cap - 100
            val screen = FakeScreen(switchAt(last + 400), switchAt(last), (0L..last step 100).toList(), treeWaitsForQuiet = true)
            val r = observe(screen, capMs = cap)
            assertTrue("cap $cap: stable with screenshot ${r.screenshot} and tree ${r.tree}", !r.stable || r.screenshot == r.tree)
        }
    }

    @Test
    fun aScreenDrawnAfterABurstOfEventsIsNotSettledWithTheOldPictureAndTheNewElements() {
        // A tap's events end at 170 ms, the new screen's elements are there from the first one, and it
        // is drawn at 740 ms: later than the half second that is promised. Asking whether anything came
        // since the first frame takes as long as the last event came after it, and in that time it is
        // drawn.
        val events = listOf(50L, 80, 110, 140, 170)
        val r = observe(FakeScreen(switchAt(740), switchAt(50), events, treeWaitsForQuiet = true))
        assertTrue(r.stable)
        assertEquals("new", r.screenshot)
        assertEquals("new", r.tree)
    }

    @Test
    fun aSingleReadingOfAChangingScreenTakesLessThanASecond() {
        // The last look of a failing assertion: no time to settle, and it is given one second in all.
        val screen = FakeScreen({ "frame $it" }, events = (0L..60_000L step 100).toList(), treeWaitsForQuiet = true)
        assertFalse(observe(screen, capMs = 1).stable)
        assertTrue("took ${screen.clock} ms", screen.clock < 1_000)
    }

    @Test
    fun onlyTheFirstMatchingPairIsAskedAboutForLonger() {
        // A tap's burst: the first pair matches and events came since it. With a second to spare in
        // the cap that pair is asked about for longer; every other question gets its 100 ms.
        for ((cap, patient) in listOf(5_000L to true, 1_000L to false)) {
            val events = listOf(50L, 80, 110, 140, 170)
            val screen = FakeScreen(switchAt(740), switchAt(50), events, treeWaitsForQuiet = true)
            observe(screen, capMs = cap)
            val asked = screen.quietLimits
            assertEquals("cap $cap: $asked", patient, asked.first().second > 100)
            for ((at, limit) in asked) assertTrue("asked at $at of $cap: $limit", limit == 100L || limit == cap - at - 1_000)
            assertEquals("cap $cap: $asked", 100L, asked.last().second)
        }
    }

    @Test
    fun aScreenThatRepaintsAndThenStopsStillSettles() {
        // Eleven repaints, the last one about 2.6 s in, as a screen that loads in steps draws.
        for (phase in 0L until 245L step 5) {
            val repaints = (0 until 11).map { phase + it * 245L }
            val shows: (Long) -> String = { t -> "paint ${repaints.count { it <= t }}" }
            val screen = FakeScreen(shows, events = repaints, treeWaitsForQuiet = true, treeMs = 150)
            assertTrue("first repaint at $phase", observe(screen).stable)
        }
    }

    @Test
    fun updatesMoreThanHalfASecondApartDoNotKeepAStillScreenUnsettled() {
        for (period in 510L..1_000L step 10) for (phase in 0L until period step 50) {
            val events = (phase..12_000L step period).toList()
            val screen = FakeScreen({ "still" }, events = events, treeWaitsForQuiet = true, treeMs = 250)
            assertTrue("every $period ms from $phase", observe(screen).stable)
        }
    }

    @Test
    fun aTreeReadMayWaitForAsLongAsTheCapLeaves() {
        val screen = FakeScreen({ "home" }, events = listOf(0L), treeWaitsForQuiet = true)
        assertTrue(observe(screen, capMs = 5_000).stable)
        // The first idle wait took 200 ms and the frame 40; the read then waited for its 500 ms of quiet.
        assertEquals(listOf(4_760L), screen.treeLimits)
        assertEquals("home", screen.tree(screen.clock))
    }

    /** UiAutomation.waitForIdle as Android runs it: the timeout is looked at only between sleeps. */
    private fun androidWaitForIdle(lastEvent: Long, idleMs: Long, timeoutMs: Long): Boolean {
        val started = System.currentTimeMillis()
        while (System.currentTimeMillis() - started < timeoutMs) {
            val missing = idleMs - (System.currentTimeMillis() - lastEvent)
            if (missing <= 0) return true
            try {
                Thread.sleep(missing)
            } catch (_: InterruptedException) {
                // Android ignores it too.
            }
        }
        return false
    }

    @Test
    fun aQuietCheckThatSleepsPastItsTimeoutIsNotWaitedFor() {
        // An event a moment ago, and the question whether it was quiet for the last 30 s.
        val started = System.currentTimeMillis()
        var asking: Thread? = null
        val quiet = answerWithin(1_000) {
            asking = Thread.currentThread()
            androidWaitForIdle(started, idleMs = 30_000, timeoutMs = 10)
        }
        assertFalse(quiet)
        assertTrue("answered after ${System.currentTimeMillis() - started} ms", System.currentTimeMillis() - started < 10_000)
        asking!!.join(10_000)
        assertFalse("the interrupted check ends", asking!!.isAlive)
    }

    @Test
    fun aQuietScreenIsReportedAsQuiet() {
        val lastEvent = System.currentTimeMillis() - 60_000
        assertTrue(answerWithin(10_000) { androidWaitForIdle(lastEvent, idleMs = 30_000, timeoutMs = 10) })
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
