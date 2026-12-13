// Derived from finalrun-agent (https://github.com/final-run/finalrun-agent), Apache-2.0.
// Modified by appolo-run: renamed from finalrun to appolo; see drivers/README.md for changes.

pluginManagement {
    repositories {
        google()
        mavenCentral()
        gradlePluginPortal()
    }
}
dependencyResolutionManagement {
    repositoriesMode.set(RepositoriesMode.FAIL_ON_PROJECT_REPOS)
    repositories {
        google()
        mavenCentral()
    }
}

rootProject.name = "appolo-android"
include(":app")
include(":sample")
