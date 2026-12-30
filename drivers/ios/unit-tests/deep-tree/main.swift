// Written for apollo-run (Apache-2.0). Not part of the driver: a command-line front for putting
// together a tree read in pieces, so it can be tested without Xcode or a simulator.
//
// Arguments come in groups of five: the levels one read returns, the reads allowed, the length of
// the chain of views, the depth at which it forks in two (0: it does not), and the leaves added
// beside the chain's last view. Each group prints "<nodes> <depth> <reads made> <complete>". With a
// negative number of levels, that many are read at once and every further piece fails.
// packages/devices/src/test/ios-deep-tree.test.ts builds it with the host's swiftc. By hand:
//
//   swiftc drivers/ios/apollo-ios-test/DeepTree.swift drivers/ios/unit-tests/deep-tree/main.swift -o /tmp/deep-tree
//   /tmp/deep-tree 50 200 70 0 0   # prints 70 70 1 true

final class View {
    var children: [View] = []
}

/// What a read returns: a view and what is under it, cut off after `levels`.
struct Read {
    let view: View
    let children: [Read]

    init(_ view: View, levels: Int) {
        self.view = view
        self.children = levels > 1 ? view.children.map { Read($0, levels: levels - 1) } : []
    }
}

struct Tree {
    let children: [Tree]
    var nodes: Int { children.reduce(1) { $0 + $1.nodes } }
    var depth: Int { 1 + (children.map(\.depth).max() ?? 0) }
}

func chain(_ length: Int, fork: Int, leaves: Int) -> View {
    let root = View()
    var ends: [View] = [root]
    var above: View = root
    for depth in stride(from: 2, through: length, by: 1) {
        above = ends[0]
        let count = depth == fork ? 2 : 1
        var next: [View] = []
        for end in ends {
            for _ in 0..<count {
                let view = View()
                end.children.append(view)
                next.append(view)
            }
        }
        ends = next
    }
    for _ in 0..<leaves { above.children.append(View()) }
    return root
}

let arguments: [Int] = CommandLine.arguments.dropFirst().map { Int($0)! }
guard arguments.count % 5 == 0 else { fatalError("arguments come in groups of five") }

for at in stride(from: 0, to: arguments.count, by: 5) {
    let levels = abs(arguments[at])
    let fails = arguments[at] < 0
    var made = 0
    let (tree, complete): (Tree, Bool) = DeepTree.assemble(
        Read(chain(arguments[at + 2], fork: arguments[at + 3], leaves: arguments[at + 4]), levels: levels),
        levels: levels, reads: arguments[at + 1],
        children: { $0.children },
        read: { (node: Read) -> Read? in
            made += 1
            return fails ? nil : Read(node.view, levels: levels)
        },
        make: { (_, children: [Tree]) -> Tree in Tree(children: children) })
    print("\(tree.nodes) \(tree.depth) \(made) \(complete)")
}
