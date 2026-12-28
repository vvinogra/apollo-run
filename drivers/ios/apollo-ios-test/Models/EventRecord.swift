// Modified by apollo-run: packages and names changed; see drivers/README.md for changes.

//
//  EventRecord.swift
//  apollo-ios-test
//
//  Created by Ajay S on 23/02/24.
//

import Foundation
import UIKit

@objc
final class EventRecord: NSObject {
    let eventRecord: NSObject
    static let defaultTapDuration = 0.1

    enum Style: String {
        case singeFinger = "Single-Finger Touch Action"
        case multiFinger = "Multi-Finger Touch Action"
    }

    init(orientation: UIInterfaceOrientation, style: Style = .singeFinger) {
        eventRecord = objc_lookUpClass("XCSynthesizedEventRecord")?.alloc()
            .perform(
                NSSelectorFromString("initWithName:interfaceOrientation:"),
                with: style.rawValue,
                with: orientation
            )
            .takeUnretainedValue() as! NSObject
    }

    /// `offset`: when the finger touches, in seconds from the start of the record (apollo-run).
    func addPointerTouchEvent(at point: CGPoint, touchUpAfter: TimeInterval?, offset: TimeInterval = 0) -> Self {
        var path = PointerEventPath.pathForTouch(at: point, offset: offset)
        path.offset += touchUpAfter ?? Self.defaultTapDuration
        path.liftUp()
        return add(path)
    }

    func addSwipeEvent(start: CGPoint, end: CGPoint, duration: TimeInterval) -> Self {
        var path = PointerEventPath.pathForTouch(at: start)
        path.offset += Self.defaultTapDuration
        path.moveTo(point: end)
        path.offset += duration
        path.liftUp()
        return add(path)
    }

    /// apollo-run: a finger that goes down at `start`, rests `hold` seconds, reaches `end` `move`
    /// seconds later, rests `settle` seconds there and lifts.
    func addDragEvent(start: CGPoint, end: CGPoint, hold: TimeInterval, move: TimeInterval, settle: TimeInterval) -> Self {
        var path = PointerEventPath.pathForTouch(at: start)
        path.offset += hold
        path.moveTo(point: start)
        path.offset += move
        path.moveTo(point: end)
        path.offset += settle
        path.liftUp()
        return add(path)
    }

    func add(_ path: PointerEventPath) -> Self {
        let selector = NSSelectorFromString("addPointerEventPath:")
        let imp = eventRecord.method(for: selector)
        typealias Method = @convention(c) (NSObject, Selector, NSObject) -> ()
        let method = unsafeBitCast(imp, to: Method.self)
        method(eventRecord, selector, path.path)
        return self
    }
}
