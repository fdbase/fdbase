# FDBase Mobile Shared Contracts (SSOT)

This directory is the upstream Single Source of Truth (SSOT) for shared contracts consumed by both pure-native mobile client repositories:

- **iOS (Swift 6 + SwiftUI)**: [`github.com/fdbase/ios`](https://github.com/fdbase/ios)
- **Android (Kotlin 2 + Jetpack Compose)**: [`github.com/fdbase/android`](https://github.com/fdbase/android)

## Contract Files

| File | Purpose |
| :--- | :--- |
| [`MOBILE_PLUGIN_PROTOCOL.md`](MOBILE_PLUGIN_PROTOCOL.md) | Unified cross-repo mobile external plugin protocol (`render_tier`/`render_mode` derivation, `tone_ir_endpoint` security contract, `mobile_fallback` allowlist, `ToneIRCallbacks`, and `org.mode` behavior). |
| [`tone-tokens.json`](tone-tokens.json) | Tone UI v1.3 design token source for deterministic native code generation (`ToneTokens.swift` / `ToneTokens.kt`). |
| [`tone-ir-golden.json`](tone-ir-golden.json) | L1 Tone IR 14-block / 9-chart cross-client conformance test vectors. |
| [`diagnostics-redaction-golden.json`](diagnostics-redaction-golden.json) | Native crash/feedback/telemetry PII & secret redaction golden test vectors. |

## Upstream Lock Mechanism

Per [DECISIONS.md #34](../../DECISIONS.md), each standalone mobile repository mirrors these files under its local `contracts/` directory and pins the exact `fdbase/fdbase` `main` commit SHA and SHA-256 digests in `contracts/upstream-lock.json`. Local and CI repository checks verify zero drift between the pinned lockfile, mirrored contract JSONs, and generated native token files.
