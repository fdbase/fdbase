package com.fdbase.mobile

import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File

/**
 * Enforces TONE-ANDROID-012 and the immutable Android architecture constitution
 * (docs/ANDROID_CONSTITUTION.md §3):
 * - :core:model remains pure Kotlin JVM with zero android.* / androidx.* imports
 * - :feature:* modules never import or depend on other :feature:* modules
 * - :core:security exclusively owns Tink, Android Keystore, and X509TrustManager APIs
 * - ViewModels NEVER expose public MutableStateFlow or MutableSharedFlow
 * - Strict DAG boundaries for :core:tone and :core:toneir
 * - Manifest & network security baseline invariants
 */
class ArchitectureConstitutionTest {
    private val androidRoot: File by lazy { locateAndroidRoot() }

    @Test
    fun `TONE-ANDROID-012 core-model MUST remain pure Kotlin JVM with zero android or androidx imports`() {
        val modelMainDir = File(androidRoot, "core/model/src/main")
        val ktFiles = collectKotlinFiles(modelMainDir)
        assertTrue(ktFiles.isNotEmpty(), "Expected Kotlin files in :core:model")

        val violations = mutableListOf<String>()
        for (file in ktFiles) {
            for ((index, line) in file.readLines().withIndex()) {
                val trimmed = line.trim()
                if (trimmed.startsWith("import android.") || trimmed.startsWith("import androidx.")) {
                    violations.add("${rel(file)}:${index + 1} -> $trimmed")
                }
            }
        }

        val buildFile = File(androidRoot, "core/model/build.gradle.kts").readText()
        if (!buildFile.contains("fdbase.kotlin.jvm") && !buildFile.contains("kotlin.jvm")) {
            violations.add("core/model/build.gradle.kts must apply pure Kotlin JVM plugin")
        }

        assertTrue(violations.isEmpty(), "Pure JVM violations in :core:model:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-012 feature modules MUST NOT import or depend on other feature modules`() {
        val featureRoot = File(androidRoot, "feature")
        val featureDirs = featureRoot.listFiles()?.filter { it.isDirectory }.orEmpty()
        assertTrue(featureDirs.isNotEmpty(), "Expected feature modules under feature/")

        val violations = mutableListOf<String>()
        val featureDepRegex = Regex("""projects\.feature\.(\w+)|project\(["']:feature:([^"']+)["']\)""")

        for (dir in featureDirs) {
            val ownFeature = dir.name
            for (file in collectKotlinFiles(File(dir, "src"))) {
                for ((index, line) in file.readLines().withIndex()) {
                    val trimmed = line.trim()
                    if (trimmed.startsWith("import com.fdbase.mobile.feature.") &&
                        !trimmed.startsWith("import com.fdbase.mobile.feature.$ownFeature.")
                    ) {
                        violations.add("${rel(file)}:${index + 1} -> $trimmed")
                    }
                }
            }

            val gradleFile = File(dir, "build.gradle.kts")
            if (gradleFile.isFile) {
                for (match in featureDepRegex.findAll(gradleFile.readText())) {
                    val targetFeature = match.groupValues[1].ifEmpty { match.groupValues[2] }
                    if (targetFeature != ownFeature) {
                        violations.add("${rel(gradleFile)} depends on feature '$targetFeature'")
                    }
                }
            }
        }

        assertTrue(violations.isEmpty(), "Cross-feature coupling detected:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-012 only core-security may touch Keystore, Tink, or X509TrustManager APIs`() {
        val forbiddenSecurityImports = listOf(
            "import com.google.crypto.tink.",
            "import android.security.keystore.",
            "import javax.net.ssl.X509TrustManager",
        )
        val mainFiles = collectAllMainKotlinFiles()
        val violations = mutableListOf<String>()

        for (file in mainFiles) {
            val relative = rel(file)
            if (relative.startsWith("core/security/")) continue
            for ((index, line) in file.readLines().withIndex()) {
                val trimmed = line.trim()
                if (forbiddenSecurityImports.any { trimmed.startsWith(it) }) {
                    violations.add("$relative:${index + 1} -> $trimmed")
                }
            }
        }

        assertTrue(violations.isEmpty(), "Security boundary violation outside :core:security:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-012 ViewModels MUST NOT expose public MutableStateFlow or MutableSharedFlow`() {
        val mainFiles = collectAllMainKotlinFiles()
        val vmFiles = mainFiles.filter { it.name.endsWith("ViewModel.kt") }
        assertTrue(vmFiles.isNotEmpty(), "Expected ViewModel files in project")

        val mutableFlowPropRegex = Regex(
            """^\s*(?:public\s+|internal\s+)?(?:val|var)\s+\w+\s*(?::\s*Mutable(?:State|Shared)Flow\b|=\s*Mutable(?:State|Shared)Flow\b)""",
        )
        val violations = mutableListOf<String>()

        for (file in vmFiles) {
            for ((index, line) in file.readLines().withIndex()) {
                val trimmed = line.trim()
                if (trimmed.startsWith("private ") || trimmed.startsWith("//")) continue
                if (mutableFlowPropRegex.containsMatchIn(trimmed)) {
                    violations.add("${rel(file)}:${index + 1} exposes non-private mutable flow -> $trimmed")
                }
            }
        }

        assertTrue(violations.isEmpty(), "ViewModel UDF violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `core-tone and core-toneir enforce strict DAG dependencies`() {
        val toneGradle = File(androidRoot, "core/tone/build.gradle.kts").readText()
        val forbiddenForTone = listOf(
            "projects.core.common",
            "projects.core.network",
            "projects.core.database",
            "projects.core.security",
            "projects.core.toneir",
            "project(\":core:common\")",
            "project(':core:common')",
            "project(\":core:network\")",
            "project(':core:network')",
            "project(\":core:database\")",
            "project(':core:database')",
            "project(\":core:security\")",
            "project(':core:security')",
            "project(\":core:toneir\")",
            "project(':core:toneir')",
        )
        val violations = mutableListOf<String>()
        for (dep in forbiddenForTone) {
            if (toneGradle.contains(dep)) {
                violations.add(":core:tone must not depend on $dep")
            }
        }

        val toneIrGradle = File(androidRoot, "core/toneir/build.gradle.kts").readText()
        val forbiddenForToneIr = listOf(
            "projects.core.network",
            "projects.core.database",
            "projects.core.security",
            "projects.core.diagnostics",
            "projects.core.voicecapture",
            "project(\":core:network\")",
            "project(':core:network')",
            "project(\":core:database\")",
            "project(':core:database')",
            "project(\":core:security\")",
            "project(':core:security')",
            "project(\":core:diagnostics\")",
            "project(':core:diagnostics')",
            "project(\":core:voicecapture\")",
            "project(':core:voicecapture')",
        )
        for (dep in forbiddenForToneIr) {
            if (toneIrGradle.contains(dep)) {
                violations.add(":core:toneir must not depend on $dep")
            }
        }

        val diagnosticsGradle = File(androidRoot, "core/diagnostics/build.gradle.kts").readText()
        val forbiddenForDiagnostics = listOf(
            "projects.core.network",
            "projects.core.database",
            "projects.core.security",
            "projects.core.tone",
            "projects.core.toneir",
            "projects.core.voicecapture",
            "projects.feature.",
        )
        for (dep in forbiddenForDiagnostics) {
            if (diagnosticsGradle.contains(dep)) {
                violations.add(":core:diagnostics must not depend on $dep")
            }
        }

        val voiceCaptureGradle = File(androidRoot, "core/voicecapture/build.gradle.kts").readText()
        val forbiddenForVoiceCapture = listOf(
            "projects.core.database",
            "projects.core.security",
            "projects.core.tone",
            "projects.core.toneir",
            "projects.core.diagnostics",
            "projects.feature.",
        )
        for (dep in forbiddenForVoiceCapture) {
            if (voiceCaptureGradle.contains(dep)) {
                violations.add(":core:voicecapture must not depend on $dep")
            }
        }

        val settingsText = File(androidRoot, "settings.gradle.kts").readText()
        val requiredModules = listOf(
            ":app",
            ":core:model",
            ":core:common",
            ":core:tone",
            ":core:toneir",
            ":core:security",
            ":core:network",
            ":core:database",
            ":core:diagnostics",
            ":core:voicecapture",
            ":feature:onboarding",
            ":feature:hub",
            ":feature:chat",
            ":feature:approvals",
            ":feature:spaces",
            ":feature:settings",
            ":feature:voicecapture",
            ":feature:kb",
            ":feature:tables",
            ":feature:calendar",
            ":feature:ontology",
            ":baselineprofile",
            ":benchmark",
        )
        for (module in requiredModules) {
            if (!settingsText.contains("\"$module\"") && !settingsText.contains("'$module'")) {
                violations.add("settings.gradle.kts missing expected module $module")
            }
        }

        assertTrue(violations.isEmpty(), "Core DAG / 23-module violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `FOSS distribution flavor MUST have zero GMS or Firebase dependencies and baseline profile exists`() {
        val violations = mutableListOf<String>()
        val forbiddenGmsTokens = listOf(
            "com.google.android.gms",
            "com.google.firebase",
        )

        val appGradle = File(androidRoot, "app/build.gradle.kts").readText()
        if (!appGradle.contains("create(\"foss\")") || !appGradle.contains("create(\"play\")")) {
            violations.add("app/build.gradle.kts must declare both 'play' and 'foss' productFlavors")
        }
        for (line in appGradle.lines()) {
            val trimmed = line.trim()
            if (trimmed.startsWith("//")) continue
            if ((trimmed.contains("fossImplementation") || trimmed.startsWith("implementation(")) &&
                forbiddenGmsTokens.any { trimmed.contains(it) }
            ) {
                violations.add("app/build.gradle.kts leaks GMS/Firebase into shared or foss config: $trimmed")
            }
        }

        val fossSources = collectKotlinFiles(File(androidRoot, "app/src/foss"))
        assertTrue(fossSources.isNotEmpty(), "Expected Kotlin sources in app/src/foss")
        for (file in fossSources) {
            for ((index, line) in file.readLines().withIndex()) {
                val trimmed = line.trim()
                if (forbiddenGmsTokens.any { trimmed.contains(it) }) {
                    violations.add("${rel(file)}:${index + 1} references forbidden GMS/Firebase in foss flavor -> $trimmed")
                }
            }
        }

        val baselineProf = File(androidRoot, "app/src/main/baseline-prof.txt")
        if (!baselineProf.isFile || baselineProf.readText().isBlank()) {
            violations.add("app/src/main/baseline-prof.txt must exist and contain hot-path ART rules")
        }

        assertTrue(violations.isEmpty(), "FOSS zero-GMS / BaselineProfile violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `Wave 2A Hilt DI and Navigation 3 shell invariants hold across app and all 7 feature modules`() {
        val violations = mutableListOf<String>()

        val legacyContainer = File(androidRoot, "app/src/main/kotlin/com/fdbase/mobile/FdbAppContainer.kt")
        if (legacyContainer.exists()) {
            violations.add("Legacy manual container FdbAppContainer.kt must be removed")
        }

        val appClass = File(androidRoot, "app/src/main/kotlin/com/fdbase/mobile/FDBaseApplication.kt").readText()
        if (!appClass.contains("@HiltAndroidApp")) {
            violations.add("FDBaseApplication must be annotated with @HiltAndroidApp")
        }

        val mainActivity = File(androidRoot, "app/src/main/kotlin/com/fdbase/mobile/MainActivity.kt").readText()
        if (!mainActivity.contains("@AndroidEntryPoint")) {
            violations.add("MainActivity must be annotated with @AndroidEntryPoint")
        }

        val shellApp = File(androidRoot, "app/src/main/kotlin/com/fdbase/mobile/FdbShellApp.kt").readText()
        for (token in listOf("NavDisplay", "rememberNavBackStack", "entryProvider", "hiltViewModel")) {
            if (!shellApp.contains(token)) {
                violations.add("FdbShellApp.kt must use Navigation 3 + Hilt token '$token'")
            }
        }

        val manualVmRememberRegex = Regex("""remember\s*(?:\([^)]*\))?\s*\{\s*\w+ViewModel\s*\(""")
        for (file in collectAllMainKotlinFiles()) {
            val relative = rel(file)
            if (!relative.startsWith("app/") && !relative.startsWith("feature/")) continue
            val text = file.readText()
            if (manualVmRememberRegex.containsMatchIn(text)) {
                violations.add("$relative manually constructs a ViewModel inside remember { ... }")
            }
        }

        val featureViewModels = listOf(
            "feature/onboarding/src/main/kotlin/com/fdbase/mobile/feature/onboarding/OnboardingViewModel.kt",
            "feature/hub/src/main/kotlin/com/fdbase/mobile/feature/hub/HubViewModel.kt",
            "feature/chat/src/main/kotlin/com/fdbase/mobile/feature/chat/ChatViewModel.kt",
            "feature/approvals/src/main/kotlin/com/fdbase/mobile/feature/approvals/ApprovalsViewModel.kt",
            "feature/spaces/src/main/kotlin/com/fdbase/mobile/feature/spaces/SpacesViewModel.kt",
            "feature/settings/src/main/kotlin/com/fdbase/mobile/feature/settings/SettingsViewModel.kt",
            "feature/voicecapture/src/main/kotlin/com/fdbase/mobile/feature/voicecapture/VoiceCaptureViewModel.kt",
            "feature/kb/src/main/kotlin/com/fdbase/mobile/feature/kb/KbViewModel.kt",
            "feature/tables/src/main/kotlin/com/fdbase/mobile/feature/tables/TablesViewModel.kt",
            "feature/calendar/src/main/kotlin/com/fdbase/mobile/feature/calendar/CalendarViewModel.kt",
            "feature/ontology/src/main/kotlin/com/fdbase/mobile/feature/ontology/OntologyViewModel.kt",
        )
        for (vmPath in featureViewModels) {
            val file = File(androidRoot, vmPath)
            if (!file.isFile || !file.readText().contains("@HiltViewModel")) {
                violations.add("$vmPath must be annotated with @HiltViewModel")
            }
        }

        assertTrue(violations.isEmpty(), "Hilt/Nav3 architecture violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `AndroidManifest and network security config enforce backup, IME, back gesture, and TLS boundaries`() {
        val manifest = File(androidRoot, "app/src/main/AndroidManifest.xml").readText()
        assertTrue(manifest.contains("""android:allowBackup="false""""), "allowBackup must be false")
        assertTrue(manifest.contains("""android:windowSoftInputMode="adjustResize""""), "adjustResize is required for IME")
        assertTrue(manifest.contains("""android:enableOnBackInvokedCallback="true""""), "Predictive Back must be enabled")
        for (host in listOf("kb", "tables", "calendar", "ontology")) {
            assertTrue(
                manifest.contains("""android:scheme="fdb" android:host="$host""""),
                "AndroidManifest.xml must declare fdb://$host deep link host",
            )
        }

        val prodNetSec = File(androidRoot, "app/src/main/res/xml/network_security_config.xml").readText()
        assertTrue(prodNetSec.contains("""cleartextTrafficPermitted="false""""), "Prod network config must forbid cleartext")

        val debugNetSec = File(androidRoot, "app/src/debug/res/xml/network_security_config.xml").readText()
        assertTrue(debugNetSec.contains("127.0.0.1"), "Debug network config must allow 127.0.0.1 for adb reverse E2E")
        assertTrue(debugNetSec.contains("10.0.2.2"), "Debug network config must allow 10.0.2.2 for emulator E2E")
    }

    private fun locateAndroidRoot(): File {
        var dir: File? = File(System.getProperty("user.dir") ?: ".")
        while (dir != null) {
            if (File(dir, "settings.gradle.kts").isFile && File(dir, "build-logic").isDirectory) {
                return dir
            }
            dir = dir.parentFile
        }
        error("Could not locate repository root directory from ${System.getProperty("user.dir")}")
    }

    private fun collectAllMainKotlinFiles(): List<File> =
        collectFiles(androidRoot) { file ->
            file.extension == "kt" && file.invariantSeparatorsPath.contains("/src/main/")
        }

    private fun collectKotlinFiles(root: File): List<File> =
        collectFiles(root) { it.extension == "kt" }

    private fun collectFiles(root: File, predicate: (File) -> Boolean): List<File> {
        if (!root.exists()) return emptyList()
        return root.walkTopDown()
            .onEnter { it.name != "build" && it.name != ".gradle" }
            .filter { it.isFile && predicate(it) }
            .toList()
    }

    private fun rel(file: File): String =
        file.relativeTo(androidRoot).invariantSeparatorsPath
}
