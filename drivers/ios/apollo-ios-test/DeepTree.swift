// Written for apollo-run (Apache-2.0). Putting together a view tree that was read in pieces
// (DeepSnapshot.swift). Free of XCTest, so it is tested on the host.

enum DeepTree {
    /// The tree under `root`, which one read of `levels` levels returned (the root is level 1).
    /// A node at the last level comes without children, whether or not it has any. So a node halfway
    /// down whose branch reaches the last level is read again, as the root of a piece of its own, and
    /// so on down: one read for such a branch, however many nodes end at its last level. At most
    /// `reads` pieces are read; past that, and where a piece cannot be read, the tree ends, and
    /// `complete` is false: what is missing from such a tree may still be on the screen.
    static func assemble<Node, Tree>(
        _ root: Node, levels: Int, reads: Int,
        children: (Node) -> [Node],
        read: (Node) -> Node?,
        make: (Node, [Tree]) -> Tree
    ) -> (tree: Tree, complete: Bool) {
        var left = reads
        var complete = true
        let halfway: Int = max(2, levels / 2 + 1)
        /// Whether something under `node`, at `level` of its piece, is at the piece's last level.
        func reachesEnd(_ node: Node, level: Int) -> Bool {
            if level >= levels { return true }
            return children(node).contains { reachesEnd($0, level: level + 1) }
        }
        func walk(_ node: Node, level: Int) -> Tree {
            var below: [Node] = children(node)
            var next: Int = level + 1
            if level == halfway, reachesEnd(node, level: level) {
                var piece: Node? = nil
                if left > 0 {
                    left -= 1
                    piece = read(node)
                }
                if let piece {
                    below = children(piece)
                    next = 2
                } else {
                    complete = false
                }
            }
            return make(node, below.map { walk($0, level: next) })
        }
        let tree: Tree = walk(root, level: 1)
        return (tree, complete)
    }
}
