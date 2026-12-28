// Written for apollo-run (Apache-2.0). Putting together a view tree that was read in pieces
// (DeepSnapshot.swift). Free of XCTest, so it is tested on the host.

enum DeepTree {
    /// The tree under `root`, which one read of `levels` levels returned (the root is level 1).
    /// A node at the last level comes without children, whether or not it has any: the piece under
    /// it is read, with the node as that piece's root, and so on down. At most `reads` pieces are
    /// read; past that, and where a piece cannot be read, the tree ends.
    static func assemble<Node, Tree>(
        _ root: Node, levels: Int, reads: Int,
        children: (Node) -> [Node],
        read: (Node) -> Node?,
        make: (Node, [Tree]) -> Tree
    ) -> Tree {
        var left = reads
        func walk(_ node: Node, level: Int) -> Tree {
            var below: [Node] = children(node)
            var next: Int = level + 1
            if level >= levels, below.isEmpty, left > 0 {
                left -= 1
                if let piece = read(node) {
                    below = children(piece)
                    next = 2
                }
            }
            return make(node, below.map { walk($0, level: next) })
        }
        return walk(root, level: 1)
    }
}
