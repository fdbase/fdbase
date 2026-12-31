---
description: Read before implementing or testing mobile plugin rendering, version handshake, streaming chat, or realtime event sync against fdbase.
---

# FDBase Mobile Client & Plugin Protocol (SSOT)

> Single Source of Truth (SSOT) for pure-native mobile clients (`fdbase-ios` Swift 6 + SwiftUI, `fdbase-android` Kotlin 2 + Jetpack Compose) and `fdbase-desktop` talking directly to `fdbase` (`crates/fdbase-proto`, `crates/fdbase-ext`, `crates/fdbase-server`).

---

## 1. Zero-WebView Native Principle

Pure-native mobile clients **NEVER** embed arbitrary third-party HTML/JS iframes in WebViews or download dynamic executable code. All workspace extensions render on mobile strictly via:

1. **Core Plugin native screens** toggled per organization or space via `GET /api/v1/capabilities` and `GET /api/v1/plugins?space_id=<id>`.
2. **L1/v2 Declarative Tone IR (`tone.blocks/v1`, `tone.blocks/v2`)** fetched from authenticated Wire v2 plugin HTTP endpoints (`POST /api/v1/ext/plugins/{plugin_id}/http`) or embedded statically, validated fail-closed against `tone-ir-golden.json`.
3. **Deterministic Mobile Fallback (`mobile_fallback`)** when a desktop-only slot degrades cleanly to `summary_card`, `link`, or `hidden`.

---

## 2. Handshake, Bootstrap & Single-Use Auth Contract

| Endpoint | Method | Auth | Contract |
| :--- | :---: | :---: | :--- |
| `/api/v1/capabilities` | `GET` | Bearer | Accepts optional `?space_id=<uuid>` plus `X-Client-Version` and `X-Client-Platform` (`desktop` \| `ios` \| `android`). Returns `server_version`, `api_version` (`"v1"`), `min_client_version: { desktop, ios, android }`, `enabled_plugins`, `features`, `client_compatible`, `update_required`, and `required_min_version`. Unreadable dev versions never lock out clients. |
| `/api/v1/shell/bootstrap` | `GET` | Bearer | Unified cold-start payload returning `user`, `org`, `spaces`, `default_space_id`, `capabilities`, `enabled_plugins`, and `current_rev` (initial cursor for `?since=<rev>`). |
| `/api/v1/auth/pair-codes` | `POST` | Bearer | Issues a cryptographically random single-use pairing code (`fdb_pc_*`, 120s TTL). Server stores SHA-256 digest only (zero plaintext persisted). |
| `/api/v1/auth/pair-codes/redeem` | `POST` | Public | Atomically consumes a valid pair code once and mints a fresh Bearer JWT session. Any replay or expired attempt returns `HTTP 401`. |
| `/api/v1/auth/web-ticket` | `POST` | Bearer | Issues a cryptographically random single-use web handoff ticket (`fdb_wt_*`, 120s TTL, SHA-256 stored only). |
| `/api/v1/auth/web-ticket/redeem` | `POST` | Public | Atomically consumes a valid web ticket once and mints a fresh Bearer JWT session. Replay or expiry returns `HTTP 401`. |
| `/api/v1/compute-nodes/heartbeat` | `POST` | Bearer | Records authenticated compute-node liveness (`slug`, `protocol_version`, `max_slots`, `active_slots`, `capabilities`). |
| `/api/v1/compute-nodes/{slug}/ws` | `GET` | Bearer / `?token=` | Authenticated JSON-RPC 2.0 WebSocket bridge supporting `node.register_capabilities`, `heartbeat`, `ping`, and `echo`. |

---

## 3. Native Streaming Chat & Monotonic `rev` Event Sync

All clients consume `fdbase` native REST + SSE endpoints directly:

| Endpoint | Method | Protocol & Recovery Contract |
| :--- | :---: | :--- |
| `/api/v1/conversations` | `GET` / `POST` | List or create conversations scoped by `space_id`. |
| `/api/v1/conversations/{id}/messages` | `GET` | Paginated authoritative transcript snapshot reconciled through `ThreadStateLedger` (`thread-state-ledger-golden.json`). |
| `/api/v1/conversations/{id}/messages/stream` | `POST` (SSE) | Streams `ChatStreamEvent` frames (`message_started`, `delta`, `tool_started`, `tool_completed`, `approval_required`, `completed`, `cancelled`, `error`) verified by `agent-stream-wire-golden.json`. |
| `/api/v1/conversations/{id}/stop` | `POST` | Cancels an in-flight streaming generation cleanly via server `CancellationToken`. |
| `/api/v1/events/stream?since=<rev>` | `GET` (SSE) | Streams monotonic `SequencedEvent` envelopes (`rev`, `type`, `attention_dot`) with 512-event replay catch-up. If `?since=<rev>` falls behind the replay window, server emits `resync_required` and clients refetch authoritative snapshots. |
| `/api/v1/approvals/{id}/decide` | `POST` | Approves or rejects a pending HITL tool action; server emits `approval_decided` on `/api/v1/events/stream`. |
| `/api/v1/kb/documents` | `GET` / `POST` | Space-scoped Knowledge Base folders, documents, and search (`/api/v1/kb/search`). |

---

## 4. Wire v2 Plugin Invocation & Security Invariants

External Rust plugins connect to `fdbased` over Wire v2 (`GET /api/v1/ext/wire/ws`). Authenticated clients list active plugins and invoke plugin HTTP actions through the host gateway:

- `GET /api/v1/ext/plugins` — lists connected Wire v2 external plugins and their registered tools.
- `POST /api/v1/ext/plugins/{plugin_id}/http` — invokes a plugin-scoped HTTP route (`method`, `path`, `headers`, `body`) with strict tenant/space authorization enforced by the host.
- **Anti-Traversal & Isolation**: Plugin paths MUST start with `/`, MUST NOT contain `..`, `\`, control characters, or absolute URL schemes (`http://`, `https://`, `javascript:`, `data:`), and are strictly isolated to the target `plugin_id`.

---

## 5. `mobile_fallback` Allowlist & Tone IR Rendering Matrix

| Mode | Mobile Behavior |
| :--- | :--- |
| `tone_ir` | Invoke plugin Tone IR payload via `POST /api/v1/ext/plugins/{plugin_id}/http`, validate fail-closed against `tone-ir-golden.json`, and render natively. Degrade to `summary_card` on offline/network error. |
| `tone_ir_compact` | Render compact mobile L1 Tone IR projection for dense tables/dashboards. |
| `summary_card` | Render calm Tone UI native summary card with retry and safe system-browser handoff (`SFSafariViewController` / Chrome Custom Tabs). |
| `link` | Render concise external-link card opening the host web route in the system browser. |
| `hidden` *(alias `hide`)* | Omit the slot cleanly on mobile. |

Interactive Tone IR callbacks dispatch exclusively to host REST endpoints:
- `action://<domain>/<action>` -> `POST /api/v1/ontology/action-types/{id}/execute`
- HITL approvals -> `POST /api/v1/approvals/{id}/decide`

---

## 6. Cross-Platform Parity Guarantees

- **Palette Parity**: `web/src/styles/theme.css` and `docs/contracts/mobile/tone-tokens.json` are locked by `node --test tools/palette-parity-test.mjs` with zero color drift.
- **Native Controls Allowlist**: iOS native system controls follow [`docs/design/native-controls-allowlist.md`](../../design/native-controls-allowlist.md).
- **Diagnostics Redaction**: All native crash/feedback payloads scrub secrets per `diagnostics-redaction-golden.json` before upload.
