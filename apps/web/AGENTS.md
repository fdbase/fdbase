---
description: Read before editing any frontend component, hook, state module, or stylesheet under web/**.
---

# Frontend Rules (`web/`)

**Mandatory pre-read**: Before any UI, layout, or styling change, read:
- `docs/design/visual-language.md`
- `docs/design/notification-dots.md`
- `docs/design/desktop-styles.md`

## Visual Tokens & Restraint

- **React 19 + `@base-ui/react` + pure CSS**: All colors, spacing, radii, typography, and motion curves MUST come from `web/src/styles/theme.css` (enforced by `stylelint` + `design-values-css.mjs` + `no-raw-hex`). No Tailwind or static inline styles.
- **Fill OR border, never both**: Surfaces use tonal fill steps (`--field`, `--field-strong`, `--roster-selected`) OR a `1px` border (`--border`, `--outline`, `--chrome-stroke`)—never both; reserve `--outline` and shadows for floating layers.
- **90/9/1 grayscale & Three Dots**: Keep chrome neutral (color only for avatars, amber `--warning`/`--attention` for approvals, `--danger`/`--dot-failed` for errors/failures). Use Three Dots (`⚪` / `🟡` / `🔴`) with zero numeric badges; never dim text with `opacity`.
- **Icon-only when self-evident**: Prefer icon-only buttons when meaning is clear (always include `aria-label` and tooltip); add visible text only for ambiguous actions or choices.

## Motion, Base UI & Input Safety

- **Base UI state transitions**: Animate popovers, dialogs, menus, and sheets with `[data-starting-style]` and `[data-ending-style]` plus theme curves (`--hover`, `--press`, `--morph`, `--layout`).
- **Zero `transition: all` & zero native dialogs**: List explicit animatable properties (`no-transition-all`), respect `prefers-reduced-motion: reduce`, and use `@base-ui/react` dialogs from `web/src/primitives/BasePrimitives.tsx` instead of `window.alert/confirm/prompt` (`no-native-dialogs`).
- **Chinese / CJK IME guard**: Every `Enter` or `Escape` handler on text inputs MUST guard with `event.nativeEvent.isComposing || event.keyCode === 229` before submitting or dismissing.

## View Thinness Discipline

- **Views render state and emit intents**: Keep components under `web/src/views/` free of direct `fetch`/SSE I/O and heavy domain orchestration—extract API calls and state machines into `web/src/hooks/` or `web/src/state/`.
- **Single responsibility (`<= 400` lines target)**: Keep new and refactored views/components focused and small; progressively decompose legacy oversized views (`TablesView`, `SettingsView`, `ChatCanvas`, `KbView`) into thin views + dedicated hooks.
