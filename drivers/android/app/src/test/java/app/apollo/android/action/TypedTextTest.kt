// Written for apollo-run (Apache-2.0).

package app.apollo.android.action

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class TypedTextTest {
    private val email = "qa@example.com"

    private fun read(actual: String, expected: String = email, maxLength: Int = -1) = typedText(actual, expected, maxLength)

    /**
     * A field that reads [reads] in turn after the keys: the first is what the typing before the check
     * left, each next one what another [type] leaves. What is done to it is recorded in [done].
     */
    private class FakeField(vararg reads: String?, override val maxLength: Int = -1, val refuses: Boolean = false) : TypedField {
        private val left = ArrayDeque(reads.toList())
        val done = mutableListOf<String>()
        val logged = mutableListOf<String>()

        override fun read(expected: String): String? = left.removeFirst()
        override fun set(text: String): Boolean {
            done.add("set $text")
            return !refuses
        }

        override fun type(text: String) { done.add("type $text") }

        fun check(expected: String) = checkTypedText(this, expected) { logged.add(it) }
    }

    @Test
    fun theWholeText() {
        assertEquals(TypedText.WHOLE, read(email))
    }

    @Test
    fun aKeyLostInTheMiddle() {
        assertEquals(TypedText.GAPPED, read("q@example.com"))
    }

    @Test
    fun keysLostInSeveralPlaces() {
        assertEquals(TypedText.GAPPED, read("a@exmple.co"))
    }

    @Test
    fun aLostEnd() {
        assertEquals(TypedText.CUT_OFF, read("qa@exam"))
    }

    @Test
    fun keysOutOfOrder() {
        assertEquals(TypedText.REORDERED, read("qxa@eample.com"))
    }

    @Test
    fun cutOffByTheFieldsLimit() {
        assertEquals(TypedText.TOO_LONG, read("123456", "1234567890", maxLength = 6))
    }

    @Test
    fun aKeyLostBelowTheFieldsLimit() {
        assertEquals(TypedText.GAPPED, read("12456", "123456", maxLength = 6))
    }

    @Test
    fun theAppsOwnChanges() {
        // A formatter that adds characters, one that changes them, and a field that cleared itself.
        assertEquals(TypedText.CHANGED, read("(555) 123", "555123"))
        assertEquals(TypedText.CHANGED, read("QA@EXAMPLE.COM"))
        assertEquals(TypedText.CHANGED, read(""))
    }

    @Test
    fun aLostKeyIsTypedAgain() {
        val field = FakeField("q@example.com", email)
        field.check(email)
        assertEquals(listOf("set ", "type $email"), field.done)
    }

    @Test
    fun keysLostTwiceAreSet() {
        val field = FakeField("q@example.com", "qa@exmple.com")
        field.check(email)
        assertEquals(listOf("set ", "type $email", "set $email"), field.done)
    }

    @Test
    fun aFieldThatCannotBeClearedIsNotTypedIntoAgain() {
        val field = FakeField("q@example.com", refuses = true)
        field.check(email)
        assertEquals(listOf("set "), field.done)
    }

    @Test
    fun charactersTheFieldRefusesStayRefused() {
        // android:digits without "a": setting the text would put in what no user can type.
        val field = FakeField("q@exmple.com", "q@exmple.com")
        field.check(email)
        assertEquals(listOf("set ", "type $email"), field.done)
    }

    @Test
    fun aMissingEndOrAWrongOrderIsSetAtOnce() {
        for (actual in listOf("qa@exam", "qxa@eample.com")) {
            val field = FakeField(actual)
            field.check(email)
            assertEquals(listOf("set $email"), field.done)
        }
    }

    @Test
    fun nothingIsDoneWhenWholeFormattedOrNotCheckable() {
        for (actual in listOf(email, "QA@EXAMPLE.COM", null)) {
            val field = FakeField(actual)
            field.check(email)
            assertTrue(field.done.isEmpty())
        }
    }

    @Test
    fun aLengthLimitFailsWithCountsOnly() {
        val field = FakeField("123456", maxLength = 6)
        val error = assertThrows(IllegalStateException::class.java) { field.check("1234567890") }
        assertEquals("the field kept only the first 6 of the 10 characters typed (it allows 6)", error.message)
        assertTrue(field.done.isEmpty())
    }

    @Test
    fun theTextIsNeverLogged() {
        val field = FakeField("s3cret-wrd", "s3cret-pssword")
        field.check("s3cret-password")
        assertTrue(field.logged.isNotEmpty())
        assertFalse(field.logged.any { "s3cr" in it })
    }
}
