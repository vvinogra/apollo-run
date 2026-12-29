// Modified by apollo-run: packages and names changed; see drivers/README.md for changes.
// Binds 127.0.0.1 only and rejects calls without the per-session token
// (SessionTokenInterceptor); GetDriverInfo reports the simulator udid, or on a real
// device the udid the host started it for (apolloDeviceId).

// MARK: - GrpcDriverServer.swift
// gRPC server for the iOS driver using grpc-swift v2.x
// This replaces XCTestWSServer.swift with gRPC-based communication

import Foundation
import UIKit
import GRPCCore
import GRPCNIOTransportHTTP2
import XCTest
import os.log

private let serverLogger = OSLog(subsystem: "app.apollo.driver", category: "GrpcServer")

// MARK: - AtomicFlag

/// Thread-safe atomic boolean flag using NSLock
/// Similar to Java's AtomicBoolean, used for cross-thread synchronization
final class AtomicFlag: @unchecked Sendable {
    private var _value: Bool
    private let lock = NSLock()
    
    init(_ initialValue: Bool) {
        _value = initialValue
    }
    
    func get() -> Bool {
        lock.lock()
        defer { lock.unlock() }
        return _value
    }
    
    func set(_ newValue: Bool) {
        lock.lock()
        defer { lock.unlock() }
        _value = newValue
    }
}

// MARK: - Session token

/// Rejects every call whose `x-apollo-token` metadata is not this session's
/// token. The simulator shares the host's loopback, so without it any local
/// process could drive the simulator, and a host that reached another
/// session's runner on a reused port would not notice.
@available(iOS 18.0, *)
struct SessionTokenInterceptor: ServerInterceptor {
    let token: String

    func intercept<Input: Sendable, Output: Sendable>(
        request: StreamingServerRequest<Input>,
        context: ServerContext,
        next: @Sendable (StreamingServerRequest<Input>, ServerContext) async throws -> StreamingServerResponse<Output>
    ) async throws -> StreamingServerResponse<Output> {
        var provided: String? = nil
        for value in request.metadata[stringValues: "x-apollo-token"] {
            provided = value
            break
        }
        guard let got = provided, SessionTokenInterceptor.constantTimeEquals(got, token) else {
            throw RPCError(code: .unauthenticated, message: "missing or wrong apollo session token")
        }
        return try await next(request, context)
    }

    static func constantTimeEquals(_ a: String, _ b: String) -> Bool {
        let x = Array(a.utf8)
        let y = Array(b.utf8)
        guard x.count == y.count else { return false }
        var diff: UInt8 = 0
        for i in 0..<x.count { diff |= x[i] ^ y[i] }
        return diff == 0
    }
}

// MARK: - gRPC Server

/// gRPC Driver Server for iOS
///
/// This server starts a gRPC service on the device, allowing the TypeScript
/// client (packages/device-node) to send commands and receive responses over
/// HTTP/2.
@available(iOS 18.0, *)
@MainActor
final class GrpcDriverServer {
    private let port: Int
    private let token: String?
    private let testManager = XCTestManager()
    private let viewHierarchyManager = XCViewHierarchyManager()
    
    init(port: Int, token: String?) {
        self.port = port
        self.token = token
        os_log("GrpcDriverServer: Initialized on port %d", log: serverLogger, type: .error, port)
    }
    
    func start() async throws {
        os_log("GrpcDriverServer: Creating transport on port %d...", log: serverLogger, type: .error, port)
        
        // apollo-run: loopback only. The host connects to 127.0.0.1 and probes
        // that same address when it picks the port.
        let transport = HTTP2ServerTransport.Posix(
            address: .ipv4(host: "127.0.0.1", port: port),
            transportSecurity: .plaintext,
            // apollo-run: the host pings every 10 s. The default allows one ping in 5 minutes, so a
            // call that stayed quiet for half a minute (a long text, a slow host) lost its connection.
            config: .defaults { $0.connection.keepalive.clientBehavior.minPingIntervalWithoutCalls = .seconds(5) }
        )
        
        let service = DriverServiceImpl(
            testManager: testManager,
            viewHierarchyManager: viewHierarchyManager
        )
        
        var interceptors: [any ServerInterceptor] = []
        if let token = token, !token.isEmpty {
            interceptors.append(SessionTokenInterceptor(token: token))
        } else {
            // Development only: the host always passes a token.
            os_log("GrpcDriverServer: no session token passed; accepting unauthenticated calls", log: serverLogger, type: .error)
        }
        let server = GRPCServer(
            transport: transport,
            services: [service],
            interceptors: interceptors
        )
        
        os_log("GrpcDriverServer: Server created, calling serve()...", log: serverLogger, type: .error)
        
        // Run the server (blocks until stopped)
        do {
            try await server.serve()
            os_log("GrpcDriverServer: serve() RETURNED (unexpected!)", log: serverLogger, type: .error)
        } catch {
            os_log("GrpcDriverServer: serve() THREW ERROR: %{public}@", log: serverLogger, type: .error, String(describing: error))
            throw error
        }
    }
}


// MARK: - Service Implementation

@available(iOS 18.0, *)
@MainActor
final class DriverServiceImpl: APDriverService.SimpleServiceProtocol {
    private let testManager: XCTestManager
    private let viewHierarchyManager: XCViewHierarchyManager
    // AtomicFlag is Sendable, so it can be safely accessed from nonisolated functions
    private let isStreaming = AtomicFlag(false)

    /// JPEG quality used when a screenshot request omits `quality`.
    ///
    /// 5 is the value every live participant in this contract already uses: the
    /// TypeScript client sends `quality ?? 5` at all three screenshot call
    /// sites (packages/device-node/src/grpc/GrpcDriverClient.ts), the Android
    /// driver uses 5, and driver.proto documents `Default: 5` on all four
    /// screenshot request messages. Do NOT raise this to 10 "to match the Dart
    /// default": there is no Dart code in this repository, so that claim cannot
    /// be checked against anything, and every live consumer contradicts it.
    ///
    /// `nonisolated` because both readers — `getScreenshot` and
    /// `getRawScreenshot` — are `nonisolated func`s while the enclosing class is
    /// `@MainActor`. An immutable `Sendable` static is safe to read from any
    /// isolation, so this only states what is already true, and it states it in
    /// a way this target's SWIFT_VERSION 6.0 strict concurrency checking cannot
    /// read differently.
    private nonisolated static let defaultScreenshotQuality = 5

    /// Accepted range for a `StartStreaming` fps, and the range every requested
    /// fps is clamped into before it is used as a divisor.
    ///
    /// The clamp is not cosmetic: `startStreaming` computes
    /// `UInt64(1_000_000_000 / fps)`, so `fps == 0` divides by zero and a
    /// negative fps converts a negative Int to UInt64 — in Swift both are traps,
    /// not errors, and a trap here kills the XCUITest runner hosting the driver.
    /// Bounds match XCViewHierarchyManager's `streamingFpsRange` and Android's
    /// `TestUtils.calculateFrameDelay` (`coerceIn(1, 60)`), so all three
    /// streaming paths accept the same range.
    private nonisolated static let streamingFpsRange = 1...60

    /// fps used when a `StartStreaming` request omits the field.
    ///
    /// 24 — driver.proto's documented default for this RPC, and the value this
    /// handler has always used. Deliberately NOT XCViewHierarchyManager's
    /// `defaultStreamingFps` of 1: that constant defaults the legacy WebSocket
    /// timer path, and aligning the two would change this RPC's behaviour rather
    /// than just guard its arithmetic.
    private nonisolated static let defaultStreamingFps = 24

    init(testManager: XCTestManager, viewHierarchyManager: XCViewHierarchyManager) {
        self.testManager = testManager
        self.viewHierarchyManager = viewHierarchyManager
        os_log("DriverServiceImpl: Initialized", log: serverLogger, type: .error)
    }
    
    /// Response for an RPC this driver does not implement.
    ///
    /// Returning `success = true` from a handler that does nothing is worse
    /// than returning an error: the caller cannot tell "done" from "silently
    /// ignored", so a test passes having never performed the step. The Android
    /// driver answers its own unimplemented actions the same way — false plus a
    /// message naming the action — and so does `back` below.
    private nonisolated func unsupportedOnIOS(_ action: String) -> APActionResponse {
        var response = APActionResponse()
        response.success = false
        response.message = "\(action) not supported on iOS"
        logRpc(action, success: false)
        return response
    }

    private nonisolated func logRpc(_ method: String, params: String = "", success: Bool? = nil) {
        if let success = success {
            os_log("RPC [%{public}@] -> success=%{public}@", log: serverLogger, type: .error, method, success ? "true" : "false")
        } else {
            os_log("RPC [%{public}@] <- %{public}@", log: serverLogger, type: .error, method, params)
        }
    }

    
    // MARK: - Device Interaction
    
    nonisolated func tap(request: APTapRequest, context: GRPCCore.ServerContext) async throws -> APTapResponse {
        let x = Int(request.point.x)
        let y = Int(request.point.y)
        logRpc("tap", params: "x=\(x), y=\(y)")
        
        let success = await performTapSync(x: x, y: y, repeats: request.repeat, delayMs: request.delay)
        
        var response = APTapResponse()
        response.success = success
        if !success { response.message = "tap failed" }
        response.x = request.point.x
        response.y = request.point.y
        logRpc("tap", success: success)
        return response
    }
    
    nonisolated func tapPercent(request: APTapPercentRequest, context: GRPCCore.ServerContext) async throws -> APTapResponse {
        let (x, y) = await MainActor.run { () -> (Int, Int) in
            let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds) 
                ?? XCViewHierarchyManager.springboardApplication
            let screenSize = XCViewHierarchyManager.screenSize(of: app)
            let x = Int(request.point.xPercent * Double(screenSize.width))
            let y = Int(request.point.yPercent * Double(screenSize.height))
            print("gRPC tapPercent: percent=(\(request.point.xPercent), \(request.point.yPercent)) -> screenSize=\(screenSize) -> point=(\(x), \(y))")
            return (x, y)
        }
        
        let success = await performTapSync(x: x, y: y, repeats: request.repeat, delayMs: request.delay)

        var response = APTapResponse()
        response.success = success
        if !success { response.message = "tap failed" }
        response.x = Int32(x)
        response.y = Int32(y)
        return response
    }
    
    nonisolated func enterText(request: APEnterTextRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        // apollo-run: honour should_erase_text / erase_count. When the old text cannot be
        // removed nothing is typed, so it is never appended to.
        let result = await MainActor.run { () -> (Bool, String) in
            let count = request.hasEraseCount ? Int(request.eraseCount) : 0
            // Clearing the whole field says itself that there is none.
            let clearsAll: Bool = request.shouldEraseText && count <= 0
            let sendsKeys: Bool = request.shouldEraseText || !request.value.isEmpty
            let taker: KeyTaker = !clearsAll && sendsKeys ? keyTaker() : .possible
            if taker == .untapped { return (false, noFieldHasTheKeyboard) }
            if request.shouldEraseText {
                let erased = count > 0 ? performDeleteSync(count: count) : clearFocusedField()
                if !erased.0 { return erased }
            }
            return noted(typeCheckedSync(request.value), taker)
        }
        
        var response = APActionResponse()
        response.success = result.0
        if !result.1.isEmpty { response.message = result.1 }
        return response
    }
    
    nonisolated func eraseText(request: APEraseTextRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        // apollo-run: honour `count`; 0/unset clears the whole focused field.
        let result = await MainActor.run { () -> (Bool, String) in
            guard request.hasCount && request.count > 0 else { return clearFocusedField() }
            let taker = keyTaker()
            if taker == .untapped { return (false, noFieldHasTheKeyboard) }
            return noted(performDeleteSync(count: Int(request.count)), taker)
        }
        
        var response = APActionResponse()
        response.success = result.0
        if !result.1.isEmpty { response.message = result.1 }
        return response
    }
    
    nonisolated func back(request: APBackRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        // apollo-run: iOS has no system back. Use a navigation bar's back button
        // when there is one; otherwise report failure instead of pretending.
        let result = await MainActor.run { () -> (Bool, String) in
            let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds)
                ?? XCViewHierarchyManager.springboardApplication
            guard XCViewHierarchyManager.canFindElements(in: app) else { return ApolloActions.backByTouch(in: app) }
            guard let backButton = navigationBackButton(in: app) else {
                return (false, "Back not available: no navigation bar back button on screen")
            }
            if let why = ApolloActions.failure(of: { backButton.tap() }) { return (false, why) }
            return (true, "")
        }
        var response = APActionResponse()
        response.success = result.0
        if !result.1.isEmpty { response.message = result.1 }
        return response
    }
    
    nonisolated func home(request: APHomeRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let why = await MainActor.run { pressHome() }
        
        var response = APActionResponse()
        response.success = why == nil
        if let why { response.message = why }
        return response
    }
    
    nonisolated func rotate(request: APRotateRequest, context: GRPCCore.ServerContext) async throws -> APRotateResponse {
        logRpc("rotate")
        
        let result = await MainActor.run { () -> (success: Bool, orientation: String, message: String) in
            let device = XCUIDevice.shared
            let currentOrientation = device.orientation
            
            let turned = currentOrientation == .landscapeLeft || currentOrientation == .landscapeRight
            let target: UIDeviceOrientation = turned ? .portrait : .landscapeLeft  // landscapeLeft = home button on right
            let why = ApolloActions.failure(of: { device.orientation = target })

            // Small delay to allow rotation to complete
            Thread.sleep(forTimeInterval: 0.3)

            let newOrientation = device.orientation
            let orientationString = self.orientationToString(newOrientation)
            
            return (why == nil, orientationString, why ?? "")
        }
        
        var response = APRotateResponse()
        response.success = result.success
        response.orientation = result.orientation
        if !result.message.isEmpty {
            response.message = result.message
        }
        logRpc("rotate", success: result.success)
        return response
    }
    
    private nonisolated func orientationToString(_ orientation: UIDeviceOrientation) -> String {
        switch orientation {
        case .portrait:
            return "Portrait"
        case .portraitUpsideDown:
            return "Reverse Portrait"
        case .landscapeLeft:
            return "Landscape"  // Home button on right
        case .landscapeRight:
            return "Reverse Landscape"  // Home button on left
        case .faceUp:
            return "Face Up"
        case .faceDown:
            return "Face Down"
        case .unknown:
            return "Unknown"
        @unknown default:
            return "Unknown"
        }
    }

    
    nonisolated func hideKeyboard(request: APHideKeyboardRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let result = await MainActor.run { () -> (Bool, String) in
            ApolloActions.hideKeyboard()
        }
        var response = APActionResponse()
        response.success = result.0
        if !result.1.isEmpty { response.message = result.1 }
        return response
    }
    
    nonisolated func pressKey(request: APPressKeyRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let key = request.key.lowercased()
        
        let result = await MainActor.run { () -> (success: Bool, message: String) in
            var success = true
            var message = ""
            
            // apollo-run: with nothing to take them these keys go nowhere, and XCTest still calls them typed.
            let taker: KeyTaker = ["enter", "return", "delete", "backspace"].contains(key) ? keyTaker() : .possible
            if taker == .untapped { return (false, noFieldHasTheKeyboard) }

            switch key {
            case "home":
                if let why = pressHome() {
                    success = false
                    message = why
                }
            // apollo-run: typed, as text is, which waits for XCTest and says when it could not. A key event
            // of its own (typeKey) did not reach the app (seen on iOS 26.1), and XCTest still called it done.
            case "enter", "return":
                success = performEnterTextSync(text: "\n")
                if !success { message = "the Return key could not be typed" }
            case "delete", "backspace":
                (success, message) = performDeleteSync(count: 1)
            default:
                success = false
                message = "Unsupported key: \(key)"
            }
            return noted((success, message), taker)
        }
        
        var response = APActionResponse()
        response.success = result.success
        if !result.message.isEmpty {
            response.message = result.message
        }
        return response
    }
    
    nonisolated func swipe(request: APSwipeRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let startX = Int(request.startX)
        let startY = Int(request.startY)
        let endX = Int(request.endX)
        let endY = Int(request.endY)
        let durationMs = Int(request.durationMs)
        logRpc("swipe", params: "(\(startX),\(startY)) -> (\(endX),\(endY)), duration=\(durationMs)ms")
        
        let success = await performTouches(from: CGPoint(x: startX, y: startY), to: CGPoint(x: endX, y: endY),
                                           holdMs: 50, moveMs: max(100, durationMs), settleMs: 0, intoScreen: true)
        
        var response = APActionResponse()
        response.success = success
        logRpc("swipe", success: success)
        return response
    }
    
    // MARK: - App Management
    
    nonisolated func launchApp(request: APLaunchAppRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let bundleId = request.appUpload.packageName
        logRpc("launchApp", params: bundleId)
        
        let result = await MainActor.run { () -> (success: Bool, message: String) in
            let app = XCUIApplication(bundleIdentifier: bundleId)
            
            // Note: `type` field is data type (string/int/bool), not env vs arg
            var launchArgs: [String] = []
            for (key, arg) in request.arguments {
                // Pass as "-key" "value" pairs (standard iOS launch argument format)
                launchArgs.append("-\(key)")
                launchArgs.append(arg.value)
            }
            
            // apollo-run: a locale set through SetLocale applies to apps launched afterwards.
            launchArgs.append(contentsOf: ApolloActions.localeLaunchArguments())

            if !launchArgs.isEmpty {
                app.launchArguments = launchArgs
            }
            // apollo-run: launch means a new process, also when the app is in front: XCTest's launch()
            // terminates a running instance first.
            if let why = ApolloActions.failure(opening: { app.launch() }) { return (false, why) }
            
            Thread.sleep(forTimeInterval: 0.5)
            
            if app.state == .runningForeground {
                return (true, "")
            } else {
                return (false, "App failed to reach foreground state: \(app.state.rawValue)")
            }
        }
        
        var response = APActionResponse()
        response.success = result.success
        if !result.message.isEmpty {
            response.message = result.message
        }
        logRpc("launchApp", success: result.success)
        return response
    }
    
    nonisolated func killApp(request: APKillAppRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let bundleId = request.packageName
        
        let stopped = await MainActor.run { () -> Bool in
            let app = XCUIApplication(bundleIdentifier: bundleId)
            app.terminate()
            return app.wait(for: .notRunning, timeout: 5)
        }

        var response = APActionResponse()
        response.success = stopped
        if !stopped { response.message = "\(bundleId) is still running after terminate" }
        return response
    }
    
    nonisolated func switchToPrimaryApp(request: APSwitchToPrimaryAppRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let bundleId = request.packageName
        
        let why = await MainActor.run { () -> String? in
            let app = XCUIApplication(bundleIdentifier: bundleId)
            return ApolloActions.failure(opening: { app.activate() })
        }
        
        var response = APActionResponse()
        response.success = why == nil
        if let why { response.message = why }
        return response
    }
    
    nonisolated func checkAppInForeground(request: APCheckAppInForegroundRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let bundleId = request.packageName
        
        let isForeground = await MainActor.run {
            let app = XCUIApplication(bundleIdentifier: bundleId)
            return app.state == .runningForeground
        }
        
        var response = APActionResponse()
        response.success = isForeground
        if !isForeground {
            response.message = "App is not in foreground"
        }
        return response
    }
    
    nonisolated func getAppList(request: APGetAppListRequest, context: GRPCCore.ServerContext) async throws -> APAppListResponse {
        // Same contract as unsupportedOnIOS, but this RPC returns an
        // APAppListResponse: an empty `apps` list with success = true is
        // indistinguishable from a device with no apps installed.
        var response = APAppListResponse()
        response.success = false
        response.message = "GetAppList not supported on iOS"
        logRpc("GetAppList", success: false)
        return response
    }
    
    nonisolated func updateAppIds(request: APUpdateAppIdsRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let count = request.appIds.count
        await MainActor.run {
            XCViewHierarchyManager.availableAppIds = request.appIds
            print("gRPC: updateAppIds received \(count) app IDs: \(request.appIds.prefix(3))...")
        }
        
        var response = APActionResponse()
        response.success = true
        return response
    }
    
    // MARK: - Device Info
    
    nonisolated func getDeviceScale(request: APGetDeviceScaleRequest, context: GRPCCore.ServerContext) async throws -> APDeviceScaleResponse {
        let scale = await MainActor.run { Float(UIScreen.main.scale) }
        
        var response = APDeviceScaleResponse()
        response.success = true
        response.scale = scale
        return response
    }
    
    nonisolated func getScreenDimension(request: APGetScreenDimensionRequest, context: GRPCCore.ServerContext) async throws -> APScreenDimensionResponse {
        // Use getForegroundApp for consistency with streaming and tapPercent
        let screenSize = await MainActor.run {
            XCViewHierarchyManager.screenSize(of: XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds)
                ?? XCViewHierarchyManager.springboardApplication)
        }
        
        var response = APScreenDimensionResponse()
        response.success = true
        response.screenWidth = Int32(screenSize.width)
        response.screenHeight = Int32(screenSize.height)
        return response
    }
    
    nonisolated func setLocation(request: APSetLocationRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let latitude = request.latitude, longitude = request.longitude
        let result = await MainActor.run { () -> (Bool, String) in
            ApolloActions.setLocation(latitude: latitude, longitude: longitude)
        }
        var response = APActionResponse()
        response.success = result.0
        if !result.1.isEmpty { response.message = result.1 }
        logRpc("SetLocation", params: "\(latitude),\(longitude)", success: result.0)
        return response
    }
    
    // MARK: - Screenshot and Hierarchy
    
    nonisolated func getScreenshot(request: APGetScreenshotRequest, context: GRPCCore.ServerContext) async throws -> APScreenshotResponse {
        let quality = request.hasQuality ? Int(request.quality) : Self.defaultScreenshotQuality
        
        let result = await MainActor.run { () -> (screenshot: String, screenSize: CGSize)? in
            // Use getForegroundApp for consistency
            let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds) 
                ?? XCViewHierarchyManager.springboardApplication
            let screenSize = XCViewHierarchyManager.screenSize(of: app)
            guard screenSize.width > 0, screenSize.height > 0 else { return nil }
            
            // apollo-run: scaled by ScreenshotSize, like every screenshot the driver sends.
            guard let jpegData = ScreenshotEncoder.jpegData(from: XCUIScreen.main.screenshot().image, quality: quality) else {
                return nil
            }
            let base64 = jpegData.base64EncodedString()
            return (base64, screenSize)
        }
        
        var response = APScreenshotResponse()
        response.success = result != nil
        response.screenshot = result?.screenshot ?? ""
        response.screenWidth = Int32(result?.screenSize.width ?? 0)
        response.screenHeight = Int32(result?.screenSize.height ?? 0)
        return response
    }
    
    /// apollo-run: settle and observe in one call. Frames are compared on the device (StableScreen:
    /// greyscale thumbnails with a tolerance, so a blinking caret settles), at least two of them, until
    /// two in a row match or the cap is reached; the settled frame is the screenshot returned, at the
    /// requested quality and full size, with the hierarchy read right after it.
    nonisolated func observeWhenStable(request: APObserveWhenStableRequest, context: GRPCCore.ServerContext) async throws -> APObserveWhenStableResponse {
        let quality = request.hasQuality ? Int(request.quality) : Self.defaultScreenshotQuality
        let pollMs = request.pollMs > 0 ? Int(request.pollMs) : StableScreen.defaultPollMs
        let capMs = request.capMs > 0 ? Int(request.capMs) : StableScreen.defaultCapMs
        logRpc("observeWhenStable", params: "poll=\(pollMs) cap=\(capMs) quality=\(quality)")

        // One main-actor turn for the whole wait: XCUI calls are main-actor isolated, and the
        // frames never leave it (only strings and numbers come back).
        let result = await MainActor.run { () -> (shot: String, hierarchy: String, size: CGSize, time: String, tz: String, fg: String, stable: Bool, waited: Int, polls: Int, treeMs: Int, partial: Bool)? in
            let started = Date()
            let elapsedMs = { Int(Date().timeIntervalSince(started) * 1000) }
            var previous: [UInt8]? = nil
            var last: XCUIScreenshot? = nil
            var polls = 0
            var stable = false
            while !Task.isCancelled {
                let frame = XCUIScreen.main.screenshot()
                let thumb = StableScreen.thumbnail(frame.image)
                polls += 1
                last = frame
                if let p = previous, let t = thumb, StableScreen.same(p, t) {
                    stable = true
                    break
                }
                previous = thumb
                if elapsedMs() + pollMs > capMs { break }
                Thread.sleep(forTimeInterval: Double(pollMs) / 1000.0)
            }
            let waited = elapsedMs()
            guard let settled = last,
                  let jpeg = ScreenshotEncoder.jpegData(from: settled.image, quality: quality) else { return nil }
            let fg = XCViewHierarchyManager.foreground(XCViewHierarchyManager.availableAppIds)
            let app = fg?.app ?? XCViewHierarchyManager.springboardApplication
            let screenSize = XCViewHierarchyManager.screenSize(of: app)
            guard screenSize.width > 0, screenSize.height > 0 else { return nil }
            let treeStarted = Date()
            let flattened = XCViewHierarchyManager.getFlattenedHierarchy(app: app, screenSize: screenSize)
            var hierarchyJson = "[]"
            if let data = try? JSONEncoder().encode(flattened) {
                hierarchyJson = String(data: data, encoding: .utf8) ?? "[]"
            }
            let treeMs = Int(Date().timeIntervalSince(treeStarted) * 1000)
            let partial = XCViewHierarchyManager.partialRead
            let formatter = ISO8601DateFormatter()
            formatter.timeZone = TimeZone.current
            return (jpeg.base64EncodedString(), hierarchyJson, screenSize, formatter.string(from: Date()), TimeZone.current.identifier,
                    fg?.id ?? "", stable, waited, polls, treeMs, partial)
        }

        var observation = APScreenshotResponse()
        observation.success = result != nil && result?.hierarchy != "[]"
        if result == nil { observation.message = "ObserveWhenStable: screenshot capture failed" }
        else if result?.hierarchy == "[]" { observation.message = "XCTest returned an empty hierarchy" }
        var response = APObserveWhenStableResponse()
        if let r = result {
            observation.screenshot = r.shot
            observation.hierarchy = r.hierarchy
            observation.screenWidth = Int32(r.size.width)
            observation.screenHeight = Int32(r.size.height)
            observation.deviceTime = r.time
            observation.timezone = r.tz
            observation.foregroundApp = r.fg
            observation.hierarchyTruncated = r.partial
            response.stable = r.stable
            response.waitedMs = Int32(r.waited)
            response.polls = Int32(r.polls)
            response.hierarchyMs = Int32(r.treeMs)
        }
        response.observation = observation
        logRpc("observeWhenStable", success: observation.success)
        return response
    }

    /// Get raw screenshot bytes (no base64 encoding).
    ///
    /// Optimized for comparison-only scenarios like stability checking where base64
    /// encoding/decoding overhead is wasteful. Returns raw JPEG bytes directly.
    ///
    /// Performance benefit: ~140-245ms savings per stability check (4 screenshots)
    /// - Eliminates base64 encoding on device (~10-20ms per screenshot)
    /// - Reduces gRPC transfer size by ~33%
    /// - Eliminates base64 decoding on client (~30-50ms per screenshot)
    nonisolated func getRawScreenshot(request: APGetRawScreenshotRequest, context: GRPCCore.ServerContext) async throws -> APRawScreenshotResponse {
        let quality = request.hasQuality ? Int(request.quality) : Self.defaultScreenshotQuality
        
        let result = await MainActor.run { () -> (jpegData: Data, screenSize: CGSize)? in
            // Use getForegroundApp for consistency with other screenshot methods
            let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds) 
                ?? XCViewHierarchyManager.springboardApplication
            let screenSize = XCViewHierarchyManager.screenSize(of: app)
            guard screenSize.width > 0, screenSize.height > 0 else { return nil }
            
            // apollo-run: the same size as the observation's screenshot (ScreenshotSize), so the
            // host's stability check compares the pixels the agent is then shown, and there are
            // fewer of them to encode, send and hash on every poll.
            guard let jpegData = ScreenshotEncoder.jpegData(from: XCUIScreen.main.screenshot().image, quality: quality) else {
                return nil
            }
            return (jpegData, screenSize)
        }
        
        var response = APRawScreenshotResponse()
        response.success = result != nil
        if let result = result {
            response.screenshot = result.jpegData
            response.screenWidth = Int32(result.screenSize.width)
            response.screenHeight = Int32(result.screenSize.height)
        } else {
            response.message = "Failed to capture screenshot"
        }
        return response
    }
    
    nonisolated func getHierarchy(request: APGetHierarchyRequest, context: GRPCCore.ServerContext) async throws -> APScreenshotResponse {
        let result = await MainActor.run { () -> (hierarchy: String, screenSize: CGSize, partial: Bool) in
            // Use getForegroundApp for consistency
            let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds) 
                ?? XCViewHierarchyManager.springboardApplication
            let flattenedHierarchy = XCViewHierarchyManager.getFlattenedHierarchy()
            let partial = XCViewHierarchyManager.partialRead
            var hierarchyJson = "[]"
            if let jsonData = try? JSONEncoder().encode(flattenedHierarchy) {
                hierarchyJson = String(data: jsonData, encoding: .utf8) ?? "[]"
            }
            return (hierarchyJson, XCViewHierarchyManager.screenSize(of: app), partial)
        }
        
        var response = APScreenshotResponse()
        // apollo-run: an empty hierarchy is a failed read, so host readiness never passes on it.
        response.success = result.hierarchy != "[]"
        if !response.success { response.message = "XCTest returned an empty hierarchy" }
        else { ApolloActions.hierarchyReady.set(true) }
        response.hierarchy = result.hierarchy
        response.hierarchyTruncated = result.partial
        response.screenWidth = Int32(result.screenSize.width)
        response.screenHeight = Int32(result.screenSize.height)
        return response
    }
    
    nonisolated func getScreenshotAndHierarchy(request: APGetScreenshotAndHierarchyRequest, context: GRPCCore.ServerContext) async throws -> APScreenshotResponse {
        let quality = request.hasQuality ? Int(request.quality) : 5
        logRpc("getScreenshotAndHierarchy", params: "quality=\(quality)")
        
        let result = await MainActor.run { () -> (String, String, CGSize, String, String, String, Bool)? in
            // apollo-run: the foreground app is looked up once per observation (each lookup asks
            // every known app for its state), and its frame once.
            let fg = XCViewHierarchyManager.foreground(XCViewHierarchyManager.availableAppIds)
            let app = fg?.app ?? XCViewHierarchyManager.springboardApplication
            let screenSize = XCViewHierarchyManager.screenSize(of: app)
            guard screenSize.width > 0, screenSize.height > 0 else { return nil }
            
            // Capture screenshot (synchronous UIKit call).
            // apollo-run: scaled by ScreenshotSize; screenWidth/screenHeight below stay in points.
            guard let jpegData = ScreenshotEncoder.jpegData(from: XCUIScreen.main.screenshot().image, quality: quality) else {
                return nil
            }
            let base64 = jpegData.base64EncodedString()
            
            // Get hierarchy (synchronous call)
            let flattenedHierarchy = XCViewHierarchyManager.getFlattenedHierarchy(app: app, screenSize: screenSize)
            let partial = XCViewHierarchyManager.partialRead
            var hierarchyJson = "[]"
            if let jsonData = try? JSONEncoder().encode(flattenedHierarchy) {
                hierarchyJson = String(data: jsonData, encoding: .utf8) ?? "[]"
            }
            
            let formatter = ISO8601DateFormatter()
            formatter.timeZone = TimeZone.current
            let deviceTime = formatter.string(from: Date())
            let timezone = TimeZone.current.identifier
            
            return (base64, hierarchyJson, screenSize, deviceTime, timezone, fg?.id ?? "", partial)
        }
        
        var response = APScreenshotResponse()
        // apollo-run: no screenshot or no hierarchy is a failure, never a placeholder.
        response.success = result != nil && result?.1 != "[]"
        if result == nil { response.message = "screenshot capture failed" }
        else if result?.1 == "[]" { response.message = "XCTest returned an empty hierarchy" }
        response.foregroundApp = result?.5 ?? ""
        response.screenshot = result?.0 ?? ""
        response.hierarchy = result?.1 ?? "[]"
        response.hierarchyTruncated = result?.6 ?? false
        response.screenWidth = Int32(result?.2.width ?? 0)
        response.screenHeight = Int32(result?.2.height ?? 0)
        response.deviceTime = result?.3 ?? ""
        response.timezone = result?.4 ?? ""
        logRpc("getScreenshotAndHierarchy", success: response.success)
        return response
    }
    
    // MARK: - apollo-run additions

    nonisolated func drag(request: APDragRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        logRpc("drag", params: "(\(request.startX),\(request.startY)) -> (\(request.endX),\(request.endY))")
        let from = CGPoint(x: Int(request.startX), y: Int(request.startY))
        let to = CGPoint(x: Int(request.endX), y: Int(request.endY))
        let durationMs = request.durationMs > 0 ? Int(request.durationMs) : 800
        let holdMs = request.holdMs > 0 ? Int(request.holdMs) : 600
        // Press and hold so the item is picked up, drag, and rest before releasing.
        let ok = await performTouches(from: from, to: to, holdMs: holdMs, moveMs: max(100, durationMs), settleMs: 150)
        return actionResponse(ok, "Drag")
    }

    nonisolated func pinch(request: APPinchRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        logRpc("pinch", params: "center=(\(request.center.x),\(request.center.y)) scale=\(request.scale)")
        let result = await MainActor.run {
            ApolloActions.pinch(
                center: CGPoint(x: Int(request.center.x), y: Int(request.center.y)),
                scale: request.scale,
                durationMs: request.durationMs > 0 ? Int(request.durationMs) : 400
            )
        }
        var response = actionResponse(result.0, "Pinch")
        if !result.1.isEmpty { response.message = result.1 }
        return response
    }

    nonisolated func longPress(request: APLongPressRequest, context: GRPCCore.ServerContext) async throws -> APTapResponse {
        let point = CGPoint(x: Int(request.point.x), y: Int(request.point.y))
        let durationMs = request.durationMs > 0 ? Int(request.durationMs) : 1000
        let ok = await performTouches(from: point, to: point, holdMs: durationMs, moveMs: 0, settleMs: 0)
        var response = APTapResponse()
        response.success = ok
        response.x = request.point.x
        response.y = request.point.y
        if !ok { response.message = "LongPress failed" }
        return response
    }

    nonisolated func setOrientation(request: APSetOrientationRequest, context: GRPCCore.ServerContext) async throws -> APRotateResponse {
        // apollo-run: UNSPECIFIED puts back the orientation from before the first change.
        let (target, orientation) = await MainActor.run { () -> (UIDeviceOrientation?, UIDeviceOrientation) in
            let device = XCUIDevice.shared
            let target: UIDeviceOrientation?
            switch request.orientation {
            case .landscape, .portrait:
                if ApolloActions.orientationBefore == nil {
                    // Face up, face down and unknown say nothing about the screen: portrait.
                    let now = device.orientation
                    ApolloActions.orientationBefore = now.isLandscape || now == .portraitUpsideDown ? now : .portrait
                }
                target = request.orientation == .landscape ? .landscapeLeft : .portrait
            default:
                target = ApolloActions.orientationBefore
            }
            if let target {
                device.orientation = target
                Thread.sleep(forTimeInterval: 0.3)
            }
            return (target, device.orientation)
        }
        var response = APRotateResponse()
        response.success = target == nil || (target?.isLandscape == true ? orientation.isLandscape : orientation == target)
        response.orientation = orientationToString(orientation)
        if !response.success { response.message = "device did not reach the requested orientation" }
        return response
    }

    nonisolated func openDeepLink(request: APOpenDeepLinkRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let result = await MainActor.run { () -> (Bool, String) in
            ApolloActions.openDeepLink(request.url)
        }
        var response = APActionResponse()
        response.success = result.0
        if !result.1.isEmpty { response.message = result.1 }
        return response
    }

    nonisolated func setAppearance(request: APSetAppearanceRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let result = await MainActor.run { () -> (Bool, String) in
            // apollo-run: UNSPECIFIED puts back the appearance from before the first change.
            request.appearance == .unspecified
                ? ApolloActions.restoreAppearance()
                : ApolloActions.setAppearance(dark: request.appearance == .dark)
        }
        var response = APActionResponse()
        response.success = result.0
        if !result.1.isEmpty { response.message = result.1 }
        return response
    }

    nonisolated func setLocale(request: APSetLocaleRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        let locale = request.locale
        await MainActor.run { ApolloActions.pendingLocale = locale }
        var response = APActionResponse()
        response.success = true
        response.message = "applies to apps launched from now on"
        return response
    }

    nonisolated func setPermissions(request: APSetPermissionsRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        // XCUITest can only reset authorization, not grant it. The host sets
        // simulator permissions with `simctl privacy` instead.
        return unsupportedOnIOS("SetPermissions (use simctl privacy on the host)")
    }

    nonisolated func getDriverInfo(request: APGetDriverInfoRequest, context: GRPCCore.ServerContext) async throws -> APDriverInfoResponse {
        var response = APDriverInfoResponse()
        response.success = true
        response.protocolVersion = "apollo.driver/1"
        response.platform = "ios"
        response.osVersion = await MainActor.run { UIDevice.current.systemVersion }
        response.hierarchyReady = ApolloActions.hierarchyReady.get()
        // The simulator's own udid, so the host can tell it reached the runner it launched.
        // On a real device there is none: the host passes the udid it started the runner
        // for (apolloDeviceId, from the session's .xctestrun), which shows which session
        // started this runner; the per-udid usbmux forward ties the port to the device.
        let env = ProcessInfo.processInfo.environment
        response.deviceID = env["SIMULATOR_UDID"] ?? env["apolloDeviceId"] ?? ""
        response.capabilities = ["tap", "tap_percent", "long_press", "enter_text", "erase_text", "swipe", "drag",
                                 "pinch", "home", "back", "hide_keyboard", "press_key", "set_orientation",
                                 "open_deep_link", "launch_app", "kill_app", "set_appearance", "set_locale",
                                 // apollo-run: a tap request's `repeat` and `delay` are honoured.
                                 "tap_repeat",
                                 // apollo-run: ObserveWhenStable (settle and observe in one call).
                                 "observe_when_stable"]
        return response
    }

    private nonisolated func actionResponse(_ ok: Bool, _ name: String) -> APActionResponse {
        var response = APActionResponse()
        response.success = ok
        if !ok { response.message = "\(name) failed" }
        logRpc(name, success: ok)
        return response
    }

    // MARK: - Streaming (Server Streaming RPC)
    
    nonisolated func startStreaming(
        request: APStartStreamingRequest,
        response: GRPCCore.RPCWriter<APStreamFrame>,
        context: GRPCCore.ServerContext
    ) async throws {
        // The requested fps MUST be clamped before it is used as a divisor. An
        // unclamped `request.fps` is attacker- or bug-supplied Int32: 0 makes
        // `1_000_000_000 / fps` an integer division by zero and a negative value
        // makes `UInt64(...)` a negative-to-unsigned conversion — both TRAP in
        // Swift, which terminates the XCUITest runner and takes the whole driver
        // with it. Clamping is the same protection XCViewHierarchyManager's
        // legacy timer path applies (`streamingFpsRange`), and the same range
        // Android's TestUtils.calculateFrameDelay coerces to.
        let requestedFps = request.hasFps ? Int(request.fps) : Self.defaultStreamingFps
        let fps = min(
            max(requestedFps, Self.streamingFpsRange.lowerBound),
            Self.streamingFpsRange.upperBound
        )
        let quality = request.hasQuality ? Int(request.quality) : Self.defaultScreenshotQuality
        let frameDelayNs = UInt64(1_000_000_000 / fps)
        
        os_log("gRPC: Starting streaming with fps=%d, quality=%d", log: serverLogger, type: .error, fps, quality)
        isStreaming.set(true)
        
        var lastSentHierarchy: [XCViewHierarchy]?
        var lastSentImageData: Data?
        var consecutiveErrors = 0
        let maxConsecutiveErrors = 10
        var frameCount = 0
        
        while isStreaming.get() && !Task.isCancelled {
            frameCount += 1
            do {
                let frame = await MainActor.run { () -> APStreamFrame? in
                    // Use getForegroundApp like WebSocket code
                    let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds) 
                        ?? XCViewHierarchyManager.springboardApplication
                    
                    // Check if app is in foreground - if not, skip this frame (don't crash)
                    guard app.state == .runningForeground else { 
                        // App transitioning - skip frame silently like WebSocket does
                        return nil 
                    }
                    
                    // Read screen size fresh on every frame (like Android's getDisplayMetrics())
                    // This ensures correct dimensions immediately after rotation
                    let screenSize = XCViewHierarchyManager.screenSize(of: app)
                    guard screenSize.width > 0, screenSize.height > 0 else { return nil }
                    
                    // Also update the static cache for other methods that use it
                    XCViewHierarchyManager.screenSize = screenSize
                    
                    // apollo-run: scaled by ScreenshotSize, like every screenshot the driver sends.
                    guard let jpegData = ScreenshotEncoder.jpegData(from: XCUIScreen.main.screenshot().image, quality: quality) else {
                        return nil
                    }

                    let imageChanged = lastSentImageData != jpegData

                    var flattenedHierarchy: [XCViewHierarchy] = []
                    // Using the existing getFlattenedHierarchy which has its own try-catch
                    flattenedHierarchy = XCViewHierarchyManager.getFlattenedHierarchy()
                    
                    let hierarchyChanged = lastSentHierarchy != flattenedHierarchy
                    
                    // Like WebSocket: skip if nothing changed
                    guard imageChanged || hierarchyChanged else { return nil }
                    
                    var frame = APStreamFrame()
                    frame.screenWidth = Int32(screenSize.width)
                    frame.screenHeight = Int32(screenSize.height)
                    
                    // Only include image if changed (like WebSocket sentImageData check line 264)
                    if imageChanged {
                        frame.imageData = jpegData
                        lastSentImageData = jpegData
                    }
                    
                    // Only include hierarchy if changed (like WebSocket sentFlattenedHierarchy check line 248)
                    if hierarchyChanged {
                        var hierarchyJson = "[]"
                        if let jsonData = try? JSONEncoder().encode(flattenedHierarchy) {
                            hierarchyJson = String(data: jsonData, encoding: .utf8) ?? "[]"
                        }
                        frame.hierarchy = hierarchyJson
                        lastSentHierarchy = flattenedHierarchy
                    }
                    
                    return frame
                }
                
                if let frame = frame {
                    try await response.write(frame)
                    consecutiveErrors = 0
                }
                
            } catch {
                consecutiveErrors += 1
                os_log("gRPC: Streaming error (attempt %d): %{public}@", log: serverLogger, type: .error, consecutiveErrors, String(describing: error))
                
                if consecutiveErrors >= maxConsecutiveErrors {
                    os_log("gRPC: Too many errors, ending stream", log: serverLogger, type: .error)
                    isStreaming.set(false)
                    break
                }
                // Continue loop - don't crash the server
            }
            
            try? await Task.sleep(nanoseconds: frameDelayNs)
        }
        
        os_log("gRPC: Streaming ended after %d frames", log: serverLogger, type: .error, frameCount)
        isStreaming.set(false)  // Ensure flag is reset on normal exit
    }
    
    nonisolated func stopStreaming(request: APStopStreamingRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        isStreaming.set(false)
        
        var response = APActionResponse()
        response.success = true
        return response
    }
    
    nonisolated func stopExecution(request: APStopExecutionRequest, context: GRPCCore.ServerContext) async throws -> APActionResponse {
        isStreaming.set(false)
        
        var response = APActionResponse()
        response.success = true
        return response
    }
}

// MARK: - Helper Methods (must be called on MainActor)

// apollo-run: a point of the tree as XCTest takes a touch (ScreenPoint.swift).
@MainActor
func screenPoint(_ point: CGPoint, of app: XCUIApplication) -> CGPoint {
    // XCTest's own, and private: without it, the point as it is.
    guard app.responds(to: NSSelectorFromString("interfaceOrientation")),
          let turned = app.value(forKey: "interfaceOrientation") as? Int, turned > 1 else { return point }
    return ScreenPoint.native(point, size: XCViewHierarchyManager.screenSize(of: app), turned: turned)
}

/// Performs a tap at the given coordinates using EventRecord + async RunnerDaemonProxy
/// Properly waits for the tap gesture to complete before returning, preventing race conditions with subsequent actions.
///
/// apollo-run: `repeats` taps (0: one). With no `delayMs` they are one event record. XCTest drops the
/// idle time between its pointer paths, so the app gets each touch at the lift before it (XCTest's own
/// doubleTap does the same), and UIKit and Flutter take the pair as a double tap. With a `delayMs`, each
/// tap is a record of its own and the driver waits that long between them.
@MainActor
private func performTapSync(x: Int, y: Int, repeats: Int32, delayMs: Int32) async -> Bool {
    guard repeats <= 100, delayMs <= 5_000 else {
        print("Tap refused: repeat \(repeats) (at most 100), delay \(delayMs) ms (at most 5000)")
        return false
    }
    let count = max(Int(repeats), 1)
    let records = delayMs > 0 ? count : 1
    let touch = EventRecord.defaultTapDuration  // 100ms touch duration
    // Use EventRecord + RunnerDaemonProxy.synthesize() which waits for completion
    // This fixes intermittent tap failures caused by the old fire-and-forget approach
    let interfaceOrientation = getCurrentInterfaceOrientation()
    let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds)
        ?? XCViewHierarchyManager.springboardApplication
    let point = screenPoint(CGPoint(x: CGFloat(x), y: CGFloat(y)), of: app)
    
    do {
        for record in 0..<records {
            if record > 0 { try await Task.sleep(nanoseconds: UInt64(delayMs) * 1_000_000) }
            let eventRecord = EventRecord(orientation: interfaceOrientation)
            // One pointer path for each tap. Its offset must be later than the lift before it: at the
            // lift itself XCTest sends an extra zero-length touch, and no double tap is seen.
            for tap in 0..<(count / records) {
                _ = eventRecord.addPointerTouchEvent(
                    at: point,
                    touchUpAfter: touch,
                    offset: TimeInterval(tap) * (touch + 0.08)
                )
            }
            try await RunnerDaemonProxy().synthesize(eventRecord: eventRecord)
        }
        return true
    } catch {
        print("Tap failed at (\(x), \(y)): \(error.localizedDescription)")
        return false
    }
}

// apollo-run: gestures are sent as touches at their screen points, as a tap is. An XCUICoordinate
// needs XCTest to find the app first, and on a screen too deep for one snapshot that never ends.

/// A press where `from` is `to`, else a drag. Refused off the screen, unless `intoScreen` brings the
/// ends into it: a swipe to the very edge of the screen is meant, and used to be made.
@MainActor
private func performTouches(from: CGPoint, to: CGPoint, holdMs: Int, moveMs: Int, settleMs: Int,
                            intoScreen: Bool = false) async -> Bool {
    let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds)
        ?? XCViewHierarchyManager.springboardApplication
    let screen = CGRect(origin: .zero, size: XCViewHierarchyManager.screenSize(of: app))
    func inside(_ point: CGPoint) -> CGPoint {
        CGPoint(x: min(max(point.x, 0), screen.width - 1), y: min(max(point.y, 0), screen.height - 1))
    }
    guard intoScreen ? !screen.isEmpty : screen.contains(from) && screen.contains(to) else { return false }
    let start = screenPoint(inside(from), of: app), end = screenPoint(inside(to), of: app)
    let eventRecord = EventRecord(orientation: getCurrentInterfaceOrientation())
    let hold = Double(holdMs) / 1000.0
    if from == to {
        _ = eventRecord.addPointerTouchEvent(at: start, touchUpAfter: hold)
    } else {
        _ = eventRecord.addDragEvent(start: start, end: end, hold: hold, move: Double(moveMs) / 1000.0, settle: Double(settleMs) / 1000.0)
    }
    do {
        try await RunnerDaemonProxy().synthesize(eventRecord: eventRecord)
        return true
    } catch {
        print("Gesture failed from \(from) to \(to): \(error.localizedDescription)")
        return false
    }
}

@MainActor
private func performEnterTextSync(text: String) -> Bool {
    var success = false
    let semaphore = DispatchSemaphore(value: 0)
    
    TextInputHelper.inputText(text) { result in
        success = result
        semaphore.signal()
    }
    // apollo-run: keys are typed one by one, so a long text takes longer.
    _ = semaphore.wait(timeout: .now() + 10.0 + Double(text.count) / 50.0)
    return success
}

// apollo-run: going back.

/// The navigation bar's back button (DeepControls.isBackButton says which that is).
@MainActor
private func navigationBackButton(in app: XCUIApplication) -> XCUIElement? {
    // A sheet or a pushed screen can leave a covered bar behind: only a hittable button counts.
    for bar in app.navigationBars.allElementsBoundByIndex {
        let edge = bar.frame
        for button in bar.buttons.allElementsBoundByIndex {
            let frame = button.frame
            if DeepControls.isBackButton(identifier: button.identifier, label: button.label, frame: frame, bar: edge) && button.isHittable { return button }
        }
    }
    return nil
}

// apollo-run: typing, checked against what arrived (TypedText.swift).

/// The text in a field: an empty one reports its placeholder as the value.
@MainActor
private func fieldText(_ snapshot: XCUIElementSnapshot) -> String {
    let value = snapshot.value as? String
    return value == snapshot.placeholderValue ? "" : value ?? ""
}

/// What has the keyboard, read afresh at each call: by a query, or, on a screen too deep for XCTest
/// to answer one, from the tree read in pieces. Nil when nothing has it; `nothingSeen` is then set
/// if a whole read in pieces showed no keyboard either.
@MainActor
private func focusedElement(in app: XCUIApplication, nothingSeen: inout Bool) -> (@MainActor () -> XCUIElementSnapshot?)? {
    let element = app.descendants(matching: .any).matching(NSPredicate(format: "hasKeyboardFocus == true")).firstMatch
    // Right after a tap the focus may still be on its way, and keys sent before it are lost.
    if element.waitForExistence(timeout: 2) { return { try? element.snapshot() } }
    let reading: DeepSnapshot.Reading? = DeepSnapshot.read(app)
    guard let first = reading?.focused, let piece = reading?.focusedPiece else {
        if XCViewHierarchyManager.readInPieces, let reading, reading.complete {
            nothingSeen = !XCViewHierarchyManager.holds(reading.tree, .keyboard)
                && !XCViewHierarchyManager.springboardApplication.keyboards.firstMatch.exists
        }
        return nil
    }
    // A read of a very deep screen takes seconds: the one that found the field is the first answer,
    // and the next ask only for the piece it was in (the whole screen once the field left it).
    var unused = true
    return {
        if unused {
            unused = false
            return first
        }
        return DeepSnapshot.focused(inPiece: piece) ?? DeepSnapshot.read(app)?.focused
    }
}

/// The field that has the keyboard before typing, told apart by what it was: a code split over
/// several boxes moves the keyboard on, and the next box is not this one.
@MainActor
private struct TypingField {
    private let current: @MainActor () -> XCUIElementSnapshot?
    private let original: XCUIElementSnapshot
    /// Its text before typing.
    let text: String
    var isSecure: Bool { original.elementType == .secureTextField }
    var isMultiline: Bool { original.elementType == .textView }

    init?(in app: XCUIApplication, nothingSeen: inout Bool) {
        guard let current = focusedElement(in: app, nothingSeen: &nothingSeen), let snapshot = current(),
              DeepSnapshot.textTypes.contains(snapshot.elementType)
        else { return nil }
        self.current = current
        original = snapshot
        text = fieldText(snapshot)
    }

    /// Its text now; nil once another element, or none, has the keyboard. A field may grow from
    /// its top or its bottom as it is typed into.
    func read() -> String? {
        guard let now = current(),
              now.elementType == original.elementType, now.identifier == original.identifier,
              abs(now.frame.minX - original.frame.minX) < 1, abs(now.frame.width - original.frame.width) < 1,
              abs(now.frame.minY - original.frame.minY) < 1 || abs(now.frame.maxY - original.frame.maxY) < 1
        else { return nil }
        return fieldText(now)
    }

    /// Its text once the keys have arrived: at once when `done`, else when two reads agree.
    func settled(_ done: (String) -> Bool) -> String? {
        var last = read()
        for _ in 0..<20 {
            guard let value = last, !done(value) else { break }
            Thread.sleep(forTimeInterval: 0.3)
            let now = read()
            if now == value { break }
            last = now
        }
        return last
    }

    /// What typing `typed` into a field that read `before` made of it, when it reads `after`.
    func compare(before: String, typed: String, after: String) -> TypedComparison {
        isSecure ? TypedText.compareSecure(before: before.count, typed: typed.count, after: after.count)
            : TypedText.compare(before: before, typed: typed, after: after)
    }
}

/// Type `text` and check that the focused field got it, typing it once more when characters were
/// lost or swapped. What a field does the same way twice is its own rule and stays, except that a
/// text it cut short, or a password it did not take whole, fails. Messages carry counts, never text.
@MainActor
private func typeCheckedSync(_ value: String) -> (Bool, String) {
    // XCUITest types CR LF as two returns: a composer would send an empty message after each line.
    var left = value.replacingOccurrences(of: "\r\n", with: "\n")[...]
    var said = ""
    var moved = false
    while true {
        let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds)
            ?? XCViewHierarchyManager.springboardApplication
        var nothingSeen = false
        // A field the driver cannot read is typed into unchecked.
        guard !left.isEmpty, let field = TypingField(in: app, nothingSeen: &nothingSeen) else {
            guard performEnterTextSync(text: String(left)) else { return (false, "") }
            // On a screen read in pieces nothing is asked about who takes keys before they are sent
            // (keyTaker), so it is said from the read just made.
            return (true, said.isEmpty && nothingSeen && !left.isEmpty ? nothingSeenToTakeKeys : said)
        }
        // A tab moves on, a delete takes away and, in a one-line field, a newline submits: what arrived
        // cannot be read after one. What stands before the first of them is checked.
        let multiline = field.isMultiline
        let end = left.firstIndex { TypedText.endsCheck($0, multiline: multiline) } ?? left.endIndex
        if end > left.startIndex {
            let typed = typeChecked(String(left[..<end]), into: field)
            guard typed.0 else {
                return (false, moved && !typed.1.isEmpty ? "\(typed.1) (of what followed a Return, a tab or a delete)" : typed.1)
            }
            if said.isEmpty { said = typed.1 }
            left = left[end...]
        }
        // Those keys go by themselves, and what follows them is checked in the field that then has
        // the keyboard: never in this one before the keyboard had time to leave it.
        let next = left.firstIndex { !TypedText.endsCheck($0, multiline: multiline) } ?? left.endIndex
        if next > left.startIndex {
            guard performEnterTextSync(text: String(left[..<next])) else { return (false, "") }
            left = left[next...]
            moved = true
            if !left.isEmpty { waitForFocusToSettle(in: app) }
        }
        if left.isEmpty { return (true, said) }
    }
}

/// Until two looks find the same element with the keyboard, or none both times.
@MainActor
private func waitForFocusToSettle(in app: XCUIApplication) {
    // A look takes seconds on a screen read in pieces: one pause is all it gets.
    if XCViewHierarchyManager.readInPieces { Thread.sleep(forTimeInterval: 0.5); return }
    func holder() -> String {
        let element = app.descendants(matching: .any).matching(NSPredicate(format: "hasKeyboardFocus == true")).firstMatch
        guard element.exists, let now = try? element.snapshot() else { return "" }
        return "\(now.elementType.rawValue) \(now.identifier) \(now.frame)"
    }
    var last = holder()
    for _ in 0..<10 {
        Thread.sleep(forTimeInterval: 0.3)
        let now = holder()
        if now == last { return }
        last = now
    }
}

/// Type `text` into `field` and compare what it then holds with what was typed.
@MainActor
private func typeChecked(_ text: String, into field: TypingField) -> (Bool, String) {
    guard performEnterTextSync(text: text) else { return (false, "") }

    let before = field.text
    guard let first = field.settled({ field.compare(before: before, typed: text, after: $0).outcome == .whole })
    else { return (true, "") }
    let result = field.compare(before: before, typed: text, after: first)
    guard result.outcome == .missing || result.outcome == .reordered else {
        // A field that empties itself looks the same, so this is said, not failed or typed again.
        let unchanged = result.outcome == .changed && TypedText.readsAsBefore(before: before, after: first, secure: field.isSecure)
        return (true, unchanged ? "the field reads as it did before typing" : "")
    }
    let short = "only \(result.arrived) of \(text.count) characters arrived"
    let swapped = "the \(text.count) characters typed arrived in the wrong order"
    let problem = result.outcome == .missing ? short : swapped
    let kept = "the field kept only the first \(result.arrived) of the \(text.count) characters typed"
    // A line break sends or submits in many fields: typing the text again could repeat that. So it
    // fails as it is, unless only line breaks are not there.
    if text.contains(where: \.isNewline) {
        if result.cutOff { return (false, kept) }
        if TypedText.allButLineBreaksArrived(before: before, typed: text, after: first) { return (true, "") }
        return (false, "\(problem), and a text with a line break is not typed again: part of it may have been sent")
    }
    // A tag field may have taken the earlier words and lost a key in the last one.
    if result.startTaken {
        return (false, result.cutOff ? kept : "\(problem), and typing the text again could repeat what the field took")
    }
    // Its old text cannot be read back, so it could not be put right.
    if field.isSecure && !before.isEmpty { return (false, "\(problem), and a password field that held text is not typed again") }
    let erased = before.isEmpty ? clearFocusedField() : performDeleteSync(count: result.arrived)
    if !erased.0 { return (false, "\(problem), and \(erased.1.isEmpty ? "deleting them failed" : erased.1)") }
    let rest = field.isSecure ? "" : result.rest
    guard field.settled({ $0 == rest }) == rest else {
        return (false, "\(problem), and the field changed while they were being typed again")
    }
    guard performEnterTextSync(text: text) else { return (false, "") }

    // Gone now: the whole text made it move on.
    guard let second = field.settled({ field.compare(before: rest, typed: text, after: $0).outcome == .whole })
    else { return (true, "") }
    let again = field.compare(before: rest, typed: text, after: second)
    if again.outcome == .whole { return (true, "") }
    if field.isSecure { return (false, "only \(second.count) of \(text.count) characters arrived, twice") }
    if second == first {
        return result.cutOff
            ? (false, "the field kept only the first \(result.arrived) of the \(text.count) characters typed")
            : (true, "")
    }
    if again.outcome == .changed && second != rest && !second.isEmpty { return (true, "") }
    return (false, "\(problem), and typing them again did not help")
}

// apollo-run: erasing.

@MainActor
private func performDeleteSync(count: Int) -> (Bool, String) {
    performEnterTextSync(text: String(repeating: XCUIKeyboardKey.delete.rawValue, count: count))
        ? (true, "") : (false, "deleting failed")
}

/// A key with modifiers, as a hardware keyboard sends it.
@MainActor
private func performShortcutSync(_ key: String, modifiers: KeyModifierFlags) {
    var eventPath = PointerEventPath.pathForTextInput()
    eventPath.typeKey(key, modifiers: modifiers)
    let eventRecord = EventRecord(orientation: .portrait)
    _ = eventRecord.add(eventPath)
    let semaphore = DispatchSemaphore(value: 0)
    RunnerDaemonProxy().synthesize(eventRecord: eventRecord) { _ in semaphore.signal() }
    _ = semaphore.wait(timeout: .now() + 5.0)
}

private let noFieldHasTheKeyboard = "no field has the keyboard; tap the field first"
private let nothingSeenToTakeKeys = "no keyboard, and no field that takes input, is to be seen: check that the input had an effect"

/// Who takes keys, as far as XCTest can tell.
private enum KeyTaker {
    /// Something has the keyboard, or it cannot be told.
    case possible
    /// A field is there to tap, and neither it nor anything else is seen to have the keyboard.
    case untapped
    /// Nothing is seen to take keys, and there is no field to tap: an input the app hides looks the same.
    case unseen
}

/// Success said of keys that nothing was seen to take says so.
private func noted(_ result: (Bool, String), _ taker: KeyTaker) -> (Bool, String) {
    taker == .unseen && result.0 && result.1.isEmpty ? (true, nothingSeenToTakeKeys) : result
}

/// Presses Home and waits for the app that was in front to leave: XCTest returns before it has, and
/// the next observation and the next keys would be judged against that app. Why the press failed, if it did.
@MainActor
private func pressHome() -> String? {
    let front = XCViewHierarchyManager.foreground(XCViewHierarchyManager.availableAppIds)
    if let why = ApolloActions.failure(of: { XCUIDevice.shared.press(.home) }) { return why }
    guard let front, front.id != XCViewHierarchyManager.springboardBundleId else { return nil }
    let pressed = Date()
    let deadline = pressed.addingTimeInterval(5)
    while front.app.state == .runningForeground && Date() < deadline {
        RunLoop.current.run(until: Date().addingTimeInterval(0.1))
    }
    os_log("keys: Home waited %{public}.1f s for %{public}@", log: serverLogger, type: .error, Date().timeIntervalSince(pressed), front.id)
    return nil
}

/// Search on the home screen is an app of its own, with the field and the keyboard, while SpringBoard
/// says it is in front.
@MainActor
private func homeSearchHasKeyboard() -> Bool {
    let search = XCUIApplication(bundleIdentifier: "com.apple.Spotlight")
    return (search.state == .runningForeground || search.state == .runningBackground) && search.keyboards.firstMatch.exists
}

/// An input that is hidden, clear or of no size is not in XCTest's tree, and keys reach it all the
/// same, with no keyboard up when the app has keys of its own or a hardware keyboard is connected.
/// So typing is refused only where there is a field to tap instead.
@MainActor
private func keyTaker() -> KeyTaker {
    // Which check answered goes to the system log: what XCTest says of an app that is coming or going
    // is not always so, and the answer alone does not tell.
    func say(_ taker: KeyTaker, _ why: String) -> KeyTaker {
        os_log("keys: %{public}@, %{public}@", log: serverLogger, type: .error, "\(taker)", why)
        return taker
    }
    // Not on a screen last read in pieces: each query there takes seconds to fail.
    if XCViewHierarchyManager.readInPieces { return say(.possible, "screen read in pieces") }
    // With no app in front it is the home screen, as for everything else the runner does: there
    // SpringBoard may not say it is in front either (seen on iOS 18.5).
    let front: (id: String, app: XCUIApplication) = XCViewHierarchyManager.foreground(XCViewHierarchyManager.availableAppIds)
        ?? (XCViewHierarchyManager.springboardBundleId, XCViewHierarchyManager.springboardApplication)
    // SpringBoard can say it is in front while an app the runner does not know is open: not certain,
    // so nothing is refused there, and keys nothing is seen to take are only said to be.
    let springboard = front.id == XCViewHierarchyManager.springboardBundleId
    let app = front.app
    let field = app.descendants(matching: .any).matching(NSPredicate(format: "hasKeyboardFocus == true")).firstMatch
    let keyboard = app.keyboards.firstMatch
    // The ordinary case, answered at once: a wait takes a second before it first looks.
    if field.exists || keyboard.exists { return say(.possible, "\(front.id) has a focused field or a keyboard") }
    // On a screen too deep for XCTest a query finds nothing that is there.
    guard (try? app.snapshot()) != nil else { return say(.possible, "\(front.id) cannot be read") }
    // Right after a tap the focus may still be on its way.
    if field.waitForExistence(timeout: 2) || keyboard.exists { return say(.possible, "\(front.id) had one late") }
    if XCViewHierarchyManager.springboardApplication.keyboards.firstMatch.exists { return say(.possible, "SpringBoard has a keyboard") }
    if springboard { return homeSearchHasKeyboard() ? say(.possible, "home search has a keyboard") : say(.unseen, "home screen") }
    // Not a text view, which may be one that is only read, such as terms with links in them.
    let enabled = NSPredicate(format: "enabled == true")
    let toTap = [app.textFields, app.secureTextFields, app.searchFields]
        .contains { (fields: XCUIElementQuery) -> Bool in fields.matching(enabled).firstMatch.exists }
    return say(toTap ? .untapped : .unseen, "\(front.id) has neither")
}

/// Empty the field that has the keyboard, and check that it is empty.
@MainActor
private func clearFocusedField() -> (Bool, String) {
    let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds)
        ?? XCViewHierarchyManager.springboardApplication
    var nothingSeen = false
    guard let field = focusedElement(in: app, nothingSeen: &nothingSeen) else {
        // An input the app hides can have the keyboard and is in no list XCTest makes: tapping cannot
        // help there, and erasing a count of characters does not need to read it.
        return (false, "cannot clear: no field has the keyboard that can be read; tap a field first, or, for an input the app hides, use erase_text with a count")
    }
    // One snapshot a read: querying a field that went away records a test failure and reads as empty.
    /// The field's value, the text in it and whether it holds lines; nil once no field has the keyboard.
    func read() -> (value: String?, text: String, multiline: Bool)? {
        guard let snapshot = field() else { return nil }
        let value = snapshot.value as? String
        // An empty field reports its placeholder as the value.
        return (value, value == snapshot.placeholderValue ? "" : value ?? "", snapshot.elementType == .textView)
    }
    // The keys can still be arriving when they have been sent: wait until the text stops changing.
    func settledText() -> String? {
        var last = read()?.text
        for _ in 0..<20 where last?.isEmpty == false {
            Thread.sleep(forTimeInterval: 0.3)
            let now = read()?.text
            if now == last { break }
            last = now
        }
        return last
    }
    let lost = (false, "cannot clear: the field lost the keyboard, so it cannot be checked")
    guard let before = read() else { return lost }
    // Only a value of "" is surely empty: typed text can be the same as the placeholder.
    if before.value == "" { return (true, "") }

    // Select everything and delete it: any length, wherever the cursor is.
    performShortcutSync("a", modifiers: .command)
    var erased = performDeleteSync(count: 1)
    if !erased.0 { return erased }
    guard var left = settledText() else { return lost }

    // A field that ignores the shortcut: go to its end and delete backwards until nothing moves.
    for _ in 0..<3 where !left.isEmpty {
        performShortcutSync(XCUIKeyboardKey.downArrow.rawValue, modifiers: .command)
        erased = performDeleteSync(count: left.count)
        if !erased.0 { return erased }
        guard let now = settledText() else { return lost }
        if now == left { break }
        left = now
    }
    return TypedText.isCleared(left, multiline: before.multiline)
        ? (true, "") : (false, "cannot clear: the field still holds \(left.count) characters after deleting")
}

/// Converts the current UIDeviceOrientation to UIInterfaceOrientation for EventRecord
@MainActor
func getCurrentInterfaceOrientation() -> UIInterfaceOrientation {
    let deviceOrientation = XCUIDevice.shared.orientation
    switch deviceOrientation {
    case .portrait:
        return .portrait
    case .portraitUpsideDown:
        return .portraitUpsideDown
    case .landscapeLeft:
        // Device landscapeLeft = Interface landscapeRight (they're inverted)
        return .landscapeRight
    case .landscapeRight:
        // Device landscapeRight = Interface landscapeLeft (they're inverted)
        return .landscapeLeft
    case .faceUp, .faceDown, .unknown:
        // Default to portrait for ambiguous orientations
        return .portrait
    @unknown default:
        return .portrait
    }
}

