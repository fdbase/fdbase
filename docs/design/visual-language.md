---
description: Read before designing or reviewing FDBase screens, color tokens, typography, spacing, radii, motion, or 3-column shell layout.
---

# Visual language

How every FDBase screen looks: quiet, black and white, content first and chrome out of the way, faithfully derived from the Apache-2.0 Codync visual language (canonical reference in [`reference/desktop-dark.png`](reference/desktop-dark.png)). All design tokens live in `web/src/styles/theme.css`; this document defines how to use them across **Spaces**, **Conversations**, **Approvals**, **Knowledge Base (KB)**, **Tables**, and **Settings**. CSS and `@base-ui/react` implementation rules are in [Desktop styles](desktop-styles.md); status indicator rules are in [Notification dots](notification-dots.md).

## Five rules

1. **One ink, three strengths.** Text is `--text`, `--secondary`, or `--tertiary`; nothing else carries meaning by color. Never dim text with `opacity`.
2. **Fill steps, not lines — Fill OR border, never both.** A surface is set off by a fill a step away from what is behind it: the page (`--background`), the list column (`--surface`), the agent bubble (`--chat-agent`), then tints of the ink over it: `--group`, `--field`, and `--field-strong` for what is pressed or chosen. **Fill or border, never both.** Only floating layers (sheets, dialogs, popovers, menus, and the message composer) receive the 1px `--outline`. A dashed outline marks only a card that is not counted like its neighbors (for example, unscheduled/pending follow-up items or overflow drafts waiting to be committed).
3. **Three levels of type per block.** A card, roster item, or table block uses at most a headline, body, and caption.
4. **One radius scale, one spacing scale.** No value outside the tokens below; lint checks enforce this on every stylesheet and view ([What is checked](#what-is-checked)).
5. **Every element has a job.** If its job cannot be stated in one sentence, or the same fact is already shown elsewhere on screen, remove it ([Review](#review)).

## Color

| Use | Token |
| --- | --- |
| What is read: titles, answers, messages, cell values | `--text` |
| Supporting words: quoted requests, hints, inactive controls | `--secondary` |
| Metadata: timestamps, space labels, counts, column subtitles | `--tertiary` |
| The one primary action on a screen | `--accent-fill` / `--on-accent` (black / white), at most one per screen, never inside a card |
| Grouped rows inside a sheet or settings section | `--group` |
| A well, a text field, a hovered row or button, a chosen list row | `--field` |
| Pressed state; a chosen control; hovered where the ground is already `--field` | `--field-strong` |
| Needs you / Approval waiting | `--warning` (amber dot/mark) and `--attention` (amber status text): the status mark or label only, never a full-row fill. Find-in-page highlights are the sole amber ground (`--find-match`) |
| Error, destructive | `--danger` (red): error text only. `--danger-fill` / `--on-danger` is the ground of a destructive confirm button (one red in both themes on which white text reads clearly). `--danger-tint` lies behind an inline error in a conversation or dialog, nowhere else |
| Failed notification dot | `--dot-failed` (coral red, distinct from `--danger`; see [Notification dots](notification-dots.md#colors)) |
| What must not follow the theme | `--white`, `--black`, `--shade`: paper under a QR code or preview, a knob, a dark stage, or a scrim/tag over an image |
| Identity | A Space's own restrained swatch color, on its avatar/swatch only; external service/connector logos in their official brand colors only |

No green or blue in UI chrome (diff `--added`/`--removed`, an explicit update dot, and user-selected interactive Accent Color overrides excepted), no gradients, no status dots beside every row, and no tinted backgrounds for emphasis. Both themes are designed, not inverted: every token declares explicit Light and Dark values in `apps/web/src/styles/theme.css`.

### Exact Light & Dark palette values

The desktop palette is a quiet neutral set:

| Token | Light | Dark | Role |
| --- | --- | --- | --- |
| `--background` | `#ffffff` | `#070708` | Base obsidian ground (Main stage, Side Pane, code blocks — strictly 2-tone dark) |
| `--surface` | `#f5f6f8` | `#15151a` | Unified elevated dark tier (Sidebar, chrome, cards, roster) |
| `--window-chrome` | `#f1f2f5` | `#15151a` | Outer frame & `NavRail` (same `#15151a` tier as `--surface`, zero muddy extra gray steps) |
| `--panel` | `#ffffff` | `#15151a` | Floating menus, popovers, and composer (separated by `1px --outline` hairline) |
| `--sheet` | `#ffffff` | `#15151a` | Modal sheets & dialogs (separated by `1px --outline` + scrim) |
| `--chat-agent` | `#eeeeee` | `#15151a` | Assistant reply surface |
| `--chat-user` | `#e2e2e2` | `#15151a` | User message bubble on desktop |
| `--composer-fill` | `#ffffff` | `#15151a` | Floating message composer fill |
| `--code-background` | `#f5f6f8` | `#070708` | Code block surface |
| `--text` | `#15171c` | `#f2f2f5` | Primary ink (pure cool-neutral soft white; `--text-rgb`: `21, 23, 28` light; `242, 242, 245` dark) |
| `--secondary` | `#4c515c` | `#b4b4bc` | Secondary ink (crisp silver supporting text & resting icons) |
| `--tertiary` | `#7a808d` | `#767680` | Tertiary ink (timestamps, placeholders, muted metadata) |
| `--accent-fill` | `#15171c` | `#f2f2f5` | Primary ink pill fill (`--on-accent`: `#ffffff` light; `#070708` dark) |
| `--group` | `rgba(var(--text-rgb), 0.049)` | `rgba(var(--text-rgb), 0.04)` | Grouped section tint inside sheets and settings |
| `--field` | `rgba(var(--text-rgb), 0.053)` | `rgba(var(--text-rgb), 0.06)` | Wells, hovered rows/buttons, chosen list rows |
| `--field-strong` | `rgba(var(--text-rgb), 0.11)` | `rgba(var(--text-rgb), 0.10)` | Pressed controls, active nav/tabs, hover on `--field` |
| `--roster-selected` | `rgba(21, 23, 28, 0.053)` | `rgba(255, 255, 255, 0.07)` | Selected row in the left `Roster` column |
| `--border` | `rgba(21, 23, 28, 0.09)` | `rgba(255, 255, 255, 0.08)` | Subtle hairline |
| `--chrome-stroke` | `rgba(21, 23, 28, 0.09)` | `rgba(255, 255, 255, 0.08)` | SplitCard frame and circular header button stroke |
| `--outline` | `rgba(21, 23, 28, 0.14)` | `rgba(255, 255, 255, 0.14)` | 1px outline on floating layers (composer, sheets, dialogs, menus) |
| `--stroke-strong` | `rgba(21, 23, 28, 0.14)` | `rgba(255, 255, 255, 0.14)` | Input field outline when resting |
| `--focus` | `rgba(var(--text-rgb), 0.5)` | `rgba(var(--text-rgb), 0.5)` | Focus ring around active text inputs |
| `--selection` | `rgba(var(--text-rgb), 0.2)` | `rgba(var(--text-rgb), 0.2)` | Text selection highlight |
| `--attention` | `#936000` | `#ecaf52` | Amber status text for pending approvals / needs-you |
| `--warning` | `#f0a030` | `#f0a030` | Amber dot & mark for approvals / needs-you |
| `--danger` | `#e02e2a` | `#ff6764` | Error & destructive text |
| `--danger-fill` | `#e02e2a` | `#e02e2a` | Destructive confirm button fill (`--on-danger`: `#ffffff`) |
| `--danger-tint` | `color-mix(in srgb, var(--danger) 12%, transparent)` | `color-mix(in srgb, var(--danger) 12%, transparent)` | Inline conversation/dialog error wash |
| `--dot-failed` | `#c4503e` | `#e07a66` | Failed notification dot (coral, never `--danger`) |
| `--find-match` | `color-mix(in srgb, var(--attention) 40%, transparent)` | `color-mix(in srgb, var(--attention) 40%, transparent)` | Find-in-page match highlight |
| `--scrim` | `rgba(0, 0, 0, 0.3)` | `rgba(0, 0, 0, 0.5)` | Backdrop dim behind modal dialogs |
| `--white` / `--black` / `--shade` | `#ffffff` / `#000000` / `rgba(0, 0, 0, 0.6)` | `#ffffff` / `#000000` / `rgba(0, 0, 0, 0.6)` | Theme-invariant tokens |

An assistant reply in a Conversation always sits in a bubble (`--chat-agent`), never directly on `--background`, regardless of whether it contains prose, code, a table, or a folded long message; an attached KB document or generated artifact renders as a card of its own.

## Two-Layer Theme Architecture

FDBase separates visual customization into two orthogonal layers (**Theme Pack** as a declarative plugin vs. **Accent Color** as a user appearance setting; see [DECISIONS.md](../DECISIONS.md) `#25`):

1. **Theme Pack (Plugin)**: Declarative JSON OKLCH token packs (`asset_kind: "theme"`, stored in `plugins/themes/*.json` and signed in `plugins/registry/index.json`). A Theme Pack controls surface and canvas geometry (`--background`, `--surface`, `--window-chrome`, `--panel`, `--sheet`, `--chat-agent`, `--chat-user`, `--composer-fill`, `--code-background`), ink ladder (`--text`, `--secondary`, `--tertiary`), hairlines and borders (`--border`, `--chrome-stroke`, `--outline`, `--stroke-strong`), syntax/diff tokens, and the pack's default accent (`--accent`, `--accent-fill`, `--on-accent`). Packs contain **zero JS and zero arbitrary CSS injection** (validated by `fdbase-conformance fitout` `check_theme_tokens`, which rejects `url(`, `expression(`, `@import`, `javascript:`, and `<script>`), and are discovered, installed, and switched through **Settings → Plugins (Themes)** / Plugins Marketplace (official packs: `tone-paper-light`, `tone-obsidian-dark`, `tone-slate-pro`).
2. **Accent Color (Appearance Setting)**: A lightweight user-level interactive emphasis override in **Settings → Appearance** (`default | monochrome | cobalt | indigo | emerald | terracotta | rose`). Users customize interactive accent color independently without installing or authoring a new Theme Pack.

### 3-Layer Cascade

Both NSH desktop (`applyRuntimeTheme`) and Web (`apps/web/src/styles/theme.css`) evaluate color tokens in a strict three-layer cascade:

```text
Layer 1: Base Color Scheme        (system | light | dark)
    └─▶ Layer 2: Active Theme Pack (tone-paper-light | tone-obsidian-dark | tone-slate-pro)
            └─▶ Layer 3: Accent Color override (applied only when accentColor != "default")
```

- **Web DOM bindings**: `html[data-theme]` (Layer 1, unset for `system` + `@media (prefers-color-scheme: dark)`), `html[data-theme-pack]` (Layer 2), and `html[data-accent]` (Layer 3).
- **NSH runtime bindings**: `appearanceMode` (Layer 1), `activeThemePreset` (Layer 2), and `accentColor` (Layer 3), merged cleanly with typography scaling (`--ui-font-size` / `--scale`) so changing font size never clobbers the active Theme Pack or Accent Color, and vice versa.

### Shared Accent Color Palette (WCAG AA `>= 4.5:1`)

Every Accent Color preset is shared verbatim across NSH and Web. Every pair is mathematically verified to satisfy WCAG AA (`>= 4.5:1`) for both `--on-accent` on `--accent-fill` and `--accent` on `--background` / `--surface`:

| `accentColor` | Light `--accent` / `--accent-fill` | Light `--on-accent` | Dark `--accent` / `--accent-fill` | Dark `--on-accent` | Notes |
| --- | --- | --- | --- | --- | --- |
| `default` | Follows active Theme Pack (`#15171C` paper/obsidian; `#355C8C` `tone-slate-pro`) | `#FFFFFF` | Follows active Theme Pack (`#F2F2F5` paper/obsidian; `#6B9AD4` `tone-slate-pro`) | `#070708` | No Layer 3 override; inherits pack default accent |
| `monochrome` | `#15171C` | `#FFFFFF` | `#F2F2F5` | `#070708` | Canonical Tone UI ink emphasis (Light `17.93:1` / `16.58:1`; Dark `18.02:1` / `16.29:1`) |
| `cobalt` | `#0066DD` | `#FFFFFF` | `#4099FF` | `#070708` | Calibrated interactive blue (Light `5.32:1` / `4.92:1`; Dark `6.92:1` / `6.25:1`) |
| `indigo` | `#4F46E5` | `#FFFFFF` | `#818CF8` | `#070708` | Crisp indigo emphasis (Light `6.29:1` / `5.81:1`; Dark `6.75:1` / `6.10:1`) |
| `emerald` | `#157347` | `#FFFFFF` | `#34C77B` | `#070708` | Deep emerald emphasis (Light `5.87:1` / `5.43:1`; Dark `9.21:1` / `8.32:1`) |
| `terracotta` | `#B84A32` | `#FFFFFF` | `#E57A61` | `#070708` | Warm terracotta emphasis (Light `5.17:1` / `4.78:1`; Dark `6.99:1` / `6.32:1`) |
| `rose` | `#BE185D` | `#FFFFFF` | `#F472B6` | `#070708` | Restrained rose emphasis (Light `6.04:1` / `5.58:1`; Dark `7.60:1` / `6.87:1`) |

### Strict Guardrail: Interactive Emphasis Only

- **Allowed scope**: Accent Color overrides **only** interactive emphasis tokens — primary button (`--accent-fill` / `--on-accent`; NSH `primary` / `primary-foreground`, `sidebar-primary` / `sidebar-primary-foreground`), active switches/toggles, keyboard focus ring (`--focus`; NSH `ring` / `sidebar-ring`), text selection (`--selection`), and active interactive highlights/links (`--accent`).
- **Forbidden mutations**: Accent Color **MUST NEVER** mutate semantic status tokens — `--danger`, `--danger-fill`, `--on-danger`, `--danger-tint`, `--warning`, `--on-warning`, `--attention`, `--added`, `--removed`, `--dot-failed`, `--dot-update`, or `--find-match`. Semantic red, amber, coral, and diff green remain invariant regardless of the user's chosen Accent Color.

## Typography

Every font size is a step on the platform type ramp (`--text-*`, scaled by `--scale` when text-size scaling is active; body default `14px`, callout and menus `13px`, caption `12px`, section titles `16–18px`, page titles `20px`, standard Regular `400` body weight):

| Role | Token | Default size | Weight |
| --- | --- | --- | --- |
| Pairing / verification code | `--text-display` | `48px` | medium, monospace |
| Hero / empty-state title | `--text-large-title` | `26px` | medium |
| Page title | `--text-title` | `20px` | medium |
| Major section heading / dialog & sheet title | `--text-title2` | `18px` | medium |
| Card title (with subtitle), roster/panel heading | `--text-title3` | `16px` | medium |
| Messages, answers, single-line rows, selected background-filled rows, table cells | `--text-body` | `14px` | regular; medium only for titles paired with a visible subtitle directly underneath |
| Secondary line under a row, menus, secondary buttons, tabs, suggestion chips, controls | `--text-callout` | `13px` | regular |
| Metadata, hints, timestamps, eyebrows, column headers | `--text-caption` | `12px` | regular, `--tertiary` or `--secondary` |
| Fixed-size badge, pill, or compact keycap | `--badge-text` | `10px` | regular; does not scale with `--scale` |

### Strict Two-Tier UI Weight System (90 / 10 Charter)

CJK ideographs carry high intrinsic stroke density. Following Linear, Claude Desktop, and Notion Chinese, FDBase enforces a **Strict Two-Tier UI Weight System** across NSH and Web chrome — **Regular (`400`)** and **Medium (`500`)** only:

| Weight tier | Share | Allowed UI roles |
| --- | --- | --- |
| **Regular** (`--font-weight-regular` / `400` / default) | **~90%** | Body prose, messages, descriptions, single-line list rows without a subtitle below them, **selected nav/roster/sidebar/tab pills & rows that already have a background highlight fill** (never double-emphasize background fill with bold weight), suggestion prompt chips, secondary/ghost/outline/tint buttons, quiet pills/badges/keycaps, weak links (`See all`, `Show more`), table cells & column headers, form field labels, inputs, tooltips, sliders, and **all** metadata, counts, timestamps, and `--tertiary` (`text-ink-tertiary`) eyebrows. |
| **Medium** (`--font-weight-medium` / `500` / `font-medium`) | **~10%** | Strictly reserved for page/header/roster/hero/dialog/sheet/empty-state titles, major section/shelf headings, card or list-row titles **only when paired with a visible subtitle/description directly underneath**, the single primary CTA button (and destructive confirm CTA), and prominent standalone KPI figures. |
| **Semibold** (`--font-weight-semibold` / `600` / `font-semibold`) & **Bold** (`--font-weight-bold` / `700` / `font-bold`) | **0% in UI chrome** | **Forbidden across UI chrome.** Reserved exclusively for user-authored document prose (`Markdown` / rich-text headings `H1`–`H4` and `<strong>`/`<b>` marks) and explicit documented escape hatches. |

**Automated guardrails** (`tools/typography-lint.mjs`, wired into `tools/repo-lint.mjs`):
- `no-nsh-font-semibold`: rejects `font-semibold` across NSH UI chrome (`apps/NSH/src/**`, excluding tests and pure Markdown/rich-text prose theme files `markdownPreset.ts` and `pagesEditorTheme.ts`).
- `no-nsh-font-bold`: rejects `font-bold` in NSH UI chrome (`apps/NSH/src/**`, excluding tests).
- `no-nsh-tertiary-weighted`: rejects combining `text-ink-tertiary` with `font-medium`, `font-semibold`, or `font-bold` on the same element.
- `no-nsh-xs-semibold`: rejects combining `text-xs` with `font-semibold` or `font-bold` on the same element.
- Genuine one-off exceptions (such as inline rich-text editor prose definitions) require an explicit `// repo-lint-disable-next-line <rule> -- reason` comment.

### Default Font (`HarmonyOS Sans SC`) & `MiSans VF` Axis Calibration

`HarmonyOS Sans SC` (`HarmonyOSSansSC.ttf`, `Regular=400, Medium=500, SemiBold=603, Bold=706`) is the **default UI font** across both NSH and Web. Alongside `OPPO Sans 4.0` (`OPPOSans4.ttf`, `400/500/600/700`), `System Native` (`SF Pro` / `PingFang SC`), and `Monospace` (`IBM Plex Mono`), it follows exact standard CSS weight semantics — ensuring NSH's Tailwind classes (`font-normal=400`, `font-medium=500`) render crisp Regular and Medium tiers without weight inflation.

`MiSans VF` (`MiSansVF.ttf`) remains selectable in **Settings → Typography**, but uses a **non-standard** variable `wght` axis (`150–700`: `Normal=305`, `Regular=330`, `Medium=380`, `Demibold=450`, `Semibold=520`, `Bold=630`, `Heavy=700`). When a user manually chooses `misans`, both NSH (`apps/NSH/src/lib/typography.ts`) and Web (`apps/web/src/styles/theme.css` under `[data-font-preset='misans']`) calibrate logical CSS weights onto MiSans VF's visual axis:

| Semantic tier | Logical CSS weight | `HarmonyOS` (default) / `OPPO` / `System` / `Mono` | `MiSans VF` (`misans`, optional) |
| --- | --- | --- | --- |
| Regular (`font-weight-normal` / `--font-weight-regular`) | `400` | **`400`** | `330` (true MiSans Regular) |
| Medium (`font-weight-medium` / `--font-weight-medium`) | `500` | **`500`** | `400` (between MiSans Medium `380` & Demibold `450`) |
| Semibold (`font-weight-semibold` / `--font-weight-semibold`) | `600` | **`600`** | `490` (clean Semibold, below Bold) |
| Bold (`font-weight-bold` / `--font-weight-bold`) | `700` | **`700`** | `600` (clean Bold, below Heavy) |

- **Monotonic slider curve**: NSH `calibrateFontWeight()` passes standard `100–900` weights through directly for `harmony`/`oppo`/`system`/`mono` and maps user body/heading weight sliders (`300–700`) piecewise-linearly onto MiSans VF's `150–700` axis when `sansFamily === "misans"`, preserving strict `normal < medium < semibold < bold` ordering across all presets.
- **Boot / `setTheme(null)` SSOT parity**: `apps/NSH/theme.json` and `apps/web/src/styles/theme.css` declare `'HarmonyOS Sans SC'` with standard `400 / 500 / 600 / 700` weight tokens as the default baseline so initial launch and `setTheme(null)` match `buildRuntimeTheme(DEFAULT_TYPOGRAPHY)` with zero visual jump, while manually selecting `misans` applies the `330 / 400 / 490 / 600` calibration cleanly.

- **Text never leaves its box**: it wraps naturally, or ends in `"…"` ([Text that fits](desktop-styles.md#text-that-fits)).
- Weight and ink establish hierarchy; size steps stay small. Never bold body text for emphasis inside UI chrome.
- **Monospace only for literal machine text** (a command, a file path, a table slug, a tool name, an ID, or a key) in `--secondary`; when quoting a command or payload inside an approval card, place it in a `--field` well (`--radius-s`, `8px × 10px` padding).
- Sentence case everywhere; no all-caps tracked labels, no trailing periods on UI labels.
- **Tabular numerals** (`font-variant-numeric: tabular-nums`) on all aligned digits: timestamps, counts, table numbers, and numbered choices.

## Spacing

Every padding, margin, and gap is a step of one scale (`--space-2` through `--space-40`). Each step has a specific recurring job:

| Token | Value | Job |
| --- | --- | --- |
| `--space-2` | `2px` | A title and the note directly beneath it; a mark inside a compact pill |
| `--space-4` | `4px` | Parts that read as one unit: an icon and word in a chip, inline badge parts |
| `--space-6` | `6px` | A small icon and its label, sides of a small pill, rim padding of a menu |
| `--space-8` | `8px` | Controls in a row, an icon and its text, vertical padding of a list row |
| `--space-10` | `10px` | An avatar/swatch and its name, a heading and its card, top/bottom of a bubble or input |
| `--space-12` | `12px` | Groups inside a card (question, quoted well, answers), horizontal padding of a row |
| `--space-14` | `14px` | Desktop card padding, horizontal padding of a button or field |
| `--space-16` | `16px` | Bubble horizontal padding, gap between cards in a list, SplitCard/dialog body padding |
| `--space-20` | `20px` | Horizontal padding of a sheet or dialog |
| `--space-24` | `24px` | Vertical separation between sections on a Settings, KB, or Tables page |
| `--space-32` | `32px` | Horizontal page margins on a desktop canvas |
| `--space-40` | `40px` | Free side opposite a chat bubble/card; top breathing room above an empty state |

- Any number between two steps snaps to the step whose job it performs.
- Between cards in a Conversation, rely on the transcript's own `gap`; never add extra per-card margins.
- **Soft scroll edges**: Scrolling panes fade content out smoothly behind floating headers or composers over `--edge-size` (`48px`) using a smoothstep gradient — never a hard linear cutoff.

## Shape

One corner radius scale across every surface:

| Token | Radius | Used for |
| --- | --- | --- |
| `--radius-xs` | `6px` | Badges, keyboard shortcut caps, slash-command capsules, compact icon buttons |
| `--radius-s` | `10px` | Rows, code/quote wells, tabs, inputs inside a card, window icon buttons |
| `--radius-m` | `12px` | Inputs on a page, bordered list boxes, selected `Roster` rows, `NavRail` buttons, popovers |
| `--radius-l` | `16px` | Settled cards, KB file cards, notices, chat bubbles, sheets, dialogs, menu rows, and the inset `SplitCard` page frame |
| `--radius-xl` | `22px` | Asking cards (Approvals, Choices), the floating message composer, and floating menus |
| `--radius-pill` | `999px` | Chips, primary ink pills, `Roster` circular outline buttons, and notification dots |

- **Nested radius rule**: A shape nested inside another uses the smaller step — outer radius minus the padding between them (e.g., a `22px` menu with `6px` rim padding gives its rows `16px`).
- **Shadows only on floating layers** (`--shadow-s`, `--shadow-m`, `--shadow-l`, `--shadow-xl`). Nothing resting in the page casts a shadow.

## Motion

Motion is crisp, quiet, and strictly targeted — **never use `transition: all`**.

| Token | Value | Use |
| --- | --- | --- |
| `--ease` | `cubic-bezier(0.25, 0.1, 0.25, 1)` | Default micro-interaction easing |
| `--ease-out` | `cubic-bezier(0.23, 1, 0.32, 1)` | Arrivals: fast out, long settle, zero overshoot |
| `--hover` | `0.12s var(--ease)` | Background, color, and border hover transitions |
| `--fade` | `0.12s var(--ease)` | View, row, and tooltip opacity fades |
| `--press` | `0.05s var(--ease)` | Active press feedback (`transform: scale(0.96–0.98)`) |
| `--morph` | `0.2s cubic-bezier(0.22, 1, 0.36, 1)` | Popover, dialog, and disclosure open/close transitions |
| `--send` | `0.4s cubic-bezier(0.33, 1, 0.68, 1)` | User's newly sent message entering the transcript |
| `--spring` | `linear(0, 0.0712, 0.2244, 0.3992, 0.5638, 0.7018, 0.8077, 0.8834, 0.9342, 0.9663, 0.9853, 0.9958, 1.0009, 1.0028, 1.0029, 1)` | Critically damped `0.3s` spring curve |
| `--layout` | `0.3s var(--spring)` | Panel resize, collapse, and layout transitions |

- Nothing animates on its own (no idle pulses, shimmers, or attention-seeking loops beyond a working spinner while a task runs).
- Honor `@media (prefers-reduced-motion: reduce)` by collapsing `--hover`, `--fade`, `--press`, `--morph`, and `--layout` to `0s`.

## 3-Column Shell Geometry

FDBase's desktop workspace uses a single, immutable 3-column shell (see [`reference/desktop-dark.png`](reference/desktop-dark.png)):

1. **`WindowBar` (`46px` tall)**: Spans the full top edge on `--window-chrome`. Left holds the FDBase mark and version tag; right holds the active context `title-pill`, Command Palette trigger (`⌘K`), and view utility icon buttons (`30×30px`, `--radius-s`).
2. **`NavRail` (`64px` wide)**: Anchored along the left edge below `WindowBar` on `--window-chrome`. Primary navigation buttons (**Conversations / Spaces**, **Approvals**, **KB**, **Tables**) and bottom **Settings** + user avatar sit in a centered column:
   - Each nav button is **`40×40px`** (`--radius-m`, `12px`).
   - Hover fills with `--field`; active route fills with `--field-strong` and switches icon ink to `--text`.
   - Notification dots sit at **`top: 5px; right: 5px`** (see [Notification dots](notification-dots.md#where-the-dots-are)).
3. **Inset `SplitCard` page frame (`--radius-l`, `16px`)**: Occupies all remaining width and height beside `NavRail` and below `WindowBar`, inset inside `--window-chrome` with `border-radius: var(--radius-l)` (`16px`) and `1px solid var(--chrome-stroke)`. Inside `SplitCard`:
   - **Left `Roster` column** (`--surface` ground, `272px` default width, resizable via a `5px` drag handle with a `1px` `--border` hairline):
     - **`54px` Roster header** (`--roster-header-height`) with the section title on the left and **`32×32px` circular outline action buttons** (`--radius-pill`, `1px solid var(--chrome-stroke)`) on the right (search, filter, new conversation/item).
     - Grouped rows (by **Space** or status) with `--radius-m` selection (`--roster-selected`) and trailing notification dot.
   - **Right main canvas** (`--background` ground): Renders the active Conversation, Approval detail, KB document workspace, Table grid, or Settings page.
4. **Single-row toolbars**: Every view header (Conversation, Approvals, KB, Tables, Settings) is strictly a **single horizontal row** — never stack secondary filter bars or duplicate breadcrumb rows on top of a view header.
5. **Tables & structured lists (`40px` row height)**: Data tables in **Tables**, **KB** document lists, and **Approvals** history enforce a **`40px` row height** with **strict vertical centering** (`align-items: center` on flex rows / `vertical-align: middle` on table cells), tabular numerals for counts and dates, and subtle `--border` hairlines between rows without heavy vertical cell borders.

## The card

Every interactive card an agent places in a Conversation — an **Approval**, a **Choice**, a **Connector sign-in**, or a **KB / Table review** — shares one anatomy:

1. **Question**: `--text-title3` medium (`--text`), stating what is asked in plain language.
2. **Context line**: `--text-caption` `--tertiary`, naming the Space, KB, Table, or tool context; its single secondary action (**Show more**) sits at the trailing end in `--text-caption` regular `--secondary` with a chevron.
3. **Quoted material** (when present): the command, SQL/table mutation, or payload preview inside a `--field` well (`--radius-s`, `8px × 10px` padding). An Approval's quoted payload is never truncated out of view.
4. **Answers**: one row per option, `36px` tall, with a `22px` key badge (`--field` fill, number or key in `--secondary` regular) and label in `--text-body` `--text`; the row fills with `--field` on hover/press. No filled rainbow buttons; the first answer is the safe default.
5. **Settled state**: once answered, the card folds to a single `--radius-l` line showing the subject and outcome in `--secondary` (a settled Approval has no fill).

Asking cards span the agent column up to `560px` at default text size; sign-in cards stay compact up to `400px`.

## Controls & transcript elements

- **Icon-only** wherever an icon is unambiguous (always paired with a tooltip / `aria-label`); words only for answers, choices, and a failed message's **Try again** action.
- **Hover and press** use fill steps (`--field` on hover, `--field-strong` on press or active selection), never an outline jump or hue shift; disabled controls render at `40%` opacity.
- **Conversation / tool capsule**: `28px`-tall `--field` pill (`--radius-pill`, no border) at the transcript's left edge summarizing an agent step or tool call: icon + concise action sentence + status mark (working spinner, ink check, `--warning` amber mark, or `--danger` cross). Arguments expand underneath in a `--field` well.
- **Slash commands**: Every `/` command or skill renders as a compact `--field` capsule (`--radius-xs` `6px`, `6px` horizontal padding, `4px` gap between `14px` icon and medium-weight label, no border) wherever it is active.
- **Conclusion / handoff card**: Full column width, `--field` fill, no border, `--radius-l` (`16px`), `14px` padding, with checkmark title (`--text-title3`), `2px` below a `--secondary` routing line, and `10px` below Markdown body text.

## What is checked

Automated lint (`stylelint` on `web/src/**/*.css` and `eslint` on `web/src/**/*.{ts,tsx}`) rejects raw hex/rgb colors, spacing values, corner radii, and font sizes outside `web/src/styles/theme.css` ([The lint](desktop-styles.md#the-lint)).

Not constrained to the spacing/radius scale: explicit widths and heights (e.g., `46px` WindowBar, `64px` NavRail, `40px` table rows), positional offsets (`top`, `right`), `1px` hairlines, measured custom properties (`--composer-height`, `--header-solid`), and SVG glyph geometry. Any other exception requires an explicit inline disable comment stating the reason.

## Review

Before shipping any UI change in `web/src/`, verify every new or modified element:

- What is its job in one sentence? Is the same fact already shown elsewhere on screen? If so, remove it.
- Does it strictly use tokens from `web/src/styles/theme.css` (ink, fill steps, type ramp, spacing, radius, motion)?
- Does it obey **fill OR border, never both** (reserving `--outline` strictly for floating layers)?
- Does it reuse the shared card anatomy, row layout, or Base UI primitives rather than inventing a new shape?
- Does it read cleanly in both **Light** and **Dark** themes, with zero text clipping or overflow?
