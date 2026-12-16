// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
// Modified by apollo-run: renamed from finalrun to apollo; see drivers/README.md for changes.

package app.apollo.android.data

import org.json.JSONArray
import org.json.JSONObject

data class ScreenshotData(val action: String, val data: Data) {
    fun toJson(): JSONObject {
        val json = JSONObject()
        json.put("action", action)
        json.put("response", data.toJson())
        return json
    }
}

data class Data(
    val hierarchy: JSONArray,
    val screenWidth: Int,
    val screenHeight: Int
) {
    fun toJson(): JSONObject {
        val json = JSONObject()
        json.put("hierarchy", hierarchy)
        json.put("screenWidth", screenWidth)
        json.put("screenHeight", screenHeight)
        return json
    }
}