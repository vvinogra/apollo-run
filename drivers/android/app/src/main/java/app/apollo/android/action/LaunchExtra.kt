// Modified by apollo-run: moved here from DeviceActions; fails instead of skipping an argument.

package app.apollo.android.action

/**
 * apollo-run: the intent extra for one `launch_app` argument: a String, Boolean, Int or Double.
 * Throws when the argument cannot be delivered, so the launch fails instead of starting the app
 * without it. The message names the key and the type, never the value (it may be a secret).
 */
fun launchExtra(key: String, type: String, value: String): Any {
    val extra: Any? = when (type) {
        "String" -> value
        "Boolean" -> when (value.lowercase()) {
            "true" -> true
            "false" -> false
            else -> null
        }
        "Integer" -> value.toIntOrNull()
        "Decimal" -> value.toDoubleOrNull()?.takeIf { it.isFinite() }
        else -> throw IllegalArgumentException("launch argument \"$key\" has the unsupported type \"$type\"")
    }
    return requireNotNull(extra) { "launch argument \"$key\" is not a valid $type" }
}
