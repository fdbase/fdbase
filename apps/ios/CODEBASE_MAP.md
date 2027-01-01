# FDBase iOS — Codebase Map

> Machine index (100% disk-verified). Rules: [AGENTS.md](AGENTS.md) · Constitution: [docs/IOS_CONSTITUTION.md](docs/IOS_CONSTITUTION.md) · Arch: [docs/MOBILE_ARCHITECTURE.md](docs/MOBILE_ARCHITECTURE.md) · Tone UI: [docs/TONE_UI_MOBILE_SPEC.md](docs/TONE_UI_MOBILE_SPEC.md) · ADRs: [docs/DECISIONS.md](docs/DECISIONS.md)

## 1. Root & Host Shell
- `Package.swift` — Swift 6.0 multi-target local SwiftPM DAG (`iOS 18+`, `macOS 15+`, `.swiftLanguageMode(.v6)`).
- `project.yml` & `FDBase.xcodeproj/project.pbxproj` — Thin XcodeGen app shell (`FDBase`, `FDBaseUITests`, Release LTO/Dead-Strip).
- `App/FDBaseApp.swift` — `@main` SwiftUI app entry delegating to `FDBAppShell`.
- `App/Resources/Info.plist`, `App/Resources/PrivacyInfo.xcprivacy`, `App/Resources/Assets.xcassets` — `fdb://` URL scheme, audio background mode, strict ATS, Apple Privacy Manifest.
- `VERSION`, `.swiftformat`, `.swiftlint.yml`, `Makefile` — Canonical SemVer, formatting/lint rules, and fast local entrypoints.

## 2. SwiftPM Module DAG (`Sources/` & `Tests/`)
- **Layer 0 (Zero-dep foundations)**:
  - `Sources/FDBCore/` — Pure Foundation models, routes, `Models/FDBVersion.swift`, `Errors/HumanError.swift` (zero SwiftUI/UIKit).
  - `Sources/ToneUI/` — Tone UI v1.3 native design system, `Generated/ToneTokens.swift`, `Surface/ToneChrome.swift` (zero `FDBCore`/infra).
- **Layer 1 (Infra — depends only on `FDBCore`, plus `FDBNetworking -> FDBSecurity`)**:
  - `Sources/FDBSecurity/`, `Sources/FDBNetworking/`, `Sources/FDBPersistence/`, `Sources/FDBDiagnostics/`, `Sources/FDBVoiceCapture/`, `Sources/FDBSystemIntegrations/`
- **Layer 2 (Tone IR)**: `Sources/ToneIR/` — 14 L1 blocks + 9 native charts (`ToneUI` + `FDBCore`).
- **Layer 3 (11 strictly isolated Features — depend only on `FDBCore`, `ToneUI`, `ToneIR`)**:
  - `Sources/FeatureOnboarding/`, `Sources/FeatureHub/`, `Sources/FeatureChat/`, `Sources/FeatureApprovals/`, `Sources/FeatureSpaces/`
  - `Sources/FeatureKB/`, `Sources/FeatureTables/`, `Sources/FeatureCalendar/`, `Sources/FeatureBots/`, `Sources/FeatureMemory/`, `Sources/FeatureSettings/`
- **Layer 4 (Composition Root)**: `Sources/FDBAppShell/` — Wires all infra + features and `fdb://` routing.
- **Tests**: `Tests/` (22 Swift Testing targets incl. `Tests/ToneSnapshotTests/`), `UITests/FDBaseUITests.swift` (XCUIApplication E2E, zero internal imports).

## 3. Shared Mobile Contracts (`contracts/`)
- `contracts/tone-tokens.json` — Upstream Tone UI v1.3 token SSOT -> `contracts/generated/ToneTokens.swift`.
- `contracts/tone-ir-golden.json` — Golden vectors for 14 L1 Tone IR blocks + 9 charts.
- `contracts/diagnostics-redaction-golden.json` — ADR-0009 redaction golden cases (8+ vectors).
- `contracts/upstream-lock.json` — 40-char `fdbase/fdbase` SHA + SHA-256 checksums for locked contracts.
- `contracts/upstream-openapi-paths.json` — Allowed `/api/v1/*` routes & banned legacy prefixes.

## 4. Fast Loop & Verification (`Makefile`, `scripts/`, `.github/`)
- `make fast` (`scripts/fast-check.sh`) — Changed-file secret scan, workflow YAML check, repo/constitution/tooling/OpenAPI gates, Python unit tests, plus incremental `swift build` when Swift/Xcode files change.
- `make fast-all` (`scripts/fast-check.sh --all`) — Full scan + `swift test --disable-index-store --parallel -Xswiftc -warnings-as-errors`.
- `scripts/check-ios-repo.py` — Master hygiene gate (AGENTS budget, `VERSION` parity, Markdown links, contract locks, constitution, OpenAPI parity, 40-char SHA workflow pins, sanitization).
- `scripts/check-ios-constitution.py` — Byte-for-byte token parity, DAG, `TONE-IOS-001..012`, `TONE-MOBILE-006..011`, `Info.plist` & `PrivacyInfo.xcprivacy`.
- `scripts/check-ios-tooling-config.py` — `project.yml` / `pbxproj` / `.swiftformat` / `.swiftlint.yml` parity.
- `scripts/check-ios-openapi-parity.py` — Static `/api/v1/*` route verification against `contracts/upstream-openapi-paths.json`.
- `scripts/generate-tone-tokens.py` (`--check`) & `scripts/verify-ios-release-bundle.py` (`--source-manifests`).
- `.github/workflows/ci.yml` (async post-push safety net) & `.github/workflows/release-ios.yml` (TestFlight archive/IPA < 25 MB).

## 5. Top Mechanical Gotchas
1. **Never hand-edit generated tokens**: edit `contracts/tone-tokens.json` (via upstream sync) and run `python3 scripts/generate-tone-tokens.py` to update both `contracts/generated/ToneTokens.swift` and `Sources/ToneUI/Generated/ToneTokens.swift`.
2. **Version SSOT parity**: `VERSION` must match `MARKETING_VERSION` in `project.yml` and `FDBase.xcodeproj/project.pbxproj`, plus `FDBVersion.current` in `Sources/FDBCore/Models/FDBVersion.swift`.
3. **AGENTS.md hard budget**: `check-ios-repo.py` fails if `AGENTS.md` exceeds 75 lines or 8192 bytes, or if any relative Markdown link breaks.
4. **Zero Swift 6/Tone shortcuts**: no `!` / `try!` / `as!` / `fatalError()`, no `Color.blue`/`.accentColor`, no raw `.localizedDescription` in UI, no unaudited `@unchecked Sendable` (`// safety-audit:` required).
5. **Workflow hardening**: keep 40-char lowercase SHA pins on all `uses:`, PR-only `cancel-in-progress`, and `if: ${{ !cancelled() }}` on `ci-gate`.
