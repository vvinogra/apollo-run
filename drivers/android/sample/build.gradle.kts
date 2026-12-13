// Tiny app under test for the on-device CI jobs (.github/workflows/devices.yml).
// Plain framework views, no dependencies: it exists so the driver and the
// `appolo run` end-to-end test have a screen with known text fields, a
// checkbox, a switch and buttons.
plugins {
    id("com.android.application")
}

android {
    namespace = "app.appolo.sample"
    compileSdk = 36

    defaultConfig {
        applicationId = "app.appolo.sample"
        minSdk = 23
        targetSdk = 34
        versionCode = 1
        versionName = "1.0"
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
}
