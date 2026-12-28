package app.apollo.android.action

import org.junit.Assert.assertEquals
import org.junit.Assert.assertThrows
import org.junit.Test

class LaunchExtraTest {
    @Test
    fun eachTypeBecomesItsExtra() {
        assertEquals("qa example", launchExtra("user", "String", "qa example"))
        assertEquals("", launchExtra("user", "String", ""))
        assertEquals(true, launchExtra("on", "Boolean", "TRUE"))
        assertEquals(false, launchExtra("on", "Boolean", "false"))
        assertEquals(42, launchExtra("count", "Integer", "42"))
        assertEquals(1.5, launchExtra("ratio", "Decimal", "1.5"))
    }

    @Test
    fun anUnsupportedTypeIsNamed() {
        val error = assertThrows(IllegalArgumentException::class.java) { launchExtra("user", "string", "qa") }
        assertEquals("launch argument \"user\" has the unsupported type \"string\"", error.message)
    }

    @Test
    fun aValueThatIsNotItsTypeFailsWithoutShowingIt() {
        for ((type, value) in listOf("Boolean" to "yes", "Integer" to "s3cret", "Decimal" to "NaN")) {
            val error = assertThrows(IllegalArgumentException::class.java) { launchExtra("key", type, value) }
            assertEquals("launch argument \"key\" is not a valid $type", error.message)
        }
    }
}
