---
description: Read when syncing or verifying shared mobile contracts between fdbase and native fdbase-ios / fdbase-android clients.
---

# FDBase Mobile Shared Contracts (SSOT)

This directory is the upstream Single Source of Truth (SSOT) for shared contracts consumed by pure-native mobile and desktop clients connecting to the `fdbase` server:

- **iOS (Swift 6 + SwiftUI)**: `fdbase-ios`
- **Android (Kotlin 2 + Jetpack Compose)**: `fdbase-android`
- **Desktop (Electron + Rust Edge)**: `fdbase-desktop`

## Contract Files

| File | Purpose |
| :--- | :--- |
| [`MOBILE_PLUGIN_PROTOCOL.md`](MOBILE_PLUGIN_PROTOCOL.md) | Unified mobile external plugin, `/api/v1/capabilities` handshake, `/api/v1/shell/bootstrap`, `POST /api/v1/conversations/{id}/messages/stream`, and `GET /api/v1/events/stream?since=<rev>` contract. |
| [`tone-tokens.json`](tone-tokens.json) | Tone UI v1.3 (`TN-BRAND-111`) design token SSOT synced 1:1 with `web/src/styles/theme.css` for deterministic native code generation (`ToneTokens.swift` / `ToneTokens.kt`). |
| [`tone-ir-golden.json`](tone-ir-golden.json) | L1/v2 Tone IR 14-block / 9-chart cross-client conformance test vectors, including `clarify_form` and `ontology_impact_card` mobile native fallback cards. |
| [`diagnostics-redaction-golden.json`](diagnostics-redaction-golden.json) | Native crash, feedback, and telemetry PII & secret redaction golden test vectors (including `fdb_pat_*`, `fdb_pc_*`, and `fdb_wt_*`). |
| [`thread-state-ledger-golden.json`](thread-state-ledger-golden.json) | Cross-platform `ThreadStateLedger` golden test vectors (`L-01`–`L-12`: snapshot reconciliation truth table, `SendKey` claim parity, `buildToolPartKey`, `reset` guard, `VanishGuard`, and bounded FIFO limits). |
| [`agent-stream-wire-golden.json`](agent-stream-wire-golden.json) | Canonical `POST /api/v1/conversations/{id}/messages/stream` (`ChatStreamEvent`) and `GET /api/v1/events/stream?since=<rev>` (`SequencedEvent`) SSE wire frames. |
| [`os-layout-contract-golden.json`](os-layout-contract-golden.json) | Cross-platform workspace layout & fitout overlay contract (`fdbase.os_layout/v2`, RFC 7396 merge precedence, `/api/v1/shell/bootstrap` embedding, and `desktop.widget` slot schema). |

## Verification Gates

- Palette parity (`web/src/styles/theme.css` <-> `docs/contracts/mobile/tone-tokens.json`):
  `node --test tools/palette-parity-test.mjs`
- OpenAPI 3.1 contract conformance:
  `cargo run -p fdbase-conformance -- openapi --path docs/openapi.json`
- Downstream mobile repos (`fdbase-ios`, `fdbase-android`) mirror these JSON files under `contracts/` and pin SHA-256 digests in `contracts/upstream-lock.json`.
