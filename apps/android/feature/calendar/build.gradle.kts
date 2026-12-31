plugins {
    alias(libs.plugins.fdbase.android.feature)
}

android {
    namespace = "com.fdbase.mobile.feature.calendar"
}

dependencies {
    implementation(projects.core.toneir)
    implementation(projects.core.network)

    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.turbine)
}
