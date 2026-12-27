// Modified by apollo-run: packages and names changed; see drivers/README.md for changes.

package app.apollo.android.grpc

import android.content.res.Resources
import app.apollo.android.action.ApolloActions
import app.apollo.android.action.DeviceActions
import app.apollo.android.action.StableObserver
import app.apollo.android.data.DeviceCache
import app.apollo.android.action.DeviceActions.DEFAULT_QUALITY
import app.apollo.android.action.DeviceActions.getCurrentOrientation
import app.apollo.android.action.DeviceActions.tap
import app.apollo.android.calculateFrameDelay
import app.apollo.android.data.DeviceCache.context
import app.apollo.android.data.DeviceCache.getScreenHeight
import app.apollo.android.data.DeviceCache.getScreenWidth
import app.apollo.android.data.SetLocationAction
import app.apollo.android.data.SingleArgument
import app.apollo.android.data.hierarchy.AccessibilityStreamer
import app.apollo.android.debugLog
import app.apollo.android.errorLog
import app.apollo.android.getXYPercentOnScreen
import app.apollo.android.streaming.ScreenStreamer
import com.google.protobuf.ByteString
import io.grpc.stub.StreamObserver
import java.util.concurrent.atomic.AtomicBoolean
import kotlinx.coroutines.CancellationException
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.SupervisorJob
import kotlinx.coroutines.async
import kotlinx.coroutines.cancel
import kotlinx.coroutines.coroutineScope
import kotlinx.coroutines.delay
import kotlinx.coroutines.isActive
import kotlinx.coroutines.launch
import kotlinx.coroutines.runBlocking
import kotlinx.coroutines.withTimeoutOrNull

/**
 * gRPC service implementation for the Android driver.
 *
 * Handles all incoming RPC calls from the TypeScript client
 * (packages/device-node).
 * Each method corresponds to an action that can be performed on the device.
 */
class DriverServiceImpl : DriverServiceGrpc.DriverServiceImplBase() {

    private val isStreaming = AtomicBoolean(false)
    
    // Coroutine scope for streaming operations (uses SupervisorJob so child failures don't cancel the scope)
    private val streamingScope = CoroutineScope(Dispatchers.IO + SupervisorJob())
    
    // Current streaming job (tracked for graceful shutdown)
    private var streamingJob: Job? = null

    // ==========================================================================
    // Device Interaction Actions
    // ==========================================================================

    override fun tap(request: TapRequest, responseObserver: StreamObserver<TapResponse>) {
        debugLog("gRPC: Processing Tap at x=${request.point.x}, y=${request.point.y}")
        try {
            tap(request.point.x, request.point.y, request.repeat, request.delay)
            val response = TapResponse.newBuilder()
                .setSuccess(true)
                .setX(request.point.x)
                .setY(request.point.y)
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        } catch (e: Exception) {
            errorLog("gRPC: Tap failed: ${e.message}")
            val response = TapResponse.newBuilder()
                .setSuccess(false)
                .setMessage("Tap failed: ${e.message}")
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        }
    }

    override fun tapPercent(request: TapPercentRequest, responseObserver: StreamObserver<TapResponse>) {
        debugLog("gRPC: Processing TapPercent at xP=${request.point.xPercent}, yP=${request.point.yPercent}")
        try {
            val (x, y) = getXYPercentOnScreen(request.point.xPercent, request.point.yPercent)
                ?: throw Exception("Failed to calculate screen coordinates from percentage")
            tap(x, y, request.repeat, request.delay)
            val response = TapResponse.newBuilder()
                .setSuccess(true)
                .setX(x)
                .setY(y)
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        } catch (e: Exception) {
            errorLog("gRPC: TapPercent failed: ${e.message}")
            val response = TapResponse.newBuilder()
                .setSuccess(false)
                .setMessage("TapPercent failed: ${e.message}")
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        }
    }

    override fun enterText(request: EnterTextRequest, responseObserver: StreamObserver<ActionResponse>) {
        // apollo-run: the length only; the text may be a secret, and logcat is collected.
        debugLog("gRPC: Processing EnterText: ${request.value.length} characters, shouldErase=${request.shouldEraseText}")
        try {
            // apollo-run: clearing without a count empties the field with one
            // ACTION_SET_TEXT instead of 100 `input keyevent 67` shell commands.
            // apollo-run: let the keyboard finish connecting first, or the keys arrive out of order,
            // and put the text right if they still did.
            if (request.value.isNotEmpty()) ApolloActions.awaitTextInputReady()
            if (request.shouldEraseText && !(request.hasEraseCount() && request.eraseCount > 0)) {
                ApolloActions.clearFocusedField()
                typeIntoEmptyField(request.value)
            } else if (!request.shouldEraseText && request.value.isNotEmpty()) {
                // Only an empty field is checked: in a non-empty one the caret may sit anywhere,
                // so the expected text is unknown.
                if (ApolloActions.focusedFieldText() == "") typeIntoEmptyField(request.value)
                else DeviceActions.enterText(request.value, false, 0)
            } else {
                DeviceActions.enterText(request.value, request.shouldEraseText, request.eraseCount)
            }
            sendSuccessResponse(responseObserver)
        } catch (e: Exception) {
            sendErrorResponse(responseObserver, "EnterText failed: ${e.message}")
        }
    }

    /**
     * apollo-run: types [value] into the focused, empty field and checks it arrived whole. A long
     * text is set in one go (ACTION_SET_TEXT): key by key, the end of a long text was lost.
     */
    private fun typeIntoEmptyField(value: String) {
        if (value.isEmpty()) return
        val field = ApolloActions.focusedField()
        // Also how a second try goes in: a long text is then not pasted, so it stays off the clipboard.
        val enter = { text: String ->
            if (field != null && text.length > DeviceActions.INPUT_TEXT_MAX_CHARS) {
                ApolloActions.setFieldText(field, text)
            } else {
                DeviceActions.enterText(text, false, 0)
            }
        }
        enter(value)
        ApolloActions.repairTypedText(field, value, enter)
    }

    override fun eraseText(request: EraseTextRequest, responseObserver: StreamObserver<ActionResponse>) {
        debugLog("gRPC: Processing EraseText")
        try {
            // apollo-run: honour `count`; 0/unset clears the whole field.
            if (request.hasCount() && request.count > 0) {
                DeviceActions.clearTextFromFocusNode(request.count)
            } else {
                ApolloActions.clearFocusedField()
            }
            sendSuccessResponse(responseObserver)
        } catch (e: Exception) {
            sendErrorResponse(responseObserver, "EraseText failed: ${e.message}")
        }
    }

    override fun copyText(request: CopyTextRequest, responseObserver: StreamObserver<ActionResponse>) {
        sendErrorResponse(responseObserver, "CopyText not implemented in Android driver")
    }

    override fun pasteText(request: PasteTextRequest, responseObserver: StreamObserver<ActionResponse>) {
        sendErrorResponse(responseObserver, "PasteText not implemented in Android driver")
    }

    override fun back(request: BackRequest, responseObserver: StreamObserver<ActionResponse>) {
        debugLog("gRPC: Processing Back")
        try {
            val success = DeviceActions.pressBackButton()
            if (success) {
                sendSuccessResponse(responseObserver)
            } else {
                sendErrorResponse(responseObserver, "Back button press failed")
            }
        } catch (e: Exception) {
            sendErrorResponse(responseObserver, "Back failed: ${e.message}")
        }
    }

    override fun home(request: HomeRequest, responseObserver: StreamObserver<ActionResponse>) {
        debugLog("gRPC: Processing Home")
        try {
            val success = DeviceActions.goToHomeScreen()
            if (success) {
                sendSuccessResponse(responseObserver)
            } else {
                sendErrorResponse(responseObserver, "Home button press failed")
            }
        } catch (e: Exception) {
            sendErrorResponse(responseObserver, "Home failed: ${e.message}")
        }
    }

    override fun rotate(request: RotateRequest, responseObserver: StreamObserver<RotateResponse>) {
        debugLog("gRPC: Processing Rotate")
        try {
            val success = DeviceActions.rotate()
            val orientation = getCurrentOrientation()
            val response = RotateResponse.newBuilder()
                .setSuccess(success)
                .setOrientation(orientation)
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        } catch (e: Exception) {
            val response = RotateResponse.newBuilder()
                .setSuccess(false)
                .setMessage("Rotate failed: ${e.message}")
                .setOrientation("unknown")
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        }
    }

    override fun hideKeyboard(request: HideKeyboardRequest, responseObserver: StreamObserver<ActionResponse>) {
        respond(responseObserver, "HideKeyboard") { ApolloActions.hideKeyboard() }
    }

    override fun pressKey(request: PressKeyRequest, responseObserver: StreamObserver<ActionResponse>) {
        respond(responseObserver, "PressKey") { ApolloActions.pressKey(request.key) }
    }

    // ==========================================================================
    // apollo-run additions: gestures and device environment
    // ==========================================================================

    override fun swipe(request: SwipeRequest, responseObserver: StreamObserver<ActionResponse>) {
        respond(responseObserver, "Swipe") {
            ApolloActions.swipe(
                request.startX, request.startY, request.endX, request.endY,
                if (request.durationMs > 0) request.durationMs else 400,
            )
        }
    }

    override fun drag(request: DragRequest, responseObserver: StreamObserver<ActionResponse>) {
        respond(responseObserver, "Drag") {
            ApolloActions.drag(
                request.startX, request.startY, request.endX, request.endY,
                if (request.durationMs > 0) request.durationMs else 800,
                if (request.holdMs > 0) request.holdMs else 600,
            )
        }
    }

    override fun pinch(request: PinchRequest, responseObserver: StreamObserver<ActionResponse>) {
        respond(responseObserver, "Pinch") {
            ApolloActions.pinch(request.center.x, request.center.y, request.scale, if (request.durationMs > 0) request.durationMs else 400)
        }
    }

    override fun longPress(request: LongPressRequest, responseObserver: StreamObserver<TapResponse>) {
        val builder = TapResponse.newBuilder().setX(request.point.x).setY(request.point.y)
        try {
            ApolloActions.longPress(request.point.x, request.point.y, if (request.durationMs > 0) request.durationMs else 1000)
            builder.setSuccess(true)
        } catch (e: Exception) {
            builder.setSuccess(false).setMessage("LongPress failed: ${e.message}")
        }
        responseObserver.onNext(builder.build())
        responseObserver.onCompleted()
    }

    override fun setOrientation(request: SetOrientationRequest, responseObserver: StreamObserver<RotateResponse>) {
        val builder = RotateResponse.newBuilder()
        try {
            ApolloActions.setOrientation(request.orientation == Orientation.ORIENTATION_LANDSCAPE)
            builder.setSuccess(true).setOrientation(getCurrentOrientation())
        } catch (e: Exception) {
            builder.setSuccess(false).setMessage("SetOrientation failed: ${e.message}").setOrientation(getCurrentOrientation())
        }
        responseObserver.onNext(builder.build())
        responseObserver.onCompleted()
    }

    override fun openDeepLink(request: OpenDeepLinkRequest, responseObserver: StreamObserver<ActionResponse>) {
        respond(responseObserver, "OpenDeepLink") {
            ApolloActions.openDeepLink(request.url, if (request.hasPackageName()) request.packageName else null)
        }
    }

    override fun setAppearance(request: SetAppearanceRequest, responseObserver: StreamObserver<ActionResponse>) {
        respond(responseObserver, "SetAppearance") {
            ApolloActions.setAppearance(request.appearance == Appearance.APPEARANCE_DARK)
        }
    }

    override fun setLocale(request: SetLocaleRequest, responseObserver: StreamObserver<ActionResponse>) {
        respond(responseObserver, "SetLocale") { ApolloActions.setLocale(request.locale) }
    }

    override fun setPermissions(request: SetPermissionsRequest, responseObserver: StreamObserver<ActionResponse>) {
        respond(responseObserver, "SetPermissions") {
            ApolloActions.setPermissions(request.packageName, request.permissionsMap)
        }
    }

    override fun getDriverInfo(request: GetDriverInfoRequest, responseObserver: StreamObserver<DriverInfoResponse>) {
        val response = DriverInfoResponse.newBuilder()
            .setSuccess(true)
            .setProtocolVersion(DriverState.PROTOCOL_VERSION)
            .setPlatform("android")
            .setOsVersion(android.os.Build.VERSION.RELEASE ?: "")
            .setHierarchyReady(DriverState.hierarchyReady)
            .addAllCapabilities(DriverState.CAPABILITIES)
            .setDeviceId(DriverState.deviceId)
            .build()
        responseObserver.onNext(response)
        responseObserver.onCompleted()
    }

    private inline fun respond(responseObserver: StreamObserver<ActionResponse>, name: String, block: () -> Unit) {
        debugLog("gRPC: Processing $name")
        try {
            block()
            sendSuccessResponse(responseObserver)
        } catch (e: Exception) {
            sendErrorResponse(responseObserver, "$name failed: ${e.message}")
        }
    }

    // ==========================================================================
    // App Management
    // ==========================================================================

    override fun launchApp(request: LaunchAppRequest, responseObserver: StreamObserver<ActionResponse>) {
        debugLog("gRPC: Processing LaunchApp: packageName=${request.appUpload.packageName}")
        try {
            val arguments: Map<String, SingleArgument?> = request.argumentsMap.mapValues { (_, v) ->
                SingleArgument(type = v.type, value = v.value)
            }
            val res = DeviceActions.launchApp(
                request.appUpload.packageName,
                arguments
            )
            if (res.first) {
                sendSuccessResponse(responseObserver, res.second)
            } else {
                sendErrorResponse(responseObserver, res.second ?: "Launch failed")
            }
        } catch (e: Exception) {
            sendErrorResponse(responseObserver, "LaunchApp failed: ${e.message}")
        }
    }

    override fun killApp(request: KillAppRequest, responseObserver: StreamObserver<ActionResponse>) {
        respond(responseObserver, "KillApp") { ApolloActions.killApp(request.packageName) }
    }

    override fun switchToPrimaryApp(request: SwitchToPrimaryAppRequest, responseObserver: StreamObserver<ActionResponse>) {
        debugLog("gRPC: Processing SwitchToPrimaryApp: packageName=${request.packageName}")
        try {
            val res = DeviceActions.switchToPrimaryApp(request.packageName)
            if (res.first) {
                sendSuccessResponse(responseObserver, res.second)
            } else {
                sendErrorResponse(responseObserver, res.second ?: "Switch to primary app failed")
            }
        } catch (e: Exception) {
            sendErrorResponse(responseObserver, "SwitchToPrimaryApp failed: ${e.message}")
        }
    }

    override fun checkAppInForeground(request: CheckAppInForegroundRequest, responseObserver: StreamObserver<ActionResponse>) {
        debugLog("gRPC: Processing CheckAppInForeground: packageName=${request.packageName}")
        try {
            val timeout = request.timeoutSeconds * 1000L
            val success = DeviceActions.waitForAppLaunch(
                targetPackage = request.packageName,
                timeoutMs = timeout
            )
            if (success) {
                sendSuccessResponse(responseObserver, "App launched successfully")
            } else {
                // apollo-run: say what is in front instead, so a failed launch can be diagnosed.
                val front = try { DeviceCache.uiDevice.currentPackageName } catch (_: Exception) { null }
                sendErrorResponse(responseObserver, "Failed to launch app: ${request.packageName} not in front after ${request.timeoutSeconds}s; in front: ${front ?: "unknown"}")
            }
        } catch (e: Exception) {
            sendErrorResponse(responseObserver, "CheckAppInForeground failed: ${e.message}")
        }
    }

    override fun getAppList(request: GetAppListRequest, responseObserver: StreamObserver<AppListResponse>) {
        debugLog("gRPC: Processing GetAppList")
        try {
            val appListJson = DeviceActions.getAppList(context)
            val builder = AppListResponse.newBuilder()
                .setSuccess(true)

            for (i in 0 until appListJson.length()) {
                val app = appListJson.getJSONObject(i)
                val appInfoBuilder = DeviceAppInfo.newBuilder()
                    .setPackageName(app.getString("packageName"))
                    .setName(app.getString("name"))

                if (app.has("version") && !app.isNull("version")) {
                    appInfoBuilder.version = app.getString("version")
                }

                builder.addApps(appInfoBuilder.build())
            }

            responseObserver.onNext(builder.build())
            responseObserver.onCompleted()
        } catch (e: Exception) {
            val response = AppListResponse.newBuilder()
                .setSuccess(false)
                .setMessage("GetAppList failed: ${e.message}")
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        }
    }

    override fun updateAppIds(request: UpdateAppIdsRequest, responseObserver: StreamObserver<ActionResponse>) {
        debugLog("gRPC: Processing UpdateAppIds: ${request.appIdsList}")
        // This is primarily used for iOS, but acknowledge it for Android
        sendSuccessResponse(responseObserver, "App IDs updated")
    }

    // ==========================================================================
    // Device Info
    // ==========================================================================

    override fun getDeviceScale(request: GetDeviceScaleRequest, responseObserver: StreamObserver<DeviceScaleResponse>) {
        debugLog("gRPC: Processing GetDeviceScale")
        try {
            val scale = Resources.getSystem().displayMetrics.density
            val response = DeviceScaleResponse.newBuilder()
                .setSuccess(true)
                .setScale(scale)
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        } catch (e: Exception) {
            val response = DeviceScaleResponse.newBuilder()
                .setSuccess(false)
                .setMessage("GetDeviceScale failed: ${e.message}")
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        }
    }

    override fun getScreenDimension(request: GetScreenDimensionRequest, responseObserver: StreamObserver<ScreenDimensionResponse>) {
        debugLog("gRPC: Processing GetScreenDimension")
        try {
            val response = ScreenDimensionResponse.newBuilder()
                .setSuccess(true)
                .setScreenWidth(getScreenWidth())
                .setScreenHeight(getScreenHeight())
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        } catch (e: Exception) {
            val response = ScreenDimensionResponse.newBuilder()
                .setSuccess(false)
                .setMessage("GetScreenDimension failed: ${e.message}")
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        }
    }

    override fun setLocation(request: SetLocationRequest, responseObserver: StreamObserver<ActionResponse>) {
        debugLog("gRPC: Processing SetLocation: lat=${request.latitude}, long=${request.longitude}")
        try {
            val setLocationAction = SetLocationAction(
                lat = request.latitude,
                long = request.longitude,
                requestId = "grpc-set-location"
            )
            DeviceActions.setLocation(setLocationAction)
            sendSuccessResponse(responseObserver)
        } catch (e: Exception) {
            sendErrorResponse(responseObserver, "SetLocation failed: ${e.message}")
        }
    }

    // ==========================================================================
    // Screenshot and Hierarchy
    // ==========================================================================

    override fun getScreenshot(request: GetScreenshotRequest, responseObserver: StreamObserver<ScreenshotResponse>) {
        debugLog("gRPC: Processing GetScreenshot")
        try {
            val quality = if (request.hasQuality()) request.quality else DEFAULT_QUALITY
            val screenshot = DeviceActions.getScreenshotInBase64(quality = quality)
            val response = ScreenshotResponse.newBuilder()
                .setSuccess(true)
                .setScreenshot(screenshot)
                .setScreenWidth(getScreenWidth())
                .setScreenHeight(getScreenHeight())
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        } catch (e: Exception) {
            val response = ScreenshotResponse.newBuilder()
                .setSuccess(false)
                .setMessage("GetScreenshot failed: ${e.message}")
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        }
    }

    /**
     * Get raw screenshot bytes (no base64 encoding).
     * 
     * Optimized for comparison-only scenarios like stability checking where base64
     * encoding/decoding overhead is wasteful. Returns raw JPEG bytes directly.
     * 
     * Performance benefit: ~140-245ms savings per stability check (4 screenshots)
     * - Eliminates base64 encoding on device (~5-10ms per screenshot)
     * - Reduces gRPC transfer size by ~33%
     * - Eliminates base64 decoding on client (~30-50ms per screenshot)
     */
    override fun getRawScreenshot(request: GetRawScreenshotRequest, responseObserver: StreamObserver<RawScreenshotResponse>) {
        debugLog("gRPC: Processing GetRawScreenshot")
        try {
            val quality = if (request.hasQuality()) request.quality else DEFAULT_QUALITY
            val screenshotBytes = DeviceActions.getScreenshotInByteArray(quality = quality)
            
            if (screenshotBytes == null) {
                val response = RawScreenshotResponse.newBuilder()
                    .setSuccess(false)
                    .setMessage("Failed to capture screenshot")
                    .build()
                responseObserver.onNext(response)
                responseObserver.onCompleted()
                return
            }

            val response = RawScreenshotResponse.newBuilder()
                .setSuccess(true)
                .setScreenshot(ByteString.copyFrom(screenshotBytes))
                .setScreenWidth(getScreenWidth())
                .setScreenHeight(getScreenHeight())
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        } catch (e: Exception) {
            val response = RawScreenshotResponse.newBuilder()
                .setSuccess(false)
                .setMessage("GetRawScreenshot failed: ${e.message}")
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        }
    }

    override fun getHierarchy(request: GetHierarchyRequest, responseObserver: StreamObserver<ScreenshotResponse>) {
        debugLog("gRPC: Processing GetHierarchy")
        try {
            val screenWidth = getScreenWidth()
            val screenHeight = getScreenHeight()
            val hierarchy = AccessibilityStreamer.getHierarchyForStreamingRefreshed(screenWidth, screenHeight)
            // apollo-run: an empty hierarchy means UiAutomation is not attached to any
            // window. Report it as a failure so host readiness never passes on it.
            if (hierarchy.length() == 0) {
                throw IllegalStateException("UiAutomation returned no window roots (not connected?)")
            }
            DriverState.hierarchyReady = true
            val response = ScreenshotResponse.newBuilder()
                .setSuccess(true)
                .setHierarchy(hierarchy.toString())
                .setScreenWidth(screenWidth)
                .setScreenHeight(screenHeight)
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        } catch (e: Exception) {
            val response = ScreenshotResponse.newBuilder()
                .setSuccess(false)
                .setMessage("GetHierarchy failed: ${e.message}")
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        }
    }

    override fun getScreenshotAndHierarchy(request: GetScreenshotAndHierarchyRequest, responseObserver: StreamObserver<ScreenshotResponse>) {
        debugLog("gRPC: Processing GetScreenshotAndHierarchy")
        try {
            val quality = if (request.hasQuality()) request.quality else DEFAULT_QUALITY
            val screenWidth = getScreenWidth()
            val screenHeight = getScreenHeight()
            
            // OPTIMIZATION: Fetch screenshot and hierarchy in parallel using coroutines
            // Note: runBlocking is acceptable here for request-response RPC that must wait for results
            runBlocking {
                val hierarchyDeferred = async(Dispatchers.Default) {
                    AccessibilityStreamer.getHierarchyForStreamingRefreshed(screenWidth, screenHeight)
                }
                
                val screenshotDeferred = async(Dispatchers.Default) {
                    DeviceActions.getScreenshotInBase64(quality = quality)
                }
                
                val hierarchy = hierarchyDeferred.await()
                val screenshot = screenshotDeferred.await()
                
                // apollo-run: never answer success without an image or a hierarchy.
                if (screenshot.isNullOrEmpty()) throw IllegalStateException("screenshot capture returned nothing")
                if (hierarchy.length() == 0) throw IllegalStateException("UiAutomation returned no window roots (not connected?)")
                val foreground = try { DeviceCache.uiAutomation.rootInActiveWindow?.packageName?.toString() } catch (_: Exception) { null }

                // apollo-run: java.time needs API 26; minSdk is 23.
                val deviceTime = isoOffsetNow()
                val timezone = java.util.TimeZone.getDefault().id

                val response = ScreenshotResponse.newBuilder()
                    .setSuccess(true)
                    .setScreenshot(screenshot)
                    .setHierarchy(hierarchy.toString())
                    .setScreenWidth(screenWidth)
                    .setScreenHeight(screenHeight)
                    .setDeviceTime(deviceTime)
                    .setTimezone(timezone)
                    .apply { if (foreground != null) setForegroundApp(foreground) }
                    .build()
                responseObserver.onNext(response)
                responseObserver.onCompleted()
            }
        } catch (e: Exception) {
            val response = ScreenshotResponse.newBuilder()
                .setSuccess(false)
                .setMessage("GetScreenshotAndHierarchy failed: ${e.message}")
                .build()
            responseObserver.onNext(response)
            responseObserver.onCompleted()
        }
    }

    /**
     * apollo-run: settle and observe in one call (StableObserver): no screenshot polling over the
     * wire, and the settled frame is the screenshot returned.
     */
    override fun observeWhenStable(request: ObserveWhenStableRequest, responseObserver: StreamObserver<ObserveWhenStableResponse>) {
        debugLog("gRPC: Processing ObserveWhenStable")
        val call = io.grpc.Context.current()
        val response = ObserveWhenStableResponse.newBuilder()
        try {
            val quality = if (request.hasQuality()) request.quality else DEFAULT_QUALITY
            val pollMs = if (request.pollMs > 0) request.pollMs.toLong() else StableObserver.DEFAULT_POLL_MS
            val capMs = if (request.capMs > 0) request.capMs.toLong() else StableObserver.DEFAULT_CAP_MS
            val screenWidth = getScreenWidth()
            val screenHeight = getScreenHeight()
            val result = StableObserver.observe(pollMs, capMs, quality, screenWidth, screenHeight) { call.isCancelled }
            if (result.hierarchy.length() == 0) throw IllegalStateException("UiAutomation returned no window roots (not connected?)")
            val foreground = try { DeviceCache.uiAutomation.rootInActiveWindow?.packageName?.toString() } catch (_: Exception) { null }
            val observation = ScreenshotResponse.newBuilder()
                .setSuccess(true)
                .setScreenshot(result.screenshot)
                .setHierarchy(result.hierarchy.toString())
                .setScreenWidth(screenWidth)
                .setScreenHeight(screenHeight)
                .setDeviceTime(isoOffsetNow())
                .setTimezone(java.util.TimeZone.getDefault().id)
                .apply { if (foreground != null) setForegroundApp(foreground) }
                .build()
            response.setObservation(observation)
                .setStable(result.stable)
                .setWaitedMs(result.waitedMs.toInt())
                .setPolls(result.polls)
                .setHierarchyMs(result.hierarchyMs.toInt())
        } catch (e: Exception) {
            response.setObservation(
                ScreenshotResponse.newBuilder().setSuccess(false).setMessage("ObserveWhenStable failed: ${e.message}").build()
            )
        }
        responseObserver.onNext(response.build())
        responseObserver.onCompleted()
    }

    // ==========================================================================
    // Streaming
    // ==========================================================================

    override fun startStreaming(request: StartStreamingRequest, responseObserver: StreamObserver<StreamFrame>) {
        val fps = if (request.hasFps()) request.fps else 24
        val quality = if (request.hasQuality()) request.quality else DEFAULT_QUALITY
        val frameDelay = calculateFrameDelay(fps)

        debugLog("gRPC: Starting streaming with fps=$fps, quality=$quality, frameDelay=$frameDelay")
        
        streamingJob?.cancel()
        isStreaming.set(true)

        streamingJob = streamingScope.launch {
            var lastScreenshotHash: Int? = null
            var lastHierarchyJson: String? = null
            
            try {
                while (isStreaming.get() && isActive) {
                    try {
                        val screenWidth = getScreenWidth()
                        val screenHeight = getScreenHeight()
                        
                        if (screenWidth <= 0 || screenHeight <= 0) {
                            delay(1000)
                            continue
                        }
                        
                        val screenshotBytes = DeviceActions.getScreenshotInByteArray(quality)
                        if (screenshotBytes == null) {
                            delay(frameDelay)
                            continue
                        }
                        
                        val currentScreenshotHash = screenshotBytes.contentHashCode()
                        
                        val frameBuilder = StreamFrame.newBuilder()
                            .setImageData(ByteString.copyFrom(screenshotBytes))
                            .setScreenWidth(screenWidth)
                            .setScreenHeight(screenHeight)
                        
                        // If screenshot changed, get new hierarchy; otherwise reuse last one
                        if (currentScreenshotHash != lastScreenshotHash) {
                            val hierarchyNodes = AccessibilityStreamer.getHierarchy(screenWidth, screenHeight)
                            val hierarchyJson = AccessibilityStreamer.toJsonArray(hierarchyNodes).toString()
                            lastHierarchyJson = hierarchyJson
                            lastScreenshotHash = currentScreenshotHash
                        }
                        
                        if (lastHierarchyJson != null) {
                            frameBuilder.setHierarchy(lastHierarchyJson)
                        }

                        responseObserver.onNext(frameBuilder.build())
                        delay(frameDelay)
                    } catch (e: CancellationException) {
                        throw e
                    } catch (e: Exception) {
                        errorLog("gRPC: Streaming error: ${e.message}")
                        break
                    }
                }
            } finally {
                debugLog("gRPC: Streaming ended")
                try {
                    responseObserver.onCompleted()
                } catch (e: Exception) {
                    // Ignore errors on completion
                }
            }
        }
    }

    override fun stopStreaming(request: StopStreamingRequest, responseObserver: StreamObserver<ActionResponse>) {
        debugLog("gRPC: Processing StopStreaming")
        isStreaming.set(false)
        
        streamingJob?.let { job ->
            streamingScope.launch {
                // Give 500ms for graceful shutdown, then force cancel
                withTimeoutOrNull(500) { job.join() }
                if (job.isActive) {
                    debugLog("gRPC: Forcibly cancelling streaming job")
                    job.cancel()
                }
                streamingJob = null
            }
        }
        
        ScreenStreamer.stopStreaming()
        sendSuccessResponse(responseObserver)
    }

    override fun stopExecution(request: StopExecutionRequest, responseObserver: StreamObserver<ActionResponse>) {
        debugLog("gRPC: Processing StopExecution")
        isStreaming.set(false)
        streamingJob?.cancel()
        sendSuccessResponse(responseObserver)
    }
    
    /**
     * Cleanup all streaming resources. Should be called when the service is being destroyed.
     * This cancels the streaming scope and all coroutines running within it.
     */
    fun cleanup() {
        debugLog("gRPC: DriverServiceImpl cleanup called")
        isStreaming.set(false)
        streamingScope.cancel()
    }

    // ==========================================================================
    // Helper Methods
    // ==========================================================================

    private fun sendSuccessResponse(responseObserver: StreamObserver<ActionResponse>, message: String? = null) {
        val builder = ActionResponse.newBuilder().setSuccess(true)
        message?.let { builder.setMessage(it) }
        responseObserver.onNext(builder.build())
        responseObserver.onCompleted()
    }

    private fun sendErrorResponse(responseObserver: StreamObserver<ActionResponse>, message: String) {
        errorLog("gRPC: $message")
        val response = ActionResponse.newBuilder()
            .setSuccess(false)
            .setMessage(message)
            .build()
        responseObserver.onNext(response)
        responseObserver.onCompleted()
    }
}

/**
 * ISO-8601 local time with offset (e.g. 2026-01-02T03:04:05.678+01:00) using
 * only APIs available since API 1, so the driver runs on its minSdk 23.
 */
internal fun isoOffsetNow(nowMillis: Long = System.currentTimeMillis()): String {
    val tz = java.util.TimeZone.getDefault()
    val format = java.text.SimpleDateFormat("yyyy-MM-dd'T'HH:mm:ss.SSS", java.util.Locale.US)
    format.timeZone = tz
    val offsetMinutes = tz.getOffset(nowMillis) / 60_000
    val sign = if (offsetMinutes < 0) '-' else '+'
    val abs = kotlin.math.abs(offsetMinutes)
    return format.format(java.util.Date(nowMillis)) +
        String.format(java.util.Locale.US, "%c%02d:%02d", sign, abs / 60, abs % 60)
}
