// Written for apollo-run (Apache-2.0). Gestures and environment actions for the
// XCUITest driver; uses XCUITest public API only. Not compiled in CI yet (needs
// Xcode); see drivers/README.md.

import CoreLocation
import Foundation
import UIKit
import XCTest

@MainActor
enum ApolloActions {
    /// Set once GetHierarchy has returned a non-empty hierarchy.
    nonisolated static let hierarchyReady = AtomicFlag(false)

    /// Kept across a restart of the runner (SessionState.swift); given its session when the test starts.
    static var session = SessionState(token: nil, stored: nil, save: { _ in })
    /// Locale requested through SetLocale; passed to apps launched afterwards.
    static var pendingLocale: String? {
        get { session["locale"] as? String }
        set { session["locale"] = newValue }
    }
    /// What XCTest last could not do. Many of its calls do not throw: they record a failure, which no
    /// longer ends the test (ApolloDriverTest.record), and return as if done.
    nonisolated(unsafe) static var lastIssue: String?
    /// Set while XCTest launches or switches to an app (`failure(opening:)`).
    nonisolated(unsafe) static var opening = false
    /// What the appearance and orientation were before this runner first changed them.
    static var appearanceBefore: XCUIDevice.Appearance? {
        get { (session["appearance"] as? Int).flatMap { (raw: Int) -> XCUIDevice.Appearance? in XCUIDevice.Appearance(rawValue: raw) } }
        set { session["appearance"] = newValue?.rawValue }
    }
    static var orientationBefore: UIDeviceOrientation? {
        get { (session["orientation"] as? Int).flatMap { (raw: Int) -> UIDeviceOrientation? in UIDeviceOrientation(rawValue: raw) } }
        set { session["orientation"] = newValue?.rawValue }
    }

    /// Makes an XCTest call: why it failed, or nil.
    static func failure(of call: () -> Void) -> String? {
        lastIssue = nil
        call()
        return lastIssue
    }

    /// `failure(of:)` for a launch or a switch of app. XCTest cannot go on from one that failed: it
    /// waits for the app for ever. So there the failure is passed on, which ends the runner, and the
    /// host starts it again.
    static func failure(opening call: () -> Void) -> String? {
        opening = true
        defer { opening = false }
        return failure(of: call)
    }

    static func foregroundApp() -> XCUIApplication {
        XCViewHierarchyManager.getForegroundApp(XCViewHierarchyManager.availableAppIds)
            ?? XCViewHierarchyManager.springboardApplication
    }

    static func foregroundBundleId() -> String? {
        XCViewHierarchyManager.availableAppIds.first { XCUIApplication(bundleIdentifier: $0).state == .runningForeground }
    }

    /// XCUITest pinches an element, not a point: use the deepest common zoomable
    /// element containing `center`, falling back to the window.
    static func pinch(center: CGPoint, scale: Double, durationMs: Int) -> (Bool, String) {
        guard scale > 0, scale.isFinite else { return (false, "Pinch failed: the scale must be above 0") }
        let app = foregroundApp()
        // On a screen too deep for XCTest there is no element to pinch: two fingers do it.
        guard XCViewHierarchyManager.canFindElements(in: app) else {
            return pinchByTouches(around: center, scale: scale, durationMs: durationMs, in: app)
        }
        let candidates: [XCUIElementQuery] = [
            app.descendants(matching: .map), app.descendants(matching: .webView),
            app.descendants(matching: .image), app.descendants(matching: .scrollView),
        ]
        var target: XCUIElement = app.windows.firstMatch.exists ? app.windows.firstMatch : app
        search: for query in candidates {
            for element in query.allElementsBoundByIndex where element.exists && element.frame.contains(center) {
                target = element
                break search
            }
        }
        let s = min(max(scale, 0.1), 10.0)
        // Velocity is in scale factor per second; its sign must match the direction.
        let seconds = max(0.1, Double(durationMs) / 1000.0)
        let velocity = s >= 1 ? max(0.5, (s - 1) / seconds) : -max(0.5, (1 - s) / seconds)
        if let why = failure(of: { target.pinch(withScale: CGFloat(s), velocity: CGFloat(velocity)) }) { return (false, why) }
        return (true, "")
    }

    /// Only keys whose sole effect is dismissing the keyboard are pressed.
    /// Return/Done can submit a form and a drag can scroll or move content, so
    /// neither is used: when no dismiss key exists this reports failure and
    /// leaves the app untouched.
    static func hideKeyboard() -> (Bool, String) {
        let app = foregroundApp()
        let keyboard = app.keyboards.firstMatch
        // A query XCTest cannot answer also says "no keyboard": only one it answered counts.
        var up = false
        let unanswered = failure(of: { up = keyboard.exists })
        if !up && unanswered == nil { return (true, "") }
        guard XCViewHierarchyManager.canFindElements(in: app) else { return dismissKeyboardByTouch(in: app) }
        if let unanswered, !up { return (false, "cannot tell whether a keyboard is up: \(unanswered)") }
        for label in ["Hide keyboard", "Dismiss keyboard", "Dismiss"] {
            let key = keyboard.buttons[label]
            if key.exists && key.isHittable {
                key.tap()
                if keyboard.waitForNonExistence(timeout: 1.0) { return (true, "") }
            }
        }
        return (false, noDismissKey)
    }

    private static let noDismissKey = "keyboard has no dismiss key; not pressing Return or dragging, which could change the app"

    // apollo-run: on a screen too deep for XCTest to find elements on, the controls are looked for in
    // the tree read in pieces (DeepControls.swift) and touched where it has them.

    static func backByTouch(in app: XCUIApplication) -> (Bool, String) {
        // A system alert would take the touch.
        if XCViewHierarchyManager.springboardHasOverlay() { return (false, "Back not available: a system alert is over the app") }
        guard let reading = DeepSnapshot.read(app) else {
            return (false, "Back not available: the screen is too deep for XCTest to find its buttons; tap the back button")
        }
        guard let point = DeepControls.backPoint(in: DeepSnapshot.controls(reading.tree), screen: XCViewHierarchyManager.screenSize(of: app)) else {
            return (false, reading.complete
                ? "Back not available: no navigation bar back button on screen"
                : "Back not available: no navigation bar back button in the part of the screen that could be read")
        }
        return touch(point, in: app) ? (true, "") : (false, "Back failed: the touch was not delivered")
    }

    private static func dismissKeyboardByTouch(in app: XCUIApplication) -> (Bool, String) {
        let cannotTell = "cannot dismiss the keyboard: the screen is too deep for XCTest to find its keys"
        guard let reading = DeepSnapshot.read(app) else { return (false, cannotTell) }
        let tree: ControlNode = DeepSnapshot.controls(reading.tree)
        let screen: CGSize = XCViewHierarchyManager.screenSize(of: app)
        guard DeepControls.hasKeyboard(tree) else { return reading.complete ? (true, "") : (false, cannotTell) }
        guard let point = DeepControls.dismissPoint(in: tree, screen: screen) else { return (false, noDismissKey) }
        guard touch(point, in: app) else { return (false, "cannot dismiss the keyboard: the touch was not delivered") }
        for _ in 0..<5 {
            Thread.sleep(forTimeInterval: 0.3)
            guard let now = DeepSnapshot.read(app), !DeepControls.hasKeyboard(DeepSnapshot.controls(now.tree)) else { continue }
            // A keyboard not in a part-read tree may be in the rest of it, and reading again reads no more.
            return now.complete ? (true, "") : (false, "cannot tell whether the keyboard was dismissed: the screen was read only in part")
        }
        return (false, "the keyboard stayed up after its dismiss key was touched")
    }

    private static func pinchByTouches(around center: CGPoint, scale: Double, durationMs: Int, in app: XCUIApplication) -> (Bool, String) {
        // A system alert would take both fingers.
        if XCViewHierarchyManager.springboardHasOverlay() { return (false, "Pinch failed: a system alert is over the app") }
        let screen: CGSize = XCViewHierarchyManager.screenSize(of: app)
        guard let fingers = DeepControls.pinch(around: center, scale: scale, screen: screen) else {
            return (false, "Pinch failed: there is no room for two fingers around that point")
        }
        let seconds: Double = max(0.1, Double(durationMs) / 1000.0)
        var record = EventRecord(orientation: getCurrentInterfaceOrientation(), style: .multiFinger)
        for finger in fingers {
            record = record.addDragEvent(
                start: screenPoint(finger.from, of: app), end: screenPoint(finger.to, of: app), hold: 0.05, move: seconds, settle: 0.05)
        }
        return synthesizeSync(record) ? (true, "") : (false, "Pinch failed: the touch was not delivered")
    }

    private static func touch(_ point: CGPoint, in app: XCUIApplication) -> Bool {
        let record = EventRecord(orientation: getCurrentInterfaceOrientation())
        return synthesizeSync(record.addPointerTouchEvent(at: screenPoint(point, of: app), touchUpAfter: 0.1))
    }

    private static func synthesizeSync(_ record: EventRecord) -> Bool {
        let semaphore = DispatchSemaphore(value: 0)
        var delivered = false
        RunnerDaemonProxy().synthesize(eventRecord: record) { ok in
            delivered = ok
            semaphore.signal()
        }
        return semaphore.wait(timeout: .now() + 15.0) == .success && delivered
    }

    static func openDeepLink(_ urlString: String) -> (Bool, String) {
        guard let url = URL(string: urlString) else { return (false, "invalid URL: \(urlString)") }
        if #available(iOS 16.4, *) {
            if let why = failure(of: { XCUIDevice.shared.system.open(url) }) { return (false, why) }
            return (true, "")
        }
        return (false, "OpenDeepLink needs iOS 16.4+; the host uses `simctl openurl` instead")
    }

    static func setAppearance(dark: Bool) -> (Bool, String) {
        if #available(iOS 17.0, *) {
            if appearanceBefore == nil { appearanceBefore = XCUIDevice.shared.appearance }
            if let why = failure(of: { XCUIDevice.shared.appearance = dark ? .dark : .light }) { return (false, why) }
            return (true, "")
        }
        return (false, "SetAppearance needs iOS 17+; the host uses `simctl ui appearance` instead")
    }

    static func restoreAppearance() -> (Bool, String) {
        guard let before = appearanceBefore else { return (true, "") }
        guard #available(iOS 17.0, *), before != .unspecified else {
            return (false, "the appearance from before is not known")
        }
        if let why = failure(of: { XCUIDevice.shared.appearance = before }) { return (false, why) }
        return (true, "")
    }

    /// Simulated device location for every app (XCUIDevice.location, iOS 16.4+; the runner
    /// targets 18). Works on real devices too, where the host has no simctl. It lasts until
    /// the runner stops.
    static func setLocation(latitude: Double, longitude: Double) -> (Bool, String) {
        guard latitude.isFinite, longitude.isFinite, abs(latitude) <= 90, abs(longitude) <= 180 else {
            return (false, "SetLocation: coordinates out of range: \(latitude),\(longitude)")
        }
        if let why = failure(of: { XCUIDevice.shared.location = XCUILocation(location: CLLocation(latitude: latitude, longitude: longitude)) }) { return (false, why) }
        return (true, "")
    }

    /// `-AppleLanguages (de-DE)` / `-AppleLocale de_DE` launch arguments for the pending locale.
    static func localeLaunchArguments() -> [String] {
        guard let locale = pendingLocale, !locale.isEmpty else { return [] }
        let tag = locale.replacingOccurrences(of: "_", with: "-")
        return ["-AppleLanguages", "(\(tag))", "-AppleLocale", tag.replacingOccurrences(of: "-", with: "_")]
    }
}
