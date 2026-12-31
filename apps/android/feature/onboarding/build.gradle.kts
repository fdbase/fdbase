plugins {
    alias(libs.plugins.fdbase.android.feature)
}

android {
    namespace = "com.fdbase.mobile.feature.onboarding"
}

dependencies {
    implementation(projects.core.toneir)
    implementation(projects.core.network)
    implementation(projects.core.security)
    implementation(projects.core.database)
    implementation(projects.core.diagnostics)

    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.camera.core)
    implementation(libs.androidx.camera.camera2)
    implementation(libs.androidx.camera.lifecycle)
    implementation(libs.androidx.camera.view)
    implementation(libs.zxing.core)

    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.turbine)
}
