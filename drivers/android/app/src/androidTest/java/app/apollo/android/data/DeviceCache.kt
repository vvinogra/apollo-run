// Modified by apollo-run: packages and names changed; see drivers/README.md for changes.

package app.apollo.android.data

import android.app.Instrumentation
import android.app.UiAutomation
import android.content.Context
import android.os.Handler
import android.os.Looper
import android.util.DisplayMetrics
import androidx.test.platform.app.InstrumentationRegistry
import androidx.test.uiautomator.UiDevice
import app.apollo.android.action.DeviceActions
import com.fasterxml.jackson.databind.DeserializationFeature
import com.fasterxml.jackson.databind.ObjectMapper
import com.fasterxml.jackson.module.kotlin.KotlinModule

object DeviceCache {

    private val instrumentation: Instrumentation by lazy { InstrumentationRegistry.getInstrumentation() }
    val uiDevice: UiDevice by lazy { UiDevice.getInstance(instrumentation) }
    // Not cached: Instrumentation.getUiAutomation() reconnects when the previous
    // binding was destroyed. A `by lazy` field kept a dead binding for the rest
    // of the process.
    val uiAutomation: UiAutomation get() = instrumentation.uiAutomation
    val context: Context by lazy { instrumentation.context }

    // Reusable, thread-safe ObjectMapper configured for Kotlin.
    val objectMapper: ObjectMapper =
        ObjectMapper().apply { configure(DeserializationFeature.FAIL_ON_UNKNOWN_PROPERTIES, false) }
            .registerModule(KotlinModule.Builder().build())

    private fun getDisplayMetrics(): DisplayMetrics {
        val displayMetrics = DisplayMetrics()
        DeviceActions.windowManager.defaultDisplay.getRealMetrics(displayMetrics)
        return displayMetrics
    }

    fun getScreenWidth() = getDisplayMetrics().widthPixels
    fun getScreenHeight() = getDisplayMetrics().heightPixels
}