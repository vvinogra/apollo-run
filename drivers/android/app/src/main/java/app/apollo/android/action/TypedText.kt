// Written for apollo-run (Apache-2.0).

package app.apollo.android.action

/** What stands where the typed text should be, against what was typed. */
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

private fun isLineBreak(c: Char) = c == '\n' || c == '\r'

/** A line break sends or submits in many fields. */
private val String.hasLineBreak get() = any(::isLineBreak)

private fun isSeparator(c: Char) = c == ',' || c.isWhitespace()

/**
 * Whether [part] is the end of [whole] from just after a line break, a space or a comma that something
 * else came before: separators alone are nothing an app would take. Spaces at the end do not count.
 */
private fun followsSeparator(part: String, whole: String): Boolean {
    val end = part.trimEnd()
    val all = whole.trimEnd()
    if (end.isEmpty() || end.length >= all.length || !all.endsWith(end)) return false
    val before = all.dropLast(end.length)
    return isSeparator(before.last()) && !before.all(::isSeparator)
}

/**
 * Whether all of [part] could have been typed after a comma that something came before: a tag field
 * takes what is before the comma, and a key lost after it leaves a part that [followsSeparator] does not.
 */
private fun mayFollowTag(part: String, whole: String) = whole.indices.any { at ->
    whole[at] == ',' && !whole.take(at).all(::isSeparator) && isSubsequence(part, whole.substring(at + 1))
}

/** [text] without what a field that formats a phone or card number or an amount may drop. */
private fun unformatted(text: String) = text.filterNot { it in " ()-+," }

/** [text] without what a field that submits on a line break uses up: the breaks, and the spaces at the end. */
private fun withoutBreaks(text: String) = text.filterNot(::isLineBreak).trimEnd()

/**
 * [typedText] for [part] of a field. A text with a line break that lacks only breaks and spaces at the
 * end was submitted by them. An app may take the start of the text as it is typed (a message sent
 * on return, a tag made at a comma or a space) and hold only what followed. That is its doing: typed
 * again, the start would be sent or added twice. A password's part is only a length, so that is not asked.
 */
private fun judgePart(field: TypedField, part: String, value: String, maxLength: Int): TypedText {
    if (value.hasLineBreak && withoutBreaks(part) == withoutBreaks(value)) return TypedText.CHANGED
    val verdict = typedText(part, value, maxLength)
    val missing = verdict == TypedText.CUT_OFF || verdict == TypedText.GAPPED
    return if (missing && !field.masked && followsSeparator(part, value)) TypedText.CHANGED else verdict
}

private fun cutByLimit(kept: String, value: String, maxLength: Int) = IllegalStateException(
    "the field kept only the first ${kept.length} of the ${value.length} characters typed (it allows $maxLength)"
)

/** A text field, as the typing checks read and change it. */
interface TypedField {
    /** The length limit the field declares, -1 for none. */
    val maxLength: Int

    /** A password field: it shows dots, so only the number of its characters can be checked. */
    val masked: Boolean

    /** Whether an empty field reads "" and not its hint (API 26 and up). */
    val tellsHint: Boolean

    /** What the field reads now; null when it cannot be checked, such as when another field has focus by now. */
    fun now(): String?

    /** What the field reads, once it reads [expected] or the wait ran out; null as for [now]. */
    fun read(expected: String): String?

    /** Where the selection, or the cursor, starts and ends; -1 when the field does not say. */
    fun selection(): Pair<Int, Int>

    /** Selects [start] until [end], so that typing replaces it; false when the field does not take that. */
    fun select(start: Int, end: Int): Boolean

    /** Puts [text] into the field in one go, past the keyboard and its key restrictions; false when refused. */
    fun set(text: String): Boolean

    /** Waits for the app and the keyboard to take in that the field was changed. */
    fun settle() {}

    /**
     * Types [text] where the selection is; [replacesAll] when that is all the field holds. True when
     * the field reported a change of its text.
     */
    fun type(text: String, replacesAll: Boolean): Boolean
}

/**
 * Types [value] into [field] once it was cleared. A field that puts a value of its own back, such as a
 * default, gets all of it selected, so the typed text replaces it: typed next to it the field would
 * hold another text, and setting the text would get past the field's key rules.
 *
 * What cannot be selected is either what the empty field shows (a hint before API 26, a placeholder
 * that reads as text), gone once something is typed, or a value that stays: then the action fails.
 * A prefix ("+1 ") that comes back over the first keys typed over it is typed after instead, and only
 * the rest of a text that starts with it.
 */
fun typeIntoClearedField(field: TypedField, value: String, log: (String) -> Unit) {
    val left = field.now()
    val unselectable = left?.takeIf { it.isNotEmpty() && !field.select(0, it.length) }
    Typing(field, value, cleared = true, unselectable, log).run()
}

/**
 * Types [value] into [field], where its cursor or selection is, and puts right what went wrong on the
 * way. Only what stands where the text was typed is judged: when the text around it changed, that is
 * the app's doing.
 *
 * If not one key arrived (the field reads as before and reported no change, also once the app is
 * idle) the text is typed once more, and the action fails if that brings nothing either. It is not
 * set then: a field that refuses every character looks the same. A field that takes the text and
 * empties itself does report a change, and is left alone.
 *
 * Keys out of order are set whole. Missing characters are either keys that were lost or ones the field
 * refuses (`android:digits`, a numeric keyboard), and setting the text would slip past such a rule: so
 * the field is put back as it was and the text typed once more. The field's own rule drops the same
 * characters again, and its result is kept; a keyboard that lost a key does not, and whatever is still
 * missing is then set.
 *
 * Nothing is judged while the field still changes, so keys that are late are not typed again. A field
 * that holds keys of the text before or after the whole text got them twice, and is set to the text.
 *
 * A text with a line break is never typed again, as the break may have sent what came before it. It goes
 * in in one go (pasted or set), so no key is lost, and what the field made of it is left so. A field that
 * holds only what followed a line break, a space or a comma is left alone, and one that may have made a
 * tag at a comma and then lost a key fails.
 *
 * Throws when the field declares a length limit and kept only the start, or when what it holds cannot
 * be put right. The messages give counts only (the text may be a secret).
 */
fun typeIntoField(field: TypedField, value: String, log: (String) -> Unit) =
    Typing(field, value, cleared = false, null, log).run()

/**
 * Checks what arrived when no field had focus as typing started and [field] has it by now: a key can give
 * a field focus before the keyboard is connected to it, and the keys then arrive out of order or partly.
 * What the field held is not known, so only the text, or a part of it, alone in the field is judged. Keys
 * out of order are set whole; lost ones fail. Before API 26 a hint reads like a value, so only the order
 * is checked there.
 */
fun checkBlindTyping(field: TypedField, value: String, log: (String) -> Unit) {
    val now = field.read(value)?.takeIf { it.isNotEmpty() } ?: return
    val part = if (field.masked) value.take(now.length) else now
    val count = "${part.length} of the ${value.length} characters arrived"
    when (judgePart(field, part, value, field.maxLength)) {
        TypedText.WHOLE, TypedText.CHANGED -> return
        TypedText.TOO_LONG -> throw cutByLimit(part, value, field.maxLength)
        TypedText.REORDERED -> {
            log("typed text: keys arrived out of order in a field that took focus on the way; setting the text")
            val set = field.set(value) && field.read(value).let { it == null || it == value }
            check(set) { "$count out of order, and the field did not take the text set" }
        }
        // A code split over boxes leaves a few characters in the last one: lost keys are judged only
        // where more than half the text is.
        TypedText.CUT_OFF, TypedText.GAPPED -> {
            // A text with a line break is pasted in one go, and a field may drop what formats a number:
            // neither is keys lost.
            if (value.hasLineBreak || (!field.masked && unformatted(part) == unformatted(value))) return
            check(!field.tellsHint || part.length * 2 <= value.length) { "$count in a field that took focus while they were typed" }
        }
    }
}

/** How often a field that still changes is waited for before it is judged as it is; kept well within the host's deadline. */
private const val REST_ROUNDS = 3

/** One typing into a field: what it held, which part of that the text replaces, and what became of it. */
private class Typing(
    private val field: TypedField,
    /** The text to type; only the rest of it once a prefix it starts with is typed after. */
    private var value: String,
    /** Whether the field was cleared just before. */
    private val cleared: Boolean,
    /** What clearing left in the field that could not be selected, or null. */
    private val left: String?,
    private val log: (String) -> Unit,
) {
    /** What the field reads while empty, where that is known and it is not "". */
    private var hint = left
    private var held = ""
    private var start = 0
    private var end = 0

    private val head get() = held.substring(0, start)
    private val tail get() = held.substring(end)

    /** What the field should read once the text is typed. */
    private val whole get() = head + value + tail
    private val replacesAll get() = start == 0 && end == held.length

    fun run() {
        val before = field.now()
        if (before == null) {
            field.type(value, false)
            return
        }
        held = shown(before)
        val (from, to) = field.selection()
        val known = from >= 0 && to >= 0
        start = if (known) minOf(from, to, held.length) else held.length
        end = if (known) minOf(maxOf(from, to), held.length) else held.length
        // Before API 26 an empty field reads its hint, with the cursor at its start or nowhere. A hint
        // cannot be selected, which tells it from text while it still shows: once typed over, a text
        // that holds the hint ("100" for "0") would pass for one that was there.
        if (!field.tellsHint && held.isNotEmpty() && (!known || (start == 0 && end == 0))) {
            if (field.select(0, held.length)) {
                check(field.select(start, end)) { "the cursor could not be put back before typing" }
            } else {
                hint = held
                held = ""
                start = 0
                end = 0
            }
        }
        typeAndCheck()
    }

    private fun typeAndCheck() {
        var changed = field.type(value, replacesAll)
        // Before API 26 a hint reads like a value: wait for the likelier outcome.
        var full = look(field.read(if (!field.tellsHint && start == 0 && end == 0) value else whole)) ?: return
        var part = part(full) ?: return
        if (judge(part) == TypedText.TOO_LONG) throw cutByLimit(part, value, field.maxLength)
        if (!changed && nothingNew(full)) {
            // The keys may still be on their way on a busy device: typed again, they would be in twice.
            field.settle()
            full = look(field.read(whole)) ?: return
            if (nothingNew(full) && value.hasLineBreak) {
                // A line break alone may submit and change nothing.
                check(value.isBlank()) { "none of the ${value.length} characters typed reached the field" }
                return
            }
            if (nothingNew(full)) {
                log("typed text: none of the ${value.length} characters arrived; typing it again")
                changed = field.type(value, replacesAll)
                full = look(field.read(whole)) ?: return
                check(changed || !nothingNew(full)) { "none of the ${value.length} characters typed reached the field" }
                if (!field.masked && same(full, whole)) full = lookForBoth() ?: return
            }
            part = part(full) ?: return
        }
        if (!same(full, whole)) {
            full = atRest(full) ?: return
            part = part(full) ?: return
        }
        if (swallowedByPrefix(part, full)) typeAfterPrefix() else putRight(part, full)
    }

    /**
     * What the field reads once it stops changing, from [seen]. On a busy device keys are still on their
     * way when the wait for the whole text runs out: judged then, they would be typed a second time.
     * Each round waits for the whole text once more, which ends early only when that is there.
     */
    private fun atRest(seen: String): String? {
        var last = seen
        repeat(REST_ROUNDS) {
            field.settle()
            val now = look(field.read(whole)) ?: return null
            if (same(now, last)) return now
            last = now
        }
        return last
    }

    /**
     * What the field reads after a wait for the text to show twice. The field can read whole once the
     * first try arrives after all, with the second one still on its way.
     */
    private fun lookForBoth(): String? {
        val later = look(field.read(head + value + value + tail)) ?: return null
        // Only more text says the first try came in after all: a field that took the text may cut or empty it.
        return if (later.length > whole.length) later else whole
    }

    /**
     * Whether [part] is the text with keys of its own before or after it, cut at the field's length limit
     * if it has one: they arrived twice, as when a try that was taken for lost arrives after all. Not asked of a
     * password, which shows only a length, nor of a text with a line break, which is never typed again.
     */
    private fun arrivedTwice(part: String): Boolean {
        if (field.masked || value.hasLineBreak || value.startsWith(part)) return false
        val limit = if (field.maxLength < 0) -1 else field.maxLength - head.length - tail.length
        return (1..part.length).any { at ->
            val rest = part.substring(at)
            // Cut at the limit, at least as much of the text follows as stands before it: less could be anything.
            val there = rest == value || (part.length == limit && rest.length >= at && value.startsWith(rest))
            there && isSubsequence(part.take(at), value)
        } || (part.startsWith(value) && isSubsequence(part.substring(value.length), value))
    }

    /** Sets the text over one that has keys of it twice; the field reads [full] by now. */
    private fun setOnce(part: String, full: String) {
        val arrived = "${part.length} characters arrived for the ${value.length} typed"
        log("typed text: $arrived; setting the text")
        setWhole(full, arrived, "refused to have the text set")
    }

    /**
     * A prefix the field puts back when it is removed swallows the first keys typed over it, and the
     * field then reads the prefix and what it made of the rest. A default that comes back can read the
     * same way, so the field is asked: it replaces a text without its prefix, and lets a default be
     * replaced.
     */
    private fun swallowedByPrefix(part: String, full: String): Boolean {
        val shape = cleared && replacesAll && held.isNotEmpty() && part != value && part != held + value && part.startsWith(held)
        // The whole of what would follow, as a default may reject a part of it. Without line breaks: set
        // into a composer, one could send.
        if (!shape || !field.set(value.removePrefix(held).filterNot(::isLineBreak))) return false
        field.settle()
        if (field.read(held) == held) return true
        // A default: what the field made of the typed text is put back.
        field.set(full)
        check((field.read(full) ?: return false) == full) {
            "what the field made of the text could not be restored after asking whether it keeps a prefix"
        }
        return false
    }

    private fun typeAfterPrefix() {
        check(!value.hasLineBreak) { "the field put its prefix back over the first keys, and a text with a line break is not typed again" }
        log("typed text: the field put its prefix back over the first keys; typing after it")
        // Set text leaves the cursor at its end.
        check(field.set(held)) { "the field put a prefix back over the first keys typed, and refused to have it set" }
        field.settle()
        value = value.removePrefix(held)
        start = held.length
        end = held.length
        if (value.isNotEmpty()) typeAndCheck()
    }

    /** The field reads as it did before typing, which is not how it should read afterwards. */
    private fun nothingNew(full: String) = same(full, held) && !same(full, whole)

    /** Puts right what [first], the typed part of [full], got wrong. */
    private fun putRight(first: String, full: String) {
        if (arrivedTwice(first)) return setOnce(first, full)
        when (judge(first)) {
            TypedText.WHOLE, TypedText.CHANGED -> return
            TypedText.TOO_LONG -> throw cutByLimit(first, value, field.maxLength)
            TypedText.REORDERED -> setInstead("keys arrived out of order", first, full)
            TypedText.CUT_OFF, TypedText.GAPPED -> {
                // Pasted or set in one go, so what is missing is the field's own; and the break may have
                // sent or submitted what came before it.
                if (value.hasLineBreak) return
                checkNoTag(first)
                typeAgain(first, full)
            }
        }
    }

    /** Typed or set again, a tag made from what came before a comma would be made twice. */
    private fun checkNoTag(part: String) = check(field.masked || !mayFollowTag(part, value)) {
        "${part.length} of the ${value.length} characters arrived, and the field may have made a tag at a comma, so they are not typed again"
    }

    /** Sets the text where typing [first] of it went wrong; the field reads [full] by now. */
    private fun setInstead(trouble: String, first: String, full: String) {
        log("typed text: $trouble (${first.length} of ${value.length} characters); setting the text")
        setWhole(full, "${first.length} of the ${value.length} characters arrived as typed", "refused to have the text set")
    }

    /**
     * Sets the whole text and reads it back: a field may say yes and ignore it, or cut it at its length
     * limit. One that strips characters can read as it did [before], so it is put back and set again:
     * one that ignores being set does not change then.
     */
    private fun setWhole(before: String, arrived: String, refusal: String) {
        val now = setAndRead(arrived, refusal) ?: return
        if (same(now, whole) || !same(now, before)) return
        val unchanged = "$arrived, and the field did not take a change"
        check(field.set(held)) { unchanged }
        val putBack = checkNotNull(field.read(held)?.let(::shown)) { unchanged }
        check(!same(putBack, before)) { unchanged }
        val again = setAndRead(arrived, refusal) ?: return
        check(same(again, whole) || !same(again, putBack)) { unchanged }
    }

    private fun setAndRead(arrived: String, refusal: String): String? {
        check(field.set(whole)) { "$arrived, and the field $refusal" }
        val now = field.read(whole)?.let(::shown) ?: return null
        part(now)?.let { if (judge(it) == TypedText.TOO_LONG) throw cutByLimit(it, value, field.maxLength) }
        return now
    }

    /** Puts the field back as it was and types again; sets the text when keys are lost once more. */
    private fun typeAgain(first: String, full: String) {
        val at = first.commonPrefixWith(value).length
        log("typed text: characters are missing (${first.length} of ${value.length}, the first at $at); typing it again")
        val arrived = "${first.length} of the ${value.length} characters arrived"
        if (field.masked) {
            // What a password field held is unknown: it can only be emptied and typed into again.
            check(replacesAll) { "$arrived in a password field that already held text, which cannot be put back to type again" }
            held = ""
            start = 0
            end = 0
        }
        val emptying = held.isEmpty()
        // Typing into a field that could not be put back would add to what it holds.
        check(field.set(held)) { "$arrived, and the field refused to be ${if (emptying) "cleared" else "put back"} to type again" }
        field.settle()
        // Emptying a field can move focus (code boxes), and the keys would go into another one.
        val now = checkNotNull(field.read(held)?.let(::shown)) {
            "$arrived, and ${if (emptying) "emptying" else "restoring"} the field to type again moved focus"
        }
        // Reading as before, the field may have ignored that, and may ignore a set as well.
        if (now == full) {
            log("typed text: the field reads the same once put back; setting the text")
            setWhole(full, arrived, "did not take a change")
            return
        }
        if (!same(now, held)) {
            // It puts a value of its own back: typed over all of it, so the field's key rules still apply.
            check(replacesAll) { "$arrived, and the field could not be put back to type again" }
            held = now
            start = 0
            end = now.length
        }
        // Set text leaves the cursor at its end; anywhere else it has to be put there.
        if (start != held.length) {
            check(field.select(start, end)) { "$arrived, and the text to type over could not be selected" }
        }
        val changed = field.type(value, replacesAll)
        var again = look(field.read(whole)) ?: return
        if (!field.masked && same(again, whole)) again = lookForBoth() ?: return
        if (!same(again, whole)) again = atRest(again) ?: return
        val second = part(again) ?: return
        if (arrivedTwice(second)) return setOnce(second, again)
        // The same again: the field's own rule.
        if (second == first) return
        when (judge(second)) {
            TypedText.WHOLE -> return
            TypedText.TOO_LONG -> throw cutByLimit(second, value, field.maxLength)
            // Something else the app made of it is kept, also a field that took the text and emptied
            // itself; nothing there and no change reported means the keys were lost.
            TypedText.CHANGED -> if (second.isNotEmpty() || changed) return
            TypedText.CUT_OFF, TypedText.GAPPED -> checkNoTag(second)
            TypedText.REORDERED -> {}
        }
        setInstead("keys were lost again (${second.length} of ${value.length})", first, again)
    }

    private fun shown(text: String) = if (text == hint) "" else text

    /** What the field reads after typing, with a hint read as "". */
    private fun look(full: String?): String? {
        if (full == null) return null
        val read = shown(full)
        check(!keptBeside(read)) { "the field put a value back when cleared, and the text was typed next to it" }
        return read
    }

    /**
     * Whether what clearing left, and could not be selected, is still there with the typed text next to
     * it. Only the two whole: a formatted text may well start or end with what a hint read ("1,000", "0").
     * Where a hint is told apart (API 26), what was left is a value, and case or punctuation the app
     * changed does not make it part of the text.
     */
    private fun keptBeside(full: String): Boolean {
        val kept = left?.takeIf { it.isNotEmpty() } ?: return false
        if (field.masked) return full.length == kept.length + value.length
        val loose = field.tellsHint && kept.any(Char::isLetterOrDigit) && value.any(Char::isLetterOrDigit)
        fun plain(text: String) = if (loose) text.filter(Char::isLetterOrDigit).lowercase() else text
        val read = plain(full)
        return read == plain(kept) + plain(value) || read == plain(value) + plain(kept)
    }

    /** What stands where the text was typed, or null when the text around it is not as it was. */
    private fun part(full: String): String? {
        val around = head.length + tail.length
        if (field.masked) return (full.length - around).takeIf { it in 0..value.length }?.let(value::take)
        if (full.length < around || !full.startsWith(head) || !full.endsWith(tail)) return null
        return full.substring(head.length, full.length - tail.length)
    }

    private fun same(a: String, b: String) = if (field.masked) a.length == b.length else a == b

    private fun judge(part: String) =
        judgePart(field, part, value, if (field.maxLength < 0) -1 else maxOf(0, field.maxLength - head.length - tail.length))
}
