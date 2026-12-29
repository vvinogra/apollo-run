// Written for apollo-run (Apache-2.0). Reads the view tree of an app too deep for XCTest.

import XCTest

/// XCUIElement.snapshot() fails with kAXErrorIllegalArgument once an app's views are about 60 deep,
/// and so does what finds an element through it. The accessibility server still answers a request
/// that stops short of that, so the tree is asked for in pieces: `levels` of it from the app, then as
/// many again from a node halfway down each branch that reaches the last of them (DeepTree.swift). The request is private XCTest API, looked up
/// by name: where it is gone, the read is nil and the screen cannot be read, as without this.
@MainActor
enum DeepSnapshot {
    static let levels = 50
    /// Requests below the first one: bounds the time one read takes.
    static let pieces = 200

    /// What a field that takes typing can be.
    static let textTypes: [XCUIElement.ElementType] = [.textField, .secureTextField, .searchField, .textView, .comboBox]

    /// A read in pieces: the tree, whether all of it is there, the field that has the keyboard and
    /// the element whose piece held it.
    struct Reading {
        let tree: XCViewElement
        let complete: Bool
        let focused: XCUIElementSnapshot?
        let focusedPiece: AnyObject?
    }

    static func read(_ app: XCUIApplication) -> Reading? {
        guard let element = accessibilityElement(of: app), let top = piece(under: element) else { return nil }
        var focused: XCUIElementSnapshot? = nil
        var focusedPiece: AnyObject? = nil
        let read: (tree: XCViewElement, complete: Bool) = DeepTree.assemble(
            top, levels: levels, reads: pieces,
            children: { (node: Node) -> [Node] in node.children },
            read: { (node: Node) -> Node? in accessibilityElement(of: node.snapshot).flatMap { piece(under: $0) } },
            make: { (node: Node, children: [XCViewElement]) -> XCViewElement in
                if focused == nil, takesTyping(node.snapshot) {
                    focused = node.snapshot
                    focusedPiece = node.piece
                }
                return XCViewElement(attributes: node.attributes, children: children)
            })
        return Reading(tree: read.tree, complete: read.complete, focused: focused, focusedPiece: focusedPiece)
    }

    /// The focused field again, from the one piece it was found in: a whole read of a very deep
    /// screen takes seconds, and typing is checked with several reads.
    static func focused(inPiece element: AnyObject) -> XCUIElementSnapshot? {
        func find(_ snapshot: XCUIElementSnapshot) -> XCUIElementSnapshot? {
            if takesTyping(snapshot) { return snapshot }
            for child in snapshot.children {
                if let found = find(child) { return found }
            }
            return nil
        }
        return snapshot(of: element, levels: levels).flatMap { find($0) }
    }

    private static func takesTyping(_ snapshot: XCUIElementSnapshot) -> Bool {
        textTypes.contains(snapshot.elementType) && hasKeyboard(snapshot)
    }

    /// What a query asks for as `hasKeyboardFocus`, of one snapshot.
    private static func hasKeyboard(_ snapshot: XCUIElementSnapshot) -> Bool {
        let object = snapshot as AnyObject
        guard object.responds(to: NSSelectorFromString("hasKeyboardFocus")) else { return false }
        return (object.value(forKey: "hasKeyboardFocus") as? Bool) == true
    }

    /// The tree as DeepControls reads it.
    static func controls(_ element: XCViewElement) -> ControlNode {
        func attribute(_ name: String) -> Any? { element.root[XCUIElement.AttributeName(rawValue: name)] }
        let type: Int = attribute("elementType") as? Int ?? 0
        let kinds: [XCUIElement.ElementType: ControlNode.Kind] = [.navigationBar: .navigationBar, .button: .button, .keyboard: .keyboard]
        let kind: ControlNode.Kind = XCUIElement.ElementType(rawValue: UInt(type)).flatMap { kinds[$0] } ?? .other
        let frame: XCFrame = attribute("frame") as? XCFrame ?? .zero
        let origin = CGPoint(x: frame["X"] ?? 0, y: frame["Y"] ?? 0)
        let size = CGSize(width: frame["Width"] ?? 0, height: frame["Height"] ?? 0)
        let children: [ControlNode] = (element.xcChildren ?? []).map { controls($0) }
        return ControlNode(
            kind: kind, identifier: attribute("identifier") as? String ?? "", label: attribute("label") as? String ?? "",
            frame: CGRect(origin: origin, size: size), children: children)
    }

    /// The app's frame, from a request of one level: no depth fails that.
    static func frame(of app: XCUIApplication) -> CGRect? {
        accessibilityElement(of: app).flatMap { snapshot(of: $0, levels: 1) }?.frame
    }

    /// A node of one piece: the snapshot to ask further from, and its attributes. A nested type does
    /// not get the enum's actor, and Xcode 16 lets only the main actor read a snapshot.
    @MainActor
    private struct Node {
        let snapshot: XCUIElementSnapshot
        let attributes: [XCUIElement.AttributeName: Any]
        /// The element the piece this node is from was asked of.
        let piece: AnyObject

        var children: [Node] {
            let below = attributes[XCUIElement.AttributeName(rawValue: "children")] as? [[XCUIElement.AttributeName: Any]] ?? []
            return zip(snapshot.children, below).map { Node(snapshot: $0, attributes: $1, piece: piece) }
        }
    }

    private static func piece(under element: AnyObject) -> Node? {
        snapshot(of: element, levels: levels).map { Node(snapshot: $0, attributes: $0.dictionaryRepresentation, piece: element) }
    }

    private static func accessibilityElement(of object: Any) -> AnyObject? {
        let object = object as AnyObject
        guard object.responds(to: NSSelectorFromString("accessibilityElement")) else { return nil }
        return object.value(forKey: "accessibilityElement") as AnyObject?
    }

    private static func snapshot(of element: AnyObject, levels: Int) -> XCUIElementSnapshot? {
        let interface = NSSelectorFromString("accessibilityInterface")
        let selector = NSSelectorFromString("requestSnapshotForElement:attributes:parameters:error:")
        guard XCUIDevice.shared.responds(to: interface),
              let client = XCUIDevice.shared.perform(interface)?.takeUnretainedValue(),
              let method = class_getInstanceMethod(type(of: client), selector) else { return nil }
        typealias Request = @convention(c) (AnyObject, Selector, AnyObject, AnyObject?, NSDictionary, UnsafeMutableRawPointer?) -> Unmanaged<AnyObject>?
        let request = unsafeBitCast(method_getImplementation(method), to: Request.self)
        // XCTest's own parameters, with the depth limited.
        let parameters: NSDictionary = [
            "maxDepth": levels, "maxChildren": Int32.max, "maxArrayCount": Int32.max, "traverseFromParentsToChildren": 1,
        ]
        guard var result = request(client, selector, element, nil, parameters, nil)?.takeUnretainedValue() else { return nil }
        // Newer XCTest wraps the snapshot in a result object.
        let root = NSSelectorFromString("rootElementSnapshot")
        if result.responds(to: root), let inner = result.value(forKey: "rootElementSnapshot") { result = inner as AnyObject }
        return result as? XCUIElementSnapshot
    }
}
