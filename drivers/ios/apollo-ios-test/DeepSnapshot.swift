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

    static func read(_ app: XCUIApplication) -> XCViewElement? {
        guard let element = accessibilityElement(of: app), let top = piece(under: element) else { return nil }
        return DeepTree.assemble(
            top, levels: levels, reads: pieces,
            children: { (node: Node) -> [Node] in node.children },
            read: { (node: Node) -> Node? in accessibilityElement(of: node.snapshot).flatMap { piece(under: $0) } },
            make: { (node: Node, children: [XCViewElement]) -> XCViewElement in
                XCViewElement(attributes: node.attributes, children: children)
            })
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

        var children: [Node] {
            let below = attributes[XCUIElement.AttributeName(rawValue: "children")] as? [[XCUIElement.AttributeName: Any]] ?? []
            return zip(snapshot.children, below).map { Node(snapshot: $0, attributes: $1) }
        }
    }

    private static func piece(under element: AnyObject) -> Node? {
        snapshot(of: element, levels: levels).map { Node(snapshot: $0, attributes: $0.dictionaryRepresentation) }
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
