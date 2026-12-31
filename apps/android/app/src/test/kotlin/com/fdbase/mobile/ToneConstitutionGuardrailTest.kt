package com.fdbase.mobile

import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File

/**
 * Full static constitution guardrail gate enforcing TONE-ANDROID-001 through TONE-ANDROID-011
 * across all Android production Kotlin sources (`src/main`) and `strings.xml` resources.
 * (TONE-ANDROID-012 is enforced in [ArchitectureConstitutionTest].)
 */
class ToneConstitutionGuardrailTest {
    private val androidRoot: File by lazy { locateAndroidRoot() }

    @Test
    fun `TONE-ANDROID-001 forbids hardcoded Color hex literals, named palette colors, and parseColor outside ToneTokens`() {
        val hexColorRegex = Regex("""\bColor\s*\(\s*0x[0-9A-Fa-f]{6,8}""")
        val namedColorRegex = Regex("""\bColor\.(Red|Blue|Gray|DarkGray|LightGray|Black|White|Green|Yellow|Cyan|Magenta)\b""")
        val parseColorRegex = Regex("""\bparseColor\s*\(""")

        val violations = mutableListOf<String>()
        for (file in collectAllMainKotlinFiles()) {
            if (file.name == "ToneTokens.kt") continue
            for ((lineNumber, line) in codeLines(file)) {
                if (hexColorRegex.containsMatchIn(line) ||
                    namedColorRegex.containsMatchIn(line) ||
                    parseColorRegex.containsMatchIn(line)
                ) {
                    violations.add("${rel(file)}:$lineNumber -> ${line.trim()}")
                }
            }
        }
        assertTrue(violations.isEmpty(), "TONE-ANDROID-001 hardcoded color violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-002 forbids Material 3 imports, MaterialTheme colorScheme, and Dynamic Color`() {
        val forbiddenTokens = listOf(
            "androidx.compose.material3",
            "MaterialTheme.colorScheme",
            "dynamicLightColorScheme",
            "dynamicDarkColorScheme",
        )
        val violations = mutableListOf<String>()
        for (file in collectAllMainKotlinFiles()) {
            for ((lineNumber, line) in codeLines(file)) {
                for (token in forbiddenTokens) {
                    if (line.contains(token)) {
                        violations.add("${rel(file)}:$lineNumber contains '$token'")
                    }
                }
            }
        }
        assertTrue(violations.isEmpty(), "TONE-ANDROID-002 Material 3 bleed violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-003 forbids sp font size literals smaller than 12sp`() {
        val spRegex = Regex("""(?<![A-Za-z0-9_.])(\d+(?:\.\d+)?)\.sp\b""")
        val violations = mutableListOf<String>()

        for (file in collectAllMainKotlinFiles()) {
            for ((lineNumber, line) in codeLines(file)) {
                for (match in spRegex.findAll(line)) {
                    val value = match.groupValues[1].toDoubleOrNull() ?: continue
                    if (value < 12.0) {
                        violations.add("${rel(file)}:$lineNumber uses ${match.value} (< 12.sp)")
                    }
                }
            }
        }
        assertTrue(violations.isEmpty(), "TONE-ANDROID-003 sub-12sp font violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-004 forbids non-null assertion operator in production sources`() {
        val violations = mutableListOf<String>()
        for (file in collectAllMainKotlinFiles()) {
            for ((lineNumber, line) in codeLines(file)) {
                val cleaned = stripStringLiterals(line)
                if (cleaned.contains("!!")) {
                    violations.add("${rel(file)}:$lineNumber -> ${line.trim()}")
                }
            }
        }
        assertTrue(violations.isEmpty(), "TONE-ANDROID-004 non-null assertion (!!) violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-005 forbids GlobalScope and runBlocking in production sources`() {
        val forbiddenRegex = Regex("""\b(GlobalScope|runBlocking)\b""")
        val violations = mutableListOf<String>()

        for (file in collectAllMainKotlinFiles()) {
            for ((lineNumber, line) in codeLines(file)) {
                if (forbiddenRegex.containsMatchIn(line)) {
                    violations.add("${rel(file)}:$lineNumber -> ${line.trim()}")
                }
            }
        }
        assertTrue(violations.isEmpty(), "TONE-ANDROID-005 uncontrolled coroutine violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-006 forbids raw android util Log and println in production sources`() {
        val rawLogImportRegex = Regex("""^\s*import\s+android\.util\.Log\b""")
        val rawLogCallRegex = Regex("""\bandroid\.util\.Log\b|\bLog\.[dviwe]\s*\(""")
        val printlnRegex = Regex("""\bprintln\s*\(""")

        val violations = mutableListOf<String>()
        for (file in collectAllMainKotlinFiles()) {
            for ((lineNumber, line) in codeLines(file)) {
                if (rawLogImportRegex.containsMatchIn(line) ||
                    rawLogCallRegex.containsMatchIn(line) ||
                    printlnRegex.containsMatchIn(line)
                ) {
                    violations.add("${rel(file)}:$lineNumber -> ${line.trim()}")
                }
            }
        }
        assertTrue(violations.isEmpty(), "TONE-ANDROID-006 raw logging violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-007 forbids security-crypto, EncryptedSharedPreferences, and getSharedPreferences outside core-security`() {
        val globallyForbidden = listOf(
            "androidx.security:security-crypto",
            "security-crypto",
            "EncryptedSharedPreferences",
        )
        val scanBuildAndCode = buildList {
            add(File(androidRoot, "gradle/libs.versions.toml"))
            addAll(collectFiles(androidRoot) { it.name.endsWith(".kt") || it.name.endsWith(".kts") })
        }.filter { it.isFile && it.name != "ToneConstitutionGuardrailTest.kt" && it.name != "ArchitectureConstitutionTest.kt" }

        val violations = mutableListOf<String>()
        for (file in scanBuildAndCode) {
            for ((index, rawLine) in file.readLines().withIndex()) {
                val trimmed = rawLine.trim()
                if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) continue
                for (token in globallyForbidden) {
                    if (rawLine.contains(token)) {
                        violations.add("${rel(file)}:${index + 1} contains forbidden '$token'")
                    }
                }
            }
        }

        val sharedPrefsRegex = Regex("""\bgetSharedPreferences\s*\(""")
        for (file in collectAllMainKotlinFiles()) {
            val relative = rel(file)
            if (relative.startsWith("core/security/")) continue
            for ((lineNumber, line) in codeLines(file)) {
                if (sharedPrefsRegex.containsMatchIn(line)) {
                    violations.add("$relative:$lineNumber calls getSharedPreferences outside :core:security")
                }
            }
        }

        assertTrue(violations.isEmpty(), "TONE-ANDROID-007 storage security violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-008 forbids raw Throwable message or localizedMessage exposure in app and feature UI`() {
        val localizedMsgRegex = Regex("""\.localizedMessage\b""")
        val stackTraceRegex = Regex("""\.stackTraceToString\s*\(""")
        val catchParamRegex = Regex("""catch\s*\(\s*(\w+)\s*:\s*[^)]+\)""")

        val uiMainFiles = collectAllMainKotlinFiles().filter { file ->
            val p = rel(file)
            p.startsWith("app/") || p.startsWith("feature/") || p.startsWith("core/tone/") || p.startsWith("core/toneir/")
        }

        val violations = mutableListOf<String>()
        for (file in uiMainFiles) {
            val caughtNames = mutableSetOf<String>()
            for ((lineNumber, line) in codeLines(file)) {
                if (localizedMsgRegex.containsMatchIn(line)) {
                    violations.add("${rel(file)}:$lineNumber uses .localizedMessage in UI layer")
                }
                if (stackTraceRegex.containsMatchIn(line)) {
                    violations.add("${rel(file)}:$lineNumber uses .stackTraceToString() in UI layer")
                }
                catchParamRegex.findAll(line).forEach { m ->
                    caughtNames.add(m.groupValues[1])
                }
                for (param in caughtNames) {
                    if (Regex("""\b${Regex.escape(param)}\.message\b""").containsMatchIn(line)) {
                        violations.add("${rel(file)}:$lineNumber passes caught throwable '$param.message' in UI layer")
                    }
                }
            }
        }
        assertTrue(violations.isEmpty(), "TONE-ANDROID-008 raw exception message exposure:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-009 forbids rememberInfiniteTransition outside explicit ToneSpinner`() {
        val infiniteRegex = Regex("""\brememberInfiniteTransition\s*\(""")
        val violations = mutableListOf<String>()

        for (file in collectAllMainKotlinFiles()) {
            val relative = rel(file)
            if (relative == "core/tone/src/main/kotlin/com/fdbase/mobile/core/tone/ToneFeedback.kt") continue
            for ((lineNumber, line) in codeLines(file)) {
                if (infiniteRegex.containsMatchIn(line)) {
                    violations.add("$relative:$lineNumber calls rememberInfiniteTransition outside ToneSpinner")
                }
            }
        }
        assertTrue(violations.isEmpty(), "TONE-ANDROID-009 idle infinite animation violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-010 forbids Gson, moshi-reflect, KAPT, empty checkServerTrusted, and permissive HostnameVerifier`() {
        val forbiddenDeps = listOf(
            "com.google.gson",
            "moshi-reflect",
            "kotlin-kapt",
            "org.jetbrains.kotlin.kapt",
        )
        val violations = mutableListOf<String>()
        val scanAll = buildList {
            add(File(androidRoot, "gradle/libs.versions.toml"))
            addAll(collectFiles(androidRoot) { it.name.endsWith(".kt") || it.name.endsWith(".kts") })
        }.filter { it.isFile && it.name != "ToneConstitutionGuardrailTest.kt" && it.name != "ArchitectureConstitutionTest.kt" }

        for (file in scanAll) {
            for ((index, rawLine) in file.readLines().withIndex()) {
                val trimmed = rawLine.trim()
                if (trimmed.startsWith("//") || trimmed.startsWith("#") || trimmed.startsWith("*")) continue
                for (dep in forbiddenDeps) {
                    if (rawLine.contains(dep)) {
                        violations.add("${rel(file)}:${index + 1} references forbidden '$dep'")
                    }
                }
            }
        }

        val emptyTrustRegex = Regex("""fun\s+checkServerTrusted\s*\([^)]*\)\s*\{\s*\}""")
        val allowAllHostRegex = Regex("""HostnameVerifier\s*\{\s*[^}]*->\s*true\s*\}""")

        for (file in collectAllMainKotlinFiles()) {
            val content = file.readText()
            if (emptyTrustRegex.containsMatchIn(content)) {
                violations.add("${rel(file)} defines empty checkServerTrusted {} (insecure TLS bypass)")
            }
            if (allowAllHostRegex.containsMatchIn(content)) {
                violations.add("${rel(file)} defines permissive HostnameVerifier { _, _ -> true }")
            }
        }
        assertTrue(violations.isEmpty(), "TONE-ANDROID-010 reflection JSON / insecure TLS violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-011 forbids technical jargon and 3+ dot chains in L0 strings xml resources`() {
        val jargonTokens = listOf(
            "localhost",
            "127.0.0.1",
            "SPKI",
            "PG17",
            "OIDC",
            "PKCE",
            "Slug",
            "Acme",
            "Lorem",
        )
        val stringEntryRegex = Regex("""<string\s+name="([^"]+)"[^>]*>(.*?)</string>""")
        val stringFiles = collectFiles(androidRoot) {
            it.name == "strings.xml" && it.invariantSeparatorsPath.contains("/src/main/res/")
        }
        assertTrue(stringFiles.isNotEmpty(), "Expected at least one strings.xml resource file")

        val violations = mutableListOf<String>()
        for (file in stringFiles) {
            val content = file.readText()
            for (match in stringEntryRegex.findAll(content)) {
                val key = match.groupValues[1]
                val value = match.groupValues[2]
                if (key.startsWith("l2_") || key.startsWith("dev_")) continue

                for (jargon in jargonTokens) {
                    if (value.contains(jargon, ignoreCase = true)) {
                        violations.add("${rel(file)} string '$key' contains L0 jargon '$jargon': $value")
                    }
                }
                val dotCount = value.count { it == '·' }
                if (dotCount >= 2) {
                    violations.add("${rel(file)} string '$key' contains 3+ dot-chain segments: $value")
                }
            }
        }
        assertTrue(violations.isEmpty(), "TONE-ANDROID-011 L0 copy violations:\n${violations.joinToString("\n")}")
    }

    @Test
    fun `TONE-ANDROID-011 forbids technical jargon and 3+ dot chains in Kotlin UI L0 string literals`() {
        val jargonTokens = listOf(
            "localhost",
            "127.0.0.1",
            "SPKI",
            "PG17",
            "OIDC",
            "PKCE",
            "Slug",
            "Acme",
            "Lorem",
        )
        val stringLiteralRegex = Regex(""""([^"\\]*(?:\\.[^"\\]*)*)"""")
        val uiFiles = collectAllMainKotlinFiles().filter { file ->
            val p = rel(file)
            (p.startsWith("app/") || p.startsWith("feature/")) &&
                (file.name.endsWith("Route.kt") ||
                    file.name.endsWith("Screen.kt") ||
                    file.name == "FdbShellApp.kt")
        }
        assertTrue(uiFiles.isNotEmpty(), "Expected UI Route/Screen Kotlin files")

        val violations = mutableListOf<String>()
        for (file in uiFiles) {
            for ((lineNumber, line) in codeLines(file)) {
                val trimmed = line.trim()
                if (trimmed.startsWith("import ") ||
                    trimmed.startsWith("package ") ||
                    trimmed.contains("ToneL2Disclosure") ||
                    trimmed.contains("testTag(") ||
                    trimmed.contains("FdbLogger.") ||
                    trimmed.contains("const val ") ||
                    trimmed.contains("diagnostic") ||
                    trimmed.contains("spkiSha256")
                ) {
                    continue
                }
                for (match in stringLiteralRegex.findAll(line)) {
                    val literal = match.groupValues[1]
                    if (literal.isBlank() ||
                        literal.startsWith("http://") ||
                        literal.startsWith("https://") ||
                        literal.startsWith("fdb://") ||
                        literal.startsWith("/") ||
                        literal.startsWith("sha256/")
                    ) {
                        continue
                    }
                    val staticText = literal.replace(Regex("""\$\{[^}]*\}|\$[A-Za-z_]\w*"""), "")
                    for (jargon in jargonTokens) {
                        if (staticText.contains(jargon, ignoreCase = true)) {
                            violations.add("${rel(file)}:$lineNumber L0 UI string contains jargon '$jargon': \"$literal\"")
                        }
                    }
                    if (staticText.count { it == '·' } >= 2) {
                        violations.add("${rel(file)}:$lineNumber L0 UI string contains 3+ dot-chain segments: \"$literal\"")
                    }
                }
            }
        }
        assertTrue(violations.isEmpty(), "TONE-ANDROID-011 Kotlin UI L0 copy violations:\n${violations.joinToString("\n")}")
    }

    private fun codeLines(file: File): List<Pair<Int, String>> {
        val result = mutableListOf<Pair<Int, String>>()
        var inBlockComment = false
        for ((index, rawLine) in file.readLines().withIndex()) {
            val sb = StringBuilder(rawLine.length)
            var inString = false
            var escaped = false
            var i = 0
            while (i < rawLine.length) {
                val ch = rawLine[i]
                val next = rawLine.getOrNull(i + 1)
                if (inBlockComment) {
                    if (ch == '*' && next == '/') {
                        inBlockComment = false
                        i += 2
                    } else {
                        i++
                    }
                    continue
                }
                if (escaped) {
                    sb.append(ch)
                    escaped = false
                    i++
                    continue
                }
                if (ch == '\\' && inString) {
                    sb.append(ch)
                    escaped = true
                    i++
                    continue
                }
                if (ch == '"') {
                    inString = !inString
                    sb.append(ch)
                    i++
                    continue
                }
                if (!inString && ch == '/' && next == '/') {
                    break
                }
                if (!inString && ch == '/' && next == '*') {
                    inBlockComment = true
                    i += 2
                    continue
                }
                sb.append(ch)
                i++
            }
            val cleaned = sb.toString()
            if (cleaned.isNotBlank()) {
                result.add((index + 1) to cleaned)
            }
        }
        return result
    }

    private fun stripStringLiterals(line: String): String {
        val sb = StringBuilder(line.length)
        var inString = false
        var escaped = false
        for (ch in line) {
            if (escaped) {
                escaped = false
                continue
            }
            if (ch == '\\' && inString) {
                escaped = true
                continue
            }
            if (ch == '"') {
                inString = !inString
                continue
            }
            if (!inString) sb.append(ch)
        }
        return sb.toString()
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
