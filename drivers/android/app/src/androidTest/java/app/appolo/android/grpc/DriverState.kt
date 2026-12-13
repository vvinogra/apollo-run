// Written for appolo-run (Apache-2.0).

package app.appolo.android.grpc

/** Process-wide driver facts reported by GetDriverInfo. */
object DriverState {
    const val PROTOCOL_VERSION = "appolo.driver/1"

    /** Set once a GetHierarchy call returned at least one node since the driver started. */
    @Volatile
    var hierarchyReady: Boolean = false

    val CAPABILITIES = listOf(
        "tap", "tap_percent", "long_press", "enter_text", "erase_text", "swipe", "drag", "pinch",
        "back", "home", "hide_keyboard", "press_key", "set_orientation", "open_deep_link",
        "launch_app", "kill_app", "set_location", "set_appearance", "set_locale", "set_permissions",
    )
}
