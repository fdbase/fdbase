# FDBase iOS — Architectural Decision Ledger (`docs/DECISIONS.md`)

> **Policy**: Append-only architectural decision ledger for `github.com/fdbase/ios`.
> Upstream platform decisions live in `fdbase/fdbase:docs/DECISIONS.md`; entries below record iOS-specific architectural rulings that govern Swift 6 concurrency, persistence, security, streaming transport, voice capture, and Tone UI v1.3 rendering.

---

## Decision Index

| ID | Date | Status | Summary | Reference |
| :--- | :--- | :---: | :--- | :--- |
| **IOS-001** | 2026-12-26 | Accepted | Zero-dependency C `sqlite3` `1W+3R` `DispatchSerialQueue` WAL pool, 32-entry LRU prepared statement cache, built-in FTS5 (English prefix + CJK phrase), and single-DB atomic per-server Outbox (superseding aspirational `GRDB.swift`). | [ADR-0001](adr/ADR-0001-zero-dependency-sqlite-wal-fts5.md) · PR #21 |
| **IOS-002** | 2026-12-26 | Accepted | Physical Keychain slot split (`fdbase.session.<id>` vs `fdbase.trust.<id>`), real private-CA `SecTrustSetAnchorCertificates` + `SecPolicyCreateSSL` anchoring, canonical `(host, port)` IPv6 pin indexing, and fail-closed `BiometricAuthHelper`. | [ADR-0002](adr/ADR-0002-keychain-trust-session-split-and-private-ca-pinning.md) · PR #21 |
| **IOS-003** | 2026-12-26 | Accepted | WHATWG §9.2.6 chunked `Data` SSE scanner (`SSEChunkScanner`) with 1 MiB line guard, zero partial-frame EOF emission, 45s heartbeat idle watchdog, monotonic `NWPathMonitor` generation wakeup, and 401 single-flight token rotation. | [MOBILE_ARCHITECTURE.md](MOBILE_ARCHITECTURE.md) · PR #21 |
| **IOS-004** | 2026-12-26 | Accepted | `FDBVoiceCapture` migrated to `workspace-meetings` plugin proxy (`/api/v1/ext/routes/workspace-meetings/*`) + 2-step `scoped-ticket` / `PUT /api/v1/ext/vfs-stream/{ticket}` WAV upload with SHA-256 verification, lock-free Swift 6 Atomics `SPSCAudioRingBuffer`, `Accelerate/vDSP` vectorized VAD/fingerprinting, and on-device `SFSpeechRecognizer` live preview. | [MOBILE_ARCHITECTURE.md](MOBILE_ARCHITECTURE.md) · PR #9, #22 |
| **IOS-005** | 2026-12-26 | Accepted | 120Hz (`8.33ms`) isolated `StreamingTurnBuffer` + `O(1)/token` `StreamingMarkdownAccumulator` + `ToneChartLTTB` single-pass `O(N)` chart decimation + full `ToneTokens.swift` codegen (`NeutralScale`, `Elevation`, `Motion`, Display P3, High Contrast). | [TONE_UI_MOBILE_SPEC.md](TONE_UI_MOBILE_SPEC.md) · PR #20, #23 |
| **IOS-006** | 2026-12-26 | Accepted | Dynamic `ui-manifest` parity supporting `tone_ir_endpoint` live fetch, `trusted_esm` + `tone_ir_compact` mobile fallback, live `ToneIRActionDispatcher` callbacks, and personal-mode (OPC) navigation silencing. | [TONE_UI_MOBILE_SPEC.md](TONE_UI_MOBILE_SPEC.md) · PR #11, #18 |
| **IOS-007** | 2026-12-26 | Accepted | Privacy-by-default opt-in diagnostics (`FDBDiagnostics`), 16×256 KiB×30d crash ring cap, zero-cookie ephemeral `URLSession`, ADR-0009 8-category precompiled regex redaction (`DiagnosticsRedactor`: 16 rules, `SafeLogger`: 17 rules, `HumanErrorPresenter`: 15 rules), and deterministic Tone UI v1.3 `AppIcon` (Light/Dark/Tinted) + Zero-FOUC `LaunchBackground`. | [IOS_CONSTITUTION.md](IOS_CONSTITUTION.md) · PR #15, #21, #22 |

---

## Append-Only Rules

1. Never delete or rewrite historical entries; supersede an earlier decision by appending a new entry and updating the superseded entry's status to `Superseded by IOS-XXX`.
2. Any change that adds a third-party SwiftPM dependency, alters Keychain/TLS trust boundaries, or modifies Tone UI v1.3 token/rendering contracts requires a new `IOS-XXX` ledger entry (and a full `docs/adr/ADR-XXXX-*.md` record for foundational architecture shifts).
