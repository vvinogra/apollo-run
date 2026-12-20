# Flutter and React Native apps

apollo-run tests Flutter and React Native apps the same way it tests native ones. It reads the
screen through the platform's accessibility tree (UiAutomator on Android, XCUITest on iOS) and
takes a screenshot, so nothing has to be added to the app, and no Flutter Driver, Detox or
JavaScript bridge is needed. Both frameworks publish their widgets to that tree: Flutter through
its semantics tree, React Native through the native views it renders.

Both were checked on an Android 14 emulator and an iOS 18 simulator with the sample apps in
[examples/flutter](../examples/flutter) and [examples/react-native](../examples/react-native),
in both modes: `apollo-run run` and the MCP host mode (`observe_device`, `act_on_device`, `get_ui_tree`).

## Setting up the workspace

Point the env file at your app's ids and builds as for any app:

```yaml
# .apollo/env/dev.yaml, for a Flutter app at the project root
app:
  android: com.example.shop      # applicationId
  ios: com.example.shop          # PRODUCT_BUNDLE_IDENTIFIER
app_file:
  android: ../../build/app/outputs/flutter-apk/app-debug.apk
  ios: ../../build/ios/iphonesimulator/Runner.app
```

`app:` may be left out when `app_file:` names the build: `apollo-run run` and the MCP server read
the id from the build (the APK's package name, the `.app` or `.ipa`'s bundle id). With both set,
the install checks that the build is that app.

Where the ids live:

| | Android | iOS |
| --- | --- | --- |
| Flutter | `applicationId` in `android/app/build.gradle(.kts)` | `PRODUCT_BUNDLE_IDENTIFIER` of the Runner target in `ios/Runner.xcodeproj/project.pbxproj` |
| React Native | `applicationId` in `android/app/build.gradle` | `PRODUCT_BUNDLE_IDENTIFIER` in `ios/<App>.xcodeproj/project.pbxproj` |

Builds to test:

| | Android | iOS simulator |
| --- | --- | --- |
| Flutter | `flutter build apk --debug` (or `--release`) | `flutter build ios --simulator` |
| React Native | `cd android && ./gradlew assembleRelease` | `cd ios && pod install`, then `xcodebuild -workspace ios/<App>.xcworkspace -scheme <App> -configuration Release -sdk iphonesimulator -derivedDataPath ios/build` |

A React Native **debug** build loads its JavaScript from Metro, so it shows a red error screen
unless `npx react-native start` is running and the device can reach it. Test a release build,
which carries its bundle, or keep Metro running for the whole run. A Flutter debug build runs on
its own.

## Giving elements a stable id

Tests mostly name elements by what they show (`Tap "Sign in"`, `visible: "Welcome"`), and that
needs nothing from the app. For an `id:` selector (`checked: "id:remember"`), give the element an
id that reaches the accessibility tree:

| | What to set | Android | iOS |
| --- | --- | --- | --- |
| Flutter | `Semantics(identifier: 'remember', child: ...)` (Flutter 3.19+) | resource id | accessibility identifier |
| React Native | `testID="remember"` | resource id | accessibility identifier |

A Flutter `Key` does not reach the tree: use `Semantics(identifier:)`. Flutter puts that
identifier on a node of its own that wraps the control (the checkbox or button keeps its label and
state on a second node with the same bounds); apollo-run moves the id to the control, so
`checked: "id:remember"` reads the checkbox's state.

## What the tree looks like

- **Text.** Flutter reports a `Text` as a label (Android `content-desc`, iOS label), not as text.
  React Native on Android reports it as a `ViewGroup` with text. Selectors match text and labels
  alike, so `visible: "Rating: 3"` works on all four.
- **Merged labels.** Flutter merges a tile's texts into one label (`"Message 1\nSubtitle"`). Use
  `contains:` for a part of it.
- **Checkboxes and switches** carry their state on both platforms. On iOS, Flutter reports a
  checkbox as a switch.
- **Lazy lists.** `ListView.builder`, `FlatList` and friends only build the rows near the screen,
  so rows further down are not in the tree until the agent scrolls to them.
- **Short-lived messages.** A SnackBar or toast that disappears after four seconds can be gone by
  the time the `assert:` after the step runs, since the agent checks its own step first. Assert on
  something that stays, or show the message longer in the build you test.
- **React Native on iOS** (new architecture) reports each `<Text>` twice, as a text element with a
  child exactly like it. apollo-run lists it once and counts it as one match.

## Custom-drawn widgets

A widget that paints itself (Flutter `CustomPaint`, a chart, a game canvas, a React Native view
that only handles touches) is in the tree only if it describes itself:

- **With semantics** (`Semantics(label: 'Star 3', button: true, ...)` in Flutter,
  `accessibilityLabel` and `accessibilityRole` in React Native) it is an element like any other:
  the agent can name it, and assertions can see it.
- **Without** it is pixels on the screenshot. The agent can still find it there and tap it by
  position (`Tap the orange circle` works in both samples), but `assert:` steps cannot see it.
  Assert on what the tap changes instead (`visible: "Circle taps: 1"`), or add semantics.

Adding semantics also makes the app usable with TalkBack and VoiceOver, so it is worth doing
anyway.

## Not covered

- Flutter web and desktop, and React Native for Windows or macOS: apollo-run drives Android and
  iOS only.
- Widgets inside a platform view (a native map or web view embedded in Flutter) show the tree that
  platform view reports, which may be empty.
