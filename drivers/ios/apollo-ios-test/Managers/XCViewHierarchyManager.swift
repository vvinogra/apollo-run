// Modified by apollo-run: packages and names changed; timer block runs main-actor isolated (Swift 6); see drivers/README.md for changes.

//
//  XCViewHierarchyManager.swift
//  apollo-ios-test
//
//  Created by Ajay S on 30/01/24.
//
//  Enhanced to capture iOS system-level permission dialogs and alerts.
//  The hierarchy now includes:
//  - App-level UI elements (original functionality)
//  - System-level alerts (permission dialogs, system notifications)
//  - System-level overlays (sheets, popovers, modals)
//

import Foundation
import XCTest
import os

typealias SuccessCallBack = ((_ success: Bool) -> Void)
typealias TargetNodeCallBack = ((_ success: Bool, _ node: XCViewHierarchy?) -> Void)

protocol XCViewHierarchyDelegate: AnyObject {
    func sendAnyStringPayload(jsonString: String, completion: @escaping SuccessCallBack)
    func sendAnyImagePayload(imageData: Data, completion: @escaping SuccessCallBack)
}

@MainActor
class XCViewHierarchyManager {
    
    static let springboardBundleId = "com.apple.springboard"
    static let springboardApplication = XCUIApplication(bundleIdentifier: springboardBundleId)
    private let compressionQuality: CGFloat = 0 // Most compressed, 1: Least compressed.

    /// Frame rates the streaming timer accepts, mirroring the Android driver's
    /// `frameRate.coerceIn(1, 60)` in TestUtils.calculateFrameDelay. Below 1 the
    /// interval is unbounded; above 60 the hierarchy snapshot cannot keep up.
    private static let streamingFpsRange = 1...60
    /// Used when StartStreaming omits `fps`.
    private static let defaultStreamingFps = 1
    
    private var sentImageData: Data?
    private var sentFlattenedHierarchy: [XCViewHierarchy]?
    private var canSendStreamingPayload = false
    
    private var hierarchyTimer: Timer?
    static var availableAppIds = [String]()
    weak var delegate: XCViewHierarchyDelegate?
    
    static var screenSize: CGSize?
    private var deviceOrientation: UIDeviceOrientation?
    
    func startStreaming(with startStreamingPayload: StartStreaming) {
        print("Streaming started")
        canSendStreamingPayload = true
        stopTimer()
        removeDataForComparison()
        guard hierarchyTimer == nil else { return }
        // Frame interval in seconds = 1 / fps, and the division MUST happen in
        // Double. Do NOT shorten this to `Double(1 / fps)`: that divides two
        // Ints and only then widens, so 1/24 == 0, the interval becomes 0, and
        // the timer fires as fast as the run loop allows. Android hit the same
        // trap and records it in TestUtils.calculateFrameDelay
        // (`1000.0 / fps.toDouble()`).
        let requestedFps = startStreamingPayload.fps ?? Self.defaultStreamingFps
        let fps = min(
            max(requestedFps, Self.streamingFpsRange.lowerBound),
            Self.streamingFpsRange.upperBound
        )
        // The timer is scheduled on the main run loop (this class is main-actor isolated), so its
        // block runs on the main thread; Swift 6 needs that said explicitly.
        hierarchyTimer = Timer.scheduledTimer(withTimeInterval: 1.0 / Double(fps), repeats: true) { _ in
            MainActor.assumeIsolated {
                self.sendXCViewHierarchy(with: startStreamingPayload)
            }
        }
    }
    
    func stopStreaming() {
        canSendStreamingPayload = false
        stopTimer()
        removeDataForComparison()
//        let stopStreamingPayload = XCTestResponse(action: "stopStreaming", response: ResponseData(stepId: nil, testId: nil, testExecutionId: nil, testGroupId: nil, success: nil, code: 200, message: "Streaming stopped", screenshot: nil, failedReason: nil, node_bounds: nil, screenHeight: nil, screenWidth: nil))
//        do {
//            let encoder = JSONEncoder()
//            encoder.outputFormatting = .prettyPrinted
//            let jsonData = try encoder.encode(stopStreamingPayload)
//            let jsonString = String(data: jsonData, encoding: .utf8) ?? ""
//            delegate?.sendAnyStringPayload(jsonString: jsonString, completion: { success in
//
//            })
//        } catch let error {
//            print("failure due to \(error.localizedDescription)")
//        }
    }
    
    private func stopTimer() {
        hierarchyTimer?.invalidate()
        hierarchyTimer = nil
    }
    
    private func removeDataForComparison() {
        sentImageData = nil
        sentFlattenedHierarchy = nil
    }
    
    func sendScreenshot(forRequestId id: String, quality: Int?) {
        let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds) ?? XCViewHierarchyManager.springboardApplication

        let screenshot = XCUIScreen.main.screenshot()
        guard let jpegData = screenshot.image.jpegData(compressionQuality: CGFloat(Double(quality ?? 5)/100.0)) else {
            return
        }
        let base64String = jpegData.base64EncodedString()
        guard app.state == .runningForeground else {
            return
        }
        let currentOrientation = XCUIDevice.shared.orientation
        if XCViewHierarchyManager.screenSize == nil || deviceOrientation != currentOrientation {
            XCViewHierarchyManager.screenSize = app.frame.size
            deviceOrientation = currentOrientation
        }
        guard let screenWidth = XCViewHierarchyManager.screenSize?.width, let screenHeight = XCViewHierarchyManager.screenSize?.height else {
            return
        }
        // app.frame.size already reflects the current orientation, no need to swap
        let screenshotPayload = XCViewHierarchyPayload(type: "getScreenshot", requestId: id, success: true, data: XCViewHierarchyResponse(hierarchy: nil, screenshot: base64String, screenWidth: Int(screenWidth), screenHeight: Int(screenHeight), isKeyboardShown: app.keyboards.firstMatch.exists))
        
        do {
            let encoder = JSONEncoder()
            encoder.outputFormatting = .prettyPrinted
            let jsonData = try encoder.encode(screenshotPayload)
            let jsonString = String(data: jsonData, encoding: .utf8) ?? ""
            self.delegate?.sendAnyStringPayload(jsonString: jsonString, completion: { success in
                if success {
                    print("screenshot sent")
                }
            })
        } catch let error {
            print("failure due to \(error.localizedDescription)")
        }
    }
    
    func sendScreenDimensions(forRequestId id: String) {
        let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds) ?? XCViewHierarchyManager.springboardApplication
        
        guard app.state == .runningForeground else {
            return
        }
        
        let currentOrientation = XCUIDevice.shared.orientation
        if XCViewHierarchyManager.screenSize == nil || deviceOrientation != currentOrientation {
            XCViewHierarchyManager.screenSize = app.frame.size
            deviceOrientation = currentOrientation
        }
        
        guard let screenWidth = XCViewHierarchyManager.screenSize?.width, let screenHeight = XCViewHierarchyManager.screenSize?.height else {
            return
        }
        
        // app.frame.size already reflects the current orientation, no need to swap
        let screenDimensionPayload = XCViewHierarchyPayload(
            type: "getScreenDimension",
            requestId: id,
            success: true,
            data: XCViewHierarchyResponse(
                hierarchy: nil,
                screenshot: nil,
                screenWidth: Int(screenWidth),
                screenHeight: Int(screenHeight),
                isKeyboardShown: nil
            )
        )
        
        do {
            let encoder = JSONEncoder()
            encoder.outputFormatting = .prettyPrinted
            let jsonData = try encoder.encode(screenDimensionPayload)
            let jsonString = String(data: jsonData, encoding: .utf8) ?? ""
            self.delegate?.sendAnyStringPayload(jsonString: jsonString, completion: { success in
                if success {
                    print("screen dimensions sent")
                }
            })
        } catch let error {
            print("failure due to \(error.localizedDescription)")
        }
    }
    
    func sendScreenshotAndHierarchy(forRequestId id: String, quality: Int?) {
        let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds) ?? XCViewHierarchyManager.springboardApplication
        let flattenedHierarchy = XCViewHierarchyManager.getFlattenedHierarchy()
        var flattenedHierarchyString: String?
        do {
            let encoder = JSONEncoder()
            encoder.outputFormatting = .prettyPrinted
            let jsonData = try encoder.encode(flattenedHierarchy)
            flattenedHierarchyString = String(data: jsonData, encoding: .utf8) ?? ""
        } catch let error {
            print("Flattened Hierarchy JSON Encoding Error: \(error)")
        }
        let screenshot = XCUIScreen.main.screenshot()
        guard let jpegData = screenshot.image.jpegData(compressionQuality: CGFloat(Double(quality ?? 5)/100.0)) else {
            return
        }
        let base64String = jpegData.base64EncodedString()
        guard app.state == .runningForeground else {
            return
        }
        let currentOrientation = XCUIDevice.shared.orientation
        if XCViewHierarchyManager.screenSize == nil || deviceOrientation != currentOrientation {
            XCViewHierarchyManager.screenSize = app.frame.size
            deviceOrientation = currentOrientation
        }
        guard let screenWidth = XCViewHierarchyManager.screenSize?.width, let screenHeight = XCViewHierarchyManager.screenSize?.height else {
            return
        }
        // app.frame.size already reflects the current orientation, no need to swap
        let deviceTime = ISO8601DateFormatter().string(from: Date())
        let timezone = TimeZone.current.identifier
        let viewHierarchyPayload = XCViewHierarchyPayload(type: "getScreenshotAndHierarchy", requestId: id, success: true, data: XCViewHierarchyResponse(hierarchy: flattenedHierarchyString, screenshot: base64String, screenWidth: Int(screenWidth), screenHeight: Int(screenHeight), isKeyboardShown: app.keyboards.firstMatch.exists, deviceTime: deviceTime, timezone: timezone))
        
        do {
            let encoder = JSONEncoder()
            encoder.outputFormatting = .prettyPrinted
            let jsonData = try encoder.encode(viewHierarchyPayload)
            let jsonString = String(data: jsonData, encoding: .utf8) ?? ""
            self.delegate?.sendAnyStringPayload(jsonString: jsonString, completion: { success in
                if success {
                    print("hierarchy and screenshot sent")
                }
            })
        } catch let error {
            print("failure due to \(error.localizedDescription)")
        }
    }
    
    func sendXCViewHierarchy(with startStreamingPayload: StartStreaming) {
        let app = XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds) ?? XCViewHierarchyManager.springboardApplication
        let flattenedHierarchy = XCViewHierarchyManager.getFlattenedHierarchy()
        var flattenedHierarchyString: String?
        do {
            let encoder = JSONEncoder()
            encoder.outputFormatting = .prettyPrinted
            let jsonData = try encoder.encode(flattenedHierarchy)
            flattenedHierarchyString = String(data: jsonData, encoding: .utf8) ?? ""
        } catch let error {
            print("Flattened Hierarchy JSON Encoding Error: \(error)")
        }
        let screenshot = XCUIScreen.main.screenshot()
        guard let jpegData = screenshot.image.jpegData(compressionQuality: CGFloat(Double(startStreamingPayload.quality ?? 5)/100.0)) else {
            return
        }
        let byteArray = [UInt8](jpegData)
        let imageData = Data(byteArray)
        guard app.state == .runningForeground else {
            return
        }
        if XCViewHierarchyManager.screenSize == nil || deviceOrientation != XCUIDevice.shared.orientation {
            XCViewHierarchyManager.screenSize = app.frame.size
            deviceOrientation = XCUIDevice.shared.orientation
        }
        guard let screenWidth = XCViewHierarchyManager.screenSize?.width, let screenHeight = XCViewHierarchyManager.screenSize?.height, canSendStreamingPayload else {
            return
        }
        // app.frame.size already reflects the current orientation, no need to swap
        let viewHierarchyPayload = XCViewHierarchyPayload(type: "getHierarchyForEveryFrame", requestId: startStreamingPayload.requestId, success: true, data: XCViewHierarchyResponse(hierarchy: flattenedHierarchyString, screenWidth: Int(screenWidth), screenHeight: Int(screenHeight), isKeyboardShown: app.keyboards.firstMatch.exists))
        if sentFlattenedHierarchy != flattenedHierarchy {
            do {
                let encoder = JSONEncoder()
                encoder.outputFormatting = .prettyPrinted
                let jsonData = try encoder.encode(viewHierarchyPayload)
                let jsonString = String(data: jsonData, encoding: .utf8) ?? ""
                self.delegate?.sendAnyStringPayload(jsonString: jsonString, completion: { [weak self] success in
                    if success {
                        print("Hierarchy sent")
                        self?.sentFlattenedHierarchy = flattenedHierarchy
                    }
                })
            } catch let error {
                print("failure due to \(error.localizedDescription)")
            }
        }
        guard self.sentImageData != imageData else {
            return
        }
        self.delegate?.sendAnyImagePayload(imageData: imageData, completion: { [weak self] success in
            if success {
                print("Successfully sent image")
                self?.sentImageData = imageData
            }
        })
    }
    
    static func getFlattenedHierarchy() -> [XCViewHierarchy] {
        let app = self.getForegroundApp(XCViewHierarchyManager.availableAppIds) ?? XCViewHierarchyManager.springboardApplication
        return getFlattenedHierarchy(app: app, screenSize: screenSize(of: app))
    }

    /// apollo-run: the hierarchy of `app` (the foreground app, or SpringBoard) whose frame the caller
    /// already read, so neither is looked up again.
    static func getFlattenedHierarchy(app: XCUIApplication, screenSize: CGSize) -> [XCViewHierarchy] {
        var flattenedHierarchy = [XCViewHierarchy]()
        let screenDimensions = (width: Int(screenSize.width), height: Int(screenSize.height))
        partialRead = false
        
        do {
            for root in try self.getHierarchy(app) {
                flattenedHierarchy += self.dfs(xcViewElement: root, screenDimensions: screenDimensions)
            }
            // apollo-run: before the SpringBoard overlays, which are drawn over the keyboard.
            markCoveredByKeyboard(&flattenedHierarchy, screenSize: screenSize)
            
            // apollo-run: one query for any SpringBoard alert, sheet or popover; the three
            // separate lookups below run only when there is one (most observations have none).
            if springboardHasOverlay() {
                if let systemAlerts = self.getSystemAlertHierarchy() {
                    flattenedHierarchy += self.dfs(xcViewElement: systemAlerts, screenDimensions: screenDimensions)
                }
                
                let systemOverlays = self.getSystemOverlayHierarchy()
                for overlay in systemOverlays {
                    flattenedHierarchy += self.dfs(xcViewElement: overlay, screenDimensions: screenDimensions)
                }
            }
        } catch let error {
            print("failure due to \(error.localizedDescription)")
        }
        return flattenedHierarchy
    }
    
    static private func dfs(xcViewElement: XCViewElement, screenDimensions: (width: Int, height: Int), inBar: Bool = false) -> [XCViewHierarchy] {
        let hierarchy = XCViewHierarchy(xcViewElement.root, uuid: xcViewElement.uuid, parentUUID: xcViewElement.parentUUID, children: xcViewElement.children)
        
        // Check if current element should be filtered (using passed dimensions, no recalculation)
        let filtered = shouldFilterElement(hierarchy, screenWidth: screenDimensions.width, screenHeight: screenDimensions.height)
        // apollo-run: iOS 26 holds a toolbar's buttons in a wrapper of no size, and the Done over the
        // keyboard went with it. Inside a toolbar, such a wrapper is kept for what it holds.
        let bar = inBar || hierarchy.elementType == Int(XCUIElement.ElementType.toolbar.rawValue)
        if filtered && !bar {
            return []
        }
        
        var below: [XCViewHierarchy] = []
        
        if let children = xcViewElement.xcChildren {
            for childData in children {
                below += dfs(xcViewElement: childData, screenDimensions: screenDimensions, inBar: bar)
            }
        }
        return filtered && below.isEmpty ? [] : [hierarchy] + below
    }
    
    /// apollo-run: mark the app's elements that lie under the on-screen keyboard as not visible.
    static private func markCoveredByKeyboard(_ elements: inout [XCViewHierarchy], screenSize: CGSize) {
        let keyboard = Int(XCUIElement.ElementType.keyboard.rawValue)
        guard elements.contains(where: { $0.elementType == keyboard }) else { return }
        // Typed step by step: Xcode 16 cannot type-check this written as one expression.
        var cover: [CoverElement] = []
        for element in elements {
            let left: Double = element.bounds?.left ?? 0
            let top: Double = element.bounds?.top ?? 0
            let right: Double = element.bounds?.right ?? 0
            let bottom: Double = element.bounds?.bottom ?? 0
            let frame = CGRect(x: left, y: top, width: right - left, height: bottom - top)
            let id: String = element.uuid ?? ""
            let isKeyboard: Bool = element.elementType == keyboard
            cover.append(CoverElement(id: id, parent: element.parent_uuid, frame: frame, isKeyboard: isKeyboard))
        }
        let covered: Set<String> = KeyboardCover.covered(cover, screen: screenSize)
        for index in elements.indices where covered.contains(elements[index].uuid ?? "") {
            elements[index].is_visible_to_user = false
        }
    }

    static func getForegroundApp(_ runningAppIds: [String]) -> XCUIApplication? {
        foreground(runningAppIds)?.app
    }

    /// apollo-run: the app in the foreground with its bundle id, asking each app's state until one is.
    static func foreground(_ runningAppIds: [String]) -> (id: String, app: XCUIApplication)? {
        for id in runningAppIds {
            let app = XCUIApplication(bundleIdentifier: id)
            if app.state == .runningForeground { return (id, app) }
        }
        return nil
    }

    /// apollo-run: whether SpringBoard shows an alert, a sheet or a popover, in one query.
    static func springboardHasOverlay() -> Bool {
        let types = [XCUIElement.ElementType.alert, .sheet, .popover].map { NSNumber(value: $0.rawValue) }
        return springboardApplication.descendants(matching: .any)
            .matching(NSPredicate(format: "elementType IN %@", types))
            .firstMatch.exists
    }
    
//    func getAppViewHierarchy(app: XCUIApplication, excludeKeyboardElements: Bool) throws -> XCViewElement {
//        // Fetch the view hierarchy of the springboard application
//        // to make it possible to interact with the home screen.
//        // Ignore any errors on fetching the springboard hierarchy.
//        let springboardHierarchy: XCViewElement?
//        do {
//            springboardHierarchy = try elementHierarchy(xcuiElement: XCViewHierarchyManager.springboardApplication)
//        } catch {
//            springboardHierarchy = nil
//        }
//
//        let appHierarchy = try getHierarchy(app)
//
//        let keyboard = app.keyboards.firstMatch
//        if (excludeKeyboardElements && keyboard.exists) {
//            let filteredChildren = appHierarchy.filterAllChildrenNotInKeyboardBounds(keyboard.frame)
//            return XCViewElement(children: [
//                springboardHierarchy,
//                XCViewElement(children: filteredChildren),
//            ].compactMap { $0 })
//        }
//
//        return XCViewElement(children: [
//            springboardHierarchy,
//            appHierarchy,
//        ].compactMap { $0 })
//    }
    
    /// apollo-run: set by the last read when not all of the screen is in it.
    static private(set) var partialRead = false
    
    /// apollo-run: the app's view tree. XCTest cannot read one more than about 60 views deep in one
    /// piece (kAXErrorIllegalArgument); such a tree is read in pieces (DeepSnapshot.swift). The one
    /// root, but for a screen that can only be read in parts (reachableParts).
    static private func getHierarchy(_ app: XCUIApplication) throws -> [XCViewElement] {
        if readInPieces, let reading = DeepSnapshot.read(app) {
            readInPieces = reading.tree.depth() > DeepSnapshot.levels
            partialRead = !reading.complete
            return [reading.tree]
        }
        do {
            readInPieces = false
            return [try elementHierarchy(xcuiElement: app)]
        } catch let error {
            if let reading = DeepSnapshot.read(app) {
                readInPieces = true
                partialRead = !reading.complete
                return [reading.tree]
            }
            let parts = reachableParts(app)
            guard !parts.isEmpty else { throw error }
            partialRead = true
            return parts
        }
    }
    
    /// apollo-run: what queries still reach on a deep screen that cannot be read in pieces (the
    /// private request is gone): the windows that one read holds, the keyboard and an alert.
    static private func reachableParts(_ app: XCUIApplication) -> [XCViewElement] {
        var parts: [XCViewElement] = app.windows.allElementsBoundByIndex.compactMap { try? elementHierarchy(xcuiElement: $0) }
        let others: [(XCUIElementQuery, XCUIElement.ElementType)] = [(app.keyboards, .keyboard), (app.alerts, .alert)]
        for (query, type) in others {
            let element = query.firstMatch
            // One that a window just read holds is not listed twice.
            if parts.contains(where: { holds($0, type) }) || !element.exists { continue }
            if let part = try? elementHierarchy(xcuiElement: element) { parts.append(part) }
        }
        return parts
    }
    
    /// apollo-run: whether `tree` is or holds an element of `type`.
    static func holds(_ tree: XCViewElement, _ type: XCUIElement.ElementType) -> Bool {
        if tree.root[XCUIElement.AttributeName(rawValue: "elementType")] as? Int == Int(type.rawValue) { return true }
        return (tree.xcChildren ?? []).contains { holds($0, type) }
    }
    
    /// apollo-run: set by a read that needed pieces. XCTest takes about 2 s to fail on such a screen,
    /// so it is not asked first again until the pieces show a tree one request can read.
    static private(set) var readInPieces = false
    
    /// apollo-run: whether XCTest can find elements of `app`. On a screen too deep for one snapshot
    /// it cannot, and an action on an XCUIElement there retries for ever.
    static func canFindElements(in app: XCUIApplication) -> Bool {
        (try? app.snapshot()) != nil
    }
    
    /// apollo-run: the size of `app` in points. `frame` needs XCTest to find the app, which fails on
    /// a screen too deep to read in one piece; a request of one level does not. Without that request
    /// (it is private to XCTest) the screen's size is used, which needs no app.
    static func screenSize(of app: XCUIApplication) -> CGSize {
        DeepSnapshot.frame(of: app)?.size ?? wholeScreenSize()
    }

    /// The screen in points, as a screenshot of it has them. That can be a hair off the whole number.
    private static func wholeScreenSize() -> CGSize {
        let size: CGSize = XCUIScreen.main.screenshot().image.size
        return CGSize(width: size.width.rounded(), height: size.height.rounded())
    }
    
    /// Detects system-level alerts (like permission dialogs) that appear over apps
    /// These alerts belong to springboard/system, not the current app
    static private func getSystemAlertHierarchy() -> XCViewElement? {
        guard XCViewHierarchyManager.springboardApplication.alerts.firstMatch.exists else {
            return nil
        }
        
        do {
            let springboardAlert = XCViewHierarchyManager.springboardApplication.alerts.firstMatch
            let alertHierarchy = try elementHierarchy(xcuiElement: springboardAlert)
            
            print("System alert detected - likely a permission dialog")
            return alertHierarchy
        } catch let error {
            print("Failed to capture system alert hierarchy: \(error.localizedDescription)")
            return nil
        }
    }
    
    /// Comprehensive method to detect system-level overlays (sheets, modals, etc.)
    /// that might contain permission dialogs or other system interactions
    static private func getSystemOverlayHierarchy() -> [XCViewElement] {
        var systemOverlays: [XCViewElement] = []
        let springboard = XCViewHierarchyManager.springboardApplication
        
        if springboard.sheets.count > 0 {
            for i in 0..<springboard.sheets.count {
                let sheet = springboard.sheets.element(boundBy: i)
                if sheet.exists {
                    do {
                        let sheetHierarchy = try elementHierarchy(xcuiElement: sheet)
                        systemOverlays.append(sheetHierarchy)
                        print("System sheet detected - potential permission dialog")
                    } catch {
                        print("Failed to capture system sheet: \(error.localizedDescription)")
                    }
                }
            }
        }
        
        // Check for system popovers (iPad permission dialogs)
        if springboard.popovers.count > 0 {
            for i in 0..<springboard.popovers.count {
                let popover = springboard.popovers.element(boundBy: i)
                if popover.exists {
                    do {
                        let popoverHierarchy = try elementHierarchy(xcuiElement: popover)
                        systemOverlays.append(popoverHierarchy)
                        print("System popover detected - potential permission dialog")
                    } catch {
                        print("Failed to capture system popover: \(error.localizedDescription)")
                    }
                }
            }
        }
        
        return systemOverlays
    }
    
    static private func elementHierarchy(xcuiElement: XCUIElement) throws -> XCViewElement {
        let snapshotDictionary = try xcuiElement.snapshot().dictionaryRepresentation
        return XCViewElement(dict: snapshotDictionary)
    }
    
    // MARK: - Element Filtering Methods
    
    /// Checks if an element is completely outside the screen bounds
    private static func isElementOutOfBounds(_ bounds: XCBounds?, screenWidth: Int, screenHeight: Int) -> Bool {
        guard let bounds = bounds else { return true }

        if bounds.right ?? 0 <= 0 { return true }
        if bounds.left ?? 0 >= Double(screenWidth) { return true }
        if bounds.bottom ?? 0 <= 0 { return true }
        if bounds.top ?? 0 >= Double(screenHeight) { return true }
        
        return false
    }
    
    /// Checks if an element should be filtered out based on size and position
    private static func shouldFilterElement(_ hierarchy: XCViewHierarchy, screenWidth: Int, screenHeight: Int) -> Bool {
        guard let bounds = hierarchy.bounds else { return true }
        
        let width = (bounds.right ?? 0) - (bounds.left ?? 0)
        let height = (bounds.bottom ?? 0) - (bounds.top ?? 0)
        
        if width <= 0 || height <= 0 { return true }
        
        if isElementOutOfBounds(bounds, screenWidth: screenWidth, screenHeight: screenHeight) { return true }
        
        return false
    }
    
    /// Gets the current screen dimensions accounting for device orientation
    private static func getCurrentScreenDimensions() -> (width: Int, height: Int) {
        // Use getForegroundApp().frame.size for consistency with hierarchy bounds calculation
        let app = getForegroundApp(availableAppIds) ?? springboardApplication
        let size = app.frame.size
        
        let width = Int(size.width)
        let height = Int(size.height)
        
        return (width: width, height: height)
    }
}
