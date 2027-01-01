plugins {
    alias(libs.plugins.fdbase.android.application)
    alias(libs.plugins.fdbase.android.compose)
    alias(libs.plugins.kotlin.serialization)
    alias(libs.plugins.ksp)
    alias(libs.plugins.hilt)
    alias(libs.plugins.roborazzi)
}

android {
    namespace = "com.fdbase.mobile"

    val resolvedVersionName = file("../VERSION")
        .takeIf { it.isFile }
        ?.readText()
        ?.trim()
        ?.takeIf { it.isNotEmpty() }
        ?: "0.1.0"
    val resolvedVersionCode = providers.gradleProperty("fdbase.versionCode")
        .orElse(providers.environmentVariable("FDBASE_VERSION_CODE"))
        .map { it.trim().toInt() }
        .getOrElse(1)

    defaultConfig {
        applicationId = "com.fdbase.mobile"
        versionCode = resolvedVersionCode
        versionName = resolvedVersionName
        testInstrumentationRunner = "androidx.test.runner.AndroidJUnitRunner"
    }

    buildFeatures {
        buildConfig = true
    }

    flavorDimensions += "distribution"

    productFlavors {
        create("play") {
            dimension = "distribution"
            buildConfigField("String", "DISTRIBUTION_CHANNEL", "\"play\"")
            buildConfigField("String", "PUSH_TRANSPORT", "\"fcm\"")
        }
        create("foss") {
            dimension = "distribution"
            buildConfigField("String", "DISTRIBUTION_CHANNEL", "\"foss\"")
            buildConfigField("String", "PUSH_TRANSPORT", "\"unifiedpush\"")
        }
    }

    val releaseStoreFile = providers.environmentVariable("FDBASE_KEYSTORE_PATH").orNull
        ?.takeIf { it.isNotBlank() }
        ?.let { file(it) }
        ?.takeIf { it.isFile }
    val releaseStorePassword = providers.environmentVariable("FDBASE_KEYSTORE_PASSWORD").orNull
        ?.takeIf { it.isNotBlank() }
    val releaseKeyAlias = providers.environmentVariable("FDBASE_KEY_ALIAS").orNull
        ?.takeIf { it.isNotBlank() }
    val releaseKeyPassword = providers.environmentVariable("FDBASE_KEY_PASSWORD").orNull
        ?.takeIf { it.isNotBlank() }
    val hasReleaseSigning = releaseStoreFile != null &&
        releaseStorePassword != null &&
        releaseKeyAlias != null &&
        releaseKeyPassword != null
    val requireReleaseSigning = providers.gradleProperty("fdbase.requireReleaseSigning").orNull == "true"
    if (requireReleaseSigning && !hasReleaseSigning) {
        error("Release signing is required but FDBASE_KEYSTORE_* is incomplete")
    }

    signingConfigs {
        create("release") {
            if (hasReleaseSigning) {
                storeFile = releaseStoreFile
                storePassword = releaseStorePassword
                keyAlias = releaseKeyAlias
                keyPassword = releaseKeyPassword
            }
        }
    }

    buildTypes {
        getByName("release") {
            if (hasReleaseSigning) {
                signingConfig = signingConfigs.getByName("release")
            }
        }
        create("benchmark") {
            initWith(getByName("release"))
            signingConfig = signingConfigs.getByName("debug")
            matchingFallbacks += listOf("release")
            isDebuggable = false
        }
    }

    packaging {
        resources {
            excludes += "/META-INF/{AL2.0,LGPL2.1}"
        }
    }

    testOptions {
        unitTests {
            isIncludeAndroidResources = true
        }
    }
}

dependencies {
    implementation(projects.core.model)
    implementation(projects.core.common)
    implementation(projects.core.tone)
    implementation(projects.core.toneir)
    implementation(projects.core.security)
    implementation(projects.core.network)
    implementation(projects.core.database)
    implementation(projects.core.diagnostics)
    implementation(projects.core.voicecapture)

    implementation(projects.feature.onboarding)
    implementation(projects.feature.hub)
    implementation(projects.feature.chat)
    implementation(projects.feature.approvals)
    implementation(projects.feature.spaces)
    implementation(projects.feature.settings)
    implementation(projects.feature.voicecapture)
    implementation(projects.feature.kb)
    implementation(projects.feature.tables)
    implementation(projects.feature.calendar)
    implementation(projects.feature.ontology)
    implementation(projects.feature.memory)

    implementation(libs.androidx.core.ktx)
    implementation(libs.androidx.core.splashscreen)
    implementation(libs.androidx.profileinstaller)
    implementation(libs.androidx.activity.compose)
    implementation(libs.androidx.lifecycle.runtime.ktx)
    implementation(libs.androidx.lifecycle.runtime.compose)
    implementation(libs.androidx.lifecycle.process)
    implementation(libs.androidx.lifecycle.viewmodel.navigation3)
    implementation(libs.androidx.navigation3.runtime)
    implementation(libs.androidx.navigation3.ui)
    implementation(libs.hilt.android)
    ksp(libs.hilt.compiler)
    implementation(libs.androidx.hilt.lifecycle.viewmodel.compose)
    implementation(libs.androidx.work.runtime.ktx)
    implementation(libs.androidx.hilt.work)
    ksp(libs.androidx.hilt.compiler)
    implementation(libs.kotlinx.serialization.json)
    implementation(libs.androidx.browser)
    implementation(libs.androidx.biometric)
    implementation(libs.okhttp)
    implementation(libs.kotlinx.collections.immutable)

    testImplementation(libs.kotlinx.coroutines.test)
    testImplementation(libs.turbine)
    testImplementation(libs.junit4)
    testImplementation(libs.robolectric)
    testImplementation(platform(libs.androidx.compose.bom))
    testImplementation(libs.androidx.compose.ui.test.junit4)
    testImplementation(libs.roborazzi)
    testImplementation(libs.roborazzi.compose)
    testImplementation(libs.roborazzi.junit.rule)
    testImplementation(libs.androidx.test.ext.junit)
    testImplementation(libs.androidx.work.testing)
    testImplementation(libs.androidx.room.runtime)
    testImplementation(libs.okhttp.mockwebserver)
    testRuntimeOnly(libs.junit5.vintage.engine)

    androidTestImplementation(platform(libs.androidx.compose.bom))
    androidTestImplementation(libs.androidx.compose.ui.test.junit4)
    androidTestImplementation(libs.androidx.test.ext.junit)
    debugImplementation(libs.androidx.compose.ui.test.manifest)
}
