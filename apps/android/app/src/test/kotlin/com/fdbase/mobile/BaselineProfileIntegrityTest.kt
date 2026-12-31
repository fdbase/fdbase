package com.fdbase.mobile

import org.junit.jupiter.api.Assertions.assertTrue
import org.junit.jupiter.api.Test
import java.io.File

/**
 * Deterministic integrity ratchet for `app/src/main/baseline-prof.txt`.
 *
 * Parses every HRF class and method rule (`L...;`, `HPL...;->...`, `HSPL...;->...`) and verifies
 * via classpath lookup (`Class.forName(..., initialize = false, ...)`) that 100% of concrete
 * class descriptors genuinely exist in the compiled app so Baseline Profile rules can never
 * silently rot into dead stub entries.
 */
class BaselineProfileIntegrityTest {

    private val androidRoot: File by lazy { locateAndroidRoot() }

    @Test
    fun `every concrete class descriptor in baseline-prof txt resolves on the compiled app classpath`() {
        val profileFile = File(androidRoot, "app/src/main/baseline-prof.txt")
        assertTrue(profileFile.isFile, "Expected baseline profile at ${profileFile.absolutePath}")

        val lines = profileFile.readLines()
        val missingClasses = mutableListOf<String>()
        val malformedRules = mutableListOf<String>()
        var concreteClassRuleCount = 0
        var methodRuleCount = 0

        val classLoader = this::class.java.classLoader
            ?: Thread.currentThread().contextClassLoader
            ?: ClassLoader.getSystemClassLoader()

        for ((index, rawLine) in lines.withIndex()) {
            val lineNumber = index + 1
            val trimmed = rawLine.trim()
            if (trimmed.isEmpty() || trimmed.startsWith("#")) continue

            val match = HRF_RULE_REGEX.matchEntire(trimmed)
            if (match == null) {
                malformedRules.add("line $lineNumber: $trimmed")
                continue
            }

            val flags = match.groupValues[1]
            val internalClassName = match.groupValues[2]
            val memberPart = match.groupValues[3]

            if (memberPart.isNotEmpty()) {
                methodRuleCount += 1
            } else if (flags.isNotEmpty()) {
                malformedRules.add("line $lineNumber: method flags '$flags' without '->' member rule: $trimmed")
                continue
            }

            // Skip glob/package wildcard patterns such as `Lcom/fdbase/mobile/feature/hub/**;`
            if ('*' in internalClassName) continue

            concreteClassRuleCount += 1
            val binaryName = internalClassName.replace('/', '.')
            val resolved = runCatching {
                Class.forName(binaryName, false, classLoader)
            }.isSuccess

            if (!resolved) {
                missingClasses.add("line $lineNumber: L$internalClassName; ($binaryName)")
            }
        }

        assertTrue(
            malformedRules.isEmpty(),
            "Malformed ART HRF rules in app/src/main/baseline-prof.txt:\n${malformedRules.joinToString("\n")}",
        )
        assertTrue(
            concreteClassRuleCount >= 25,
            "Expected at least 25 concrete class descriptors in baseline-prof.txt, found $concreteClassRuleCount",
        )
        assertTrue(
            methodRuleCount >= 6,
            "Expected at least 6 startup/hot-path method rules in baseline-prof.txt, found $methodRuleCount",
        )
        assertTrue(
            missingClasses.isEmpty(),
            "Dead or nonexistent class descriptors found in app/src/main/baseline-prof.txt:\n${missingClasses.joinToString("\n")}",
        )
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

    private companion object {
        // Matches ART Human-Readable Format (HRF) rules:
        //   Lpkg/Class;
        //   HSPLpkg/Class;->method(Args)Ret
        val HRF_RULE_REGEX = Regex("""^([HSP]*)L([^;]+);(->.+)?$""")
    }
}
