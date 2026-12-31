---
description: Read before adding or reviewing any native iOS/SwiftUI or UIKit system control in fdbase-ios to enforce the Codync rule #3 native-controls allowlist.
---

# iOS Native Controls Allowlist (Codync Rule #3)

This document defines the exact boundary between **platform-owned native iOS controls** and **FDBase Tone UI custom controls** for `fdbase-ios` (Swift 6 + SwiftUI), faithfully aligned with Codync UI Conventions (rule #3: custom chrome everywhere except explicitly allowlisted system navigation, presentation, and OS integration surfaces).

> **Principle**: Never mix unstyled stock SwiftUI controls (`Form`, `Picker`, `ProgressView`, raw `.sheet`, raw `.toggleStyle(.automatic)`) into Tone UI feature screens. Only the surfaces explicitly allowlisted below may invoke native iOS/UIKit controls directly.

---

## 1. Explicitly Allowlisted Native Controls

| Surface | Allowed Native API | Required Usage Rules |
| :--- | :--- | :--- |
| Top-level app navigation | `TabView` (system tab bar) | Hidden inside active chat transcripts and detail flows. Uses monochrome Tone template icons only; never raw system blue tint. |
| Navigation & toolbar chrome | `NavigationStack`, `ToolbarItem`, `.toolbarTitleMenu`, `.scrollEdgeEffectStyle(.soft, for: .top)` | Toolbar items rely on iOS system sizing and Liquid Glass enclosing surfaces; **never** wrap toolbar buttons in custom rounded fills, `IconButtonStyle`, or duplicate `.glassEffect()`. |
| Native menus & context actions | `Menu`, `.contextMenu` (wrapped via `DropdownMenu` / `.contextActions`) | Must stabilize row identity (`MenuRows`) so background state updates do not reset scroll position or drop taps mid-press. |
| Sheet & modal presentation | `.fdbSheet` / `.fdbOverlay` (backed internally by `NavigationStack` + `Button(role: .close)` / `cancellationAction`) | Feature screens MUST call `.fdbSheet` / `.fdbOverlay` rather than raw `.sheet` / `.fullScreenCover`. System presentation APIs inside the shared chrome primitive are implementation details, not permission to bypass it in feature views. |
| System alerts & confirmations | `.confirmationDialog`, `.alert` (via `.confirmation` / `.notice` / `.textPrompt` wrappers) | Use only for destructive confirmations, irreversible actions, and focused single-field prompts; never block background reconnect flows with modal error alerts. |
| Pull-to-refresh & native reorder | `.refreshable` on plain `List` (`.listStyle(.plain)`, separators & row backgrounds stripped) | Allowed strictly on top-level rosters (conversations, spaces, approvals, compute nodes) where native pull-to-refresh or drag-to-reorder is required. Every other loading state uses the shared `ToneSpinner`. |
| Searchable system pickers | `.searchable` + `.searchToolbarBehavior(.minimize)` | Permitted inside native `NavigationStack` pickers (space/folder picker, model panel, KB document search). |
| OS pickers & file bridges | `.fileImporter`, `.dropDestination`, `.photosPicker` (wrapped in `.quietPresentation`), `SFSafariViewController`, `ASWebAuthenticationSession` | Required for sandboxed OS document access, photo selection, OIDC PKCE sign-in, and external link handoff (zero arbitrary third-party WebViews). |
| Transcript scrolling | `UICollectionView` hosting SwiftUI cells (`.scrollIndicators(.never)`) | Leaves drag, deceleration, and bottom rubber-band physics to UIKit; passive bottom-following MUST pause during active gestures and VoiceOver focus changes. |
| System extensions & widgets | `WidgetKit`, `ActivityKit` (Live Activities / Dynamic Island), `UNUserNotificationCenter`, `LocalAuthentication` | Must consume generated `ToneTokens.swift` and shared `ToneUI` identity primitives; no per-target color re-definitions. |

---

## 2. Disallowed Stock Controls in Feature Screens

Feature targets outside `Sources/ToneUI/Chrome/` MUST NOT invoke:

1. Raw `.sheet(...)` or `.fullScreenCover(...)` (causes open system menus to rebuild and drop taps on state refresh).
2. Stock `Form`, grouped `List` styling with system chrome, or `Section` default backgrounds (use `CardForm` / `CardSection` with `ToneTokens.Colors.group` and hairline dividers).
3. Stock `Picker` menus or wheel pickers (use `ChoicePicker` / `DropdownMenu`).
4. Stock `ProgressView` spinners (use `ToneSpinner`; `.refreshable` is the sole native spinner exception).
5. Stock `Toggle` without `.toggleStyle(.tone)`.
6. Raw `Color.blue`, `Color.accentColor`, `.tint(.blue)`, hardcoded hex colors, or `.glassEffect()` / `.ultraThinMaterial` on solid paper cards, buttons, or navigation rows.
7. Embedded `WKWebView` rendering untrusted third-party plugin HTML/JS (violates Zero-WebView Native Principle; use L1/v2 Tone IR + `mobile_fallback`).

---

## 3. Automated Enforcement

- `fdbase-ios`: `scripts/check-ios-constitution.py` (`TONE-IOS-001..012`) and `.swiftlint.yml` custom regex rules reject disallowed stock controls outside the allowlisted chrome directory.
- `fdbase-android`: Jetpack Compose mirrors the same navigation, sheet, menu, and scroll-edge ergonomics through `ToneUI` design primitives (zero raw Material blue chrome, `softWrap = false` + `maxLines = 1` on compact labels).
- Palette parity: `node --test tools/palette-parity-test.mjs` in `fdbase` verifies zero color drift between `web/src/styles/theme.css` and `docs/contracts/mobile/tone-tokens.json`.
