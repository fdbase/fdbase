# FDBase Mobile External Plugin Protocol (SSOT)

> Single Source of Truth (SSOT) shared across 6 repositories:
> - Host & SDK: `fdbase/fdbase` (`server/pkg/extsdk/v2.go`, `server/internal/api/httpx/ui_manifest.go`)
> - Pure-Native Mobile Clients: `fdbase/ios` (Swift 6 + SwiftUI), `fdbase/android` (Kotlin 2 + Jetpack Compose)
> - External Plugin Suites: `fdbase/workspace-suite`, `fdbase/plugins`
> - Signed Registry: `fdbase/registry`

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
| `render_tier` | Top-level & `meta.render_tier` | `string` | Canonical tier: `"l1_native"`, `"l1_block"`, `"l2_iframe"`, `"l3_iframe"`. |
| `render_mode` | `meta.render_mode` | `string` | Preview/view mode: `"iframe"` or `"stream_pdf"`. |
| `entry_url` | Top-level | `string` | Host-validated iframe entry URL (same-origin `/apps/...`, `/api/v1/ext/...`, or allowlisted HTTPS origin). |
| `tone_ir_endpoint` | Top-level & `meta.tone_ir_endpoint` | `string` | Strict plugin-scoped relative endpoint returning `tone.blocks/v1` JSON (e.g., `/api/v1/ext/routes/<slug>/mobile/summary`). |
| `platforms` | `meta.platforms` | `string[]` | Allowlisted target platforms: `"web"`, `"desktop"`, `"mobile"`. |
| `mobile_fallback` | `meta.mobile_fallback` | `string \| object` | Unified allowlisted fallback policy: `"tone_ir"` (paired with `tone_ir_endpoint`), `"tone_ir_compact"`, `"summary_card"`, `"link"`, `"hidden"` (legacy alias `"hide"` accepted), or structured `SlotMobileFallback` object (`{ "mode": "tone_ir" \| "tone_ir_compact" \| "summary_card" \| "link" \| "hidden" \| "hide", "tone_ir_endpoint"?: ..., "title_zh"?: ..., "title_en"?: ..., "hint_zh"?: ..., "hint_en"?: ..., "action_label_zh"?: ..., "action_label_en"?: ... }`). |
| `tone_ir` | `meta.tone_ir` | `object` | Optional static `tone.blocks/v1` document (validated fail-closed by host and mobile). |

---

## 3. Bidirectional `render_tier` ↔ `render_mode` Derivation

To prevent mobile clients from misclassifying iframe slots as `l1_block` or dropping `entry_url`:

1. **Missing `render_tier` with iframe / Trusted ESM hint**: If `props.render_tier` is absent and ANY of:
   - `props.render_mode == "iframe"`, OR
   - `UISlotContribution.RenderMode` (or inherited top-level `ManifestV2.UI.RenderMode`) is `"sandboxed_iframe"` or `"trusted_esm"`, OR
   - validated `entry_url` starts with `"/apps/"`
   
   then the host automatically normalizes `render_tier = "l2_iframe"` (both top-level and `meta.render_tier`) while preserving the validated `entry_url` (and `trusted_esm` bundle metadata for Web Shell).
2. **Missing `render_tier` with Tone IR hint**: If `props.render_tier` is absent (and not iframe) and the slot declares static `tone_ir` or a valid `tone_ir_endpoint` (or `RenderMode == "tone_ir"`), the host normalizes `render_tier = "l1_block"`.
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
