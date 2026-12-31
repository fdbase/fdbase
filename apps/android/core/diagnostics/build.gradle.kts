plugins {
    alias(libs.plugins.fdbase.android.library)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "com.fdbase.mobile.core.diagnostics"
}

dependencies {
    api(projects.core.model)
    implementation(projects.core.common)
    implementation(libs.okhttp)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.core)

    testImplementation(libs.okhttp.mockwebserver)
    testImplementation(libs.kotlinx.coroutines.test)
}
