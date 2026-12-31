---
description: Read before changing when a dot, status mark, or notification indicator appears in FDBase.
---

# Notification dots

How every FDBase surface shows that something needs attention: **one dot, zero numeric count badges**. Never render numeric unread pills (`3`, `12`, `99+`) on navigation buttons, Space groups, or Conversation rows.

## Contents

- [Who notifies](#who-notifies)
- [The three dots](#the-three-dots)
- [Colors](#colors)
- [Cards that wait on you](#cards-that-wait-on-you)
- [Where the dots are](#where-the-dots-are)
- [Read state](#read-state)
- [Protocol](#protocol)

## Who notifies

**Who initiated the work decides whether it notifies**, not which Space or list it appears in.

- **User-initiated Conversations & actions** notify: any Conversation the user started in a Space, and any explicit action or tool run triggered by the user (including external MCP-triggered runs on the user's behalf). Their `Roster` rows receive dots and bubble up to `NavRail` and Space group headings.
- **Background automated runs** (scheduled KB syncs, background table indexing, autonomous sub-tasks) never emit unread white dots by default. If a background run requires human sign-off, it raises an **Approval** card — the **Approvals** rail item and the parent Space/Conversation carry the amber dot.
- **Pending Approvals** always notify on both the **Approvals** `NavRail` entry and the originating Conversation row until explicitly resolved.

## The three dots

| Dot | Means | Goes away |
| --- | --- | --- |
| ⚪ **Unread** (ink: `#DFDFDF` dark, `#1A1C1F` light) | A new assistant reply, or a user-started run finished and hasn't been viewed yet | Once the Conversation is opened and visible |
| 🟡 **Needs you / Approval** (amber: `#F0A030`) | A card waits on the user: an Approval, a decision/choice, or a connector sign-in | **Only** once approved, rejected, or answered — opening the view is not enough |
| 🔴 **Failed** (coral red: `#E07A66` dark, `#C4503E` light) | A user-started Conversation turn, KB ingest, or Table job failed or was stopped | Once opened, retried, or dismissed |

- **Never a number.** When multiple states apply to the same Conversation, Space, or `NavRail` entry, exactly **one** dot renders using strict priority: **amber (`Needs you / Approval`) > red (`Failed`) > white (`Unread`)**.
- **One visual family**: all three dots are solid filled circles with no ring icon or label inside.
  - Size on desktop: `8px` diameter in `Roster` rows and group headings; `7px`–`8px` on `NavRail` buttons with a `1.5px solid var(--window-chrome)` cutout border so the dot separates cleanly from the icon.
- Manually cancelling/stopping your own running turn is not an error and does not leave a red dot.

## Colors

| State | Token | Dark | Light | Notes |
| --- | --- | --- | --- | --- |
| Unread | `--accent-fill` | `#DFDFDF` | `#1A1C1F` | Primary ink fill |
| Needs you / Approval | `--warning` (dot) / `--attention` (text) | `#F0A030` / `#ECAF52` | `#F0A030` / `#936000` | Amber mark only; never a full-row fill |
| Failed | `--dot-failed` | `#E07A66` | `#C4503E` | Coral red — distinct from `--danger` |

`--dot-failed` is intentionally separate from `--danger` (`#E02E2A` / `#FF6764`), which is reserved for destructive buttons and error copy. `#E07A66` (dark) and `#C4503E` (light) sit harmoniously beside amber `#F0A030` without shouting over it while exceeding WCAG 1.4.11 non-text contrast (`3:1`): `#E07A66` on `#181818` is `6.0:1`, and `#C4503E` on `#FFFFFF` is `4.6:1`.

## Cards that wait on you

A single authoritative backend state determines whether an item waits on the user; the web client renders what the server reports. A waiting card is in one of three states: **waiting**, **answered** (`approved` / `rejected` / `resolved`), or **no longer valid** (`expired` / `cancelled`).

| Card | Does execution pause? | Answered by | No longer valid when |
| --- | --- | --- | --- |
| **Approval** (tool execution, KB write, Table mutation, external action) | Yes | Explicit **Approve** or **Reject** click (typing a chat message does not resolve it) | Cancelled, stopped, or expired by policy |
| **Choice / Decision** | No (asks and waits or ends turn) | Clicking an option, or sending a reply in the waiting Conversation | Superseded by a new prompt, stopped, or task ended |
| **Connector / Auth sign-in** | Yes (turn pauses until authenticated) | Completing sign-in or clicking Cancel | Persists across reload until completed or cancelled |
| **Review / Confirmation** (batch Table edit or KB publish) | Yes | Confirming or dismissing the card | Cancelled or superseded |

## Where the dots are

- **`NavRail` buttons (`40×40px`)**:
  - Positioned at **`position: absolute; top: 5px; right: 5px;`** on the `40×40px` nav button, clear of the centered glyph.
  - Displays the highest-priority dot (**amber > red > white**) across all items in that section (**Conversations**, **Approvals**, **KB**, **Tables**); hidden when everything is seen and resolved.
  - **Approvals** rail button shows the amber `--warning` dot whenever one or more Approvals are pending (never a count badge).
- **`Roster` rows (Conversations & Spaces list)**:
  - Exactly **one** indicator per row, placed at the **trailing end** of the row (never a leading dot before the title, and never a numeric unread pill).
  - While an Approval or waiting card is active: solid amber `--warning` dot (plus optional `--attention` status text in the secondary preview line).
  - While a turn is actively streaming/running: working spinner (no white unread dot while streaming).
  - Once finished and unseen: solid ink dot (`--accent-fill`) for completed replies, or solid coral dot (`--dot-failed`) for failed turns.
  - Once seen: completed rows show nothing; an unresolved failed item dims its coral dot to `45%` opacity until retried or dismissed.
- **Folded Space / group headings**:
  - Show the highest-priority dot of user-initiated items inside the collapsed group (`amber > red > white`); show nothing when all items inside are seen and resolved so a heading never traps an un-clearable dot.
- **Settings / updates**:
  - Update availability on the `NavRail` Settings button uses a single quiet dot (never a version badge or banner count).

## Read state

The server is the single source of truth for read and approval state so marking an item read in one browser tab clears it everywhere.

- **Visible-pane rule**: Opening a Conversation marks its messages read (`unread` white dot clears, and unseen `failed` coral dot dims/clears) **only when the Conversation canvas is actually visible** — never while hidden behind another `NavRail` tab, a full-screen modal, or a background browser tab.
- **Approvals never auto-clear on view**: Visiting the **Approvals** view or opening a Conversation containing a pending Approval card never clears the amber dot. Only a server-confirmed `approve`, `reject`, or `cancel` transition clears it.

## Protocol

Keep notification state additive and explicit in API payloads:

- Conversation / Space summary rows expose a single resolved `dot?: 'needsYou' | 'failed' | 'unread'` (omitted when none), alongside `pendingApprovalCount` for internal ordering — clients render the dot from `dot` and never display numeric pills.
- Approvals summary exposes `hasPendingApprovals: boolean` (mapping to the amber `--warning` dot on `NavRail`).
- Client acknowledges viewed Conversations via an idempotent mark-read call once the active Conversation is rendered in a visible viewport.
