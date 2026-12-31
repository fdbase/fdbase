plugins {
    alias(libs.plugins.fdbase.android.feature)
}

android {
    namespace = "com.fdbase.mobile.feature.approvals"
}

dependencies {
    implementation(projects.core.toneir)
    implementation(projects.core.network)
    implementation(projects.core.security)
    implementation(projects.core.database)

    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.turbine)
}
