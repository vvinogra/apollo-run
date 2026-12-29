// Written for apollo-run (Apache-2.0).

package app.apollo.android.action

import org.junit.Assert.assertEquals
import org.junit.Assert.assertFalse
import org.junit.Assert.assertThrows
import org.junit.Assert.assertTrue
import org.junit.Test

class TypedTextTest {
    private val email = "qa@example.com"

    private val unchanged = " as far as it reads, although they were typed twice: it may hold them twice, so look at it before typing again"

    private fun read(actual: String, expected: String = email, maxLength: Int = -1) = typedText(actual, expected, maxLength)

    /**
     * A field holding [text], the cursor after [from] and the selection up to [to]. Of each typing it
     * takes what [typings] says, in turn, the last one for any typing after it; with none, all of it.
     * What is done to it is recorded in [done].
     */
    private class FakeField(
        vararg typings: String,
        var text: String = "",
        var from: Int = text.length,
        var to: Int = from,
        override val maxLength: Int = -1,
        override val masked: Boolean = false,
        override val tellsHint: Boolean = true,
        /** What the field reads while empty: a hint before API 26, or a placeholder that reads as text. */
        val hint: String = "",
        /** Which texts the field refuses to have set. */
        val refuses: (String) -> Boolean = { false },
        /** What the field holds after it was set to a text, although it said yes. */
        val onSet: (String) -> String = { it },
        /** Which texts the field ignores being set to, saying yes. */
        val ignores: (String) -> Boolean = { false },
        /** What the app makes of the field once something was typed. */
        val onTyped: (String) -> String = { it },
        /** Whether focus moves away once the field is emptied, or once it is typed into. */
        val leavesWhenEmptied: Boolean = false,
        val leavesWhenTyped: Boolean = false,
        val selectable: Boolean = true,
        /** Whether the typed text shows only once the app is idle. */
        val late: Boolean = false,
        /** Whether a password field still shows its last character before anything is typed. */
        val showsLast: Boolean = false,
        /** The first typing shows only this many characters at once; the rest once the app is idle. */
        val slow: Int = 0,
        /** The first typing shows nothing; this many of its characters arrive ahead of the next typing's. */
        val stuck: Int = 0,
        /** A typing shows only as the next one is typed; the last one during a later wait for another text. */
        val behind: Boolean = false,
        /** What the app makes of a second typing a moment after it showed. */
        val afterwards: ((String) -> String)? = null,
    ) : TypedField {
        private var changedSince = false
        private var pending: String? = null
        private var queued = ""
        private var typed = 0
        private val left = ArrayDeque(typings.toList())
        private var coming: String? = null
        private var focused = true
        val done = mutableListOf<String>()
        val logged = mutableListOf<String>()

        override fun now(): String? = when {
            !focused -> null
            text.isEmpty() -> hint
            masked && showsLast && done.isEmpty() -> "•".repeat(text.length - 1) + text.last()
            masked -> "•".repeat(text.length)
            else -> text
        }

        override fun read(expected: String): String? {
            // As on a device, a wait ends at once when the field already reads what is expected.
            if (behind && typed > 1 && !reads(expected)) arriveAll()
            if (afterwards != null && !changedSince && typed > 1 && now() != expected) {
                changedSince = true
                text = afterwards.invoke(text)
                from = text.length
                to = from
            }
            return now()
        }

        private fun reads(expected: String) =
            if (masked) now()?.length == expected.length else now() == expected

        /** Puts what is still on its way into the field. */
        fun arriveAll() {
            pending?.let {
                text += it
                from = text.length
                to = from
            }
            pending = null
        }

        override fun selection() = from to to

        override fun select(start: Int, end: Int): Boolean {
            if (!selectable || end > text.length) return false
            done.add("select $start-$end")
            from = start
            to = end
            return true
        }

        override fun set(text: String): Boolean {
            done.add("set $text")
            if (refuses(text)) return false
            if (!ignores(text)) {
                // A length limit cuts a set text too.
                this.text = onSet(text).let { if (maxLength >= 0) it.take(maxLength) else it }
                from = this.text.length
                to = from
            }
            if (text.isEmpty() && leavesWhenEmptied) focused = false
            return true
        }

        override fun type(text: String, replacesAll: Boolean): Boolean {
            done.add("type $text")
            var arrived = when {
                left.isEmpty() -> text
                left.size == 1 -> left.first()
                else -> left.removeFirst()
            }
            if (maxLength >= 0) arrived = arrived.take(maxOf(0, maxLength - (this.text.length - (to - from))))
            if (++typed == 1 && slow > 0) {
                queued = arrived.drop(slow)
                arrived = arrived.take(slow)
            }
            if (stuck > 0) {
                if (typed == 1) {
                    queued = arrived.take(stuck)
                    return false
                }
                arrived = queued + arrived
                queued = ""
            }
            if (behind) {
                val shown = pending != null
                arriveAll()
                pending = arrived
                return shown
            }
            if (arrived.isEmpty() && from == to) return false
            val typed = onTyped(this.text.substring(0, from) + arrived + this.text.substring(to))
            if (late) {
                coming = typed
                return false
            }
            this.text = typed
            from = minOf(from + arrived.length, this.text.length)
            to = from
            if (leavesWhenTyped) focused = false
            return true
        }

        override fun settle() {
            coming?.let { text = it }
            coming = null
            if (slow > 0 && queued.isNotEmpty()) {
                text += queued
                queued = ""
                from = text.length
                to = from
            }
        }

        fun typeIn(value: String) = typeIntoField(this, value) { logged.add(it) }

        /** As after `clear`: [text] is what the clear left. */
        fun typeCleared(value: String) = typeIntoClearedField(this, value) { logged.add(it) }
    }

    private fun failure(typing: () -> Unit): String? = assertThrows(IllegalStateException::class.java) { typing() }.message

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
        field.typeIn(email)
        assertEquals(listOf("type $email", "set ", "type $email"), field.done)
        assertEquals(email, field.text)
    }

    @Test
    fun keysLostTwiceAreSet() {
        val field = FakeField("q@example.com", "qa@exmple.com")
        field.typeIn(email)
        assertEquals(listOf("type $email", "set ", "type $email", "set $email"), field.done)
    }

    @Test
    fun aFieldThatCannotBeClearedFails() {
        val field = FakeField("q@example.com", refuses = { true })
        assertEquals("13 of the 14 characters arrived, and the field refused to be cleared to type again", failure { field.typeIn(email) })
        assertEquals(listOf("type $email", "set "), field.done)
    }

    @Test
    fun aClearThatChangedNothingFails() {
        // The field says yes to every set and keeps what it had.
        val field = FakeField("q@example.com", ignores = { true })
        assertEquals("13 of the 14 characters arrived, and the field did not take a change", failure { field.typeIn(email) })
        assertEquals(listOf("type $email", "set ", "set $email", "set "), field.done)
    }

    @Test
    fun aSetThatIsIgnoredFails() {
        // The field says yes and keeps what it had: after keys out of order, and after keys lost twice.
        for (field in listOf(
            FakeField("qxa@eample.com", ignores = { it.isNotEmpty() }),
            FakeField("q@example.com", "qa@exmple.com", ignores = { it.isNotEmpty() }),
        )) {
            val error = failure { field.typeIn(email) }!!
            assertTrue(error, error.endsWith("characters arrived as typed, and the field did not take a change"))
        }
    }

    @Test
    fun aSetTextTheLimitCutsFails() {
        // A different key lost on each try: the set text is cut too, and reads like a whole one.
        val field = FakeField("124567", "134567", maxLength = 6)
        assertEquals("the field kept only the first 6 of the 7 characters typed (it allows 6)", failure { field.typeIn("1234567") })
    }

    @Test
    fun aCodeFieldThatLostAKeyIsNotSubmittedTwice() {
        // It submits and empties itself on the second try: setting the code would submit it again.
        val field = FakeField("12345", "123456", onTyped = { if (it.length == 6) "" else it })
        field.typeIn("123456")
        assertEquals(listOf("type 123456", "set ", "type 123456"), field.done)
    }

    @Test
    fun aDefaultThatComesBackIsTypedOver() {
        // A default such as "1" returns when the field is emptied: it is selected, so the keys replace it.
        val field = FakeField("q@example.com", email, onSet = { it.ifEmpty { "1" } })
        field.typeIn(email)
        assertEquals(listOf("type $email", "set ", "select 0-1", "type $email"), field.done)
        assertEquals(email, field.text)
    }

    @Test
    fun aDefaultThatComesBackKeepsTheFieldsKeyRules() {
        // android:digits without "a", and a default: setting the text would put in what no user can type.
        val field = FakeField("q@exmple.com", onSet = { it.ifEmpty { "x" } })
        field.typeIn(email)
        assertEquals(listOf("type $email", "set ", "select 0-1", "type $email"), field.done)
        assertEquals("q@exmple.com", field.text)
    }

    @Test
    fun aDefaultLeftByClearIsTypedOver() {
        val field = FakeField(text = "x")
        field.typeCleared(email)
        assertEquals(listOf("select 0-1", "type $email"), field.done)
        assertEquals(email, field.text)
    }

    @Test
    fun aDefaultThatCannotBeSelectedFails() {
        for (masked in listOf(false, true)) {
            val field = FakeField(text = "x", selectable = false, masked = masked)
            assertEquals("the field put a value back when cleared, and the text was typed next to it", failure { field.typeCleared(email) })
            assertEquals(listOf("type $email"), field.done)
        }
    }

    @Test
    fun aPlaceholderThatReadsAsTextAndCannotBeSelectedIsTypedPast() {
        val field = FakeField("q@example.com", email, hint = "Search", selectable = false)
        field.typeCleared(email)
        assertEquals(listOf("type $email", "set ", "type $email"), field.done)
        assertEquals(email, field.text)
    }

    @Test
    fun beforeApi26AFieldTheAppChangesWhenPutBackIsNotTypedOver() {
        val field = FakeField("bd", text = "ae", tellsHint = false, onSet = { it.uppercase() })
        assertEquals("2 of the 3 characters arrived, and the field could not be put back to type again", failure { field.typeIn("bcd") })
        assertEquals(listOf("type bcd", "set ae"), field.done)
    }

    @Test
    fun beforeApi26ATextThatHoldsTheHintIsNotWrittenNextToIt() {
        for ((hint, value) in listOf("0" to "100", "0.00" to "10.00", "example.com" to "qa@example.com")) {
            val field = FakeField(tellsHint = false, hint = hint)
            field.typeIn(value)
            assertEquals(listOf("type $value"), field.done)
            assertEquals(value, field.text)
        }
    }

    @Test
    fun beforeApi26ALostKeyIsTypedAgainIntoAFieldWhoseHintTheTextHolds() {
        for (typed in listOf("10", "010")) {
            val field = FakeField(typed, "100", tellsHint = false, hint = "0")
            field.typeIn("100")
            assertEquals("100", field.text)
            assertFalse("the hint was written into the field", "set 0" in field.done)
        }
    }

    @Test
    fun beforeApi26TextBehindTheCursorIsNotAHint() {
        val field = FakeField(text = "5", from = 0, tellsHint = false)
        field.typeIn("100")
        assertEquals(listOf("select 0-1", "select 0-0", "type 100"), field.done)
        assertEquals("1005", field.text)
    }

    @Test
    fun beforeApi26AFormattedTextMayEndInTheHint() {
        for ((value, shown) in listOf("1000" to "1,000", "1500" to "1,500")) {
            val field = FakeField(tellsHint = false, hint = "0", onTyped = { shown })
            field.typeCleared(value)
            assertEquals(listOf("type $value"), field.done)
        }
    }

    @Test
    fun aPrefixThatSwallowsTheFirstKeysIsTypedAfter() {
        // The prefix comes back over the first key, or over all of them when the cursor goes to its start.
        for (swallow in listOf<(String) -> String>({ "+1 " + it.drop(1) }, { "+1 " })) {
            val field = FakeField(
                text = "+1 ",
                onTyped = { if (it.startsWith("+1 ")) it else swallow(it) },
                onSet = { if (it.startsWith("+1 ")) it else "+1 " },
            )
            field.typeCleared("5551234")
            assertEquals(listOf("select 0-3", "type 5551234", "set 5551234", "set +1 ", "type 5551234"), field.done)
            assertEquals("+1 5551234", field.text)
        }
    }

    @Test
    fun aDefaultThatComesBackForARejectedTextIsNotTakenForAPrefix() {
        val field = FakeField(text = "1", onTyped = { "1" })
        field.typeCleared("200")
        assertEquals(listOf("select 0-1", "type 200", "set 200", "set 1"), field.done)
        assertEquals("1", field.text)
    }

    @Test
    fun aLostKeyNextToADefaultTheTextStartsWithIsNoPrefix() {
        val field = FakeField("10", "100", text = "1")
        field.typeCleared("100")
        assertEquals("100", field.text)
    }

    @Test
    fun beforeApi26APasswordsDotsAreNotAHint() {
        val field = FakeField("c", text = "ab", masked = true, tellsHint = false, showsLast = true)
        assertEquals(
            "1 of the 2 characters arrived in a password field that already held text, which cannot be put back to type again",
            failure { field.typeIn("cd") },
        )
        assertEquals(listOf("type cd"), field.done)
    }

    @Test
    fun aHintBeforeApi26IsNotADefault() {
        // An empty field reads its hint there, and a hint cannot be selected.
        val field = FakeField("13", "123", tellsHint = false, hint = "Amount")
        field.typeCleared("123")
        assertEquals(listOf("type 123", "set ", "type 123"), field.done)
        assertEquals("123", field.text)
    }

    @Test
    fun aKeyLostInAHintedFieldBeforeApi26IsSeen() {
        val field = FakeField("13", "123", tellsHint = false, hint = "Amount")
        field.typeIn("123")
        assertEquals(listOf("type 123", "set ", "type 123"), field.done)
        assertEquals("123", field.text)
    }

    @Test
    fun noKeyInAHintedFieldBeforeApi26Fails() {
        val field = FakeField("", tellsHint = false, hint = "Amount")
        assertEquals("none of the 3 characters typed reached the field$unchanged", failure { field.typeIn("123") })
        assertEquals(listOf("type 123", "type 123"), field.done)
    }

    @Test
    fun noKeyArrivingIsTypedAgain() {
        val field = FakeField("", email)
        field.typeIn(email)
        assertEquals(listOf("type $email", "type $email"), field.done)
        assertEquals(email, field.text)
    }

    @Test
    fun noKeyArrivingTwiceFails() {
        // Not set: a field that refuses every character looks the same.
        val field = FakeField("")
        assertEquals("none of the 14 characters typed reached the field$unchanged", failure { field.typeIn(email) })
        assertEquals(listOf("type $email", "type $email"), field.done)
    }

    @Test
    fun keysStillOnTheirWayAreNotTypedAgain() {
        val field = FakeField(late = true)
        field.typeIn(email)
        assertEquals(listOf("type $email"), field.done)
        assertEquals(email, field.text)
    }

    @Test
    fun keysOnlyPartlyArrivedAreWaitedForNotTypedAgain() {
        val field = FakeField(slow = 3)
        field.typeIn(email)
        assertEquals(email, field.text)
        assertEquals(listOf("type $email"), field.done)
    }

    @Test
    fun theStartThatCameAheadOfASecondTryIsNotLeftInTheField() {
        val field = FakeField(stuck = 3)
        field.typeIn(email)
        assertEquals(email, field.text)
        assertEquals(listOf("type $email", "type $email", "set $email"), field.done)
    }

    @Test
    fun aSecondTryThatFollowsTheFirstOneInIsNotLeftToArriveLater() {
        val field = FakeField(behind = true)
        field.typeIn(email)
        field.arriveAll()
        assertEquals(email, field.text)
        assertEquals(listOf("type $email", "type $email", "set $email"), field.done)
    }

    @Test
    fun aTextTheAppCutsAfterItShowedWholeIsNotTypedAThirdTime() {
        for (first in listOf("", "q@example.com")) {
            val field = FakeField(first, email, afterwards = { it.dropLast(4) })
            field.typeIn(email)
            assertEquals(email.dropLast(4), field.text)
            assertEquals(2, field.done.count { it.startsWith("type") })
            assertFalse(field.done.contains("set $email"))
        }
    }

    @Test
    fun keysThatArrivedAgainAfterTheTextAreSetRight() {
        val field = FakeField(onTyped = { "${it}qa@" })
        field.typeIn(email)
        assertEquals(email, field.text)
        assertEquals(listOf("type $email", "set $email"), field.done)
    }

    @Test
    fun aStartThatArrivedTwiceIsSetRight() {
        val field = FakeField(onTyped = { "qa@$it" })
        field.typeIn(email)
        assertEquals(email, field.text)
        assertEquals(listOf("type $email", "set $email"), field.done)
    }

    @Test
    fun aStartThatArrivedTwiceAfterTypingAgainIsSetRight() {
        val field = FakeField("q@example.com", "qa@$email")
        field.typeIn(email)
        assertEquals(email, field.text)
        assertEquals("set $email", field.done.last())
    }

    @Test
    fun aStartThatArrivedTwiceUpToTheFieldsLimitIsSetRight() {
        val field = FakeField(maxLength = 16, onTyped = { "qa@$it".take(16) })
        field.typeIn(email)
        assertEquals(email, field.text)
    }

    @Test
    fun aStartThatArrivedTwiceFailsWhenItCannotBeSetRight() {
        val field = FakeField(onTyped = { "qa@$it" }, refuses = { true })
        assertEquals(
            "17 characters arrived for the 14 typed, and the field refused to have the text set",
            failure { field.typeIn(email) },
        )
    }

    @Test
    fun whatAFieldMakesOfATextWithALineBreakIsNotSetAgain() {
        val field = FakeField(onTyped = { "h$it" })
        field.typeIn("hi\n")
        assertEquals(listOf("type hi\n"), field.done)
    }

    @Test
    fun anAppThatAddsACharacterOfTheTextIsNotFailed() {
        val field = FakeField(onTyped = { "1$it" }, onSet = { if (it.isEmpty()) it else "1$it" })
        field.typeIn("5551234567")
        assertEquals("15551234567", field.text)
    }

    @Test
    fun aFieldThatEmptiesItselfIsNotTypedIntoAgain() {
        // A code field that submits once it has all its characters.
        val field = FakeField(onTyped = { "" })
        field.typeIn("123456")
        assertEquals(listOf("type 123456"), field.done)
    }

    @Test
    fun aFullFieldSaysSo() {
        val field = FakeField(text = "123456", maxLength = 6)
        assertEquals("the field kept only the first 0 of the 1 characters typed (it allows 6)", failure { field.typeIn("7") })
        assertEquals(listOf("type 7"), field.done)
    }

    @Test
    fun aLostKeyInAFieldWithTextIsTypedAgain() {
        val field = FakeField("eample.com", "example.com", text = "me@")
        field.typeIn("example.com")
        assertEquals(listOf("type example.com", "set me@", "type example.com"), field.done)
        assertEquals("me@example.com", field.text)
    }

    @Test
    fun aLostKeyInTheMiddleOfTextPutsTheCursorBack() {
        val field = FakeField("b", "bd", text = "ae", from = 1)
        field.typeIn("bd")
        assertEquals(listOf("type bd", "set ae", "select 1-1", "type bd"), field.done)
        assertEquals("abde", field.text)
    }

    @Test
    fun aLostKeyOverASelectionSelectsItAgain() {
        val field = FakeField("nw", "new", text = "an old one", from = 3, to = 6)
        field.typeIn("new")
        assertEquals(listOf("type new", "set an old one", "select 3-6", "type new"), field.done)
        assertEquals("an new one", field.text)
    }

    @Test
    fun noKeyInAFieldWithTextFails() {
        val field = FakeField("", text = "me@")
        assertEquals("none of the 11 characters typed reached the field$unchanged", failure { field.typeIn("example.com") })
        assertEquals("me@", field.text)
    }

    @Test
    fun aFieldThatCannotBePutBackFails() {
        val field = FakeField("eample.com", text = "me@", onSet = { "" })
        assertEquals("10 of the 11 characters arrived, and the field could not be put back to type again", failure { field.typeIn("example.com") })
        assertEquals(listOf("type example.com", "set me@"), field.done)
    }

    @Test
    fun anAppThatRewritesTheTextAroundIsLeftAlone() {
        // A currency field: the same characters as "$1.005" in another order, which is not keys out of order.
        val field = FakeField(text = "$1.00", onTyped = { "$10.05" })
        field.typeIn("5")
        assertEquals(listOf("type 5"), field.done)
        assertEquals("$10.05", field.text)
    }

    @Test
    fun aPasswordFieldThatLostAKeyIsTypedAgain() {
        val field = FakeField("s3cretw", "s3cretpw", masked = true)
        field.typeIn("s3cretpw")
        assertEquals(listOf("type s3cretpw", "set ", "type s3cretpw"), field.done)
        assertEquals("s3cretpw", field.text)
    }

    @Test
    fun aPasswordThatArrivedTwiceIsSetToTheText() {
        // The first try arrives after all, whole or in part, ahead of the second or behind it: only the
        // number of the characters tells.
        for (field in listOf(
            FakeField(masked = true, stuck = 8),
            FakeField(masked = true, stuck = 3),
            FakeField(masked = true, behind = true),
        )) {
            field.typeIn("s3cretpw")
            assertEquals("s3cretpw", field.text)
            assertEquals(listOf("type s3cretpw", "type s3cretpw", "set s3cretpw"), field.done)
        }
    }

    @Test
    fun aPasswordThatArrivedTwiceAfterALostKeyIsSetToTheText() {
        val field = FakeField("s3cretw", "s3cretws3cretpw", masked = true)
        field.typeIn("s3cretpw")
        assertEquals("s3cretpw", field.text)
        assertEquals(listOf("type s3cretpw", "set ", "type s3cretpw", "set s3cretpw"), field.done)
    }

    @Test
    fun aPasswordThatArrivedOnceAtTheSecondTryIsLeftAlone() {
        val field = FakeField("", "s3cretpw", masked = true)
        field.typeIn("s3cretpw")
        assertEquals(listOf("type s3cretpw", "type s3cretpw"), field.done)
    }

    @Test
    fun aPasswordTypedTwiceBesideWhatTheFieldHeldFails() {
        val field = FakeField(text = "ab", masked = true, stuck = 2)
        assertEquals(
            "6 characters arrived for the 4 typed in a password field that already held text: empty it and type again",
            failure { field.typeIn("cdef") },
        )
        assertEquals(listOf("type cdef", "type cdef"), field.done)
    }

    @Test
    fun aPasswordFieldsKeyRuleIsKept() {
        val field = FakeField("1234", masked = true)
        field.typeIn("12ab34")
        assertEquals(listOf("type 12ab34", "set ", "type 12ab34"), field.done)
    }

    @Test
    fun aPasswordFieldWithTextIsNotPutBack() {
        val field = FakeField("c", text = "ab", masked = true)
        assertEquals(
            "1 of the 2 characters arrived in a password field that already held text, which cannot be put back to type again",
            failure { field.typeIn("cd") },
        )
        assertEquals(listOf("type cd"), field.done)
    }

    @Test
    fun charactersTheFieldRefusesStayRefused() {
        // android:digits without "a": setting the text would put in what no user can type.
        val field = FakeField("q@exmple.com")
        field.typeIn(email)
        assertEquals(listOf("type $email", "set ", "type $email"), field.done)
    }

    @Test
    fun aWrongOrderIsSetAtOnce() {
        val field = FakeField("qxa@eample.com")
        field.typeIn(email)
        assertEquals(listOf("type $email", "set $email"), field.done)
    }

    @Test
    fun aLostEndIsTypedAgain() {
        val field = FakeField("qa@exam", email)
        field.typeIn(email)
        assertEquals(listOf("type $email", "set ", "type $email"), field.done)
    }

    @Test
    fun charactersRefusedAtTheEndStayRefused() {
        val field = FakeField("123")
        field.typeIn("123abc")
        assertEquals(listOf("type 123abc", "set ", "type 123abc"), field.done)
    }

    @Test
    fun nothingIsTypedOnceFocusHasMoved() {
        val field = FakeField("q@example.com", leavesWhenEmptied = true)
        assertEquals("13 of the 14 characters arrived, and emptying the field to type again moved focus", failure { field.typeIn(email) })
        assertEquals(listOf("type $email", "set "), field.done)
    }

    @Test
    fun aLengthLimitMetOnTheSecondTryFails() {
        // The first try lost "2", so what the limit cut was not the start of the text.
        val field = FakeField("134567", "1234567890", maxLength = 6)
        assertEquals("the field kept only the first 6 of the 10 characters typed (it allows 6)", failure { field.typeIn("1234567890") })
        assertEquals(listOf("type 1234567890", "set ", "type 1234567890"), field.done)
    }

    @Test
    fun aSecondTryTheAppFormatsIsLeftAlone() {
        val field = FakeField("55123", "(555) 123")
        field.typeIn("555123")
        assertEquals(listOf("type 555123", "set ", "type 555123"), field.done)
    }

    @Test
    fun aSecondTryThatLosesEverythingIsSet() {
        val field = FakeField("q@example.com", "")
        field.typeIn(email)
        assertEquals(listOf("type $email", "set ", "type $email", "set $email"), field.done)
    }

    @Test
    fun aTextThatCannotBeSetFails() {
        val field = FakeField("qxa@eample.com", refuses = { it == email })
        assertThrows(IllegalStateException::class.java) { field.typeIn(email) }
    }

    @Test
    fun nothingIsDoneWhenWholeFormattedOrNotCheckable() {
        val fields = listOf(FakeField(), FakeField(onTyped = { it.uppercase() }), FakeField("q@", leavesWhenTyped = true))
        for (field in fields) {
            field.typeIn(email)
            assertEquals(listOf("type $email"), field.done)
        }
    }

    @Test
    fun aLengthLimitFailsWithCountsOnly() {
        val field = FakeField(maxLength = 6)
        assertEquals("the field kept only the first 6 of the 10 characters typed (it allows 6)", failure { field.typeIn("1234567890") })
        assertEquals(listOf("type 1234567890"), field.done)
    }

    @Test
    fun theTextIsNeverLogged() {
        val field = FakeField("s3cret-wrd", "s3cret-pssword")
        field.typeIn("s3cret-password")
        assertTrue(field.logged.isNotEmpty())
        assertFalse(field.logged.any { "s3cr" in it })
    }

    /** A field that puts [prefix] back when it is removed, and shows what follows it as [format] does. */
    private fun prefixed(prefix: String, format: (String) -> String = { it }): FakeField {
        var typings = 0
        return FakeField(
            text = prefix,
            // The first typing is over the whole prefix: its first key brings the prefix back and is gone.
            onTyped = { prefix + format(if (typings++ == 0) it.drop(1) else it.removePrefix(prefix)) },
            onSet = { if (it.startsWith(prefix)) it else prefix },
        )
    }

    @Test
    fun aPrefixIsTypedAfterWhenTheFieldFormatsWhatFollows() {
        val phone = { d: String -> "(${d.take(3)}) ${d.drop(3).take(3)}-${d.drop(6)}" }
        for ((field, value, shown) in listOf(
            Triple(prefixed("+1 ", phone), "5551234567", "+1 (555) 123-4567"),
            Triple(prefixed("$") { "${it.dropLast(3)},${it.takeLast(3)}" }, "12345", "$12,345"),
        )) {
            field.typeCleared(value)
            assertEquals(shown, field.text)
        }
    }

    @Test
    fun aTextThatStartsWithThePrefixHasOnlyTheRestTyped() {
        for ((prefix, value) in listOf("https://" to "https://example.org", "+1 " to "+1 5551234567")) {
            val field = prefixed(prefix)
            field.typeCleared(value)
            assertEquals(value, field.text)
            assertEquals("type ${value.removePrefix(prefix)}", field.done.last())
        }
    }

    @Test
    fun aTextThatIsThePrefixTypesNothingMore() {
        val field = prefixed("https://")
        field.typeCleared("https://")
        assertEquals("https://", field.text)
        assertEquals("set https://", field.done.last())
    }

    @Test
    fun aDefaultThatRejectsTheFirstKeyIsNotTakenForAPrefix() {
        // A default of 10, put back over anything below it: the first key of "25" is rejected.
        val field = FakeField(text = "10", onTyped = { "105" }, onSet = { if ((it.toIntOrNull() ?: 0) < 10) "10" else it })
        field.typeCleared("25")
        assertEquals(listOf("select 0-2", "type 25", "set 25", "set 105"), field.done)
        assertEquals("105", field.text)
    }

    @Test
    fun aDefaultThatCannotBeRestoredAfterTheProbeFails() {
        val field = FakeField(text = "$", onTyped = { "$1,000" }, onSet = { if (it == "$1,000") "$1" else it })
        assertEquals("what the field made of the text could not be restored after asking whether it keeps a prefix", failure { field.typeCleared("1000") })
    }

    @Test
    fun aFieldThatStripsCharactersKeepsItsTextAfterALostKey() {
        val strip = { text: String -> text.replace(" ", "") }
        for ((value, lost, field) in listOf(
            Triple("4111 1111 1111", "41111111111", "411111111111"),
            Triple("Ann Lee Poe", "AnnLePoe", "AnnLeePoe"),
        )) {
            val typed = FakeField(lost, field, onSet = strip)
            typed.typeIn(value)
            assertEquals(field, typed.text)
        }
    }

    @Test
    fun beforeApi26ALostKeyInsideTextIsSeen() {
        for ((held, range, typed) in listOf(
            Triple("ae", 1 to 1, "bd" to "bcd"),
            Triple("me@.com", 3 to 3, "exmple" to "example"),
            Triple("an old one", 3 to 6, "nw" to "new"),
        )) {
            val field = FakeField(typed.first, typed.second, text = held, from = range.first, to = range.second, tellsHint = false)
            field.typeIn(typed.second)
            assertEquals(held.substring(0, range.first) + typed.second + held.substring(range.second), field.text)
        }
    }

    @Test
    fun aDefaultThatCannotBeSelectedFailsNextToAFormattedTextToo() {
        for ((kept, value, shown) in listOf(
            Triple("x", "abc", "XABC"),
            Triple("x", "abc", "xABC"),
            Triple("0", "1500", "01,500"),
        )) {
            val field = FakeField(text = kept, selectable = false, onTyped = { shown })
            assertEquals("the field put a value back when cleared, and the text was typed next to it", failure { field.typeCleared(value) })
        }
        FakeField(text = "0", selectable = false, onTyped = { "1,500" }).typeCleared("1500")
    }

    @Test
    fun whatFollowedASeparatorIsNotTypedAgain() {
        // A tag made at a comma or a space, a message sent at a line break.
        for ((value, rest) in listOf("red,green" to "green", "red, green" to "green", "foo bar " to "bar ", "hello\nworld" to "world")) {
            val field = FakeField(rest)
            field.typeIn(value)
            assertEquals(listOf("type $value"), field.done)
        }
    }

    @Test
    fun aPasswordThatIsShortIsTypedAgainWhateverItsSeparators() {
        val field = FakeField("ab", "ab ab", masked = true)
        field.typeIn("ab ab")
        assertEquals(listOf("type ab ab", "set ", "type ab ab"), field.done)
    }

    @Test
    fun whatAFieldMakesOfATextWithALineBreakIsKept() {
        // Such a text is pasted or set in one go, so no key is lost: a filter or a trim took the rest.
        for ((value, shown) in listOf(
            "1,000\n" to "1000",
            "4111 1111\n" to "41111111",
            "10/12\n" to "1012",
            "one \ntwo" to "one\ntwo",
            "hello\nworld" to "hello\nwrld",
        )) {
            val field = FakeField(shown)
            field.typeIn(value)
            assertEquals(listOf("type $value"), field.done)
            val blindly = FakeField(text = shown)
            blind(blindly, value)
            assertTrue(blindly.done.isEmpty())
        }
    }

    @Test
    fun aLostSpaceOrCommaAtTheStartIsTypedAgain() {
        for ((held, value, lost) in listOf(
            Triple("hello", " world", "world"),
            Triple("Buy eggs", " and milk", "and milk"),
            Triple("apple", ",banana", "banana"),
        )) {
            val field = FakeField(lost, value, text = held)
            field.typeIn(value)
            assertEquals(held + value, field.text)
        }
    }

    @Test
    fun aTagTakenAtACommaIsNotSentAgainWhenAKeyAfterItIsLost() {
        // The field made a tag of "apple" and holds what came after the comma, less one key.
        for (rest in listOf("anana", "banna", "banan")) {
            val field = FakeField(rest, "banana")
            assertEquals(
                "5 of the 12 characters arrived, and the field may have made a tag at a comma or a space, so they are not typed again",
                failure { field.typeIn("apple,banana") },
            )
            assertEquals(listOf("type apple,banana"), field.done)
        }
    }

    @Test
    fun aTagTakenAtASpaceIsNotSentAgainWhenAKeyAfterItIsLost() {
        for (rest in listOf("br", "ar", "ba")) {
            val field = FakeField(rest, "bar")
            assertEquals(
                "2 of the 7 characters arrived, and the field may have made a tag at a comma or a space, so they are not typed again",
                failure { field.typeIn("foo bar") },
            )
            assertEquals(listOf("type foo bar"), field.done)
        }
    }

    @Test
    fun aTagIsNotSentAgainAfterTheSecondTryEither() {
        // The comma was lost the first time; the second time it made the tag and a later key was lost.
        val field = FakeField("applebanana", "banna")
        assertEquals(
            "5 of the 12 characters arrived, and the field may have made a tag at a comma or a space, so they are not typed again",
            failure { field.typeIn("apple,banana") },
        )
        assertEquals(listOf("type apple,banana", "set ", "type apple,banana"), field.done)
    }

    @Test
    fun aLostKeyInATextWithACommaIsStillTypedAgain() {
        val field = FakeField("Smith, Jhn", "Smith, John")
        field.typeIn("Smith, John")
        assertEquals("Smith, John", field.text)
    }

    @Test
    fun aLineBreakTheFieldUsedIsNotMissed() {
        for ((value, shown) in listOf("search\n" to "search", "one\ntwo" to "onetwo")) {
            val field = FakeField(shown)
            field.typeIn(value)
            assertEquals(listOf("type $value"), field.done)
        }
    }

    @Test
    fun aLineBreakThatBringsNothingIsNotPressedTwice() {
        val field = FakeField("", text = "abc")
        field.typeIn("\n")
        assertEquals(listOf("type \n"), field.done)
        val deaf = FakeField("")
        assertEquals("none of the 3 characters typed reached the field", failure { deaf.typeIn("ab\n") })
        assertEquals(listOf("type ab\n"), deaf.done)
    }

    @Test
    fun aPrefixIsNotTypedAfterWithALineBreak() {
        val field = prefixed("+1 ")
        assertEquals("the field put its prefix back over the first keys, and a text with a line break is not typed again", failure { field.typeCleared("555\n") })
    }

    @Test
    fun aLineBreakThatSubmitsIsNotMissedInAFullOrNewlyFocusedField() {
        FakeField("123456", maxLength = 6).typeIn("123456\n")
        val field = FakeField(text = "query")
        blind(field, "query\n")
        assertTrue(field.done.isEmpty())
    }

    /** A screen whose fields read [now] after the typing. */
    private class FakeScreen(
        var now: List<FieldText>,
        private val changes: Boolean = false,
        override val tellsHint: Boolean = true,
        private val takes: Boolean = true,
        /** A toast or an error that is gone after the first pause. */
        private val flash: Boolean = false,
        /** How many pauses a set text takes to show. */
        private val slow: Int = 0,
    ) : BlindScreen {
        val set = mutableListOf<String>()
        var pauses = 0
            private set
        var looks = 0
            private set
        private var pending: (() -> Unit)? = null
        private var due = 0

        override fun fields() = now

        override fun changed(): Boolean {
            looks++
            return changes || (flash && pauses == 0)
        }

        override fun set(id: Any, text: String): Boolean {
            set.add(text)
            val apply = { now = now.map { if (it.id == id) it.copy(text = text) else it } }
            if (takes) {
                if (slow == 0) apply() else {
                    pending = apply
                    due = pauses + slow
                }
            }
            return true
        }

        override fun pause() {
            pauses++
            if (pauses == due) pending?.invoke()
        }
    }

    private fun field(text: String, id: Any = 0, focused: Boolean = true, masked: Boolean = false) =
        FieldText(id, text, masked = masked, focused = focused)

    private fun blindly(screen: FakeScreen, value: String = email, before: List<FieldText> = listOf(field("", focused = false))) =
        checkBlindTyping(screen, before, value) {}

    /** Typing started with no field focused; [field], empty until then, has focus by now. */
    private fun blind(field: FakeField, value: String = email) {
        val screen = object : BlindScreen {
            override val tellsHint = field.tellsHint
            override fun fields() = listOf(FieldText(0, field.now().orEmpty(), field.masked, field.maxLength, focused = true))
            override fun changed() = true
            override fun set(id: Any, text: String) = field.set(text)
            override fun pause() {}
        }
        checkBlindTyping(screen, listOf(FieldText(0, "", field.masked, field.maxLength)), value) { field.logged.add(it) }
    }

    @Test
    fun blindKeysOutOfOrderAreSet() {
        val field = FakeField(text = "q@aexample.com")
        blind(field)
        assertEquals(listOf("set $email"), field.done)
        assertEquals(email, field.text)
    }

    @Test
    fun blindKeysOutOfOrderAreSetWhereTheyStandInTheFieldsOwnText() {
        val screen = FakeScreen(listOf(field("Hi wolrd!")))
        blindly(screen, "world", listOf(field("Hi !", focused = false)))
        assertEquals(listOf("Hi world!"), screen.set)
    }

    @Test
    fun blindKeysOutOfOrderAreSetInAFieldThatShowsItLate() {
        val screen = FakeScreen(listOf(field("wolrd")), slow = 3)
        blindly(screen, "world", listOf(field("", focused = false)))
        assertEquals(listOf("world"), screen.set)
    }

    @Test
    fun aStillScreenWithNoFieldIsNotLookedAtInEveryRound() {
        val screen = FakeScreen(emptyList())
        failure { blindly(screen, before = emptyList()) }
        assertTrue("${screen.looks} looks in ${screen.pauses} rounds", screen.looks <= 6)
    }

    @Test
    fun blindKeysPartlyLostFail() {
        for (field in listOf(
            FakeField(text = "@example.com"),
            FakeField(text = "q@example.com"),
            FakeField(text = "qa@"),
            FakeField(text = "12345678", masked = true),
        )) {
            val error = failure { blind(field) }!!
            assertTrue(error, error.endsWith("of the 14 characters arrived in a field that took focus while they were typed"))
            assertTrue(field.done.isEmpty())
        }
    }

    @Test
    fun blindKeysPartlyLostInAFieldWithTextOfItsOwnFail() {
        assertEquals(
            "4 of the 5 characters arrived in a field that took focus while they were typed",
            failure { blindly(FakeScreen(listOf(field("Hello wrld"))), "world", listOf(field("Hello ", focused = false))) },
        )
    }

    @Test
    fun blindTypingThatArrivedIsNotFailed() {
        for ((old, shown, value) in listOf(
            Triple("", email, email),
            Triple("Hello ", "Hello world", "world"),
            Triple("ac", "abcc", "bc"),
            Triple("xq", "xqaq", "qa"),
            // Typed over a selection that ended as the text does.
            Triple("old@x.com", email, email),
        )) {
            blindly(FakeScreen(listOf(field(shown))), value, listOf(field(old, focused = false)))
        }
    }

    @Test
    fun blindKeysLostBeforeApi26FailWhereAFieldReadsOnlyTheText() {
        // A hint reads like a value there, and may end as the text does.
        for (hint in listOf("Email", "you@host.com")) {
            val screen = FakeScreen(listOf(field("qa@exampe.com")), tellsHint = false)
            assertEquals(
                "13 of the 14 characters $lostOnTheWay",
                failure { blindly(screen, before = listOf(field(hint, focused = false))) },
            )
        }
        // Half of the text or less may be the field's own, and so may what stands beside what it held.
        blindly(FakeScreen(listOf(field("qa@")), tellsHint = false), before = listOf(field("Email", focused = false)))
        blindly(
            FakeScreen(listOf(field("me: qa@exampe.com")), tellsHint = false),
            before = listOf(field("me: ", focused = false)),
        )
        // Nothing but a hint that stayed.
        blindly(FakeScreen(listOf(field("qa@example")), changes = true, tellsHint = false), before = listOf(field("qa@example")))
    }

    @Test
    fun blindTypingThatNoFieldWasSeenToHoldSaysSo() {
        // A game or a terminal, a field that made something else of the text, one that was not there before
        // and holds little of it, and, before API 26, keys that may be lost beside what the field held.
        for (note in listOf(
            blindly(FakeScreen(emptyList(), changes = true), before = emptyList()),
            blindly(FakeScreen(listOf(field("QA@EXAMPLE.COM")))),
            blindly(FakeScreen(listOf(field("qa@", id = 7)), changes = true)),
            blindly(FakeScreen(listOf(field("me: qa@exampe.com")), tellsHint = false), before = listOf(field("me: "))),
        )) {
            assertEquals(TEXT_NOT_SEEN, note)
        }
        // Seen: whole, formatted as a number is, or set right. And a blank changes nothing to see.
        assertEquals(null, blindly(FakeScreen(listOf(field(email)))))
        assertEquals(null, blindly(FakeScreen(listOf(field("15551234567"))), "+1 (555) 123-4567"))
        assertEquals(null, blindly(FakeScreen(listOf(field("(555) 123-4567"))), "5551234567"))
        assertEquals(null, blindly(FakeScreen(listOf(field("q@aexample.com")))))
        assertEquals(null, blindly(FakeScreen(emptyList()), "\n", emptyList()))
    }

    @Test
    fun blindTypingThatCannotBeJudgedIsLeftAlone() {
        for (field in listOf(
            FakeField(),
            FakeField(text = "QA@EXAMPLE.COM"),
            FakeField(text = "12345678901234", masked = true),
            FakeField(tellsHint = false, hint = "example"),
        )) {
            blind(field)
            assertTrue(field.done.isEmpty())
        }
        blind(FakeField(text = "green"), "red,green")
    }

    @Test
    fun blindTypingThatReachedNothingOnAScreenThatDidNotChangeFails() {
        val nothing = "none of the 14 characters typed reached a field, and the screen did not change"
        assertEquals(nothing, failure { blindly(FakeScreen(emptyList()), before = emptyList()) })
        assertEquals(nothing, failure { blindly(FakeScreen(listOf(field("", focused = false)))) })
        assertEquals(nothing, failure { blindly(FakeScreen(listOf(field("note"))), before = listOf(field("note", focused = false))) })
        // A game or a terminal draws what it was given, and a space or a line break may show nothing.
        blindly(FakeScreen(emptyList(), changes = true), before = emptyList())
        blindly(FakeScreen(emptyList()), "\n", emptyList())
    }

    @Test
    fun blindTypingOfACodeSplitOverBoxesIsJudgedAcrossThem() {
        fun boxes(digits: String, focus: Int) = (0..5).map { field(digits.getOrNull(it)?.toString().orEmpty(), it, it == focus) }
        val empty = boxes("", -1)
        val whole = FakeScreen(boxes("123456", 5))
        blindly(whole, "123456", empty)
        assertEquals(0, whole.pauses)
        assertEquals(
            "5 of the 6 characters arrived in a field that took focus while they were typed",
            failure { blindly(FakeScreen(boxes("12346", 4)), "123456", empty) },
        )
    }

    @Test
    fun blindTypingIsNotJudgedByAFieldThatAppearedWithoutFocus() {
        // The keys opened another screen, whose field holds a text of its own.
        blindly(FakeScreen(listOf(field("1", id = 7, focused = false)), changes = true), "123456")
    }

    @Test
    fun blindTypingThatShowedSomethingForAMomentIsNotFailed() {
        blindly(FakeScreen(listOf(field("", focused = false)), flash = true))
    }

    @Test
    fun aFieldThatAppearedWithTextOfItsOwnIsJudgedOnlyWhereItHoldsMostOfTheText() {
        // Another screen opened with "1" already in its focused field, or a search box lost most keys.
        blindly(FakeScreen(listOf(field("1", id = 7)), changes = true), "123456")
        assertEquals(
            "5 of the 6 characters arrived in a field that took focus while they were typed",
            failure { blindly(FakeScreen(listOf(field("12346", id = 7)), changes = true), "123456") },
        )
    }

    @Test
    fun blindTypingIntoAFieldThatDropsFormattingIsNotFailed() {
        for ((value, shown) in listOf(
            "+1 (555) 123-4567" to "15551234567",
            "4111 1111 1111 1111" to "4111111111111111",
            "1,000" to "1000",
        )) {
            val field = FakeField(text = shown)
            blind(field, value)
            assertTrue(field.done.isEmpty())
        }
    }

    @Test
    fun blindKeysTheFieldsLimitCutFail() {
        val field = FakeField(text = "123456", maxLength = 6)
        assertEquals("the field kept only the first 6 of the 10 characters typed (it allows 6)", failure { blind(field, "1234567890") })
    }

    @Test
    fun blindKeysOutOfOrderThatCannotBeSetFail() {
        val field = FakeField(text = "q@aexample.com", ignores = { true })
        assertEquals("14 of the 14 characters arrived out of order, and the field did not take the text set", failure { blind(field) })
    }

    private fun dots(count: Int) = "•".repeat(count)

    private val lostOnTheWay = "arrived in a field that took focus while they were typed"

    @Test
    fun anUntouchedPasswordIsNotTakenForTheText() {
        val saved = field(dots(8), id = 1, focused = false, masked = true)
        val before = listOf(field("", focused = false), saved)
        assertEquals(
            "7 of the 8 characters $lostOnTheWay",
            failure { blindly(FakeScreen(listOf(field("ohn_doe"), saved), changes = true), "john_doe", before) },
        )
        val swapped = FakeScreen(listOf(field("ojhn_doe"), saved), changes = true)
        blindly(swapped, "john_doe", before)
        assertEquals(listOf("john_doe"), swapped.set)
    }

    @Test
    fun aPasswordTheKeysReplacedIsJudgedByAllItsDots() {
        fun replace(had: Int, shows: Int) = blindly(
            FakeScreen(listOf(field(dots(shows), masked = true)), changes = true),
            "abcdef",
            listOf(field(dots(had), focused = false, masked = true)),
        )
        // Fewer dots than before, and as many as before but too few for the text.
        assertEquals("5 of the 6 characters $lostOnTheWay", failure { replace(8, 5) })
        assertEquals("5 of the 6 characters $lostOnTheWay", failure { replace(5, 5) })
        // All of it: over a longer password, over one as long, and after a shorter one.
        for ((had, shows) in listOf(8 to 6, 6 to 6, 2 to 8)) replace(had, shows)
        // Half of the text or less may be what the password field had all along.
        for ((had, shows) in listOf(8 to 3, 3 to 3)) replace(had, shows)
    }

    @Test
    fun anotherPasswordFieldWithFewerDotsSaysNothingOfTheText() {
        val name = field("", focused = false)
        val saved = field(dots(8), id = 1, focused = false, masked = true)
        val cut = saved.copy(text = dots(3))
        // The app changed it as the name was typed: what the name holds is judged by itself.
        assertEquals(
            "7 of the 8 characters $lostOnTheWay",
            failure { blindly(FakeScreen(listOf(field("ohn_doe"), cut), changes = true), "john_doe", listOf(name, saved)) },
        )
        val swapped = FakeScreen(listOf(field("ojhn_doe"), cut), changes = true)
        blindly(swapped, "john_doe", listOf(name, saved))
        assertEquals(listOf("john_doe"), swapped.set)
        blindly(FakeScreen(listOf(field("+15551234567"), cut), changes = true), "+1 555 123 4567", listOf(name, saved))
    }

    @Test
    fun passwordFieldsThatAlreadyHeldWhatWasTypedAreNotFailed() {
        // PIN boxes still filled from the entry before.
        for (limit in listOf(-1, 1)) {
            val boxes = (0..3).map { FieldText(it, dots(1), masked = true, maxLength = limit, focused = it == 3) }
            blindly(FakeScreen(boxes, changes = true), "1234", boxes.map { it.copy(focused = false) })
        }
        // A remembered login typed again, with a tab from the name to the password.
        for (value in listOf("bob\tpass", "a\tpassword")) {
            val login = listOf(field(value.substringBefore('\t'), focused = false), field(dots(value.substringAfter('\t').length), id = 1, masked = true))
            blindly(FakeScreen(login, changes = true), value, login.map { it.copy(focused = false) })
        }
        // A password that lost its space to the field, typed over itself.
        val saved = field(dots(8), masked = true)
        blindly(FakeScreen(listOf(saved), changes = true), "pass word", listOf(saved.copy(focused = false)))
        // Two filled password fields may hold the text between them.
        val pair = listOf(field(dots(4), masked = true), field(dots(2), id = 1, focused = false, masked = true))
        blindly(FakeScreen(pair, changes = true), "123456", pair.map { it.copy(focused = false) })
    }

    @Test
    fun aPasswordHintOrALineBreakIsNotTakenForDotsOfTheText() {
        val nothing = "characters typed reached a field, and the screen did not change"
        fun still(shown: String, value: String, tellsHint: Boolean) = failure {
            val saved = field(shown, masked = true)
            blindly(FakeScreen(listOf(saved), tellsHint = tellsHint), value, listOf(saved.copy(focused = false)))
        }
        // Before API 26 an empty password field may read its hint.
        assertEquals("none of the 4 $nothing", still("PIN", "1234", tellsHint = false))
        assertEquals("none of the 5 $nothing", still(dots(4), "1234\n", tellsHint = true))
    }

    @Test
    fun aFieldThatFillsFromTheRightHoldsTheText() {
        for ((had, value, shows) in listOf(
            Triple("0.00", "500", "5.00"),
            Triple("0.00", "1000", "10.00"),
            Triple("$0.00", "500", "$5.00"),
            Triple("00:00", "500", "05:00"),
            Triple("0.00", "50", "0.50"),
            Triple("0.00", "0500", "5.00"),
            Triple("0.10", "10", "10.10"),
            Triple("0.00", "5,00", "5.00"),
            Triple("0.00", "100000", "1,000.00"),
            // The keys replaced what the field held.
            Triple("12.00", "500", "5.00"),
            Triple("09:30", "1230", "12:30"),
        )) {
            val screen = FakeScreen(listOf(field(shows)), changes = true)
            blindly(screen, value, listOf(field(had, focused = false)))
            assertEquals(shows, 0, screen.pauses)
        }
    }

    @Test
    fun aKeyLostInAFieldThatFillsFromTheRightStillFails() {
        for ((had, value, shows) in listOf(
            Triple("0.00", "500", "0.50"),
            Triple("0.00", "5000", "5.00"),
            // A field that showed no digits before drops none: a lost leading zero is a lost key.
            Triple("", "0012", "12"),
            Triple("$", "0012", "$12"),
            // Not one number: a separator lost between its parts is a lost key.
            Triple("0.0.0.0", "192.168.1.1", "192.1681.1"),
            // What could be the old digits with only some keys after them is not taken for replaced.
            Triple("5.0 kg", "500", "50.0 kg"),
            Triple("1.5", "1.5", "1.5."),
            // A comma that groups thousands does not stand for the typed decimal point.
            Triple("$1,000", "1.250", "$1,250"),
        )) {
            val screen = FakeScreen(listOf(field(shows)), changes = true)
            val error = failure { blindly(screen, value, listOf(field(had, focused = false))) }!!
            assertTrue(error, error.endsWith(lostOnTheWay))
        }
    }

    @Test
    fun aSeparatorThatMovedIsNotTakenForAFieldThatFillsFromTheRight() {
        for ((had, value, shows) in listOf(
            Triple("0", "1.25", ".125"),
            Triple("0.00", "1.25", "125."),
            Triple("0.00", "12.5", "1.25"),
        )) {
            val screen = FakeScreen(listOf(field(shows)), changes = true)
            blindly(screen, value, listOf(field(had, focused = false)))
            assertEquals(shows, listOf(value), screen.set)
        }
        for ((had, value, shows) in listOf(Triple("$0.00", "12.50", "$1250"), Triple("0 kg", "007", "07 kg"))) {
            val screen = FakeScreen(listOf(field(shows)), changes = true)
            assertTrue(shows, failure { blindly(screen, value, listOf(field(had, focused = false))) }!!.endsWith(lostOnTheWay))
        }
    }

    @Test
    fun aStartThatCameAheadOfASecondTryShortOfAKeyIsNotLeftInTheField() {
        // "qa@" of the first try, then the second one without its "a".
        val field = FakeField(email, "q@example.com", stuck = 3)
        field.typeIn(email)
        assertEquals(email, field.text)
        assertEquals(listOf("type $email", "type $email", "set $email"), field.done)
        // After a single typing the same text is the app's doing.
        val once = FakeField(onTyped = { "qa@q@example.com" })
        once.typeIn(email)
        assertEquals(listOf("type $email"), once.done)
    }

    @Test
    fun aStartThatCameAheadOfASecondTryShortOfTwoKeysIsNotLeftInTheField() {
        // "qa@" or "qa" of the first try, then the second one without two of its keys.
        for (stuck in listOf(3, 2)) {
            val field = FakeField(email, "q@exmple.com", stuck = stuck)
            field.typeIn(email)
            assertEquals(email, field.text)
            assertEquals(listOf("type $email", "type $email", "set $email"), field.done)
        }
    }

    @Test
    fun whatAFieldMakesOfASecondTryIsNotTakenForTwoLostKeys() {
        // A mark doubled by the field; a country code, a year or a label of its own before a text cut
        // at the end; and a text too short to tell.
        for ((value, shows) in listOf(
            "00 a1 b0" to "00  a1 b0", "@hcfe" to "@@hc", "+15550100" to "+1+155501",
            "20250315" to "20202503", "ID-48213" to "IDID-482", "1234" to "1224",
        )) {
            val field = FakeField("", shows)
            field.typeIn(value)
            assertEquals(shows, field.text)
            assertEquals(listOf("type $value", "type $value"), field.done)
        }
    }
}
