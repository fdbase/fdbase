# FDBase Mobile External Plugin Protocol (SSOT)

> Single Source of Truth (SSOT) shared across the FDBase Rust ecosystem:
> - Host & SDK: `fdbase/fdbase` (`crates/fdbase-proto/`, `crates/fdbase-server/`, `docs/openapi.json`)
> - Pure-Native Mobile Clients: `fdbase/ios` (Swift 6 + SwiftUI), `fdbase/android` (Kotlin 2 + Jetpack Compose)
> - Pure-Rust Plugin Workspace: `fdbase/plugins` (Wire v2 Reverse-WS sidecars & declarative templates/themes)
> - Signed Registry: `fdbase/registry` (TUF-Lite Ed25519 index)

---

## 1. Zero-WebView Native Principle

Pure-native mobile clients (`fdbase/ios` and `fdbase/android`) **NEVER** embed arbitrary third-party HTML/JS iframes in WebViews or download dynamic executable code. All external plugins render on mobile strictly via:

1. **L1 Declarative Tone IR (`tone.blocks/v1`)** — either embedded statically in `slot.meta.tone_ir` or fetched dynamically from a host-validated `tone_ir_endpoint`, then verified locally against the canonical 14-block / 9-chart schema (`tone-ir-golden.json`).
2. **Deterministic Mobile Fallback (`mobile_fallback`)** — when an `l2_iframe` / `l3_iframe` slot targets desktop/web (`platforms: ["web", "desktop"]`), mobile degrades cleanly per `mobile_fallback`.

---

## 2. `ui-manifest` Slot Contract (`GET /api/v1/extensions/ui-manifest` & `/api/v1/shell/bootstrap`)

Each entry in `slots[]` (`UIManifestSlotContribution`) carries:

| Field | Location | Type | Description |
| :--- | :--- | :--- | :--- |
| `render_tier` | Top-level & `meta.render_tier` | `string` | Canonical tier: `"l1_native"`, `"l1_block"`, `"trusted_esm"`, `"l2_iframe"`, `"l3_iframe"`. |
| `render_mode` | `meta.render_mode` | `string` | Preview/view mode: `"iframe"` or `"stream_pdf"`. |
| `entry_url` | Top-level | `string` | Host-validated iframe entry URL (same-origin `/apps/...`, `/api/v1/ext/...`, or allowlisted HTTPS origin). |
| `tone_ir_endpoint` | Top-level & `meta.tone_ir_endpoint` | `string` | Strict plugin-scoped relative endpoint returning `tone.blocks/v1` JSON (e.g., `/api/v1/ext/routes/<slug>/mobile/summary`). |
| `platforms` | `meta.platforms` | `string[]` | Allowlisted target platforms: `"web"`, `"desktop"`, `"mobile"`. |
| `mobile_fallback` | `meta.mobile_fallback` | `string \| object` | Unified allowlisted fallback policy: `"tone_ir"` (paired with `tone_ir_endpoint`), `"tone_ir_compact"`, `"summary_card"`, `"link"`, `"hidden"` (legacy alias `"hide"` accepted), or structured `SlotMobileFallback` object (`{ "mode": "tone_ir" \| "tone_ir_compact" \| "summary_card" \| "link" \| "hidden" \| "hide", "tone_ir_endpoint"?: ..., "title_zh"?: ..., "title_en"?: ..., "hint_zh"?: ..., "hint_en"?: ..., "action_label_zh"?: ..., "action_label_en"?: ... }`). |
| `tone_ir` | `meta.tone_ir` | `object` | Optional static `tone.blocks/v1` document (validated fail-closed by host and mobile). |

---

## 3. Bidirectional `render_tier` ↔ `render_mode` Derivation

To prevent mobile clients from misclassifying iframe slots as `l1_block` or dropping `entry_url`:

1. **Missing `render_tier` with iframe hint**: If `props.render_tier` is absent and ANY of:
   - `props.render_mode == "iframe"`, OR
   - `UISlotContribution.RenderMode` (or inherited top-level `ManifestV2.UI.RenderMode`) is `"sandboxed_iframe"`, OR
   - validated `entry_url` starts with `"/apps/"`
   
   then the host automatically normalizes `render_tier = "l2_iframe"` (both top-level and `meta.render_tier`) while preserving the validated `entry_url`.
2. **Missing `render_tier` with Trusted ESM hint**: If `props.render_tier` is absent (and not iframe) and `UISlotContribution.RenderMode` (or inherited top-level `ManifestV2.UI.RenderMode`) is `"trusted_esm"`, the host normalizes `render_tier = "trusted_esm"` (matching `extsdk.DeriveSlotRenderTier`). Pure-native mobile clients NEVER execute third-party ESM bundles and degrade `"trusted_esm"` slots via `mobile_fallback` identically to `"l2_iframe"` / `"l3_iframe"`.
3. **Missing `render_tier` with Tone IR / Builtin hint**: If `props.render_tier` is absent (and not iframe or `trusted_esm`) and the slot declares static `tone_ir` or a valid `tone_ir_endpoint` (or `RenderMode == "tone_ir"`), the host normalizes `render_tier = "l1_block"`; if `RenderMode == "builtin"`, the host normalizes `render_tier = "l1_native"`.
3. **Explicit `l2_iframe` / `l3_iframe` without `render_mode`**: If `render_tier` is `"l2_iframe"` or `"l3_iframe"` and `meta.render_mode` is unset, the host populates `meta.render_mode = "iframe"`.
4. **Client defense-in-depth**: Mobile clients (`SlotDegrader` / `UiManifestMobileResolver`) MUST apply the same fallback inference if talking to an older host binary.

---

## 4. `tone_ir_endpoint` Security Contract (Fail-Closed)

Both the host (`extsdk.ValidateToneIREndpoint` & `httpx.BuildUIManifest`) and native mobile clients MUST enforce the exact same security invariants:

- **Exact prefix match**: Must match `/api/v1/ext/routes/<plugin-slug>/<subpath>` where `<plugin-slug>` is the declaring slot's own `extension` / `plugin_slug` and `<subpath>` is non-empty.
- **Cross-plugin isolation**: Prefix check includes the trailing slash (`/`), preventing sibling prefix spoofing (e.g., plugin `ext-pm` cannot declare `/api/v1/ext/routes/ext-pm-admin/...` or `/api/v1/ext/routes/other-plugin/...`).
- **Anti-SSRF & Anti-Traversal**: Rejects absolute URLs (`http://`, `https://`, `javascript:`, `data:`), protocol-relative (`//`), double slashes (`//` anywhere in path), `.` / `..` segments, backslashes (`\`), fragments (`#`), ASCII control characters / spaces (`<= 0x20`) / non-ASCII (`>= 0x7f`), and percent-encoded traversal/null/slash (`%2e`, `%5c`, `%00`, and `%2f` in path). Max length: `512` bytes.
- **Host Fail-Closed Behavior**:
  - Static manifest validation (`ManifestV2.Validate` / `fdbase-conformance manifest`) rejects invalid `tone_ir_endpoint` or `mobile_fallback` values.
  - Runtime manifest assembly (`httpx.BuildUIManifest`) strips any invalid `tone_ir_endpoint` or `mobile_fallback` fail-closed from the emitted slot and records a structured warning log (`slog.Warn`), never leaking unsafe values to clients.

---

## 5. `mobile_fallback` Allowlist & Rendering Matrix

Allowed modes:

| Mode | Mobile Behavior |
| :--- | :--- |
| `tone_ir` | Fetch live `tone.blocks/v1` JSON from the slot's validated `tone_ir_endpoint` (or `mobile_fallback.tone_ir_endpoint`) with authenticated user credentials, validate locally against `tone-ir-golden.json`, and render natively via the L1 Tone IR engine. Degrade to `summary_card` on offline/network error. |
| `tone_ir_compact` | Render a compact mobile-optimized L1 Tone IR projection (fetched from `tone_ir_endpoint` when provided, or compact native table/record card projection for Tier 1.5 data views). |
| `summary_card` | If a valid `tone_ir_endpoint` is present, fetch live `tone.blocks/v1` JSON with authenticated user credentials and render natively via Tone IR renderer. On network/offline error or absent `tone_ir_endpoint`, degrade gracefully to a native static summary card with retry and safe Web Shell link (never opening bare `/apps/<slug>/index.html` without a host shell). |
| `link` | Render a concise native external-link card opening the host Web Shell route in system browser (`SFSafariViewController` / Chrome Custom Tabs). |
| `hidden` *(or legacy `hide`)* | Hide the slot entry completely on mobile. |

For `l1_block` slots:
- If `meta.tone_ir` is present, validate and render natively.
- If `meta.tone_ir` is absent and `tone_ir_endpoint` is present (e.g., `ext-pm` `pm.milestones.timeline` → `/api/v1/ext/routes/ext-pm/mobile/milestones`), fetch live `tone.blocks/v1` JSON from `tone_ir_endpoint`, validate locally, and render natively; fall back to a friendly native error/retry card on failure.

---

## 6. External Plugin Mobile Summary Endpoint Convention

External plugins exposing mobile L1 views implement read-only authenticated routes under their plugin HTTP router:

- `GET /mobile/summary` → proxied by host at `GET /api/v1/ext/routes/<slug>/mobile/summary`
- Optional specialized L1 views (e.g., `GET /mobile/milestones` → `GET /api/v1/ext/routes/ext-pm/mobile/milestones`)

Requirements:
1. Return `Content-Type: application/json` containing a valid `tone.blocks/v1` document (`schema_version`, `title`, `blocks` or `root`).
2. Strictly filter all queried rows by the authenticated `Principal` (`UserID`, `OrgID`, `Role`, `SpaceSlug` / `SpaceRoles`) propagated by the host — zero cross-space or unauthorized data leakage.
3. Return a clean empty-state Tone IR card when the user has zero matching items (never raw 500s or empty `{}`).

---

## 7. Interactive `ToneIRCallbacks` & Personal Mode (`org.mode == "opc"`)

- **`ToneIRCallbacks`**: Native mobile Tone IR button/form actions dispatch to real host endpoints:
  - `action://<domain>/<action>` → host Ontology Action execution endpoint;
  - `/api/v1/ext/routes/<slug>/...` → same-origin plugin proxy (re-validated against the same `tone_ir_endpoint` rules).
  - When an action triggers HITL approval (`approval_required` / HTTP `202`), display a calm confirmation banner without exposing internal stack traces.
- **Personal Mode (`org.mode == "opc"`)**:
  - Hide the Approvals navigation tab when `org.mode == "opc"` and `pending_approvals_count == 0`; surface it automatically when `pending_approvals_count > 0` or upon upgrading to `enterprise`.
  - Default workspace space converges via host `DefaultSpaceResolver` (`default_space_slug` in `GET /api/v1/spaces` preferring `personal-<username>` in `opc` mode while preserving full `/api/v1/spaces/org-all` route compatibility).
  - Dynamically render installed external plugin entries from `ui_manifest.slots` (`nav.workspace` / `view.route`) so newly installed or removed plugins appear/disappear on manifest refresh without an app release.

---

## 8. L2 Agent Streaming, Mid-Flight Steer & Clarify Protocol (`ADR-0017`)

All four client platforms (Web, Desktop, iOS, Android) share the same L2 Agent Run wire protocol verified by [`agent-stream-wire-golden.json`](agent-stream-wire-golden.json) and the same client reconciliation state machine verified by [`thread-state-ledger-golden.json`](thread-state-ledger-golden.json):

### 8.1 Endpoints & Wire Envelopes (`fdbase-rust` Native REST + POST SSE + `?since=<rev>`)

| Endpoint | Method | Purpose & Mobile Degradation Contract |
| :--- | :---: | :--- |
| `/api/v1/capabilities` | `GET` | Handshake returning `server_version`, `api_version`, `min_client_version: { desktop, ios, android }`, `enabled_plugins`, and `features` for skew & dynamic Core Plugin gating. |
| `/api/v1/events/stream?since=<rev>&space_id=<id>` | `GET` (SSE) | Global monotonic `rev` event bus with 512-event ring buffer (`approval_created`, `approval_decided`, `conversation_updated`, `heartbeat`, `removed`, `resync_required`, `update_available`). Reconnects with `?since=<last_rev>` and `Last-Event-ID`; on `resync_required`, triggers snapshot resync. |
| `/api/v1/conversations/{id}/messages/stream` | `POST` (SSE) | Native Rust conversation message send & token stream (`content`, `provider_id?`, `model_override?`, `reply_to_id?`, `referenced_doc_ids?`). Never auto-retries POST on disconnect to prevent duplicate user messages. |
| `/api/v1/conversations/{id}/stop` | `POST` | Aborts active generation on a conversation. |
| `/api/v1/kb/*`, `/api/v1/tables*`, `/api/v1/calendar/*`, `/api/v1/ontology/*` | REST | Native Core Plugin endpoints scoped by top-level `space_id` query/body parameter (eliminating legacy `/api/v1/ext/routes/workspace-*` proxy indirection). |
| `/api/v1/agent/runs/{run_id}/events` | `GET` (SSE) | Streams `AgentStreamEnvelope` (`seq`, `run_id`, `type`, `reason?`, `timestamp`, `payload?`, `truncated?`). Supports `Last-Event-ID` reconnect catch-up. On ring eviction (`buffer.gap`, `seq: 0`), clients MUST re-fetch the thread/run snapshot (`run.snapshot`) and reconcile through `ThreadStateLedger` without dropping live messages. Payloads `> 32 KiB` are offloaded to `BlobStore` CAS and arrive with `truncated: true`. |
| `/api/v1/agent/runs/{run_id}/steer` | `POST` | Server-authoritative mid-flight steering (`mode`: `"interrupt" \| "append" \| "promote_subagent"`), deduplicated by `client_send_key`. In Phase C (`waiting_approval`), the host cancels pending HITL approvals with audit reason `"cancelled_by_steer"` (never auto-approving). In Phase D (terminal), returns `HTTP 409`. On legacy `404`, mobile gracefully falls back to normal message send. |
| `/api/v1/agent/runs/{run_id}/clarify/{question_id}` | `POST` | Submits initiator-only structured answers (`answers` map) to a pending `clarify.requested` prompt. Emits `clarify.answered` over SSE so all connected clients dismiss the card in `< 200 ms`. Non-initiators receive `HTTP 403`. |

### 8.2 Cross-Platform `ThreadStateLedger` & Tone IR v2 Mobile Cards

- **Ledger Invariants (`L-01` ~ `L-12`)**: Verified via [`thread-state-ledger-golden.json`](thread-state-ledger-golden.json):
  - `decideSnapshotApplication` 8-row truth table (`reconcile` / `block` / `cache-metadata`);
  - `LEDGER_MAX_ENTRIES = 1000` bounded FIFO maps, `VANISH_GUARD_WINDOW_MS = 600000`, `PENDING_REPLACEMENT_TTL_MS = 300000`;
  - `SendKey` identity stability across `optimistic-*`, `local_user_*`, `outbox_*` → server-assigned `msg-*`;
  - 4-tuple tool part key `buildToolPartKey = "${runId}:${messageId}:${partIndex}:${toolCallId}"` preventing cross-turn `call_0` collisions;
  - `reason: "reset"` on `run.terminal` / generating transitions MUST suppress all turn-completion side effects (sound, scroll, fold, badge).
- **Tone IR v2 (`tone.blocks/v2`) Mobile Native Fallback Cards**: Verified via [`tone-ir-golden.json`](tone-ir-golden.json):
  - `clarify_form` (`FormBlock` + `action_submit`): native single-select / multi-select / recommended badge / free-text supplement card for `/clarify`.
  - `ontology_impact_card` (`AppPage` → `DiffReviewBlock` + `ApprovalActionCard` + `data_query`/`action_submit`): zero-DB-write What-If Before→After PSP-redacted diff card for HITL approval.
- **3-Tier `mobileFallback` Degradation Matrix**:
  - `tone_ir` / `tone_ir_compact` → render native L1/v2 Tone IR (`clarify_form`, `ontology_impact_card`, or plugin `tone_ir_endpoint`);
  - `summary_card` / `link` → render calm native summary card with safe Web Shell handoff when offline or desktop-only;
  - `hidden` (alias `hide`) → omit slot cleanly on mobile.

### 8.3 Downstream `upstream-lock.json` Synchronization

Downstream `fdbase/ios` and `fdbase/android` repositories mirror all locked mobile contract files under `contracts/` and pin the exact `fdbase/fdbase` `main` commit SHA and `sha256` digest per file in `contracts/upstream-lock.json`. Any contract update in `fdbase/fdbase` MUST pass both Rust (`fdbase-conformance openapi` / `e2e_v0_2_events`) and Web Golden gates before mobile lockfiles are bumped.
