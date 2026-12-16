// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
// Modified by apollo-run: renamed from finalrun to apollo; see drivers/README.md for changes.

package app.apollo.android

import android.util.Log

const val DEFAULT_TAG = "ApolloAndroid"
fun debugLog(msg: String, tag: String = DEFAULT_TAG) {
    Log.d(tag, msg)
}

fun errorLog(msg: String, tag: String = DEFAULT_TAG) {
    Log.e(tag, msg)
}