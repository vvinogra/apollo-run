// Modified by apollo-run: packages and names changed; see drivers/README.md for changes.

import com.google.protobuf.gradle.proto
import java.io.File

plugins {
    id("com.android.application")
    id("org.jetbrains.kotlin.android")
    id("com.google.protobuf")
}

val protocVersion = "3.25.1"
val grpcPluginVersion = "1.62.2"

android {
    namespace = "app.apollo.android"
    compileSdk = 36

    defaultConfig {
        applicationId = "app.apollo.android"
        minSdk = 23
        targetSdk = 34
        versionCode = 3
        versionName = "1.3"

        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildTypes {
        release {
            isMinifyEnabled = false
            proguardFiles(
                getDefaultProguardFile("proguard-android-optimize.txt"), "proguard-rules.pro"
            )
        }
    }
    compileOptions {
        sourceCompatibility = JavaVersion.VERSION_1_8
        targetCompatibility = JavaVersion.VERSION_1_8
    }
    kotlinOptions {
        jvmTarget = "1.8"
    }

    // Defining a custom task to build and install both APKs
    tasks.register("buildBothApks") {
        dependsOn(tasks.named("assembleDebug"))
        dependsOn(tasks.named("assembleDebugAndroidTest"))
    }

    tasks.register("uninstallBothApks") {
        dependsOn(tasks.named("uninstallDebug"))
        dependsOn(tasks.named("uninstallDebugAndroidTest"))
    }

    // Defining a custom task to build and install both APKs
    tasks.register("installBothApks") {
        dependsOn(tasks.named("buildBothApks"))

        doLast {
            // Install both APKs using adb
            val projectDir = project.projectDir
            val separator = File.separator
            val debugAndroidTestApkPath = projectDir.toPath()
                .resolve("build${separator}outputs${separator}apk${separator}androidTest${separator}debug${separator}app-debug-androidTest.apk")
            val debugAndroidApkPath =
                projectDir.toPath().resolve("build${separator}outputs${separator}apk${separator}debug${separator}app-debug.apk")

            // Install both APKs using adb
            exec {
                commandLine("adb", "install", "-r", debugAndroidTestApkPath.toString())
            }
            exec {
                commandLine("adb", "install", "-r", debugAndroidApkPath.toString())
            }
        }
    }
}

protobuf {
    protoc {
        artifact = "com.google.protobuf:protoc:$protocVersion"
    }
    plugins {
        create("grpc") {
            artifact = "io.grpc:protoc-gen-grpc-java:$grpcPluginVersion"
        }
    }
    generateProtoTasks {
        all().forEach { task ->
            task.builtins {
                create("java") {
                    option("lite")
                }
            }
            task.plugins {
                create("grpc") {
                    option("lite")
                }
            }
        }
    }
}

// Gradle checks every download against ../gradle/verification-metadata.xml. protoc, its gRPC plugin
// and aapt2 are a different file on each host, and a build fetches only its own. This task fetches
// all of them, so that a regenerated list passes on every host (drivers/README.md).
val hostTools = configurations.detachedConfiguration(
    *(
        listOf("linux-x86_64", "linux-aarch_64", "osx-x86_64", "osx-aarch_64", "windows-x86_64").flatMap {
            listOf(
                "com.google.protobuf:protoc:$protocVersion:$it@exe",
                "io.grpc:protoc-gen-grpc-java:$grpcPluginVersion:$it@exe",
            )
        } +
            // aapt2 goes with the Android plugin in ../build.gradle.kts.
            listOf("linux", "osx", "windows").map { "com.android.tools.build:aapt2:8.1.4-10154469:$it@jar" }
        ).map { dependencies.create(it) }.toTypedArray()
)

tasks.register("fetchHostTools") {
    val tools: FileCollection = hostTools
    doLast { tools.files }
}

android.sourceSets {
    getByName("main") {
        proto {
            // Resolve the shared protocol from the monorepo root after importing the driver repo.
            srcDir(rootDir.resolve("../..").resolve("proto"))
        }
    }
}

dependencies {
    testImplementation("junit:junit:4.13.2")

    // Keep existing test dependencies (will be removed after full migration)
    androidTestImplementation("com.squareup.okhttp3:okhttp:4.12.0")
    androidTestImplementation("org.java-websocket:Java-WebSocket:1.5.2")

    androidTestImplementation("androidx.test:runner:1.6.2")
    androidTestImplementation("androidx.test.ext:junit:1.2.1")
    androidTestImplementation("androidx.test.espresso:espresso-core:3.6.1")
    androidTestImplementation("androidx.test.uiautomator:uiautomator:2.3.0")
    androidTestImplementation("org.jetbrains.kotlinx:kotlinx-coroutines-android:1.7.3")

    // gRPC dependencies
    implementation("io.grpc:grpc-okhttp:1.62.2")
    implementation("io.grpc:grpc-protobuf-lite:1.62.2")
    implementation("io.grpc:grpc-stub:1.62.2")

    // Add javax.annotation for @Generated annotation used by gRPC
    compileOnly("javax.annotation:javax.annotation-api:1.3.2")

    implementation("com.fasterxml.jackson.core:jackson-core:2.17.1")
    implementation("com.fasterxml.jackson.core:jackson-databind:2.17.1")
    implementation("com.fasterxml.jackson.core:jackson-annotations:2.17.1")
    implementation("com.fasterxml.jackson.module:jackson-module-kotlin:2.17.1")
}
