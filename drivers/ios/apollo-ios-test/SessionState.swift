// New in apollo-run.
import CryptoKit
import Foundation

/// What a runner must not lose when the host replaces it: the locale it was told, and the appearance
/// and orientation from before it first changed them. Stored under the session's token, so that another
/// runner of the same driver reads it back and one of another session starts empty. Only a digest of the
/// token is stored.
struct SessionState {
    private let owner: String?
    private let save: ([String: Any]) -> Void
    private var values: [String: Any] = [:]

    /// `stored` is what was last saved on this device, by this session or another.
    init(token: String?, stored: [String: Any]?, save: @escaping ([String: Any]) -> Void) {
        let digest: String? = token.map { (token: String) -> String in
            SHA256.hash(data: Data(token.utf8)).map { (byte: UInt8) -> String in String(format: "%02x", byte) }.joined()
        }
        owner = digest
        self.save = save
        if let digest, let stored, stored["owner"] as? String == digest { values = stored }
    }

    /// A `String` or an `Int`; nil forgets it.
    subscript(_ name: String) -> Any? {
        get { values[name] }
        set {
            values[name] = newValue
            guard let owner else { return }
            values["owner"] = owner
            save(values)
        }
    }
}
