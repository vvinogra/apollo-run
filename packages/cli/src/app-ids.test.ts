import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { androidIdsFromGradle, detectAppIds, iosIdsFromPbxproj } from './app-ids.js';
import { main } from './main.js';

class Capture {
  text = '';
  write(s: string): void {
    this.text += s;
  }
}

// The app module of `flutter create` (Kotlin DSL, Flutter 3.29+).
const FLUTTER_GRADLE_KTS = `plugins {
    id("com.android.application")
    id("kotlin-android")
    // The Flutter Gradle Plugin must be applied after the Android and Kotlin Gradle plugins.
    id("dev.flutter.flutter-gradle-plugin")
}

android {
    namespace = "com.example.my_app"
    compileSdk = flutter.compileSdkVersion

    defaultConfig {
        // TODO: Specify your own unique Application ID (https://developer.android.com/studio/build/application-id.html).
        applicationId = "com.example.my_app"
        minSdk = flutter.minSdkVersion
        versionCode = flutter.versionCode
    }

    buildTypes {
        release {
            signingConfig = signingConfigs.getByName("debug")
        }
    }
}

flutter {
    source = "../.."
}
`;

// The app module of a React Native project (Groovy).
const RN_GRADLE = `apply plugin: "com.android.application"
apply plugin: "org.jetbrains.kotlin.android"
apply plugin: "com.facebook.react"

android {
    ndkVersion rootProject.ext.ndkVersion
    namespace "com.awesomeproject"
    defaultConfig {
        applicationId "com.awesomeproject"
        minSdkVersion rootProject.ext.minSdkVersion
        versionName "1.0"
    }
    buildTypes {
        debug {
            signingConfig signingConfigs.debug
        }
        release {
            minifyEnabled enableProguardInReleaseBuilds
        }
    }
}
`;

const FLAVORS_GRADLE = `plugins { id 'com.android.application' }
android {
    namespace 'com.acme.shop'
    defaultConfig { applicationId 'com.acme.shop' }
    flavorDimensions "env"
    productFlavors {
        dev { dimension "env"; applicationIdSuffix ".dev" }
        prod { dimension "env" }
    }
    buildTypes { debug { applicationIdSuffix ".debug" } }
}
`;

const PBXPROJ = `
		97C147061CF9000F007C117D /* Debug */ = {
			buildSettings = {
				PRODUCT_BUNDLE_IDENTIFIER = com.example.myApp;
				PRODUCT_NAME = "$(TARGET_NAME)";
			};
		};
		331C8088294A63A400263BE5 /* Debug */ = {
			buildSettings = {
				PRODUCT_BUNDLE_IDENTIFIER = com.example.myApp.RunnerTests;
			};
		};
		AA /* Release */ = {
			buildSettings = {
				PRODUCT_BUNDLE_IDENTIFIER = "com.example.myApp.widget";
			};
		};
		BB = { buildSettings = { PRODUCT_BUNDLE_IDENTIFIER = "org.reactjs.native.example.$(PRODUCT_NAME:rfc1034identifier)"; }; };
`;

test('Gradle: Flutter (Kotlin DSL), React Native (Groovy), flavors and a debug suffix', () => {
  assert.deepEqual(androidIdsFromGradle(FLUTTER_GRADLE_KTS, 'android/app/build.gradle.kts'), [{ id: 'com.example.my_app', source: 'android/app/build.gradle.kts' }]);
  assert.deepEqual(androidIdsFromGradle(RN_GRADLE, 'android/app/build.gradle').map((c) => c.id), ['com.awesomeproject']);
  assert.deepEqual(androidIdsFromGradle(FLAVORS_GRADLE, 'app/build.gradle'), [
    { id: 'com.acme.shop.dev', source: 'app/build.gradle (flavor dev)' },
    { id: 'com.acme.shop', source: 'app/build.gradle (flavor prod)' },
    { id: 'com.acme.shop.dev.debug', source: 'app/build.gradle (flavor dev, debug build)' },
    { id: 'com.acme.shop.debug', source: 'app/build.gradle (flavor prod, debug build)' },
  ]);
  // A library module is not the app; a commented-out id is not read.
  assert.deepEqual(androidIdsFromGradle("plugins { id 'com.android.library' }\nandroid { namespace 'com.acme.lib' }\n", 'lib/build.gradle'), []);
  assert.deepEqual(androidIdsFromGradle('apply plugin: "com.android.application"\nandroid { defaultConfig {\n// applicationId "com.old"\napplicationId "com.new.app"\n} }\n', 'x').map((c) => c.id), ['com.new.app']);
});

test('Xcode: the app target only, not its tests, extensions or unresolved build variables', () => {
  assert.deepEqual(iosIdsFromPbxproj(PBXPROJ, 'ios/Runner.xcodeproj'), [{ id: 'com.example.myApp', source: 'ios/Runner.xcodeproj' }]);
});

function project(t: { after(fn: () => void): void }, files: Record<string, string>): string {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), 'apollo-appids-')));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [rel, text] of Object.entries(files)) {
    mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    writeFileSync(path.join(root, rel), text);
  }
  return root;
}

test('detectAppIds finds the Flutter and React Native layouts, and skips node_modules and Pods', async (t) => {
  const flutter = project(t, {
    'android/app/build.gradle.kts': FLUTTER_GRADLE_KTS,
    'android/build.gradle.kts': 'allprojects { repositories { google() } }\n',
    'ios/Runner.xcodeproj/project.pbxproj': PBXPROJ,
    'ios/Pods/Pods.xcodeproj/project.pbxproj': 'PRODUCT_BUNDLE_IDENTIFIER = org.cocoapods.Lib;\n',
  });
  const f = await detectAppIds(flutter);
  assert.deepEqual(f.android.map((c) => c.id), ['com.example.my_app']);
  assert.deepEqual(f.ios, [{ id: 'com.example.myApp', source: 'ios/Runner.xcodeproj' }]);

  const rn = project(t, {
    'android/app/build.gradle': RN_GRADLE,
    'ios/AwesomeProject.xcodeproj/project.pbxproj': 'PRODUCT_BUNDLE_IDENTIFIER = com.awesomeproject.ios;\nPRODUCT_BUNDLE_IDENTIFIER = "org.reactjs.native.example.$(PRODUCT_NAME:rfc1034identifier)";\n',
    'node_modules/some-lib/android/build.gradle': "apply plugin: 'com.android.application'\nandroid { defaultConfig { applicationId 'com.nope' } }\n",
  });
  const r = await detectAppIds(rn);
  assert.deepEqual(r.android.map((c) => c.id), ['com.awesomeproject']);
  assert.deepEqual(r.ios.map((c) => c.id), ['com.awesomeproject.ios']);

  assert.deepEqual(await detectAppIds(project(t, { 'README.md': 'hi' })), { android: [], ios: [] });
});

test('init uses the ids it finds, asks when there are several, and the flags win', async (t) => {
  const root = project(t, { 'android/app/build.gradle': FLAVORS_GRADLE, 'ios/Runner.xcodeproj/project.pbxproj': PBXPROJ });
  const home = project(t, {});
  const stdout = new Capture();
  const stderr = new Capture();
  const asked: string[] = [];
  const code = await main(['init'], {
    cwd: root, home, env: {}, userConfigPath: path.join(home, 'config.yaml'), stdout, stderr,
    chooseAppId: async (platform, candidates) => { asked.push(`${platform}:${candidates.length}`); return 1; },
  });
  assert.equal(code, 0, stderr.text);
  assert.deepEqual(asked, ['android:4'], 'one iOS id: no question');
  const env = readFileSync(path.join(root, '.apollo', 'env', 'dev.yaml'), 'utf8');
  assert.match(env, /^ {2}android: com\.acme\.shop$/m);
  assert.match(env, /^ {2}ios: com\.example\.myApp$/m);
  assert.match(stdout.text, /android app id: com\.acme\.shop \(from android\/app\/build\.gradle \(flavor prod\)\)/);
  assert.doesNotMatch(stdout.text, /Put your app's id/);

  // No terminal to ask on: the first, with the others listed. --ios wins over what is found.
  const again = project(t, { 'android/app/build.gradle': FLAVORS_GRADLE, 'ios/Runner.xcodeproj/project.pbxproj': PBXPROJ });
  const out2 = new Capture();
  assert.equal(await main(['init', '--ios', 'com.mine.app'], { cwd: again, home, env: {}, userConfigPath: path.join(home, 'config.yaml'), stdout: out2, stderr }), 0);
  const env2 = readFileSync(path.join(again, '.apollo', 'env', 'dev.yaml'), 'utf8');
  assert.match(env2, /^ {2}android: com\.acme\.shop\.dev$/m);
  assert.match(env2, /^ {2}ios: com\.mine\.app$/m);
  assert.match(out2.text, /found 4 android app ids, using the first \(pass --android to pick another\)/);
});
