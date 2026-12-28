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
}

extension TypedText {
    /// Compares what the field reads now (`after`) with what it read before typing. Case is not
    /// compared: the keyboard may capitalise, and a field may upper-case what it is given.
    static func compare(before: String, typed: String, after: String) -> TypedComparison {
        let old = before.map { $0.lowercased() }
        let text = typed.map { $0.lowercased() }
        let now = after.map { $0.lowercased() }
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
        if isAfterSeparator(now, of: text) { return TypedComparison(outcome: .changed) }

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
                        cutOff: isStart && !text[count...].allSatisfy { $0.allSatisfy(\.isWhitespace) }
                    )
                }
            }
        }
        return TypedComparison(outcome: .changed)
    }

    /// A password field reads one bullet a character, so only lengths can be compared. Fewer
    /// characters than were typed means some are missing: a password field may drop its old text when
    /// typing starts, so more than that cannot be told from the text having replaced it.
    static func compareSecure(before: Int, typed: Int, after: Int) -> TypedComparison {
        if after >= typed { return TypedComparison(outcome: .whole) }
        if after == 0 || after == before { return TypedComparison(outcome: .changed) }
        return TypedComparison(outcome: .missing, arrived: after)
    }

    /// Whether `value` is the end of `typed` from just after a newline, a space or a comma. Spaces
    /// at either end of the two do not count.
    private static func isAfterSeparator(_ value: [String], of typed: [String]) -> Bool {
        func trimmed(_ characters: [String]) -> [String] {
            var result = characters
            while result.last?.allSatisfy(\.isWhitespace) == true { result.removeLast() }
            return result
        }
        let value = trimmed(value), typed = trimmed(typed)
        guard !value.isEmpty, value.count < typed.count, Array(typed.suffix(value.count)) == value else { return false }
        let before = typed[typed.count - value.count - 1]
        return before == "," || before.allSatisfy(\.isWhitespace)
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
