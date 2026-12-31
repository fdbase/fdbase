# FDBase Android

Official pure-native **Android (Kotlin 2 + Jetpack Compose)** client for **[FDBase](https://github.com/fdbase/fdbase)**, built around **Tone UI v1.3 (`TN-BRAND-111`)** and the FDBase L2 OpenAPI 3.1 + SSE + L1 Tone IR contracts.

Sibling native mobile client: **[`fdbase/ios`](https://github.com/fdbase/ios)** (Swift 6 + SwiftUI).

## Architecture Overview

```text
+--------------------------------------------------+
|         Pure Native Android (fdbase/android)     |
|  - Kotlin 2 + Jetpack Compose + Hilt KSP + Nav 3 |
|  - ToneTheme + ToneMarkdown + ToneNavigationRail |
|  - Android Keystore + Google Tink + Custom Tabs  |
|  - Room WAL + WorkManager Outbox + OkHttp SSE    |
+------------------------+-------------------------+
                         |
         contracts/ (pinned to fdbase/fdbase)
                         |
       HTTPS / SPKI Pinning + OIDC PKCE + SSE
                         v
+--------------------------------------------------+
|      FDBase Control Plane (fdbase/fdbase)        |
|      Go static binary + Standard PG17            |
+--------------------------------------------------+
```

## Key Design Principles

- **100% Pure Native Kotlin 2 + Jetpack Compose**: No React Native, Flutter, Compose Multiplatform UI, or WebView shells for core workflows. Honors Android 16 Edge-to-Edge, Predictive Back, IME `adjustResize`, and 60/120Hz performance budgets.
- **Zero Embedded Database / Zero Docker**: Never bundles PostgreSQL or Docker. Local Room SQLite WAL acts strictly as a per-server isolated offline read cache and idempotent write outbox synchronized with `fdbased`.
- **Single Source of Truth for Tone UI v1.3**: [`contracts/tone-tokens.json`](contracts/tone-tokens.json) (locked to upstream `fdbase/fdbase` via [`contracts/upstream-lock.json`](contracts/upstream-lock.json)) deterministically generates [`contracts/generated/ToneTokens.kt`](contracts/generated/ToneTokens.kt), verified in CI against drift.
- **Native L1 Tone IR Rendering**: Renders all **14 L1 Tone IR block kinds** and **9 chart kinds** defined in [`contracts/tone-ir-golden.json`](contracts/tone-ir-golden.json), plus graceful mobile degradation for extension `ui-manifest` entries via `platforms`.
- **Hardware-Backed Security**: Multi-server onboarding via `fdb://pair` two-step anti-CSRF pairing and `/api/v1/capabilities` version-skew checks, OIDC PKCE via Chrome Custom Tabs, Android Keystore + Tink + DataStore (zero `EncryptedSharedPreferences`), and SPKI certificate pinning for private-LAN self-signed servers.

## Documentation & Constitutions

| Document | Purpose |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Concise AI-Native execution constitution & hard redlines |
| [docs/ANDROID_CONSTITUTION.md](docs/ANDROID_CONSTITUTION.md) | Pure native Android engineering constitution (Kotlin 2, Compose, 23-module Gradle DAG, `TONE-ANDROID-001..012`) |
| [docs/MOBILE_ARCHITECTURE.md](docs/MOBILE_ARCHITECTURE.md) | Standalone Android architecture, FDBase L2 OpenAPI/SSE contract inventory, security & upstream parity model |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Architecture Decision Records (1B Voice Stage 3B, 2B Hilt KSP + Nav3 Session Isolation, 3B Dual-Route Diagnostics, 3C 23-Module DAG / Roborazzi / Play+FOSS) |
| [docs/TONE_UI_MOBILE_SPEC.md](docs/TONE_UI_MOBILE_SPEC.md) | Tone UI v1.3 (`TN-BRAND-111`) native Compose token mapping, 14+9 Tone IR spec & static rules |

## Repository Layout

```text
.
├── app/                                 # Thin Android shell (Hilt KSP, Nav3, play/foss flavors, ZeroLeak push, BaselineProfile, >=600dp ToneNavigationRail)
├── baselineprofile/                     # ART Baseline Profile generator (com.android.test) for cold-start & navigation hot paths
├── benchmark/                           # Macrobenchmark suite (com.android.test) enforcing TTID < 400ms & < 1% frame jank budgets
├── build-logic/                         # Gradle Convention Plugins (fdbase.android.*, fdbase.kotlin.jvm)
├── core/                                # 9 core modules: model, common, tone, toneir, security, network, database, diagnostics, voicecapture
├── feature/                             # 11 vertical features: onboarding, hub, chat, approvals, spaces, settings, voicecapture, kb, tables, calendar, ontology
├── gradle/                              # Gradle wrapper & libs.versions.toml version catalog
├── contracts/
│   ├── tone-tokens.json                 # Tone UI v1.3 semantic token SSOT (synced from fdbase/fdbase)
│   ├── tone-ir-golden.json              # L1 Tone IR golden fixtures (14 blocks + 9 charts + platforms)
│   ├── diagnostics-redaction-golden.json # ADR-0009 deterministic crash/feedback redaction vectors
│   ├── upstream-lock.json               # Pins fdbase/fdbase commit SHA & SHA-256 checksums
│   └── generated/ToneTokens.kt          # Deterministically generated Kotlin Compose tokens
├── docs/                                # Android constitution, architecture, ADRs (DECISIONS.md) & Tone UI specification
├── scripts/
│   ├── generate-tone-tokens.py          # Stdlib-only Kotlin token generator (--check supported)
│   ├── test_generate_tone_tokens.py     # Unit tests for deterministic token generation
│   ├── check-android-repo.py            # Repo hygiene, links, contract lock, token drift & SHA-pinned CI gate
│   └── check-android-constitution.py    # Static HCI v2.0 & TONE-ANDROID-001..012 constitution gate
├── settings.gradle.kts                  # Root Gradle project (fdbase-android, 23-module DAG)
├── build.gradle.kts
├── gradle.properties
├── gradlew / gradlew.bat
├── AGENTS.md                            # AI-Native repository constitution
├── VERSION                              # Independent Android release version source
└── .github/workflows/                   # Pure ubuntu-latest JDK 21 CI (ci.yml) & tag-driven Play/FOSS release (release.yml)
```

## Local Verification

```bash
# Verify generated ToneTokens.kt matches contracts/tone-tokens.json
python3 scripts/generate-tone-tokens.py --check

# Run token codegen unit tests
python3 -m unittest scripts/test_generate_tone_tokens.py -v

# Run full repository hygiene, Markdown link, contract lock, token drift & CI checks
python3 scripts/check-android-repo.py

# Run static HCI v2.0 & TONE-ANDROID-001..012 constitution gate
python3 scripts/check-android-constitution.py

# Run all Android JVM/Robolectric/constitution tests, Roborazzi screenshot verification & dual-flavor APKs
./gradlew check :app:assembleFossDebug :app:assemblePlayDebug :app:assembleFossRelease :app:assemblePlayRelease :app:assembleFossDebugAndroidTest :baselineprofile:assemble :benchmark:assemble :core:tone:verifyRoborazziDebug :core:toneir:verifyRoborazziDebug :app:verifyRoborazziFossDebug :app:verifyRoborazziPlayDebug --stacktrace
```

## FDBase Open-Source Ecosystem

| Repository | Role |
| :--- | :--- |
| [`fdbase/fdbase`](https://github.com/fdbase/fdbase) | Core Go control plane, L1/L2 open protocols, Web Studio, shared mobile contracts SSOT, `extsdk` & `fdbase-conformance` |
| [`fdbase/desktop`](https://github.com/fdbase/desktop) | Cross-platform Electron thin shell (`< 3,000 LOC`) + native Rust `edge/` daemon (zero embedded PG17/Docker) |
| **`fdbase/android`** *(this repo)* | Official pure-native Android (Kotlin 2 + Jetpack Compose) client with native 14+9 L1 Tone IR |
| [`fdbase/ios`](https://github.com/fdbase/ios) | Official pure-native iOS (Swift 6 + SwiftUI) client with native 14+9 L1 Tone IR |
| [`fdbase/plugins`](https://github.com/fdbase/plugins) | Unified pure Apache-2.0 official ecosystem (53 plugins, `officekit/`, zero-code `templates/` & `themes/`, Ed25519-signed `registry/`) |
| [`fdbase/site`](https://github.com/fdbase/site) | Official website (`https://fdbase.com`) & Cloudflare R2 edge gateway (`/releases/*` & `/registry/*`) |

## License

Licensed under the **[FDBase Open Source License](LICENSE)** (Apache License 2.0 with Additional Conditions) by **Ningbo Xinghe Chuangzhi Technology Co., Ltd. (宁波星核创智科技有限公司)**. Free for personal use, single-organization internal deployment, and single-client delivery with official branding preserved; white-labeling, multi-tenant SaaS hosting, or OEM repackaging requires a [Commercial License](COMMERCIAL_LICENSE.md). See [TRADEMARK.md](TRADEMARK.md) and [NOTICE](NOTICE).
