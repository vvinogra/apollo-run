// Written for apollo-run (Apache-2.0). Not part of the driver: the app the iOS smoke test types into
// (packages/devices/src/test/smoke.device.test.ts builds it with swiftc).
//
// Two fields, the first moving on at Return and the second taking five characters, a bar with a Done
// button over the first field's keyboard, a label that shows what the fields hold, and one that shows
// whether the app may use the photo library.

import Photos
import UIKit

final class Form: UIViewController, UITextFieldDelegate {
    private let user = UITextField(frame: CGRect(x: 20, y: 140, width: 300, height: 40))
    private let pass = UITextField(frame: CGRect(x: 20, y: 200, width: 300, height: 40))
    private let seen = UILabel(frame: CGRect(x: 20, y: 80, width: 340, height: 40))

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .systemBackground
        seen.accessibilityIdentifier = "seen"
        view.addSubview(seen)
        for (field, id) in [(user, "user"), (pass, "pass")] {
            field.borderStyle = .roundedRect
            field.autocorrectionType = .no
            field.autocapitalizationType = .none
            field.spellCheckingType = .no
            field.accessibilityIdentifier = id
            field.delegate = self
            field.addTarget(self, action: #selector(changed), for: .editingChanged)
            view.addSubview(field)
        }
        let bar = UIToolbar(frame: CGRect(x: 0, y: 0, width: view.bounds.width, height: 44))
        bar.items = [UIBarButtonItem(systemItem: .flexibleSpace), UIBarButtonItem(systemItem: .done)]
        bar.sizeToFit()
        user.inputAccessoryView = bar
        changed()
        let photos = UILabel(frame: CGRect(x: 20, y: 260, width: 340, height: 40))
        photos.accessibilityIdentifier = "photos"
        photos.text = "photos=\(PHPhotoLibrary.authorizationStatus(for: .readWrite).rawValue)"
        view.addSubview(photos)
    }

    func textField(_ textField: UITextField, shouldChangeCharactersIn range: NSRange, replacementString string: String) -> Bool {
        textField !== pass || (textField.text ?? "").count - range.length + string.count <= 5
    }

    func textFieldShouldReturn(_ textField: UITextField) -> Bool {
        if textField === user { pass.becomeFirstResponder() } else { pass.resignFirstResponder() }
        return false
    }

    @objc private func changed() { seen.text = "user=\(user.text ?? "") pass=\(pass.text ?? "")" }
}

@main
final class App: UIResponder, UIApplicationDelegate {
    var window: UIWindow?

    func application(_ application: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]?) -> Bool {
        window = UIWindow(frame: UIScreen.main.bounds)
        window?.rootViewController = Form()
        window?.makeKeyAndVisible()
        return true
    }
}
