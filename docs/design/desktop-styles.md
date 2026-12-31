---
description: Read before styling any component in web/src/, configuring stylelint, or handling Base UI / IME keyboard events.
---

# Desktop styles

How FDBase's desktop web client (`web/src/`) styles its views and primitives. Views hold no ad-hoc styling of their own: colors, spacing, typography, radii, and motion come strictly from `web/src/styles/theme.css` and shared primitives in `web/src/primitives/`. What each token means is defined in [Visual language](visual-language.md); [The lint](#the-lint) enforces these rules automatically.

## Tokens (`web/src/styles/theme.css`)

- **Color**: `--text`, `--secondary`, `--tertiary`, `--danger`, `--attention` (amber status text), `--accent-fill` / `--on-accent`, surfaces (`--background`, `--surface`, `--window-chrome`, `--panel`, `--sheet`, `--chat-agent`, `--chat-user`, `--composer-fill`, `--code-background`), strokes (`--border`, `--chrome-stroke`, `--stroke-strong`, `--outline` for the 1px edge of floating layers only), ink tints (`--group`, `--field`, `--field-strong`, `--roster-selected`, `--focus`, `--selection`), semantic washes (`--danger-tint`, `--find-match`), semantic fills (`--danger-fill` / `--on-danger`, `--warning` / `--on-warning`), failed dot (`--dot-failed`, never `--danger`), `--scrim`, and theme-invariant tokens (`--white`, `--black`, `--shade`).
- **Sheet & dialog token remapping**: Sheets and dialogs sit on `--sheet` (a step above `--background` in dark mode) with grouped rows on `--group` and inputs on `--field`. Inside modal/sheet containers, page surface tokens remap to them (`--background` → `--sheet`, `--surface` → `--group`, `--chat-agent` → `--group`) so views compose inside sheets unchanged.
- **Spacing**: `--space-2`, `--space-4`, `--space-6`, `--space-8`, `--space-10`, `--space-12`, `--space-14`, `--space-16`, `--space-20`, `--space-24`, `--space-32`, `--space-40` ([Spacing](visual-language.md#spacing)). Negative offsets use `calc(-1 * var(--space-8))`.
- **Type ramp**: `--text-display` (`48px`), `--text-large-title` (`26px`), `--text-title` (`20px`), `--text-title2` (`18px`), `--text-title3` (`16px`), `--text-body` (`14px`), `--text-callout` (`13px`), `--text-caption` (`12px`), and fixed `--badge-text` (`10px`).
- **Radius & shadow**: `--radius-xs` (`6px`), `--radius-s` (`10px`), `--radius-m` (`12px`), `--radius-l` (`16px`), `--radius-xl` (`22px`), `--radius-pill` (`999px`). Shadows (`--shadow-s`, `--shadow-m`, `--shadow-l`, `--shadow-xl` / `--shadow-sheet`, `--shadow-popover`) apply exclusively to floating layers.
- **Motion**: `--ease`, `--ease-out`, `--hover`, `--fade`, `--press`, `--morph`, `--send`, `--spring`, `--layout`. **Never use `transition: all`**; always list explicit properties (`background-color`, `color`, `border-color`, `opacity`, `transform`).

## Where styles live

1. **Global tokens & resets**: `web/src/styles/theme.css` (the only file allowed to declare raw hex/rgba color literals) and `web/src/styles/app.css`.
2. **Shell stylesheets**: Co-located beside each shell component in `web/src/shell/` (`window-bar.css`, `nav-rail.css`, `split-card.css`, `command-palette.css`, `whats-new-sheet.css`, `update-ui.css`).
3. **View stylesheets**: Co-located beside each view in `web/src/views/` (`chat-canvas.css`, `approvals-view.css`, `kb-view.css`, `tables-view.css`, `settings-view.css`, `auth-views.css`), with class names scoped by view prefix (e.g., `.roster-*`, `.approvals-*`, `.kb-*`, `.tables-*`).
4. **Zero static inline styles**: Never write static `style={{ padding: 12, color: '#888' }}` in TSX. Inline `style` is permitted **only** for values computed dynamically at runtime (for example, a resizable column width from drag state, a Space avatar swatch from server data, or a measured transform). All static properties of that element remain in its CSS class.
5. **No duplication**: Any pattern repeated across two or more views becomes a shared primitive in `web/src/primitives/` or a shared utility class — never copy-paste blocks across view CSS files.
6. **Pointer affordance**: Clickable controls inherit `cursor: pointer` from a low-specificity `:where(...)` rule in `theme.css` so view-specific cursors win cleanly; text inputs and selectable transcript bodies use `cursor: text`.

## Pages & scroll edges

Scrolling panes blur and fade smoothly into their ground behind floating headers or composers instead of clipping against a hard border:

- **Conversation / canvas with floating header & composer**: Content scrolls underneath the floating header and composer, leaving `--composer-height` at the bottom and fading over `--edge-size` (`48px`) using a smoothstep gradient.
- **`Roster` sidebar list**: Scrolls underneath the `54px` `.roster-header` on `--surface`.
- **Settings, KB, Tables, and modal bodies**: Scroll cleanly inside their pane with no double borders and single-row headers.
- Custom scrollbars are hidden or kept ultra-quiet; never let a scrollbar shift layout width.

## Text that fits

Text never overflows its container regardless of language (including long CJK strings, URLs, or file paths):

- **Default**: Body text and labels wrap naturally (`overflow-wrap: break-word`).
- **Single-line truncation (`.truncate`)**: For names, paths, and row previews — uses `-webkit-line-clamp: 1` with `min-width: 0` inside flex rows so it yields before sibling buttons or icons wrap.
- **Secondary truncation (`.truncate-first`)**: For secondary metadata beside a primary title — yields before the primary title and collapses cleanly when no word fits.
- **Multi-line clamping (`.line-clamp`)**: Uses `--lines` with `overflow-wrap: anywhere` for multi-line previews.
- **No vertical padding on a clamped element**: Place vertical padding on the wrapper element so the next clipped line never peeks into the padding box.
- **App chrome labels never truncate**: Button labels and menu actions wrap or fit cleanly; show full truncated user data via tooltip/title on hover.

## Base UI (`@base-ui/react`) styling conventions

All interactive overlays, menus, popovers, dialogs, switches, tabs, and comboboxes in `web/src/` are built on `@base-ui/react` (`web/src/primitives/BasePrimitives.tsx`). Style interactive and transition states strictly via **Base UI's `data-*` attributes** rather than custom JS toggle classes:

- **Open / close transitions**: Use `[data-starting-style]` and `[data-ending-style]` on backdrops, popups, popovers, and menus (Base UI keeps elements mounted until CSS transitions finish):
  ```css
  .dialog-popup {
    opacity: 1;
    transform: translate(-50%, -50%) scale(1);
    transition: opacity var(--morph), transform var(--morph);
  }

  .dialog-popup[data-starting-style],
  .dialog-popup[data-ending-style] {
    opacity: 0;
    transform: translate(-50%, -50%) scale(0.97);
  }
  ```
- **Selection, highlight, and checked states**: Style keyboard/pointer focus and toggles directly with `[data-highlighted]`, `[data-checked]`, `[data-unchecked]`, `[data-active]`, `[data-selected]`, `[data-open]`, and `[data-disabled]`.
- **Anchored positioning**: Size floating popovers and menus using Base UI's CSS variables `--available-height` and `--anchor-width`, and originate scale animations from `transform-origin: var(--transform-origin)`.
- **Floating chrome rule**: Every Base UI popup (Dialog, Popover, Menu, Command Palette) uses `border: 1px solid var(--outline)` and a floating shadow (`--shadow-popover` / `--shadow-sheet`), matching [Rule 2](visual-language.md#five-rules).

## The lint

Automated style and code checks hold `web/src/` to `web/src/styles/theme.css` ([What is checked](visual-language.md#what-is-checked)):

- **Stylelint token enforcement**: Every raw color literal, spacing length, border radius, or font size outside `web/src/styles/theme.css` fails lint and names the matching token to use.
- **Auto-fix**: Run `npm run lint:css -- --fix` (from `web/`) to rewrite raw values that match a token directly into `var(--space-*)`, `var(--radius-*)`, or `var(--text-*)`. If a value falls between two steps, choose the step whose job it performs.
- **Measured custom properties**: Any layout dimension that is measured rather than chosen from the spacing scale (e.g., `--window-bar-height`, `--nav-rail-width`, `--roster-header-height`, `--composer-height`) must be named as a custom property describing what it measures.
- **Reasoned exemptions only**: When an exception is genuinely required, silence only that declaration with an explicit reason:
  - CSS: `/* stylelint-disable fdbase/design-values -- <why> */` … `/* stylelint-enable fdbase/design-values */`
  - TSX: `// eslint-disable-next-line design/values -- <why>`
  - A disable comment without a reason, or one that no longer suppresses any rule, fails lint.

## Chinese IME (`isComposing`) rule

FDBase is heavily used with Chinese, Japanese, and Korean IMEs (macOS Pinyin, Wubi, etc.). Pressing `Enter` or `Escape` while an IME candidate popup is open must **never** submit a message, confirm a dialog, select a command palette item, or commit an inline table/rename edit.

Every `onKeyDown` handler on `<input>`, `<textarea>`, or `contenteditable` elements **must** guard against active IME composition before handling `Enter`, `Escape`, or shortcut keys:

```ts
function isImeComposing(e: React.KeyboardEvent): boolean {
  return e.nativeEvent.isComposing || e.keyCode === 229;
}

function handleKeyDown(e: React.KeyboardEvent<HTMLTextAreaElement>) {
  if (isImeComposing(e)) return;
  if (e.key === 'Enter' && !e.shiftKey) {
    e.preventDefault();
    submitMessage();
  }
}
```

- Check **both** `e.nativeEvent.isComposing` and `e.keyCode === 229` (Safari/WebKit fires `keydown` with `keyCode === 229` on the confirming Enter stroke even after `compositionend` in some macOS versions).
- Apply this guard universally across: Conversation composer, Command Palette (`⌘K`) search input, `Roster` search and rename dialogs, Approvals comment box, KB search/title inputs, and Tables inline cell editors.
