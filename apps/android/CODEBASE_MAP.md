# FDBase Android — Codebase Map

> Machine index (100% disk-verified). Rules: [AGENTS.md](AGENTS.md) · Constitution: [docs/ANDROID_CONSTITUTION.md](docs/ANDROID_CONSTITUTION.md) · Arch: [docs/MOBILE_ARCHITECTURE.md](docs/MOBILE_ARCHITECTURE.md) · Tone UI: [docs/TONE_UI_MOBILE_SPEC.md](docs/TONE_UI_MOBILE_SPEC.md) · ADRs: [docs/DECISIONS.md](docs/DECISIONS.md)

## 1. Gradle Root & Build Logic
- `settings.gradle.kts`, `build.gradle.kts`, `gradle.properties`, `gradlew` — Gradle 9 Kotlin DSL root (JDK 21, `compileSdk`/`targetSdk` 36, `minSdk` 26, KSP only, R8 full mode, config & build cache).
- `gradle/libs.versions.toml` — Single version catalog SSOT (never hardcode versions in module build files).
- `compose_compiler_config.conf` — Compose stability allowlist (`kotlinx.collections.immutable.*`, `java.time.*`).
- `build-logic/convention/src/main/kotlin/com/fdbase/buildlogic/` — Convention plugins (`AndroidApplicationConventionPlugin.kt`, `AndroidLibraryConventionPlugin.kt`, `AndroidComposeConventionPlugin.kt`, `AndroidFeatureConventionPlugin.kt`, `KotlinJvmConventionPlugin.kt`, `ProjectExtensions.kt`).
- `VERSION`, `Makefile` — Canonical SemVer (read by `app/build.gradle.kts`) and fast local entrypoints.

## 2. App, Core & Feature Modules
- `app/` — Composition root (`app/build.gradle.kts`, `app/src/main/AndroidManifest.xml`, `app/proguard-rules.pro`); dual distribution flavors `play` (FCM) and `foss` (UnifiedPush), each Release APK `<= 18 MiB`.
- `core/` (9 foundational modules):
  - `core/model/`, `core/common/` (includes `HumanError`), `core/tone/` (`ToneFeedback.kt`), `core/toneir/` (14 L1 blocks + 9 charts)
  - `core/security/` (Android Keystore + Tink + DataStore, TOFU + SPKI), `core/network/` (`NetworkDtos.kt`), `core/database/` (Room SQLite WAL cache + outbox), `core/diagnostics/`, `core/voicecapture/`
- `feature/` (12 strictly isolated modules — zero cross-feature imports; navigate via `:core:model` `FdbRoute` & `fdb://`):
  - `feature/onboarding/`, `feature/hub/`, `feature/chat/`, `feature/approvals/`, `feature/spaces/`, `feature/settings/`, `feature/voicecapture/`
  - `feature/kb/`, `feature/tables/`, `feature/calendar/`, `feature/ontology/`, `feature/memory/` (thin contract & route placeholder)
- Performance: `baselineprofile/`, `benchmark/`.

## 3. Shared Mobile Contracts (`contracts/`)
- `contracts/tone-tokens.json` — Upstream Tone UI v1.3 token SSOT -> `contracts/generated/ToneTokens.kt`.
- `contracts/tone-ir-golden.json` — Golden vectors for 14 L1 Tone IR blocks + 9 charts.
- `contracts/diagnostics-redaction-golden.json` — ADR-0009 redaction golden vectors.
- `contracts/MOBILE_PLUGIN_PROTOCOL.md`, `contracts/agent-stream-wire-golden.json`, `contracts/thread-state-ledger-golden.json` — Streaming, steer/clarify, and thread ledger contracts.
- `contracts/upstream-lock.json` — 40-char `fdbase/fdbase` SHA + SHA-256 checksums for all 6 locked contract files.

## 4. Fast Loop & Verification (`Makefile`, `scripts/`, `.github/`)
- `make fast` (`scripts/fast-check.sh`) — Changed-file secret scan, workflow YAML check, repo/constitution/OpenAPI parity gates, Python unit tests, plus incremental `:app:compileFossDebugKotlin` when Kotlin/Gradle files change.
- `make fast-all` (`scripts/fast-check.sh --all`) — Full scan + gates + `./gradlew check :app:assembleFossDebug`.
- `scripts/check-android-repo.py` — Master hygiene gate (AGENTS budget, Markdown links, contract lock SHA-256, token drift, 40-char SHA workflow pins, `ubuntu-latest` only, sanitization).
- `scripts/check-android-constitution.py` — Static HCI v2.0 & `TONE-ANDROID-001..012` scan across `app/`, `core/`, `feature/`.
- `scripts/check-openapi-contract-parity.py` — Wire-contract `additionalProperties: false` DTO parity check.
- `scripts/generate-tone-tokens.py` (`--check`) & unit tests `scripts/test_generate_tone_tokens.py`, `scripts/test_check_openapi_contract_parity.py`.
- `.github/workflows/ci.yml` (async post-push safety net) & `.github/workflows/release.yml` (signed Play/FOSS APKs + Play AAB).

## 5. Top Mechanical Gotchas
1. **Never hand-edit generated tokens**: regenerate `contracts/generated/ToneTokens.kt` via `python3 scripts/generate-tone-tokens.py`.
2. **Zero Material 3 or hardcoded colors**: `check-android-constitution.py` blocks `androidx.compose.material3`, `Color(0x...)`, `< 12.sp`, `!!`, `GlobalScope`/`runBlocking`, raw `Log.*`/`println`, and raw `Throwable.message` in UI.
3. **AGENTS.md hard budget**: `check-android-repo.py` fails if `AGENTS.md` exceeds 75 lines or 8192 bytes, or if any relative Markdown link breaks.
4. **Standalone repo hygiene**: never leave nested `android/`, `shared/`, or stale sibling-platform directory references; CI workflows must use `ubuntu-latest` only (zero macOS runners).
5. **Workflow hardening**: keep 40-char lowercase SHA pins on all `uses:`, PR-only `cancel-in-progress`, and `if: ${{ !cancelled() }}` on `ci-gate`.
