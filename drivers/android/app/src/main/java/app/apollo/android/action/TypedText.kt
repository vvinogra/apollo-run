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
 * Whether all of [part] could have been typed after a comma or a space that something came before: a tag
 * field takes what is before it, and a key lost after it leaves a part that [followsSeparator] does not.
 */
private fun mayFollowTag(part: String, whole: String) = whole.indices.any { at ->
    isSeparator(whole[at]) && !whole.take(at).all(::isSeparator) && isSubsequence(part, whole.substring(at + 1))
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
private fun judgePart(masked: Boolean, part: String, value: String, maxLength: Int): TypedText {
    if (value.hasLineBreak && withoutBreaks(part) == withoutBreaks(value)) return TypedText.CHANGED
    val verdict = typedText(part, value, maxLength)
    val missing = verdict == TypedText.CUT_OFF || verdict == TypedText.GAPPED
    return if (missing && !masked && followsSeparator(part, value)) TypedText.CHANGED else verdict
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
 * that holds keys of the text before or after the whole text got them twice, and is set to the text; so is, after a second typing, one that
 * holds a start of the text and then all of it but one or two keys. A password, which shows only a
 * length, is set where after a second typing it shows more than was to be there.
 *
 * A text with a line break is never typed again, as the break may have sent what came before it. It goes
 * in in one go (pasted or set), so no key is lost, and what the field made of it is left so. A field that
 * holds only what followed a line break, a space or a comma is left alone, and one that may have made a
 * tag at a comma or a space and then lost a key fails.
 *
 * Throws when the field declares a length limit and kept only the start, or when what it holds cannot
 * be put right. The messages give counts only (the text may be a secret).
 */
fun typeIntoField(field: TypedField, value: String, log: (String) -> Unit) =
    Typing(field, value, cleared = false, null, log).run()

/** A text field as the check after blind typing reads it; [id] tells it apart from one reading to the next. */
data class FieldText(
    val id: Any,
    val text: String,
    val masked: Boolean = false,
    val maxLength: Int = -1,
    val focused: Boolean = false,
)

/** The screen, as the check of a typing that started with no field focused reads it. */
interface BlindScreen {
    /** Whether an empty field reads "" and not its hint (API 26 and up). */
    val tellsHint: Boolean

    /** Every text field on screen now, in screen order. */
    fun fields(): List<FieldText>

    /** Whether the screen looks other than before the typing; true when that cannot be told. */
    fun changed(): Boolean

    /** Sets [text] into the field [id]; false when refused. */
    fun set(id: Any, text: String): Boolean

    /** Waits a moment for keys still on their way. */
    fun pause()
}

/** How long, in pauses, what was typed blindly is waited for. */
private const val BLIND_ROUNDS = 20

/** In how many of those the screen is looked at once: a picture takes long, and the call has a deadline. */
private const val ROUNDS_A_LOOK = 5

/** What a field holds that it did not: [text], at [at]. */
private class New(val field: FieldText, val text: String, val at: Int)

private fun newText(before: FieldText?, now: FieldText): New {
    val old = before?.text.orEmpty()
    // Dots tell only how many characters there are.
    if (now.masked) {
        val count = maxOf(0, now.text.length - old.length)
        return New(now, now.text.takeLast(count), now.text.length - count)
    }
    if (old == now.text) return New(now, "", 0)
    val start = old.commonPrefixWith(now.text).length
    val end = old.substring(start).commonSuffixWith(now.text.substring(start)).length
    return New(now, now.text.substring(start, now.text.length - end), start)
}

/** A number with at most one separator, as an amount or a time is typed; the group is what follows it. */
private val NUMBER = Regex("""\d+(?:[.,:](\d+))?""")

/** A separator after a digit, and the digits that follow it. */
private val FRACTION = Regex("""(?<=\d)([.,:])(\d+)""")

/** The last separator in [text] and how many digits follow it, as "." and 2 for "$1,000.00". */
private fun fraction(text: String) =
    FRACTION.findAll(text).lastOrNull()?.let { it.groupValues[1] to it.groupValues[2].length }

/**
 * Whether [now] reads as a field that takes digits at its end and formats them does once all of [value]
 * is in, as "0.00" reads "5.00" after "500", whether what it held stays before them or is replaced. Such
 * a field keeps its separator and the number of digits after it, and drops leading zeros. A typed decimal
 * part has at most two digits: three after a separator group thousands.
 */
private fun filledAtEnd(old: String, now: String, value: String): Boolean {
    val decimals = NUMBER.matchEntire(value)?.groupValues?.get(1)?.length ?: return false
    val shape = fraction(old) ?: return false
    if (fraction(now) != shape || (decimals != 0 && (decimals != shape.second || decimals > 2))) return false
    fun amount(text: String) = text.filter(Char::isDigit).trimStart('0')
    val shown = amount(now)
    // Replaced, unless the digits could be the old ones with only some of the typed ones after them.
    return shown == amount(old + value) || (!shown.startsWith(amount(old)) && shown == amount(value))
}

/** Whether [now] is what [before] read with [value] typed into it: at the cursor, or over a selection. */
private fun holdsWhole(before: FieldText?, now: FieldText, value: String): Boolean {
    val old = before?.text.orEmpty()
    if (now.masked) {
        // As many dots as before are an untouched password, unless it has the focus the keys went to.
        if (now.text.length == old.length && !now.focused) return false
        return now.text.length == value.length || now.text.length - old.length == value.length
    }
    if (old == now.text) return false
    return filledAtEnd(old, now.text, value) || (0..now.text.length - value.length).any { at ->
        val head = now.text.substring(0, at)
        val tail = now.text.substring(at + value.length)
        now.text.startsWith(value, at) && head.length + tail.length <= old.length && old.startsWith(head) && old.endsWith(tail)
    }
}

/** What [checkBlindTyping] answers when it passes without having seen the text arrive. */
const val TEXT_NOT_SEEN = "no field was seen to hold the text as typed: check that the input had an effect"

/**
 * Checks what arrived when no field had focus as typing started: a key can give a field focus before the
 * keyboard is connected to it, and the keys then arrive out of order or partly, and typing can move on
 * from field to field (a code split over boxes). So what is new in each text field since [before] is
 * judged, all of it together; a field that appeared since is read only when it has the focus, and what it
 * holds is taken for part of the text only where it is more than half of it. A password shows only dots:
 * with as many as before it counts as typed into only with focus, and when nothing else is new the only
 * filled one, if focused, is judged by all of them, where they are more than half of the text. A field that takes digits at
 * its end and formats them ("0.00" reads "5.00") holds a number when its digits do.
 *
 * Keys out of order in one field are set right. Lost ones fail; before API 26, where a hint reads like
 * a value and what is new against it means little, only where a field's whole reading is the text with
 * characters missing, more than half of it. When no field took anything and the screen looks as it did,
 * the text went nowhere and that fails too; a screen that changed is a game's or a terminal's, and is not
 * checked.
 *
 * Returns null when the text was seen to arrive, and [TEXT_NOT_SEEN] when it passes without that.
 */
fun checkBlindTyping(screen: BlindScreen, before: List<FieldText>, value: String, log: (String) -> Unit): String? {
    val was = before.associateBy { it.id }
    fun seen() = screen.fields().filter { it.id in was || it.focused }
    // In one field, or split over several.
    fun whole(fields: List<FieldText>) = fields.any { holdsWhole(was[it.id], it, value) } ||
        fields.joinToString("") { newText(was[it.id], it).text } == value
    var fields = seen()
    if (whole(fields)) return null
    // Looked at as the keys land too: a toast or an error they brought up may be gone later.
    var changed = screen.changed()
    var rounds = 0
    // A screen with no field to read that changed has nothing to wait for.
    while (rounds++ < BLIND_ROUNDS && !whole(fields) && !(fields.isEmpty() && changed)) {
        screen.pause()
        fields = seen()
        if (fields.isEmpty() && rounds % ROUNDS_A_LOOK == 0) changed = changed || screen.changed()
    }
    if (whole(fields)) return null

    // Text with a line break goes in in one go, and a field may drop what formats a number: not lost keys.
    fun formatted(text: String) = unformatted(text) == unformatted(value)
    fun arrived(count: Int) = "$count of the ${value.length} characters arrived"
    val tookFocus = "in a field that took focus while they were typed"
    // Before API 26 a hint passes for text that was there, so what is new against it means little.
    if (!screen.tellsHint && !value.hasLineBreak) {
        for (field in fields) {
            val text = field.text
            if (field.masked || text == was[field.id]?.text.orEmpty() || text.length * 2 <= value.length) continue
            val verdict = judgePart(false, text, value, field.maxLength)
            val missing = verdict == TypedText.CUT_OFF || verdict == TypedText.GAPPED
            check(!missing || formatted(text)) { "${arrived(text.length)} $tookFocus" }
        }
    }

    var news = fields.map { newText(was[it.id], it) }.filter { it.text.isNotEmpty() }
    // A password the keys replaced may show no more dots than before, so nothing in it is new: the only
    // filled one, if focused, is then judged by all it shows, where that is more than half of the text and
    // less than all a field could keep of it. Not before API 26, where the dots may be its hint, nor of a
    // text that submits or moves on to another field.
    if (news.isEmpty() && screen.tellsHint && value.isNotBlank() && value.none { it == '\t' || isLineBreak(it) }) {
        fields.singleOrNull { it.masked && it.text.isNotEmpty() }
            ?.takeIf { it.focused && it.text.length in value.length / 2 + 1 until unformatted(value).length }
            ?.let { news = listOf(New(it, it.text, 0)) }
    }
    if (news.isEmpty()) {
        // A space or a line break alone may change nothing.
        check(value.isBlank() || changed || screen.changed()) {
            "none of the ${value.length} characters typed reached a field, and the screen did not change"
        }
        return TEXT_NOT_SEEN.takeUnless { value.isBlank() }
    }
    val one = news.singleOrNull()
    val masked = news.any { it.field.masked }
    // A field that was not there may hold a text of its own.
    val appeared = news.all { it.field.id !in was }
    val typed = news.joinToString("") { it.text }
    val part = if (masked) value.take(typed.length) else typed
    val count = arrived(part.length)
    val limit = one?.field?.maxLength ?: -1
    val room = if (one == null || limit < 0) -1 else maxOf(0, limit - (one.field.text.length - one.text.length))
    when (judgePart(masked, part, value, room)) {
        TypedText.WHOLE -> return null
        TypedText.CHANGED -> return TEXT_NOT_SEEN.takeUnless { !masked && formatted(part) }
        TypedText.TOO_LONG -> throw cutByLimit(part, value, limit)
        TypedText.REORDERED -> {
            val failed = "$count out of order, and the field did not take the text set"
            val field = checkNotNull(one) { failed }.field
            val right = field.text.replaceRange(one.at, one.at + one.text.length, value)
            log("typed text: keys arrived out of order in a field that took focus on the way; setting the text")
            check(screen.set(field.id, right)) { failed }
            fun shown() = screen.fields().firstOrNull { it.id == field.id }.let { it == null || it.text == right }
            var waited = 0
            while (waited++ < BLIND_ROUNDS && !shown()) screen.pause()
            check(shown()) { failed }
        }
        TypedText.CUT_OFF, TypedText.GAPPED -> {
            if (!masked && formatted(part)) return null
            if (value.hasLineBreak || (appeared && part.length * 2 <= value.length)) return TEXT_NOT_SEEN
            check(!screen.tellsHint) { "$count $tookFocus" }
            return TEXT_NOT_SEEN
        }
    }
    return null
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
    /** Whether the text, or a part of it, was typed a second time. */
    private var typedAgain = false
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
                typedAgain = true
                changed = field.type(value, replacesAll)
                full = look(field.read(whole)) ?: return
                // A field that draws its own text may have taken both tries and show neither.
                check(changed || !nothingNew(full)) {
                    "none of the ${value.length} characters typed reached the field as far as it reads, although " +
                        "they were typed twice: it may hold them twice, so look at it before typing again"
                }
                if (same(full, whole)) full = lookForBoth() ?: return
            }
            if (passwordTwice(full)) return setPassword(full)
            part = part(full) ?: return
        }
        if (!same(full, whole)) {
            full = atRest(full) ?: return
            if (passwordTwice(full)) return setPassword(full)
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
     * A password shows only a length: more of it than was to be there, after a second typing, is the
     * first one having arrived after all.
     */
    private fun passwordTwice(full: String) = field.masked && typedAgain && full.length > whole.length

    /** Sets the password that was typed twice, once it has stopped growing from [seen]. */
    private fun setPassword(seen: String) {
        val full = atRest(seen) ?: return
        val arrived = "${full.length - head.length - tail.length} characters arrived for the ${value.length} typed"
        // Beside other characters it cannot be set: the field shows dots for them.
        check(replacesAll) { "$arrived in a password field that already held text: empty it and type again" }
        log("typed text: $arrived; setting the text")
        setWhole(full, arrived, "refused to have the text set")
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
        } || (part.startsWith(value) && isSubsequence(part.substring(value.length), value)) ||
            (typedAgain && (startThenAllBut(part, lost = 1, least = 1) || startThenAllButTwo(part)))
    }

    /**
     * The start of a first try, at least [least] keys of it, that arrived ahead of a second one, which
     * lost [lost] keys.
     */
    private fun startThenAllBut(part: String, lost: Int, least: Int): Boolean {
        val at = part.length - (value.length - lost)
        return at in least..value.length && value.startsWith(part.take(at)) && isSubsequence(part.substring(at), value)
    }

    /**
     * A field can hold as much for reasons of its own, so more is asked with two keys lost: two keys of
     * the first try, and letters or digits that differ from the text's, not only marks. Nor may the rest
     * be a start of the text: a field that adds a country code, a year or a label of its own and cuts the
     * end reads the same as a second try that lost its last two keys.
     */
    private fun startThenAllButTwo(part: String) = value.length >= 5 && startThenAllBut(part, lost = 2, least = 2) &&
        !value.startsWith(part.takeLast(value.length - 2)) &&
        part.filter(Char::isLetterOrDigit) != value.filter(Char::isLetterOrDigit)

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

    /** Typed or set again, a tag made from what came before a comma or a space would be made twice. */
    private fun checkNoTag(part: String) = check(field.masked || !mayFollowTag(part, value)) {
        "${part.length} of the ${value.length} characters arrived, and the field may have made a tag at a comma or a space, so they are not typed again"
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
        typedAgain = true
        val changed = field.type(value, replacesAll)
        var again = look(field.read(whole)) ?: return
        if (same(again, whole)) again = lookForBoth() ?: return
        if (!same(again, whole)) again = atRest(again) ?: return
        if (passwordTwice(again)) return setPassword(again)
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
        judgePart(field.masked, part, value, if (field.maxLength < 0) -1 else maxOf(0, field.maxLength - head.length - tail.length))
}
