---
description: Read first for an overview of FDBase's Visual SSOT design documents and canonical dark-mode reference.
---

# FDBase Design System (Visual SSOT)

`docs/design/` is the single source of truth (Visual SSOT) for FDBase's desktop web interface (`web/`). It faithfully adopts the quiet, high-contrast neutral visual language of **Codync** (Apache-2.0) and maps its tokens, layout geometry, notification discipline, and CSS/Base UI conventions onto FDBase's product surfaces (**Spaces**, **Conversations**, **Approvals**, **Knowledge Base (KB)**, **Tables**, and **Settings**).

Every visual change in `web/src/` must conform to these documents. When a token or pattern is missing, add it to `web/src/styles/theme.css` and document it here before using it in a view.

## Documents

- **[Visual language](visual-language.md)** — The Five Rules, exact Light & Dark palettes, spacing scale (`2–40px`), radius scale (`6–22px` + pill), typography ramp, motion curves, 3-column shell geometry (`WindowBar`, `NavRail`, `SplitCard`, `Roster`, `40px` tables), card anatomy, and pre-merge review checklist.
- **[Notification dots](notification-dots.md)** — The Three Dots discipline (one dot, zero numeric count badges): Unread (ink), Needs you / Approval (amber), and Failed (coral), priority rules, exact `NavRail` and `Roster` placement, and read-state semantics.
- **[Desktop styles](desktop-styles.md)** — CSS and `@base-ui/react` engineering conventions for `web/src/`: where styles live, zero static inline styles, Base UI `[data-*]` state styling, `stylelint` token enforcement (`--fix`), text-fit rules, and the Chinese IME `isComposing` rule.
- **[Global companion side pane](side-pane.md)** — Architecture and UX specification for the global multi-tab right side pane: independent dual-panel shell geometry, single-row dynamic tab bar (`⌄` overview / `+` / fullscreen / collapse), minimal Antigravity/Codex-grade New Tab launcher (zero plugin-store clutter), parent-child plugin Tab Registry (`ADR-0008`), workspace vs. session-scoped tab retention, and empty-state purification.

## Visual reference

- **[Desktop dark reference](reference/desktop-dark.png)** — Canonical dark-mode reference showing the 3-column chrome (`WindowBar` + `NavRail` + inset `16px`-rounded `SplitCard`), tonal step separation without double borders, and quiet monochrome restraint.

![FDBase desktop dark reference](reference/desktop-dark.png)
