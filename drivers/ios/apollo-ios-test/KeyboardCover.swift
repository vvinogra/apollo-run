// Written for apollo-run (Apache-2.0).

#if canImport(CoreGraphics)
import CoreGraphics
#endif
import Foundation

/// An element of the app's snapshot, as far as the keyboard rule needs it.
struct CoverElement {
    var id: String
    var parent: String?
    var frame: CGRect
    var isKeyboard: Bool
}

/// What the on-screen keyboard covers: XCUITest reports an element under it like any other,
/// though nobody can see or touch it.
///
/// Free of UIKit and XCTest, so the tests build it with the host's swiftc
/// (packages/devices/src/test/ios-keyboard-cover.test.ts, drivers/ios/unit-tests/keyboard-cover).
enum KeyboardCover {
    /// The ids of the covered elements among `elements`, in document order (the application first,
    /// a parent before its children): those wholly inside the keyboard's area, in a branch of the
    /// application drawn below the keyboard's. A branch drawn above it, such as an app's own
    /// window over the keyboard, stays visible, and so does anything partly outside the area.
    static func covered(_ elements: [CoverElement], screen: CGSize) -> Set<String> {
        guard let keyboard = elements.first(where: \.isKeyboard), let root = elements.first?.id else { return [] }
        // Each element's branch: the child of the application it is in (itself, for those).
        var branch: [String: String] = [:]
        for element in elements where element.id != root {
            branch[element.id] = element.parent == root ? element.id : element.parent.flatMap { branch[$0] }
        }
        guard let ofKeyboard = branch[keyboard.id] else { return [] }

        // A docked keyboard also covers what is under it, down to the screen's edge (the globe and
        // dictation bar, the home indicator). A floating one covers only itself.
        let docked = keyboard.frame.width >= screen.width * 0.75 && keyboard.frame.maxY >= screen.height - 100
        let area = docked
            ? CGRect(x: 0, y: keyboard.frame.minY, width: screen.width, height: screen.height - keyboard.frame.minY)
            : keyboard.frame
        let inside = area.insetBy(dx: -0.5, dy: -0.5)

        var covered: Set<String> = []
        let onScreen = CGRect(origin: .zero, size: screen)
        for element in elements where element.id != root {
            // Document order: the branches before the keyboard's are drawn below it.
            if branch[element.id] == ofKeyboard { break }
            // Frames are not clipped to the screen: only what of one is on the screen could be seen.
            let shown = element.frame.intersection(onScreen)
            if !shown.isNull && inside.contains(shown) { covered.insert(element.id) }
        }
        return covered
    }
}
