package app.apollo.android.action

import org.junit.Assert.assertEquals
import org.junit.Assert.assertTrue
import org.junit.Test
import java.io.File

class IdleTimeoutTest {
    /**
     * UiAutomator has one limit on its waits for a quiet screen, for the whole process. A call that
     * sets it for its own read sets it for the reads beside it too: two settle waits at once could
     * each get the other's limit. The code that needs a limit passes it to the wait it makes.
     */
    @Test
    fun nothingInTheDriverSetsTheProcessWideIdleTimeout() {
        val sources = File("src/androidTest/java").walk().filter { it.extension == "kt" }.toList()
        assertTrue("no sources under src/androidTest/java", sources.isNotEmpty())
        val sets = Regex("""setWaitForIdleTimeout|waitForIdleTimeout\s*=[^=]""")
        assertEquals(emptyList<String>(), sources.filter { sets.containsMatchIn(it.readText()) }.map { it.name })
    }
}
