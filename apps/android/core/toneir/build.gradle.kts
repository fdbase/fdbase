plugins {
    alias(libs.plugins.fdbase.android.library)
    alias(libs.plugins.fdbase.android.compose)
    alias(libs.plugins.roborazzi)
}

android {
    namespace = "com.fdbase.mobile.core.toneir"

    testOptions {
        unitTests {
            isIncludeAndroidResources = true
        }
    }
}

dependencies {
    api(projects.core.tone)
    api(projects.core.model)
    implementation(projects.core.common)
    implementation(libs.kotlinx.serialization.json)

    testImplementation(libs.junit4)
    testImplementation(libs.robolectric)
    testImplementation(platform(libs.androidx.compose.bom))
    testImplementation(libs.androidx.compose.ui.test.junit4)
    testImplementation(libs.roborazzi)
    testImplementation(libs.roborazzi.compose)
    testImplementation(libs.roborazzi.junit.rule)
    debugImplementation(libs.androidx.compose.ui.test.manifest)
    testRuntimeOnly("org.junit.vintage:junit-vintage-engine")
}
