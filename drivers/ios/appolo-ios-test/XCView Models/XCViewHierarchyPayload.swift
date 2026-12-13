// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
// Modified by appolo-run: renamed from finalrun to appolo; see drivers/README.md for changes.

//
//  XCViewHierarchyPayload.swift
//  appolo-ios-test
//
//  Created by Ajay S on 02/02/24.
//

import Foundation
import XCTest
import UIKit

struct XCViewHierarchyPayload: Codable {
    var type: String?
    var requestId: String?
    var success: Bool?
    var data: XCViewHierarchyResponse?
}

extension XCViewHierarchyPayload: Equatable {
    static func == (lhs: XCViewHierarchyPayload, rhs: XCViewHierarchyPayload) -> Bool {
        return  lhs.type == rhs.type && lhs.data == rhs.data
    }
}

struct XCViewHierarchyResponse: Codable {
    var hierarchy: String?
    var screenshot: String?
    var screenWidth: Int?
    var screenHeight: Int?
    var isKeyboardShown: Bool? = false
    var deviceTime: String? = nil
    var timezone: String? = nil
}

extension XCViewHierarchyResponse: Equatable {
    static func == (lhs: XCViewHierarchyResponse, rhs: XCViewHierarchyResponse) -> Bool {
        return  lhs.hierarchy == rhs.hierarchy
    }
}
