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
    private class FakeField(
        vararg reads: String?,
        override val maxLength: Int = -1,
        /** Which texts the field refuses to have set. */
        val refuses: (String) -> Boolean = { false },
        /** What the field reads once emptied: something it puts back, or null when focus moved away. */
        val emptied: String? = "",
    ) : TypedField {
        private val left = ArrayDeque(reads.toList())
        val done = mutableListOf<String>()
        val logged = mutableListOf<String>()

        // Read for "" only after emptying the field.
        override fun read(expected: String): String? = if (expected.isEmpty()) emptied else left.removeFirst()

        override fun set(text: String): Boolean {
            done.add("set $text")
            return !refuses(text)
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
        val field = FakeField("q@example.com", "qa@exmple.com", email)
        field.check(email)
        assertEquals(listOf("set ", "type $email", "set $email"), field.done)
    }

    @Test
    fun aFieldThatCannotBeClearedFails() {
        val field = FakeField("q@example.com", refuses = { true })
        val error = assertThrows(IllegalStateException::class.java) { field.check(email) }
        assertEquals("13 of the 14 characters arrived, and the field refused to be cleared to type again", error.message)
        assertEquals(listOf("set "), field.done)
    }

    @Test
    fun aFieldThatPutsSomethingBackIsSetNotTypedOnTop() {
        // A default such as "1" returns when the field is emptied: keys would be typed around it.
        val field = FakeField("q@example.com", email, emptied = "1")
        field.check(email)
        assertEquals(listOf("set ", "set $email"), field.done)
    }

    @Test
    fun aClearThatChangedNothingFails() {
        // The field says yes to every set and keeps what it had.
        val field = FakeField("q@example.com", "q@example.com", emptied = "q@example.com")
        val error = assertThrows(IllegalStateException::class.java) { field.check(email) }
        assertEquals("13 of the 14 characters arrived, and the field did not take a change", error.message)
        assertEquals(listOf("set ", "set $email"), field.done)
    }

    @Test
    fun anEmptyFieldReadsItsHintBeforeApi26() {
        assertTrue(readsAsEmpty("Amount", before = "Amount", tellsHint = false))
        assertTrue(readsAsEmpty("", before = "Amount", tellsHint = false))
        // Something else is a value the field put back, and from API 26 a hint already reads as "".
        assertFalse(readsAsEmpty("x", before = "Amount", tellsHint = false))
        assertFalse(readsAsEmpty("x", before = "x", tellsHint = true))
    }

    @Test
    fun charactersTheFieldRefusesStayRefused() {
        // android:digits without "a": setting the text would put in what no user can type.
        val field = FakeField("q@exmple.com", "q@exmple.com")
        field.check(email)
        assertEquals(listOf("set ", "type $email"), field.done)
    }

    @Test
    fun aWrongOrderIsSetAtOnce() {
        val field = FakeField("qxa@eample.com", email)
        field.check(email)
        assertEquals(listOf("set $email"), field.done)
    }

    @Test
    fun aLostEndIsTypedAgain() {
        val field = FakeField("qa@exam", email)
        field.check(email)
        assertEquals(listOf("set ", "type $email"), field.done)
    }

    @Test
    fun charactersRefusedAtTheEndStayRefused() {
        val field = FakeField("123", "123")
        field.check("123abc")
        assertEquals(listOf("set ", "type 123abc"), field.done)
    }

    @Test
    fun nothingIsTypedOnceFocusHasMoved() {
        val field = FakeField("q@example.com", emptied = null)
        val error = assertThrows(IllegalStateException::class.java) { field.check(email) }
        assertEquals("13 of the 14 characters arrived, and emptying the field to type again moved focus", error.message)
        assertEquals(listOf("set "), field.done)
    }

    @Test
    fun aLengthLimitMetOnTheSecondTryFails() {
        // The first try lost "2", so what the limit cut was not the start of the text.
        val field = FakeField("134567", "123456", maxLength = 6)
        val error = assertThrows(IllegalStateException::class.java) { field.check("1234567890") }
        assertEquals("the field kept only the first 6 of the 10 characters typed (it allows 6)", error.message)
        assertEquals(listOf("set ", "type 1234567890"), field.done)
    }

    @Test
    fun aSecondTryTheAppFormatsIsLeftAlone() {
        val field = FakeField("55123", "(555) 123")
        field.check("555123")
        assertEquals(listOf("set ", "type 555123"), field.done)
    }

    @Test
    fun aSecondTryThatLosesEverythingIsSet() {
        val field = FakeField("q@example.com", "", email)
        field.check(email)
        assertEquals(listOf("set ", "type $email", "set $email"), field.done)
    }

    @Test
    fun aTextThatCannotBeSetFails() {
        val field = FakeField("qxa@eample.com", refuses = { it == email })
        assertThrows(IllegalStateException::class.java) { field.check(email) }
    }

    @Test
    fun aSetThatIsIgnoredFails() {
        // The field says yes and keeps what it had: after keys out of order, lost twice, or around a default.
        for (field in listOf(
            FakeField("qxa@eample.com", "qxa@eample.com"),
            FakeField("q@example.com", "qa@exmple.com", "qa@exmple.com"),
            FakeField("q@example.com", "1", emptied = "1"),
        )) {
            val error = assertThrows(IllegalStateException::class.java) { field.check(email) }
            assertTrue(error.message, error.message!!.endsWith("characters arrived as typed, and the field did not take a change"))
        }
    }

    @Test
    fun aSetTextTheLimitCutsFails() {
        val cut = "the field kept only the first 6 of the 7 characters typed (it allows 6)"
        for (field in listOf(
            // A different key lost on each try, a default that comes back, a clear that changes nothing.
            FakeField("124567", "134567", "123456", maxLength = 6),
            FakeField("12457", "123456", maxLength = 6, emptied = "x"),
            FakeField("12457", "123456", maxLength = 6, emptied = "12457"),
        )) {
            assertEquals(cut, assertThrows(IllegalStateException::class.java) { field.check("1234567") }.message)
        }
    }

    @Test
    fun nothingIsReadBackOnceFocusMovesOnAfterTheSet() {
        FakeField("qxa@eample.com", null).check(email)
    }

    @Test
    fun whatTheAppMakesOfTheSetTextIsLeftAlone() {
        FakeField("qxa@eample.com", "QA@EXAMPLE.COM").check(email)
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
        val field = FakeField("s3cret-wrd", "s3cret-pssword", "s3cret-password")
        field.check("s3cret-password")
        assertTrue(field.logged.isNotEmpty())
        assertFalse(field.logged.any { "s3cr" in it })
    }
}
