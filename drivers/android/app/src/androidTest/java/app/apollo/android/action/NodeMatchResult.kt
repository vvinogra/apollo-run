// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
// Modified by apollo-run: renamed from finalrun to apollo; see drivers/README.md for changes.

package app.apollo.android.action

import app.apollo.android.data.hierarchy.AccNode

data class NodeMatchResult(
    var matchingNodes: List<AccNode>? = null,
    val matchingNode: AccNode? = null,
    val matchedProps: List<String> = mutableListOf(),
    val unmatchedProps: List<String> = mutableListOf()
)