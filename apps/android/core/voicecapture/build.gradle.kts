plugins {
    alias(libs.plugins.fdbase.android.library)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "com.fdbase.mobile.core.voicecapture"
}

dependencies {
    api(projects.core.model)
    api(projects.core.network)
    implementation(projects.core.common)

    implementation(libs.androidx.core.ktx)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.kotlinx.coroutines.core)
    implementation(libs.kotlinx.coroutines.android)

    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.turbine)
    testImplementation(libs.okhttp.mockwebserver)
}
