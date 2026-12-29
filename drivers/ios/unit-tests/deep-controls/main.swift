// Written for apollo-run (Apache-2.0). Not part of the driver: a command-line front for what back,
// hide_keyboard and pinch touch on a deep screen, so it can be tested without Xcode or a simulator.
//
// packages/devices/src/test/ios-deep-controls.test.ts builds it with the host's swiftc. By hand:
//
//   swiftc drivers/ios/apollo-ios-test/DeepControls.swift drivers/ios/unit-tests/deep-controls/main.swift -o /tmp/deep-controls
//   /tmp/deep-controls '{"screen":[390,844],"tree":{"frame":[0,0,390,844]}}'
//
// Each argument is a case: {"screen": [w, h], "tree": node} prints "<back> <dismiss> <keyboard>",
// and {"screen": [w, h], "pinch": [x, y, scale]} the two fingers' starts and ends. A node is
// {"kind", "id", "label", "frame": [x, y, w, h], "children"}. "-" stands for nowhere.

import Foundation

struct Node: Decodable {
    let kind: String?
    let id: String?
    let label: String?
    let frame: [Double]
    let children: [Node]?

    var control: ControlNode {
        let kinds: [String: ControlNode.Kind] = ["navigationBar": .navigationBar, "button": .button, "keyboard": .keyboard]
        return ControlNode(
            kind: kinds[kind ?? ""] ?? .other, identifier: id ?? "", label: label ?? "",
            frame: CGRect(x: frame[0], y: frame[1], width: frame[2], height: frame[3]),
            children: (children ?? []).map(\.control))
    }
}

struct Case: Decodable {
    let screen: [Double]
    let tree: Node?
    let pinch: [Double]?
}

func written(_ point: CGPoint?) -> String {
    guard let point else { return "-" }
    return "\(Int(point.x.rounded())),\(Int(point.y.rounded()))"
}

for argument in CommandLine.arguments.dropFirst() {
    let test = try! JSONDecoder().decode(Case.self, from: Data(argument.utf8))
    let screen = CGSize(width: test.screen[0], height: test.screen[1])
    if let pinch = test.pinch {
        let fingers = DeepControls.pinch(around: CGPoint(x: pinch[0], y: pinch[1]), scale: pinch[2], screen: screen)
        print(fingers.map { $0.map { "\(written($0.from))>\(written($0.to))" }.joined(separator: " ") } ?? "-")
    } else {
        let root = test.tree!.control
        print("\(written(DeepControls.backPoint(in: root, screen: screen))) \(written(DeepControls.dismissPoint(in: root, screen: screen))) \(DeepControls.hasKeyboard(root))")
    }
}
