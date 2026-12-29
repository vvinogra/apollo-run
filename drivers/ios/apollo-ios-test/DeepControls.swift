// Written for apollo-run (Apache-2.0).

#if canImport(CoreGraphics)
import CoreGraphics
#endif
import Foundation

/// A node of a tree read in pieces (DeepSnapshot.swift), as far as finding a control in it needs.
struct ControlNode {
    enum Kind { case navigationBar, button, keyboard, other }
    var kind: Kind
    var identifier = ""
    var label = ""
    var frame: CGRect
    var children: [ControlNode] = []
}

/// Where back, hide_keyboard and pinch touch. On a screen too deep for XCTest to find elements on,
/// the controls are looked for in the tree read in pieces and touched by their frames.
///
/// Free of UIKit and XCTest, so the tests build it with the host's swiftc
/// (packages/devices/src/test/ios-deep-controls.test.ts, drivers/ios/unit-tests/deep-controls).
enum DeepControls {
    /// The navigation bar's back button, never another button of the bar (Edit, Cancel, Done...).
    /// iOS 26 names it "BackButton". Before that it has no identifier and is the one button flush
    /// with a side of its bar (the right side in right-to-left languages): other items are inset.
    /// A back button an app draws itself is found by its label "Back".
    static func isBackButton(identifier: String, label: String, frame: CGRect, bar: CGRect) -> Bool {
        let flush = frame.width < bar.width / 2 && (abs(frame.minX - bar.minX) < 1 || abs(frame.maxX - bar.maxX) < 1)
        return identifier == "BackButton" || label == "Back" || flush
    }

    /// The middle of the first back button of a navigation bar that is on the screen and not under
    /// the keyboard. UIKit leaves what is behind a sheet or an alert of the app out of the tree.
    static func backPoint(in root: ControlNode, screen: CGSize) -> CGPoint? {
        let keyboard = find(root) { $0.kind == .keyboard }?.frame
        func button(_ node: ControlNode, bar: CGRect) -> CGPoint? {
            let middle = CGPoint(x: node.frame.midX, y: node.frame.midY)
            if node.kind == .button, isBackButton(identifier: node.identifier, label: node.label, frame: node.frame, bar: bar),
               touches(node.frame, screen: screen), keyboard?.contains(middle) != true {
                return middle
            }
            for child in node.children {
                if let found = button(child, bar: bar) { return found }
            }
            return nil
        }
        func walk(_ node: ControlNode) -> CGPoint? {
            if node.kind == .navigationBar { return button(node, bar: node.frame) }
            for child in node.children {
                if let found = walk(child) { return found }
            }
            return nil
        }
        return walk(root)
    }

    static func hasKeyboard(_ root: ControlNode) -> Bool {
        find(root) { $0.kind == .keyboard } != nil
    }

    /// The middle of a key of the keyboard whose only effect is to dismiss it: Return and Done can
    /// submit a form, so they are not among them.
    static func dismissPoint(in root: ControlNode, screen: CGSize) -> CGPoint? {
        guard let keyboard = find(root, where: { $0.kind == .keyboard }) else { return nil }
        for name in ["Hide keyboard", "Dismiss keyboard", "Dismiss"] {
            if let key = find(keyboard, where: { $0.kind == .button && ($0.label == name || $0.identifier == name) && touches($0.frame, screen: screen) }) {
                return CGPoint(x: key.frame.midX, y: key.frame.midY)
            }
        }
        return nil
    }

    /// Where two fingers start and end to pinch by `scale` around `center`: on either side of it,
    /// along the axis with more room, at most 150 points out and 10 in from the screen's edge (a
    /// touch nearer to it is the system's). Nil with no room for two fingers.
    static func pinch(around center: CGPoint, scale: Double, screen: CGSize) -> [(from: CGPoint, to: CGPoint)]? {
        let across = min(center.x - 10, screen.width - 10 - center.x)
        let along = min(center.y - 10, screen.height - 10 - center.y)
        let room = min(max(across, along), 150)
        guard room >= 20 else { return nil }
        let factor = CGFloat(min(max(scale, 0.1), 10))
        // The fingers further out are `room` from the center; the others by the scale nearer, and
        // never so near that they read as one.
        let near = max(8, room / max(factor, 1 / factor))
        let start = factor >= 1 ? near : room
        let end = factor >= 1 ? room : near
        return [CGFloat(-1), 1].map { side in
            func point(_ distance: CGFloat) -> CGPoint {
                across >= along ? CGPoint(x: center.x + side * distance, y: center.y) : CGPoint(x: center.x, y: center.y + side * distance)
            }
            return (from: point(start), to: point(end))
        }
    }

    private static func touches(_ frame: CGRect, screen: CGSize) -> Bool {
        !frame.isEmpty && CGRect(origin: .zero, size: screen).contains(CGPoint(x: frame.midX, y: frame.midY))
    }

    private static func find(_ node: ControlNode, where matches: (ControlNode) -> Bool) -> ControlNode? {
        if matches(node) { return node }
        for child in node.children {
            if let found = find(child, where: matches) { return found }
        }
        return nil
    }
}
