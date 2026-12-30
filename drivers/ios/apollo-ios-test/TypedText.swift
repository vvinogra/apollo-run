// Written for apollo-run (Apache-2.0).

/// What a field holds after typing, against what was typed into it. The iOS half of the check the
/// Android driver makes (action/TypedText.kt), for a field that may already have held text.
///
/// Free of UIKit and XCTest, so the tests build it with the host's swiftc
/// (packages/devices/src/test/ios-typed-text.test.ts, drivers/ios/unit-tests/typed-text).
enum TypedText: String {
    /// The text is in the field, wherever the cursor was and whatever selection it replaced.
    case whole
    /// Only some of the characters, in their order: keys were lost, or the field refuses some.
    case missing
    /// The same characters in another order.
    case reordered
    /// Anything else: a formatter, or a field that emptied itself. The app's doing.
    case changed
}

struct TypedComparison: Equatable {
    var outcome: TypedText
    /// How many of the typed characters are in the field, for `missing` and `reordered`.
    var arrived = 0
    /// What deleting those should leave in the field.
    var rest = ""
    /// Only the start of the text arrived, and more than spaces is left out: a length limit, most likely.
    var cutOff = false
    /// The field holds only part of what follows the last space or comma, as a tag field that took
    /// the earlier tags and lost a key in the last one would: typing again would add those twice.
    var startTaken = false
}

extension TypedText {
    /// Compares what the field reads now (`after`) with what it read before typing. Case is not
    /// compared: the keyboard may capitalise, and a field may upper-case what it is given.
    static func compare(before: String, typed: String, after: String) -> TypedComparison {
        // A line break is one, however it is written: a field may keep CR LF as LF.
        func folded(_ value: String) -> [String] { value.map { $0.isNewline ? "\n" : $0.lowercased() } }
        let old = folded(before)
        let text = folded(typed)
        let now = folded(after)
        if text.isEmpty { return TypedComparison(outcome: .whole) }
        // Nothing arrived, or the field took it and emptied itself again: nothing to tell them apart.
        if now.isEmpty || now == old { return TypedComparison(outcome: .changed) }

        var prefix = 0
        while prefix < min(old.count, now.count), old[prefix] == now[prefix] { prefix += 1 }
        var suffix = 0
        while suffix < min(old.count, now.count), old[old.count - 1 - suffix] == now[now.count - 1 - suffix] { suffix += 1 }

        // The field is a start of the old text, then what was typed, then an end of the old text. The
        // two ends are shorter than the old text when the typed text replaced a selection.
        for start in 0...prefix {
            let end = now.count - start - text.count
            if end >= 0, end <= suffix, start + end <= old.count, Array(now[start..<(start + text.count)]) == text {
                return TypedComparison(outcome: .whole)
            }
        }

        // An app may take the start of the text as it is typed (a message sent on return, a tag made
        // at a comma or a space) and hold only the rest. That is its doing: typing the text again
        // would send or add the first part twice. Keys lost up to a separator look the same.
        // A start of the text that happens to end it too ("New York, New York" cut at 8) is taken
        // for a length limit, unless it is one word, as a tag field would keep, or follows a line
        // break there, as the second line a composer holds would.
        // A tag field may keep the space typed after its last comma, and hold only that.
        func isBlank(_ character: String) -> Bool { character.allSatisfy(\.isWhitespace) }
        if now.allSatisfy(isBlank), text.last(where: { !isBlank($0) }) == "," { return TypedComparison(outcome: .changed) }
        let isStart: Bool = now.count < text.count && Array(text.prefix(now.count)) == now
        let keptStart: Bool = isStart && now.contains(" ")
        var afterBreak = false
        if now.count < text.count, Array(text.suffix(now.count)) == now { afterBreak = text[text.count - now.count - 1] == "\n" }
        if (!keptStart || afterBreak) && isAfterSeparator(now, of: text) { return TypedComparison(outcome: .changed) }

        // Otherwise the reading that keeps the most of the old text: a selection is the rarer case.
        let most = min(old.count, now.count, prefix + suffix)
        let least = max(0, now.count - text.count)
        for keeps in stride(from: most, through: least, by: -1) {
            let count = now.count - keeps
            for start in stride(from: min(prefix, keeps), through: max(0, keeps - suffix), by: -1) {
                let end = keeps - start
                let middle = now[start..<(start + count)]
                if count == text.count, middle.sorted() == text.sorted() {
                    return TypedComparison(outcome: .reordered, arrived: count, rest: kept(after, start, end))
                }
                if count > 0, count < text.count, isSubsequence(middle, of: text) {
                    let isStart = Array(middle) == Array(text[0..<count])
                    return TypedComparison(
                        outcome: .missing,
                        arrived: count,
                        rest: kept(after, start, end),
                        cutOff: isStart && !text[count...].allSatisfy { $0.allSatisfy(\.isWhitespace) },
                        startTaken: isInLastPiece(now, of: text) || isAfterSeparator(now, of: text)
                    )
                }
            }
        }
        return TypedComparison(outcome: .changed)
    }

    /// Whether the field reads as it did before typing: nothing arrived, or it took the text and
    /// emptied itself again. A password field can only be judged by its length.
    static func readsAsBefore(before: String, after: String, secure: Bool) -> Bool {
        secure ? before.count == after.count : before == after
    }

    /// A password field reads one bullet a character, so only lengths can be compared. One as long as
    /// before is said to read as before, even where it held as much as was typed. Fewer characters
    /// than were typed means some are missing: a password field may drop its old text when typing
    /// starts, so more than that cannot be told from the text having replaced it.
    static func compareSecure(before: Int, typed: Int, after: Int) -> TypedComparison {
        if after == 0 || after == before { return TypedComparison(outcome: .changed) }
        if after >= typed { return TypedComparison(outcome: .whole) }
        return TypedComparison(outcome: .missing, arrived: after)
    }

    /// Whether what the field holds cannot be read back after this key: a tab moves on, a delete takes
    /// away and, in a one-line field, a line break submits.
    static func endsCheck(_ key: Character, multiline: Bool) -> Bool {
        "\t\u{8}\u{7F}".contains(key) || (!multiline && key.isNewline)
    }

    /// Whether a field that was told to delete all it holds is empty. A web editor
    /// (contenteditable) keeps one line break as its empty line, which nothing deletes.
    static func isCleared(_ left: String, multiline: Bool) -> Bool {
        left.isEmpty || (multiline && left == "\n")
    }

    /// Whether all but line breaks arrived, as in a field that takes Return as "done" or drops blank
    /// lines. A text with a line break is not typed again, so nothing else tells this from lost keys.
    static func allButLineBreaksArrived(before: String, typed: String, after: String) -> Bool {
        func joined(_ value: String) -> String { value.filter { !$0.isNewline } }
        return compare(before: joined(before), typed: joined(typed), after: joined(after)).outcome == .whole
    }

    /// Whether `value` is the end of `typed` from just after a newline, a space or a comma. Trailing
    /// spaces do not count.
    private static func isAfterSeparator(_ value: [String], of typed: [String]) -> Bool {
        func trimmed(_ characters: [String]) -> [String] {
            var result = characters
            while result.last?.allSatisfy(\.isWhitespace) == true { result.removeLast() }
            return result
        }
        let value = trimmed(value), typed = trimmed(typed)
        guard !value.isEmpty, value.count < typed.count, Array(typed.suffix(value.count)) == value else { return false }
        return isSeparator(typed[typed.count - value.count - 1])
    }

    /// Whether `value` reads as what is left of the last piece of `typed`, the one after its last
    /// space or comma. Separators at the end of `typed` and spaces around `value` do not count.
    private static func isInLastPiece(_ value: [String], of typed: [String]) -> Bool {
        var typed = typed
        while typed.last.map(isSeparator) == true { typed.removeLast() }
        guard let last = typed.lastIndex(where: isSeparator) else { return false }
        var value = value[...]
        while value.first?.allSatisfy(\.isWhitespace) == true { value = value.dropFirst() }
        while value.last?.allSatisfy(\.isWhitespace) == true { value = value.dropLast() }
        // Nothing of it is part of it too: a lost last word, after the space a tag field kept.
        return isSubsequence(value, of: Array(typed[(last + 1)...]))
    }

    private static func isSeparator(_ character: String) -> Bool {
        character == "," || character.allSatisfy(\.isWhitespace)
    }

    private static func kept(_ value: String, _ start: Int, _ end: Int) -> String {
        String(value.prefix(start)) + String(value.suffix(end))
    }

    private static func isSubsequence(_ part: ArraySlice<String>, of whole: [String]) -> Bool {
        var index = part.startIndex
        for character in whole where index < part.endIndex && part[index] == character { index += 1 }
        return index == part.endIndex
    }
}
