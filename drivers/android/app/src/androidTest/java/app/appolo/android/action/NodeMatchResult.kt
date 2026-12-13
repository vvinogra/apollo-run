// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
// Modified by appolo-run: renamed from finalrun to appolo; see drivers/README.md for changes.

package app.appolo.android.action

import app.appolo.android.data.hierarchy.AccNode

data class NodeMatchResult(
    var matchingNodes: List<AccNode>? = null,
    val matchingNode: AccNode? = null,
    val matchedProps: List<String> = mutableListOf(),
    val unmatchedProps: List<String> = mutableListOf()
)