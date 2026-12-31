plugins {
    alias(libs.plugins.fdbase.android.library)
}

android {
    namespace = "com.fdbase.mobile.core.common"
}

dependencies {
    api(projects.core.model)
    implementation(libs.kotlinx.coroutines.core)
    implementation(libs.kotlinx.coroutines.android)

    testImplementation(libs.kotlinx.coroutines.test)
}
