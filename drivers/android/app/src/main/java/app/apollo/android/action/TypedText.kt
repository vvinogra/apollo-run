// Written for apollo-run (Apache-2.0).

package app.apollo.android.action

/** What a field that was empty before typing holds, against what was typed into it. */
enum class TypedText {
    /** The text, as typed. */
    WHOLE,

    /** The same characters in another order: the keys were delivered out of order. */
    REORDERED,

    /** Only the start of the text: the end was lost. */
    CUT_OFF,

    /** Only some of the characters, in their order, and not just the start: some went missing on the way. */
    GAPPED,

    /** Only the start, at the length limit the field declares: the field cut it off. */
    TOO_LONG,

    /** Anything else: a formatter, or a field that cleared itself, which is the app's doing. */
    CHANGED,
}

/** Compares what the field reads ([actual]) with what was typed. [maxLength] is -1 when the field declares no limit. */
fun typedText(actual: String, expected: String, maxLength: Int): TypedText {
    if (actual == expected) return TypedText.WHOLE
    val prefix = actual.length < expected.length && expected.startsWith(actual)
    if (prefix && maxLength in 0 until expected.length && actual.length >= maxLength) return TypedText.TOO_LONG
    val reordered = actual.length == expected.length && actual.toList().sorted() == expected.toList().sorted()
    if (reordered) return TypedText.REORDERED
    if (actual.isEmpty() || actual.length >= expected.length) return TypedText.CHANGED
    if (prefix) return TypedText.CUT_OFF
    return if (isSubsequence(actual, expected)) TypedText.GAPPED else TypedText.CHANGED
}

/** Whether the characters of [part] all appear in [whole], in the same order. */
private fun isSubsequence(part: String, whole: String): Boolean {
    var next = 0
    for (c in whole) if (next < part.length && part[next] == c) next++
    return next == part.length
}

/**
 * Whether an emptied field that reads [text] is empty. Before API 26 ([tellsHint] false) an empty
 * field reads its hint, which is what it read [before] anything was typed.
 */
fun readsAsEmpty(text: String, before: String, tellsHint: Boolean): Boolean = text.isEmpty() || (!tellsHint && text == before)

/** The field that was empty before typing, as [checkTypedText] reads and changes it. */
interface TypedField {
    /** The length limit the field declares, -1 for none. */
    val maxLength: Int

    /**
     * What the field reads, once it reads [expected] or the wait ran out; null when it cannot be
     * checked, such as when another field has focus by now.
     */
    fun read(expected: String): String?

    /** Puts [text] into the field in one go, past the keyboard and its key restrictions; false when refused. */
    fun set(text: String): Boolean

    /** Waits for the app and the keyboard to take in that the field was emptied. */
    fun settle() {}

    /** Types [text] into the field again, the way it went in the first time. */
    fun type(text: String)
}

/**
 * Puts right what typing [expected] into the empty [field] got wrong on the way. Keys out of order are
 * set whole. Missing characters are either keys that were lost or ones the field refuses
 * (`android:digits`, a numeric keyboard), and setting the text would slip past such a rule: so the
 * text is typed once more. The field's own rule drops the same characters again, and its result is
 * kept; a keyboard that lost a key does not, and whatever is still missing is then set.
 *
 * Keys go only into a field that is empty again. One that puts a value back when emptied would take
 * them on top of it, so there the text is set, although that gets past a key rule of the same field.
 *
 * Throws when the field declares a length limit and kept only the start, or when what it holds cannot
 * be put right. The messages give counts only (the text may be a secret).
 */
fun checkTypedText(field: TypedField, expected: String, log: (String) -> Unit) {
    val actual = field.read(expected) ?: return
    fun cutByLimit(held: String) = IllegalStateException(
        "the field kept only the first ${held.length} of the ${expected.length} characters typed (it allows ${field.maxLength})"
    )
    // A field may say yes to a set and ignore it, or cut the text at its limit, so it is read back.
    // [held] is what it read before: still reading that, it did not take the text.
    fun setWhole(held: String, arrived: String, refusal: String) {
        check(field.set(expected)) { "$arrived, and the field $refusal" }
        val now = field.read(expected) ?: return
        if (typedText(now, expected, field.maxLength) == TypedText.TOO_LONG) throw cutByLimit(now)
        check(now == expected || now != held) { "$arrived, and the field did not take a change" }
    }
    var held = actual
    val trouble = when (typedText(actual, expected, field.maxLength)) {
        TypedText.WHOLE, TypedText.CHANGED -> return
        TypedText.TOO_LONG -> throw cutByLimit(actual)
        TypedText.REORDERED -> "keys arrived out of order"
        TypedText.CUT_OFF, TypedText.GAPPED -> {
            val at = actual.commonPrefixWith(expected).length
            log("typed text: characters are missing (${actual.length} of ${expected.length}, the first at $at); typing it again")
            // Typing into a field that could not be cleared would add to what it holds.
            check(field.set("")) {
                "${actual.length} of the ${expected.length} characters arrived, and the field refused to be cleared to type again"
            }
            field.settle()
            // Emptying a field can move focus (code boxes), and the keys would go into another one.
            val emptied = checkNotNull(field.read("")) {
                "${actual.length} of the ${expected.length} characters arrived, and emptying the field to type again moved focus"
            }
            // Reading as before, the field may have ignored the clear, and may ignore a set as well.
            if (emptied == actual) {
                log("typed text: the field reads the same once cleared; setting the text")
                setWhole(actual, "${actual.length} of the ${expected.length} characters arrived", "did not take a change")
                return
            }
            if (emptied.isNotEmpty()) {
                held = emptied
                "characters are missing and the field does not stay empty"
            } else {
                field.type(expected)
                val again = field.read(expected) ?: return
                // The same again: the field's own rule.
                if (again == actual) return
                when (typedText(again, expected, field.maxLength)) {
                    TypedText.WHOLE -> return
                    TypedText.TOO_LONG -> throw cutByLimit(again)
                    // Something else the app made of it is kept; nothing at all means the keys were lost.
                    TypedText.CHANGED -> if (again.isNotEmpty()) return
                    TypedText.REORDERED, TypedText.CUT_OFF, TypedText.GAPPED -> {}
                }
                held = again
                "keys were lost again (${again.length} of ${expected.length})"
            }
        }
    }
    log("typed text: $trouble (${actual.length} of ${expected.length} characters); setting the text")
    setWhole(held, "${actual.length} of the ${expected.length} characters arrived as typed", "refused to have the text set")
}
