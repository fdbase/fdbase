# FDBase iOS

Official pure-native **iOS (Swift 6 + SwiftUI)** client for **[FDBase](https://github.com/fdbase/fdbase)**, built on **Tone UI v1.3 (`TN-BRAND-111`)** and the FDBase L2 OpenAPI 3.1 + SSE + L1 Tone IR contracts. Sibling pure-native Android client lives in **[`fdbase/android`](https://github.com/fdbase/android)**.

## Architecture Overview

```text
+----------------------------------------------------+
|      Pure Native iOS (github.com/fdbase/ios)       |
|  - Swift 6 (Strict Concurrency, warnings=errors)   |
|  - SwiftUI + Swift Charts (LTTB) + G² Corners      |
|  - ToneUI v1.3 (P3/HC, 120Hz Streaming Markdown)   |
|  - 14 L1 Tone IR Blocks + 9 Native Charts          |
|  - Keychain Session/Trust Split + SecTrust Pinning |
|  - WHATWG Chunked SSE + 1W+3R SQLite WAL & FTS5    |
|  - AVAudioEngine + SPSC Ring + VFS WAV Upload      |
+-------------------------+--------------------------+
                          |
        contracts/ (locked to fdbase/fdbase SSOT)
                          |
      HTTPS / SPKI Pinning + OIDC PKCE + SSE + fdb://
                          v
+----------------------------------------------------+
|       FDBase Control Plane (fdbase/fdbase)         |
|       Go static binary + Standard PG17             |
+----------------------------------------------------+
```

## Key Design Principles

- **100% Pure Native Swift 6 + SwiftUI**: Zero third-party SwiftPM dependencies; no React Native, Flutter, or WebView shells for core workflows. Enforces Swift 6 strict concurrency, 120Hz `StreamingTurnBuffer` + `O(1)/token` `StreamingMarkdownAccumulator`, `ToneChartLTTB` decimation, Display P3 + High Contrast adaptation, Dynamic Type, VoiceOver, CJK IME ergonomics, and deterministic Tone UI v1.3 `AppIcon` (Light/Dark/Tinted) + Zero-FOUC `LaunchBackground`.
- **Zero Embedded Database / Zero Docker**: Never embeds PostgreSQL or Docker. `FDBPersistence` implements a zero-dependency C `sqlite3` `1W+3R` `DispatchSerialQueue` WAL pool with a 32-entry LRU prepared statement cache, built-in **SQLite FTS5** (English prefix + CJK phrase search), and an atomic per-server Outbox synchronized with `fdbased` ([ADR-0001](docs/adr/ADR-0001-zero-dependency-sqlite-wal-fts5.md)).
- **Upstream Contract SSOT Lock**: [`contracts/tone-tokens.json`](contracts/tone-tokens.json), [`contracts/tone-ir-golden.json`](contracts/tone-ir-golden.json), and [`contracts/diagnostics-redaction-golden.json`](contracts/diagnostics-redaction-golden.json) are synced from `fdbase/fdbase:docs/contracts/mobile/` and verified via SHA-256 checksums in [`contracts/upstream-lock.json`](contracts/upstream-lock.json).
- **Deterministic Tone UI v1.3 Codegen**: `python3 scripts/generate-tone-tokens.py` deterministically generates full [`contracts/generated/ToneTokens.swift`](contracts/generated/ToneTokens.swift) (`NeutralScale`, `Colors`, `Spacing`, `Radii`, `TouchTargets`, `Typography`, `Elevation`, `Motion`, Display P3 & High Contrast) and syncs [`Sources/ToneUI/Generated/ToneTokens.swift`](Sources/ToneUI/Generated/ToneTokens.swift), checked in CI against drift.
- **Native L1 Tone IR, Voice Capture & Hardware-Backed Security**: Renders all **14 L1 Tone IR block kinds** and **9 chart kinds** with dynamic `tone_ir_endpoint` / `trusted_esm` / `tone_ir_compact` parity; captures meeting audio via `FDBVoiceCapture` (`AVAudioEngine`, lock-free `SPSCAudioRingBuffer`, `Accelerate/vDSP`, on-device `SFSpeechRecognizer`, and 2-step `workspace-meetings` VFS WAV upload); enforces physical Keychain slot separation (`fdbase.session.<id>` vs `fdbase.trust.<id>`), real private-CA `SecTrust` anchoring, fail-closed biometrics ([ADR-0002](docs/adr/ADR-0002-keychain-trust-session-split-and-private-ca-pinning.md)), and WHATWG §9.2.6 chunked `Data` SSE with 45s watchdog and `NWPathMonitor` handover wakeup.

## Documentation & Constitutions

| Document | Purpose |
| --- | --- |
| [AGENTS.md](AGENTS.md) | Concise AI-Native execution constitution & hard redlines |
| [docs/IOS_CONSTITUTION.md](docs/IOS_CONSTITUTION.md) | Pure-native iOS engineering constitution (Swift 6, SwiftUI, SwiftPM DAG, `TONE-IOS-001..012`) |
| [docs/MOBILE_ARCHITECTURE.md](docs/MOBILE_ARCHITECTURE.md) | FDBase L2 OpenAPI/SSE/VFS contract inventory, security & upstream SSOT parity model |
| [docs/TONE_UI_MOBILE_SPEC.md](docs/TONE_UI_MOBILE_SPEC.md) | Tone UI v1.3 (`TN-BRAND-111`) native SwiftUI token mapping, 14+9 Tone IR spec & static rules |
| [docs/DECISIONS.md](docs/DECISIONS.md) | Append-only iOS architectural decision ledger (`IOS-001..007`) & [ADRs](docs/adr/ADR-0001-zero-dependency-sqlite-wal-fts5.md) |

## Repository Layout

```text
.
├── Package.swift                               # Swift 6 multi-target DAG (15 library targets + 15 test suites)
├── FDBase.xcodeproj/                           # Thin Xcode iOS host shell referencing local Package.swift
├── App/                                        # @main FDBaseApp, Info.plist (fdb:// + ATS), PrivacyInfo.xcprivacy,
│                                               # Assets.xcassets (AppIcon Light/Dark/Tinted + Zero-FOUC LaunchBackground)
├── Sources/
│   ├── FDBCore/                                # Layer 0: Foundation-only models, HumanError, FDBVersion, fdb:// routing
│   ├── ToneUI/                                 # Layer 0: Tone UI v1.3 SwiftUI design system, ToneMarkdownParser/View, ToneMediaPreview
│   ├── ToneIR/                                 # Layer 2: 14 L1 Tone IR blocks + 9 charts + ToneChartLTTB + ui-manifest degrader
│   ├── FDBSecurity/                            # Layer 1: Keychain session/trust split, private-CA SecTrust pinning, OIDC PKCE, Biometrics, SafeLogger
│   ├── FDBNetworking/                          # Layer 1: URLSession L2 client, capabilities, WHATWG SSEChunkScanner, NWPathMonitor
│   ├── FDBPersistence/                         # Layer 1: Zero-dep C sqlite3 1W+3R WAL pool, 32-LRU stmt cache, FTS5 & atomic Outbox
│   ├── FDBDiagnostics/                         # Layer 1: Opt-in ADR-0009 MetricKit crash ring & 8-category precompiled redactor (16 rules)
│   ├── FDBVoiceCapture/                        # Layer 1: AVAudioEngine, SPSCAudioRingBuffer, vDSP VAD, SFSpeechRecognizer & VFS WAV upload
│   ├── Feature{Onboarding,Hub,Chat,Approvals,Spaces,Settings}/  # Layer 3: Isolated vertical features (QR/Bonjour, 120Hz StreamingTurnBuffer, etc.)
│   └── FDBAppShell/                            # Layer 4: Thin composition root, adaptive Tab/SplitView & fdb:// router
├── Tests/ & UITests/                           # 15 Swift Testing contract suites & Simulator UI tests
├── contracts/
│   ├── tone-tokens.json                        # Tone UI v1.3 semantic token SSOT (Light + Dark, sRGB/P3)
│   ├── tone-ir-golden.json                     # L1 Tone IR golden fixtures (14 blocks + 9 charts + platforms)
│   ├── diagnostics-redaction-golden.json       # ADR-0009 cross-platform redaction golden vectors
│   ├── upstream-lock.json                      # Pinned fdbase/fdbase commit SHA + SHA-256 contract checksums
│   └── generated/ToneTokens.swift              # Deterministically generated Swift 6 Sendable tokens
├── docs/                                       # iOS constitution, architecture, Tone UI spec, DECISIONS.md & adr/
├── scripts/
│   ├── generate-tone-tokens.py                 # Stdlib-only Swift token generator (--check supported)
│   ├── test_generate_tone_tokens.py            # Unit tests for deterministic token generation
│   ├── check-ios-constitution.py               # Swift 6 DAG, token parity, TONE-IOS-001..012 & manifest gate
│   └── check-ios-repo.py                       # Unified repo hygiene, upstream lock, constitution & CI gate
├── VERSION                                     # Independent iOS release semver
└── .github/workflows/ci.yml                    # SHA-pinned pure iOS CI (hygiene + macOS Xcode + CI Gate)
```

## Local Verification

```bash
# Verify deterministic Swift Tone UI token generation (zero drift)
python3 scripts/generate-tone-tokens.py --check

# Run token codegen unit tests
python3 -m unittest scripts/test_generate_tone_tokens.py -v

# Run full repository hygiene, upstream lock, constitution, DAG & TONE-IOS-001..012 gate
python3 scripts/check-ios-repo.py

# Run all Swift 6 package unit & contract tests (warnings-as-errors)
swift test --disable-index-store --parallel -Xswiftc -warnings-as-errors

# Build thin iOS Simulator app shell
xcodebuild build \
  -project FDBase.xcodeproj \
  -scheme FDBase \
  -configuration Debug \
  -destination 'generic/platform=iOS Simulator' \
  -derivedDataPath .derived-data \
  ONLY_ACTIVE_ARCH=YES \
  COMPILER_INDEX_STORE_ENABLE=NO \
  CODE_SIGNING_ALLOWED=NO \
  -quiet
```

## FDBase Open-Source Ecosystem

| Repository | Role |
| :--- | :--- |
| [`fdbase/fdbase`](https://github.com/fdbase/fdbase) | Core Go control plane, L1/L2 open protocols, 19 built-in L3 modules, Web Studio, `extsdk` & upstream mobile contract SSOT |
| [`fdbase/desktop`](https://github.com/fdbase/desktop) | Cross-platform Electron thin shell (`< 3,000 LOC`) + native Rust `edge/` daemon (zero embedded PG17/Docker) |
| **`fdbase/ios`** *(this repo)* | Pure-native iOS (Swift 6 + SwiftUI) client with Tone UI v1.3 & 14+9 L1 Tone IR |
| [`fdbase/android`](https://github.com/fdbase/android) | Pure-native Android (Kotlin 2 + Jetpack Compose) client with Tone UI v1.3 & 14+9 L1 Tone IR |
| [`fdbase/plugins`](https://github.com/fdbase/plugins) | Unified pure Apache-2.0 official ecosystem (53 plugins, `officekit/`, zero-code `templates/` & `themes/`, Ed25519-signed `registry/`) |
| [`fdbase/site`](https://github.com/fdbase/site) | Official website (`https://fdbase.com`) & Cloudflare R2 edge gateway (`/releases/*` & `/registry/*`) |

## License

Licensed under the **[FDBase Open Source License](LICENSE)** (Apache License 2.0 with Additional Conditions) by **Ningbo Xinghe Chuangzhi Technology Co., Ltd. (宁波星核创智科技有限公司)**. Free for personal use, single-organization internal deployment, and single-client delivery with official branding preserved; white-labeling, multi-tenant SaaS hosting, or OEM repackaging requires a [Commercial License](COMMERCIAL_LICENSE.md). See [TRADEMARK.md](TRADEMARK.md) and [NOTICE](NOTICE).
