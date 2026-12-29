/**
 * The Kotlin and Swift drivers cannot be compiled in this repository's CI (no
 * Android SDK, no Xcode). These checks pin the review fixes in their sources
 * so a regression is at least caught as text; the device smoke tests cover
 * behaviour.
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
const android = join(root, 'drivers/android/app/src/androidTest/java/app/apollo/android');
const ios = join(root, 'drivers/ios/apollo-ios-test');
const read = (...p: string[]): string => readFileSync(join(...p), 'utf8');

test("Android: the driver accepts the host's keepalive pings, or a quiet call loses its connection", () => {
  const every = Number(/'grpc\.keepalive_time_ms': ([\d_]+)/.exec(read(root, 'packages/devices/src/grpc/client.ts'))?.[1]?.replaceAll('_', ''));
  const allowed = Number(/\.permitKeepAliveTime\((\d+), TimeUnit\.SECONDS\)/.exec(read(android, 'grpc/GrpcDriverServer.kt'))?.[1]);
  assert.ok(allowed * 1000 <= every, `the host pings every ${every} ms, the driver allows one every ${allowed} s`);
});

test('Android: no java.time (API 26+) in a driver with minSdk 23', () => {
  const minSdk = /minSdk\s*=\s*(\d+)/.exec(read(root, 'drivers/android/app/build.gradle.kts'))?.[1];
  assert.equal(minSdk, '23');
  assert.doesNotMatch(read(android, 'grpc/DriverServiceImpl.kt'), /java\.time\./);
});

test('Android: clearing a field without a count uses ACTION_SET_TEXT, not 100 key events', () => {
  const impl = read(android, 'grpc/DriverServiceImpl.kt');
  assert.doesNotMatch(impl, /request\.eraseCount else 100/);
  assert.match(impl, /ApolloActions\.clearFocusedField\(\)\s*\n\s*note = typeChecked\(request\.value, cleared = true\)/);
  assert.match(impl, /\} else \{\s*\n\s*DeviceActions\.enterText\(text, false, 0\)/);
});

test('Android: clearing finds the input-focused text field, never a node in the keyboard window (appolo-gsv)', () => {
  const actions = read(android, 'action/ApolloActions.kt');
  assert.match(actions, /findFocus\(AccessibilityNodeInfo\.FOCUS_INPUT\)/);
  assert.match(actions, /it\.window\?\.type != AccessibilityWindowInfo\.TYPE_INPUT_METHOD/);
  assert.match(actions, /window\.type == AccessibilityWindowInfo\.TYPE_INPUT_METHOD\) continue/);
  assert.match(actions, /node\.isFocused && isTextField\(node\)/);
  assert.match(actions, /node\.isEditable \|\| node\.actionList\.contains\(AccessibilityNodeInfo\.AccessibilityAction\.ACTION_SET_TEXT\)/);
  // The old lookup took the first focused node in window order, the keyboard's included.
  assert.doesNotMatch(actions, /getStableFocusedNode/);
});

test('Android: long text goes in whole, and a cut-off text is put right or reported (AndroidWorld)', () => {
  const device = read(android, 'action/DeviceActions.kt');
  assert.match(device, /const val INPUT_TEXT_MAX_CHARS = 40/);
  assert.match(device, /val pasteLong = text\.length > INPUT_TEXT_MAX_CHARS && Build\.VERSION\.SDK_INT >= Build\.VERSION_CODES\.N/);
  const impl = read(android, 'grpc/DriverServiceImpl.kt');
  // A text that replaces all the field holds is set in one go; a second try goes in the same way.
  assert.match(impl, /val field = ApolloActions\.focusedField\(\)/);
  assert.match(impl, /ApolloActions\.typeChecked\(field, value, cleared\) \{ text, replacesAll ->\s*if \(replacesAll && text\.length > DeviceActions\.INPUT_TEXT_MAX_CHARS\)/);
  // With no field focused the keys are typed, then what took focus is checked.
  assert.match(impl, /ApolloActions\.typeBlind\(value\) \{ DeviceActions\.enterText\(value, false, 0\) \}/);
  assert.doesNotMatch(impl, /debugLog\([^)]*request\.value\}/, 'the typed text is not logged');
  const actions = read(android, 'action/ApolloActions.kt');
  assert.match(actions, /focusedTextField\(\)\?\.takeIf \{ it == field \} \?: return null/, 'focus moved: not checked');
  // What the field holds is judged in TypedText.kt, which the driver's JVM unit tests cover.
  assert.match(actions, /typeIntoClearedField\(typed, value, ::debugLog\)[\s\S]{0,60}\} else \{\s*typeIntoField\(typed, value, ::debugLog\)/);
  const judge = read(root, 'drivers/android/app/src/main/java/app/apollo/android/action/TypedText.kt');
  assert.match(judge, /prefix && maxLength in 0 until expected\.length && actual\.length >= maxLength/, 'reported only for a declared length limit');
  // Counts only: the typed text may be a secret.
  for (const source of [actions, judge]) assert.doesNotMatch(source, /(IllegalStateException|debugLog|log|check(NotNull)?)\b[^\n]*\$\{?(value|expected|actual|held|full|first|second|part|whole)\b(?!\.length)/);
});

test('Android: session token interceptor, device id echoed, keyboard check sees windows, unset permission', () => {
  const server = read(android, 'grpc/GrpcDriverServer.kt');
  assert.match(server, /ServerInterceptors\.intercept\(service, SessionTokenInterceptor\(token\)\)/);
  assert.match(server, /Status\.UNAUTHENTICATED/);
  assert.match(server, /MessageDigest\.isEqual/);
  assert.match(read(android, 'ApolloDriverTest.kt'), /arguments\.getString\(TOKEN\)/);
  assert.match(read(android, 'grpc/DriverServiceImpl.kt'), /\.setDeviceId\(DriverState\.deviceId\)/);
  const actions = read(android, 'action/ApolloActions.kt');
  assert.match(actions, /FLAG_RETRIEVE_INTERACTIVE_WINDOWS/);
  assert.match(actions, /state == "unset"/);
  assert.match(actions, /clear-permission-flags/);
  // clear-permission-flags exists from Android 11: unset is gated to API 30+ and fails honestly below.
  assert.match(actions, /state == "unset" && Build\.VERSION\.SDK_INT < Build\.VERSION_CODES\.R\) \{\s*\n\s*errors\.add\(/);
  assert.doesNotMatch(actions, /debugLog\("SetPermissions: \$perm unset as revoke/);
  // pm failures go to stderr: read it on API 31+, and verify the effect from dumpsys on every level.
  assert.match(actions, /executeShellCommandRwe\(cmd\)/);
  assert.match(actions, /permissionStates\(packageName\)/);
  assert.match(actions, /shell\("dumpsys", "package", packageName\)/);
  assert.match(actions, /still not granted after pm grant/);
  assert.doesNotMatch(actions, /if \(state == "allow"\) "grant" else "revoke", packageName, perm\)\s*\n\s*if \(out\.contains\("Exception"\) && !out\.contains\("has not requested permission"\)\) errors\.add\("\$perm: \$\{out\.trim\(\)\}"\)\s*\n\s*\}/);
});

test('Android: hiding the keyboard does not go through UiDevice.pressBack and its 10 s wait', () => {
  assert.doesNotMatch(read(android, 'action/ApolloActions.kt'), /uiDevice\.pressBack\(/);
});

test('iOS: loopback only, session token interceptor, udid reported', () => {
  const server = read(ios, 'GrpcDriverServer.swift');
  assert.doesNotMatch(server, /host: "0\.0\.0\.0"/);
  assert.match(server, /\.ipv4\(host: "127\.0\.0\.1", port: port\)/);
  assert.match(server, /interceptors\.append\(SessionTokenInterceptor\(token: token\)\)/);
  assert.match(server, /code: \.unauthenticated/);
  assert.match(server, /SIMULATOR_UDID/);
  // Real devices: location through XCUIDevice.location (no simctl on a device).
  assert.match(server, /ApolloActions\.setLocation\(latitude: latitude, longitude: longitude\)/);
  assert.match(read(ios, 'ApolloActions.swift'), /XCUIDevice\.shared\.location = XCUILocation\(location: CLLocation\(latitude: latitude, longitude: longitude\)\)/);
  // Real devices: the runner reports the udid the host started it for.
  assert.match(server, /env["apolloDeviceId"]/);
  assert.match(read(ios, 'ApolloDriverTest.swift'), /environment\["apolloToken"\]/);
});

test('iOS: every screenshot the driver sends is scaled and encoded in one place, and the screen size stays in points', () => {
  const server = read(ios, 'GrpcDriverServer.swift');
  // GetScreenshot, GetRawScreenshot, GetScreenshotAndHierarchy and the stream use the encoder, and no
  // path, these or a new one, encodes a capture itself: observations are compared byte for byte, so
  // two paths that sent different sizes would never match.
  const encoded = server.match(/ScreenshotEncoder\.jpegData\(from: /g) ?? [];
  assert.ok(encoded.length >= 4, `${encoded.length} of the screenshot paths use ScreenshotEncoder`);
  assert.doesNotMatch(server, /\.jpegData\(compressionQuality:/,
    'a screenshot path encodes its capture itself: call ScreenshotEncoder.jpegData(from:quality:), so it follows ScreenshotSize');
  // The reported size is the app's frame (points), never the image's pixels: taps use it.
  assert.doesNotMatch(server, /screen(Width|Height) = Int32\([^)]*(jpeg|image|pixel)/i);
  const scaling = read(ios, 'ScreenshotScaling.swift');
  assert.match(scaling, /context\.cgContext\.interpolationQuality = \.high/);
  assert.match(scaling, /ScreenshotSize\.scaled\(width: width, height: height\)/);
  // The file is compiled into the runner (the project lists its sources one by one).
  assert.match(read(root, 'drivers/ios/apollo-ios.xcodeproj/project.pbxproj'), /ScreenshotScaling\.swift in Sources \*\/,/);
});

test('iOS: hideKeyboard never taps Return/Done or drags the app', () => {
  const actions = read(ios, 'ApolloActions.swift');
  const body = actions.slice(actions.indexOf('static func hideKeyboard'), actions.indexOf('static func openDeepLink'));
  assert.doesNotMatch(body, /"Return"|"return"|"Done"/);
  assert.doesNotMatch(body, /thenDragTo/);
  assert.match(body, /return \(false,/);
});

test('proto: DriverInfoResponse.device_id and the token contract are documented', () => {
  const proto = read(root, 'proto/apollo/driver.proto');
  assert.match(proto, /string device_id = 8;/);
  assert.match(proto, /x-apollo-token/);
});

test('Android: the driver implements every DriverService RPC (Swipe was missing: UNIMPLEMENTED)', () => {
  const proto = readFileSync(join(root, 'proto/apollo/driver.proto'), 'utf8');
  const service = /service DriverService \{([\s\S]*?)\n\}/.exec(proto)?.[1] ?? '';
  const rpcs = [...service.matchAll(/^\s*rpc (\w+)\(/gm)].map((m) => m[1]!);
  assert.ok(rpcs.includes('Swipe'), 'parsed the service');
  const impl = read(android, 'grpc/DriverServiceImpl.kt');
  const lower = (name: string) => name[0]!.toLowerCase() + name.slice(1);
  const missing = rpcs.filter((rpc) => !new RegExp(`override fun ${lower(rpc)}\\(`).test(impl));
  assert.deepEqual(missing, []);
});

test('Android: screenshots retry a null UiAutomation.takeScreenshot() ("Failed to capture screenshot")', () => {
  const actions = read(android, 'action/DeviceActions.kt');
  assert.match(actions, /(?:private|internal) fun takeScreenshotWithRetry\(\): Bitmap\?/);
  assert.doesNotMatch(actions, /uiAutomation\.takeScreenshot\(\) \?: return null/);
});

test('Android: typing and erasing inject keys, never one shell `input` process per call (a few hundred ms each)', () => {
  const actions = read(android, 'action/DeviceActions.kt');
  assert.doesNotMatch(actions, /executeShellCommand\("input (text|keyevent)/);
  assert.match(actions, /uiAutomation\.injectInputEvent\(timed, i == events\.lastIndex\)/, 'only the last key waits for dispatch');
  assert.match(actions, /injectKeys\(keyPress\(KeyEvent\.KEYCODE_PASTE\)\)/);
  assert.doesNotMatch(actions, /pressKeyCode\(KeyEvent\.KEYCODE_(DEL|PASTE)\)/, 'pressKeyCode waits for idle after every key');
});

test('Android: ObserveWhenStable settles on the device with a tolerant frame compare and is advertised', () => {
  const observer = read(android, 'action/StableObserver.kt');
  assert.match(observer, /uiAutomation\.waitForIdle\(idleMs, timeoutMs\)/);
  assert.match(observer, /SettledRead\(DeviceScreen\(/, 'the tree is read between two matching frames (SettledReadTest.kt)');
  assert.match(observer, /abs\(a\[i\] - b\[i\]\) > CELL_THRESHOLD/);
  assert.match(observer, /maxQuietWaitMs = min\(maxWaitMs, /, 'a read waits for a quiet screen no longer than the cap leaves');
  assert.match(read(android, 'grpc/DriverState.kt'), /"observe_when_stable"/);
});

test("Android: no source sets UiAutomator's idle timeout, one for the whole process", () => {
  // Two settle waits at once each set it around their own reads, and could get each other's limit.
  const src = join(root, 'drivers/android/app/src');
  const sources = readdirSync(src, { recursive: true, encoding: 'utf8' }).filter((f) => f.endsWith('.kt'));
  assert.ok(sources.some((f) => f.endsWith('StableObserver.kt')), 'found the driver sources');
  assert.deepEqual(sources.filter((f) => /setWaitForIdleTimeout|waitForIdleTimeout\s*=[^=]/.test(read(src, f))), []);
});

test('iOS: ObserveWhenStable settles on the device (tolerant thumbnails) and is advertised; overlays probed in one query', () => {
  const server = read(ios, 'GrpcDriverServer.swift');
  assert.match(server, /func observeWhenStable[\s\S]{0,2500}StableScreen\.same\(p, t\)/);
  assert.match(server, /"observe_when_stable"\]/);
  assert.doesNotMatch(server, /RPCError\(code: \.unimplemented, message: "ObserveWhenStable/);
  assert.match(read(ios, 'Utils.swift'), /abs\(Int\(a\[i\]\) - Int\(b\[i\]\)\) > cellThreshold/);
  const manager = read(ios, 'Managers/XCViewHierarchyManager.swift');
  assert.match(manager, /if springboardHasOverlay\(\) \{/);
});

test('Android: injected touches are a finger (TOOL_TYPE_FINGER), not an unknown tool (long press in Files)', () => {
  const actions = read(android, 'action/ApolloActions.kt');
  assert.match(actions, /private fun singleTouch[\s\S]{0,400}toolType = MotionEvent\.TOOL_TYPE_FINGER/);
  assert.doesNotMatch(actions, /MotionEvent\.obtain\(downTime, now\(\), action, x, y, 0\)/);
});

test('both drivers make the taps of a repeat themselves, a short gap apart, and advertise it', () => {
  assert.match(read(android, 'grpc/DriverState.kt'), /"tap_repeat"/);
  assert.equal(read(android, 'grpc/DriverServiceImpl.kt').match(/tap\([^\n]*, request\.repeat, request\.delay\)/g)?.length, 2, 'tap and tapPercent');
  assert.match(read(android, 'action/DeviceActions.kt'), /TAP_GAP_MS = 80L[\s\S]*SystemClock\.sleep\(if \(delayMs > 0\)[\s\S]{0,100}uiDevice\.clickNoSync\(x, y\)/);
  const server = read(ios, 'GrpcDriverServer.swift');
  assert.match(server, /"tap_repeat",/);
  assert.equal(server.match(/performTapSync\(x: x, y: y, repeats: request\.repeat, delayMs: request\.delay\)/g)?.length, 2, 'tap and tapPercent');
  // One record with a path for each tap; only a named delay splits them, since XCTest drops idle time between paths.
  assert.match(server, /let records = delayMs > 0 \? count : 1/);
  // Later than the lift before it: at the lift, XCTest adds a zero-length touch and no double tap is seen.
  assert.match(server, /offset: TimeInterval\(tap\) \* \(touch \+ 0\.08\)/);
});

test('iOS: input_text clear removes the old text before typing, and erase_text without a count clears the field', () => {
  const server = read(ios, 'GrpcDriverServer.swift');
  assert.match(server, /if request\.shouldEraseText \{[\s\S]{0,200}clearFocusedField\(\)[\s\S]{0,100}if !erased\.0 \{ return erased \}/);
  assert.match(server, /guard request\.hasCount && request\.count > 0 else \{ return clearFocusedField\(\) \}/);
  assert.doesNotMatch(server, /Int\(request\.count\) : 100/);
  // Select all then delete, so the cursor position does not matter; an empty field is checked for.
  assert.match(server, /performShortcutSync\("a", modifiers: \.command\)/);
  assert.match(server, /cannot clear: the field still holds/);
  // Only a value of "" is taken as empty without deleting: typed text can equal the placeholder.
  assert.match(server, /if before\.value == "" \{ return \(true, ""\) \}/);
  // The field is waited for, and one that went away fails instead of reading as empty.
  assert.match(server, /element\.waitForExistence\(timeout: 2\)/);
  assert.match(server, /guard let snapshot = field\(\) else \{ return nil \}/);
});

test('iOS: input_text is typed through the check, and what the keyboard covers is marked', () => {
  assert.match(read(ios, 'GrpcDriverServer.swift'), /return noted\(typeCheckedSync\(request\.value\), taker\)/);
  assert.match(read(ios, 'Managers/XCViewHierarchyManager.swift'), /markCoveredByKeyboard\(&flattenedHierarchy, screenSize: screenSize\)/);
});

test('iOS: a text with a line break is never typed again', () => {
  const server = read(ios, 'GrpcDriverServer.swift');
  const erase = server.indexOf('let erased = before.isEmpty');
  const lineBreak = server.indexOf('if text.contains(where: \\.isNewline) {');
  assert.ok(lineBreak > 0 && lineBreak < erase, 'the line break rule comes before anything is deleted');
  const taken = server.indexOf('if result.startTaken {');
  assert.ok(taken > 0 && taken < erase, 'so does the rule for a field that may have taken the start');
  assert.match(server, /value\.replacingOccurrences\(of: "\\r\\n", with: "\\n"\)/, 'CR LF is one return');
});

test('iOS: a screen too deep for one snapshot is read in pieces and acted on, and no XCTest failure ends the runner', () => {
  // The test is the server: a failure XCTest records for it must not stop it.
  const runner = read(ios, 'ApolloDriverTest.swift');
  const record = /override func record\(_ issue: XCTIssue\) \{[\s\S]*?\n {4}}/.exec(runner)?.[0] ?? '';
  assert.equal(record.match(/super\.record/g)?.length, 1);
  assert.match(record, /if ApolloActions\.opening \{ super\.record\(issue\) \}/, 'recorded failures are logged, passed on only from a launch or switch');
  const manager = read(ios, 'Managers/XCViewHierarchyManager.swift');
  assert.match(manager, /catch let error \{\s*if let reading = DeepSnapshot\.read\(app\) \{/);
  assert.match(read(ios, 'XCView Models/XCViewElement.swift'), /below\[index\]\.parentUUID = id/, 'a piece keeps its parent');
  // Gestures need no element (XCTest never stops looking for one it cannot find), nor does the screen size.
  const server = read(ios, 'GrpcDriverServer.swift');
  for (const source of [server, read(ios, 'ApolloActions.swift')]) assert.doesNotMatch(source, /coordinate\(withNormalizedOffset/);
  assert.equal(server.match(/await performTouches\(/g)?.length, 3, 'swipe, drag and long press');
  // XCTest takes a touch where the screen has it: in an app drawn turned, the tree's points are not there.
  assert.match(server, /let point = screenPoint\(/, 'a tap');
  assert.match(server, /let start = screenPoint\(inside\(from\), of: app\), end = screenPoint\(inside\(to\), of: app\)/);
  assert.match(server, /settleMs: 0, intoScreen: true\)/, 'a swipe to the edge of the screen is still made');
  assert.doesNotMatch(server, /(screenSize = app|springboardApplication\))\.frame\.size/);
  // What still goes through an element says why it cannot, before touching one.
  assert.match(server, /canFindElements\(in: app\) else \{ return ApolloActions\.backByTouch\(in: app\) \}/);
  assert.match(read(ios, 'ApolloActions.swift'), /canFindElements\(in: app\) else \{ return dismissKeyboardByTouch\(in: app\) \}/);
});

test('iOS: the screen size needs no element where the private snapshot request is missing', () => {
  // A frame of zero would filter every element out, so a screen too deep for one snapshot read empty.
  const manager = read(ios, 'Managers/XCViewHierarchyManager.swift');
  assert.match(manager, /DeepSnapshot\.frame\(of: app\)\?\.size \?\? wholeScreenSize\(\)/);
  assert.match(manager, /func wholeScreenSize\(\) -> CGSize \{\s*let size: CGSize = XCUIScreen\.main\.screenshot\(\)\.image\.size\s*return CGSize\(width: size\.width\.rounded\(\), height: size\.height\.rounded\(\)\)/);
});

test('iOS: a call XCTest fails without throwing is answered as a failure', () => {
  // XCTest records such a failure and returns, and the runner no longer ends on it: each call says so itself.
  assert.match(read(ios, 'ApolloDriverTest.swift'), /override func record\(_ issue: XCTIssue\) \{\s*ApolloActions\.lastIssue = issue\.compactDescription/);
  const actions = read(ios, 'ApolloActions.swift');
  const server = read(ios, 'GrpcDriverServer.swift');
  const lines = `${actions}\n${server}`.split('\n').filter((line) => !/^\s*\/\//.test(line));
  const calls = [/backButton\.tap\(\)/, /press\(\.home\)/, /app\.launch\(\)/, /app\.activate\(\)/, /system\.open\(url\)/, /\.pinch\(withScale:/, /XCUIDevice\.shared\.appearance = /, /XCUIDevice\.shared\.location = /];
  for (const call of calls) {
    const made = lines.filter((line) => call.test(line));
    assert.ok(made.length > 0, `${call} is still made`);
    for (const line of made) assert.match(line, /failure\((of|opening): \{/, line.trim());
  }
  // XCTest waits for ever for an app it could not launch or switch to: there the failure ends the runner.
  assert.match(server, /failure\(opening: \{ app\.launch\(\) \}\)/);
  assert.match(server, /failure\(opening: \{ app\.activate\(\) \}\)/);
  assert.match(actions, /opening = true\s*defer \{ opening = false \}\s*return failure\(of: call\)/);
  assert.match(server, /failure\(of: \{ device\.orientation = target \}\)/, 'rotate');
  // A keyboard XCTest could not be asked about is not "no keyboard".
  assert.match(actions, /failure\(of: \{ up = keyboard\.exists \}\)\s*if !up && unanswered == nil/);
  assert.match(actions, /return pinchByTouches\(around: center/, 'no element to pinch on a screen too deep');
  assert.match(server, /actionResponse\(result\.0, "Pinch"\)\s*if !result\.1\.isEmpty \{ response\.message = result\.1 \}/);
});

test('iOS: Return and Delete are typed as text is, which waits and can fail', () => {
  const server = read(ios, 'GrpcDriverServer.swift');
  assert.match(server, /case "enter", "return":\s*success = performEnterTextSync\(text: "\\n"\)\s*if !success \{ message = /);
  assert.match(server, /case "delete", "backspace":\s*\(success, message\) = performDeleteSync\(count: 1\)/);
});

test('iOS: keys are refused only where there is a field to tap, and nothing is seen to take them', () => {
  const server = read(ios, 'GrpcDriverServer.swift');
  assert.match(server, /\["enter", "return", "delete", "backspace"\]\.contains\(key\) \? keyTaker\(\) : \.possible\s*if taker == \.untapped \{ return \(false, noFieldHasTheKeyboard\) \}/);
  assert.match(server, /let noFieldHasTheKeyboard = "no field has the keyboard/);
  // Text and a counted erase go the same way; clearing the whole field already says there is none.
  assert.match(server, /let taker: KeyTaker = !clearsAll && sendsKeys \? keyTaker\(\) : \.possible\s*if taker == \.untapped \{ return \(false, noFieldHasTheKeyboard\) \}/);
  assert.match(server, /return noted\(typeCheckedSync\(request\.value\), taker\)/);
  assert.match(server, /if taker == \.untapped \{ return \(false, noFieldHasTheKeyboard\) \}\s*return noted\(performDeleteSync\(count: Int\(request\.count\)\), taker\)/);
  // Success said of keys nothing was seen to take says so, in the words the adapter knows it by.
  const said = /let nothingSeenToTakeKeys = "([^"]+)"/.exec(server)?.[1];
  assert.ok(said);
  assert.equal(said, /const IOS_UNSEEN_NOTE = '([^']+)';/.exec(read(root, 'packages/devices/src/core/base-driver.ts'))?.[1]);
  assert.match(server, /taker == \.unseen && result\.0 && result\.1\.isEmpty \? \(true, nothingSeenToTakeKeys\) : result/);
  const rule = /func keyTaker\(\) -> KeyTaker \{([\s\S]*?)\n\}/.exec(server)?.[1] ?? '';
  // On a screen read in pieces nothing is certain, and asking XCTest costs seconds a query.
  assert.match(rule, /func say\([\s\S]*?\n {4}\}\s*(?:\/\/[^\n]*\n\s*)*if XCViewHierarchyManager\.readInPieces \{ return say\(\.possible,/);
  // With no app seen in front it is judged as the home screen, not passed as taken.
  assert.match(rule, /let front: \(id: String, app: XCUIApplication\) = XCViewHierarchyManager\.foreground\(XCViewHierarchyManager\.availableAppIds\)\s*\?\? \(XCViewHierarchyManager\.springboardBundleId, XCViewHierarchyManager\.springboardApplication\)/);
  // SpringBoard in front: nothing is refused there, and keys nothing is seen to take say so, but not on
  // the home screen's search, an app of its own with the keyboard.
  assert.match(rule, /waitForExistence[\s\S]*if springboard \{ return homeSearchHasKeyboard\(\) \? say\(\.possible, [^)]*\) : say\(\.unseen, [^)]*\) \}[\s\S]*app\.textFields/);
  assert.match(server, /XCUIApplication\(bundleIdentifier: "com\.apple\.Spotlight"\)/);
  assert.match(rule, /hasKeyboardFocus == true/);
  assert.match(rule, /guard \(try\? app\.snapshot\(\)\) != nil else \{ return say\(\.possible,/);
  assert.match(rule, /field\.waitForExistence\(timeout: 2\) \|\| keyboard\.exists \{ return say\(\.possible,[\s\S]*?springboardApplication\.keyboards\.firstMatch\.exists \{ return say\(\.possible,/);
  // A hidden input is not in the tree: without a field to tap, nothing is certain.
  assert.match(rule, /\[app\.textFields, app\.secureTextFields, app\.searchFields\]/);
  assert.match(rule, /return say\(toTap \? \.untapped : \.unseen,/);
});

test('iOS: Home returns once the app that was in front has left', () => {
  const server = read(ios, 'GrpcDriverServer.swift');
  const home = server.slice(server.indexOf('private func pressHome()'), server.indexOf('private func homeSearchHasKeyboard()'));
  assert.match(home, /press\(\.home\)[\s\S]*while front\.app\.state == \.runningForeground && Date\(\) < deadline/);
  // Both ways to press it, and no other press that answers at once.
  assert.equal(server.match(/pressHome\(\)/g)?.length, 3);
  assert.equal(server.match(/press\(\.home\)/g)?.length, 1);
});

test('iOS: what a restart of the runner must not lose is kept for its session', () => {
  const actions = read(ios, 'ApolloActions.swift');
  for (const name of ['locale', 'appearance', 'orientation']) assert.match(actions, new RegExp(`set \\{ session\\["${name}"\\] = `), name);
  assert.match(read(ios, 'ApolloDriverTest.swift'), /ApolloActions\.session = SessionState\(token: token, stored: UserDefaults/);
  assert.match(read(root, 'drivers/ios/apollo-ios.xcodeproj/project.pbxproj'), /SessionState\.swift in Sources/);
});

test("iOS: the runner accepts the host's keepalive pings, or a quiet call loses its connection", () => {
  const every = Number(/'grpc\.keepalive_time_ms': ([\d_]+)/.exec(read(root, 'packages/devices/src/grpc/client.ts'))?.[1]?.replaceAll('_', ''));
  const allowed = Number(/minPingIntervalWithoutCalls = \.seconds\((\d+)\)/.exec(read(ios, 'GrpcDriverServer.swift'))?.[1]);
  assert.ok(allowed * 1000 <= every, `the host pings every ${every} ms, the runner allows one every ${allowed} s`);
});

test('iOS: back taps a navigation back button, never whichever button is first', () => {
  const server = read(ios, 'GrpcDriverServer.swift');
  assert.doesNotMatch(server, /navigationBars\.buttons\.element\(boundBy: 0\)/);
  assert.match(server, /DeepControls\.isBackButton\(identifier: button\.identifier, label: button\.label, frame: frame, bar: edge\)/);
});

test('iOS: UNSPECIFIED puts back the orientation and appearance from before the first change', () => {
  const server = read(ios, 'GrpcDriverServer.swift');
  assert.match(server, /target = ApolloActions\.orientationBefore/);
  assert.match(server, /request\.appearance == \.unspecified\s*\n\s*\? ApolloActions\.restoreAppearance\(\)/);
  assert.match(read(ios, 'ApolloActions.swift'), /if appearanceBefore == nil \{ appearanceBefore = XCUIDevice\.shared\.appearance \}/);
});

test('Android: set_locale borrows the permissions that changing the system configuration needs', () => {
  assert.match(read(android, 'action/ApolloActions.kt'),
    /adoptShellPermissionIdentity\("android\.permission\.CHANGE_CONFIGURATION", "android\.permission\.WRITE_SETTINGS"\)/);
});

test('Android: every Home key and every injected gesture or key goes through AppSwitchGuard', () => {
  const actions = read(android, 'action/DeviceActions.kt');
  const gestures = read(android, 'action/ApolloActions.kt');
  assert.doesNotMatch(actions, /uiDevice\.press(KeyCode|Home|Back)\(/, 'DeviceActions presses keys through ApolloActions.pressKeyCode');
  for (const name of ['longPress', 'swipe', 'drag', 'pinch']) {
    const body = new RegExp(`fun ${name}\\([\\s\\S]*?\\n    }`).exec(gestures)?.[0] ?? '';
    const guard = body.indexOf('appSwitchGuard.beforeInput(');
    assert.ok(guard > 0 && guard < body.indexOf('inject('), `${name} waits before its first event`);
  }
});

test('the protocol declares no clipboard call: no driver implements one', () => {
  for (const [file, pattern] of [
    [read(root, 'proto/apollo/driver.proto'), /CopyText|PasteText/],
    [read(android, 'grpc/DriverServiceImpl.kt'), /CopyTextRequest|PasteTextRequest/],
    [read(ios, 'GrpcDriverServer.swift'), /APCopyTextRequest|APPasteTextRequest/],
    // The drivers' JSON action models.
    [read(android, 'data/ActionRequest.kt'), /CopyText|PasteText|COPY_TEXT|PASTE_TEXT/],
    [read(ios, 'XCTest Models/ActionRequest.swift'), /CopyText|PasteText/i],
  ] as const) assert.doesNotMatch(file, pattern);
});

test('iOS: a screen too deep for queries is acted on and typed into from the tree read in pieces', () => {
  assert.match(read(root, 'drivers/ios/apollo-ios.xcodeproj/project.pbxproj'), /DeepControls\.swift in Sources/);
  const server = read(ios, 'GrpcDriverServer.swift');
  // The focused field: by a query, else as the tree read in pieces has it.
  assert.match(server, /DeepSnapshot\.focused\(inPiece: piece\) \?\? DeepSnapshot\.read\(app\)\?\.focused/, 'the piece that held it, else the whole screen');
  assert.match(server, /guard let current = focusedElement\(in: app, nothingSeen: &nothingSeen\), let snapshot = current\(\)/);
  // Nothing focused there and no keyboard, seen in a whole read: the keys sent say so.
  assert.match(server, /reading\.complete \{\s*nothingSeen = !XCViewHierarchyManager\.holds\(reading\.tree, \.keyboard\)/);
  assert.match(server, /return \(true, said\.isEmpty && nothingSeen && !left\.isEmpty \? nothingSeenToTakeKeys : said\)/);
  const actions = read(ios, 'ApolloActions.swift');
  // A keyboard not in a tree that holds only part of the screen is not "no keyboard".
  assert.match(actions, /guard DeepControls\.hasKeyboard\(tree\) else \{ return reading\.complete \? \(true, ""\) : \(false, cannotTell\) \}/);
  assert.match(actions, /static func backByTouch[\s\S]{0,200}springboardHasOverlay\(\)/, 'a system alert would take the touch');
  assert.match(actions, /func pinchByTouches[\s\S]{0,200}springboardHasOverlay\(\)/, 'or both fingers');
  // A read that holds part of the screen cannot say the keyboard is still up, nor that it is gone.
  assert.match(actions, /return now\.complete \? \(true, ""\) : \(false, "cannot tell whether the keyboard was dismissed/);
});

test('iOS: what can be checked of a text with a tab or a line break is, and a field left as it was is said so', () => {
  const server = read(ios, 'GrpcDriverServer.swift');
  // Where a stretch ends is TypedText.endsCheck, which the Swift unit tests cover (ios-typed-text.test.ts).
  assert.match(server, /let end = left\.firstIndex \{ TypedText\.endsCheck\(\$0, multiline: multiline\) \} \?\? left\.endIndex/);
  assert.match(server, /let typed = typeChecked\(String\(left\[\.\.<end\]\), into: field\)/);
  // The keys that move on go by themselves, and the keyboard is given time to move before the next stretch.
  assert.match(server, /performEnterTextSync\(text: String\(left\[\.\.<next\]\)\)[\s\S]{0,200}if !left\.isEmpty \{ waitForFocusToSettle\(in: app\) \}/);
  assert.match(server, /return \(true, unchanged \? "the field reads as it did before typing" : ""\)/);
});

test('iOS: a toolbar button inside a wrapper of no size is listed, and a hidden input is not told to be tapped', () => {
  const manager = read(ios, 'Managers/XCViewHierarchyManager.swift');
  assert.match(manager, /let bar = inBar \|\| hierarchy\.elementType == Int\(XCUIElement\.ElementType\.toolbar\.rawValue\)\s*if filtered && !bar \{\s*return \[\]/);
  assert.match(manager, /return filtered && below\.isEmpty \? \[\] : \[hierarchy\] \+ below/);
  assert.match(read(ios, 'GrpcDriverServer.swift'), /"cannot clear: no field has the keyboard that can be read; tap a field first, or, for an input the app hides, use erase_text with a count"/);
});

test('iOS: a screen read only in part says so, and what queries still reach is read when pieces cannot be', () => {
  assert.match(read(root, 'proto/apollo/driver.proto'), /optional bool hierarchy_truncated = 10;/);
  const server = read(ios, 'GrpcDriverServer.swift');
  assert.equal(server.match(/\.hierarchyTruncated = /g)?.length, 3, 'every reply that carries a hierarchy');
  const manager = read(ios, 'Managers/XCViewHierarchyManager.swift');
  assert.match(manager, /partialRead = !reading\.complete/);
  assert.match(manager, /let parts = reachableParts\(app\)\s*guard !parts\.isEmpty else \{ throw error \}\s*partialRead = true/);
});
