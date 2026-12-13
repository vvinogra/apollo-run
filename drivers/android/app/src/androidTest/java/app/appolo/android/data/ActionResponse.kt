// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
// Modified by appolo-run: renamed from finalrun to appolo; see drivers/README.md for changes.

package app.appolo.android.data

import com.fasterxml.jackson.annotation.JsonTypeInfo

data class ActionResponse(
    val requestId: String? = null,
    val type: String? = null,
    val success: Boolean,
    val message: String? = null,
    val data: ActionResponseData? = null
)

@JsonTypeInfo(
    use = JsonTypeInfo.Id.NAME,
    include = JsonTypeInfo.As.PROPERTY,
    property = "type"
)
sealed class ActionResponseData

data class ActionResponseScreenshot(
    val screenshot: String? = null,
    val screenWidth: Int,
    val screenHeight: Int,
    val hierarchy: String?,
    val deviceTime: String? = null,
    val timezone: String? = null
) : ActionResponseData()

data class ActionResponseScreensDimension(
    val screenWidth: Int,
    val screenHeight: Int
) : ActionResponseData()

data class RotateResponse(
    val orientation: String
) : ActionResponseData()


data class TapActionResponseData(
    val x: Int,
    val y: Int
) : ActionResponseData()

data class AppListResponseData(
    val apps: List<Map<String, Any?>>
) : ActionResponseData()

data class DeviceScaleResponseData(
    val scale: Float
) : ActionResponseData()



