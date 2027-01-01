plugins {
    alias(libs.plugins.fdbase.android.feature)
    alias(libs.plugins.kotlin.serialization)
}

android {
    namespace = "com.fdbase.mobile.feature.memory"
}

dependencies {
    implementation(libs.kotlinx.serialization.json)

    testImplementation(libs.kotlinx.coroutines.test)
}
