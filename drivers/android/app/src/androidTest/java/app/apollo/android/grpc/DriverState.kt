// Written for apollo-run (Apache-2.0).

package app.apollo.android.grpc

/** Process-wide driver facts reported by GetDriverInfo. */
object DriverState {
    const val PROTOCOL_VERSION = "apollo.driver/1"

    /** Set once a GetHierarchy call returned at least one node since the driver started. */
    @Volatile
    var hierarchyReady: Boolean = false

    /** The adb serial the host launched this driver for; echoed by GetDriverInfo so the host can verify it. */
    @Volatile
    var deviceId: String = ""

    val CAPABILITIES = listOf(
        "tap", "tap_percent", "long_press", "enter_text", "erase_text", "swipe", "drag", "pinch",
        "back", "home", "hide_keyboard", "press_key", "set_orientation", "open_deep_link",
        "launch_app", "kill_app", "set_location", "set_appearance", "set_locale", "set_permissions",
        // apollo-run: ObserveWhenStable (settle and observe in one call).
        "observe_when_stable",
        // apollo-run: a tap request's `repeat` and `delay` are honoured (one request is a double tap).
        "tap_repeat",
        // apollo-run: SetLocation with `reset` takes the mock location away again.
        "reset_location",
    )
}
