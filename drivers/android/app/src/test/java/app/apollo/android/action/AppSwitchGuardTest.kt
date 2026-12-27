// Written for apollo-run (Apache-2.0).

package app.apollo.android.action

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class AppSwitchGuardTest {
    private var clock = 10_000L
    private val guard = AppSwitchGuard({ clock }, { clock += it })

    /** How long input of [inputMs] waits when it starts [after] ms after a Home key that took [keyMs]. */
    private fun wait(after: Long, inputMs: Long, keyMs: Long = 0): Long {
        guard.homeKey { clock += keyMs }
        clock += after
        val start = clock
        guard.beforeInput(inputMs)
        return clock - start
    }

    @Test
    fun `input never waits when no Home key was pressed`() {
        guard.beforeInput(AppSwitchGuard.ANY_LENGTH)
        assertEquals(10_000L, clock)
    }

    @Test
    fun `a swipe right after Home waits until the deadline has passed`() {
        assertEquals(600L, wait(after = 0, inputMs = 400 + 200))
        assertEquals(480L, wait(after = 120, inputMs = 400))
    }

    @Test
    fun `input that ends before the deadline does not wait`() {
        assertEquals(0L, wait(after = 80, inputMs = 100))
    }

    @Test
    fun `input that starts at the deadline waits for the margin`() {
        assertEquals(100L, wait(after = 500, inputMs = 50))
    }

    @Test
    fun `input after the deadline does not wait`() {
        assertEquals(0L, wait(after = 600, inputMs = AppSwitchGuard.ANY_LENGTH))
    }

    @Test
    fun `a slow key press counts from its start and its end`() {
        // The key may have been released at any moment of the 200 ms, so the deadline comes 500 to 700 ms after the start.
        assertEquals(600L, wait(after = 0, inputMs = 300, keyMs = 200))
        assertEquals(0L, wait(after = 0, inputMs = 299, keyMs = 200))
    }

    @Test
    fun `a Home key that throws still counts`() {
        assertThrows(IllegalStateException::class.java) { guard.homeKey { error("refused") } }
        guard.beforeInput(600)
        assertEquals(10_600L, clock)
    }
}
