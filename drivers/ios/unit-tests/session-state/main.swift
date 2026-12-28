// Run by packages/devices/src/test/ios-session-state.test.ts with SessionState.swift.
import Foundation

var box: [String: Any]?
func open(_ token: String?) -> SessionState {
    SessionState(token: token, stored: box) { (values: [String: Any]) in box = values }
}
func show(_ state: SessionState) -> String {
    let locale: String = state["locale"] as? String ?? "-"
    let appearance: Int = state["appearance"] as? Int ?? -1
    return "\(locale) \(appearance)"
}

var first = open("secret-a")
first["locale"] = "uk-UA"
first["appearance"] = 1
print("same session: \(show(open("secret-a")))")
print("another session: \(show(open("secret-b")))")
print("no token: \(show(open(nil)))")
print("token stored: \(box!.values.contains { (value: Any) -> Bool in (value as? String)?.contains("secret") == true })")

var forgetting = open("secret-a")
forgetting["locale"] = nil
print("forgotten: \(show(open("secret-a")))")

var unnamed = open(nil)
unnamed["locale"] = "fr-FR"
print("without a token: \(show(unnamed)), stored: \(show(open("secret-a")))")
