// Written for apollo-run (Apache-2.0). Not part of the driver: a command-line front for the
// driver's typed text comparison, so it can be tested without Xcode or a simulator.
//
// Arguments come in groups of three: the field before typing, the typed text, the field after
// (for `--secure`, three lengths). Each group prints "<outcome> <arrived> <cutOff> <rest>"; the
// outcome ends in "+taken" when the field may have taken the start (startTaken), in "+breaks" when
// only line breaks did not arrive, and in "+same" when a changed field reads as it did before.
// packages/devices/src/test/ios-typed-text.test.ts builds it with the host's swiftc. By hand:
//
//   swiftc drivers/ios/apollo-ios-test/TypedText.swift drivers/ios/unit-tests/typed-text/main.swift -o /tmp/typed-text
//   /tmp/typed-text "" qa@example.com q@example.com     # prints missing 13 false

import Foundation

var arguments = Array(CommandLine.arguments.dropFirst())
// `--checked`: pairs of "one-line" or "multiline" and a text, each printing how many of its
// characters can be checked in the field before a key that moves on or takes away.
if arguments.first == "--checked" {
    for at in stride(from: 1, to: arguments.count, by: 2) {
        let text = arguments[at + 1]
        print(text.prefix { !TypedText.endsCheck($0, multiline: arguments[at] == "multiline") }.count)
    }
    exit(0)
}
// `--cleared`: pairs of "one-line" or "multiline" and the text left, each printing true or false.
if arguments.first == "--cleared" {
    for at in stride(from: 1, to: arguments.count, by: 2) {
        print(TypedText.isCleared(arguments[at + 1], multiline: arguments[at] == "multiline"))
    }
    exit(0)
}
let secure = arguments.first == "--secure"
if secure { arguments.removeFirst() }
guard arguments.count % 3 == 0 else { fatalError("arguments come in groups of three") }

for at in stride(from: 0, to: arguments.count, by: 3) {
    let group = arguments[at..<(at + 3)].map { $0 }
    let result = secure
        ? TypedText.compareSecure(before: Int(group[0])!, typed: Int(group[1])!, after: Int(group[2])!)
        : TypedText.compare(before: group[0], typed: group[1], after: group[2])
    var outcome = result.outcome.rawValue
    if result.startTaken { outcome += "+taken" }
    if !secure, result.outcome == .missing || result.outcome == .reordered, group[1].contains(where: \.isNewline),
       TypedText.allButLineBreaksArrived(before: group[0], typed: group[1], after: group[2]) {
        outcome += "+breaks"
    }
    if result.outcome == .changed, TypedText.readsAsBefore(
        before: secure ? String(repeating: "*", count: Int(group[0])!) : group[0],
        after: secure ? String(repeating: "*", count: Int(group[2])!) : group[2], secure: secure) {
        outcome += "+same"
    }
    print("\(outcome) \(result.arrived) \(result.cutOff) \(result.rest)")
}
