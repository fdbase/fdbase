plugins {
    alias(libs.plugins.fdbase.android.library)
    alias(libs.plugins.fdbase.android.compose)
    alias(libs.plugins.roborazzi)
}

android {
    namespace = "com.fdbase.mobile.core.tone"

    sourceSets {
        getByName("main") {
            kotlin.directories.add("../../contracts/generated")
        }
    }

    testOptions {
        unitTests {
            isIncludeAndroidResources = true
        }
    }
}

dependencies {
    api(projects.core.model)

    testImplementation(libs.junit4)
    testImplementation(libs.robolectric)
    testImplementation(platform(libs.androidx.compose.bom))
    testImplementation(libs.androidx.compose.ui.test.junit4)
    testImplementation(libs.roborazzi)
    testImplementation(libs.roborazzi.compose)
    testImplementation(libs.roborazzi.junit.rule)
    debugImplementation(libs.androidx.compose.ui.test.manifest)
    testRuntimeOnly(libs.junit5.vintage.engine)
}
