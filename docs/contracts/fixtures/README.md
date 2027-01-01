---
description: Read when consuming, updating, or adding cross-platform golden UI and parser test fixtures shared by Web, NSH, and iOS regression suites.
---

# Shared Golden UI & Contract Fixtures (`docs/contracts/fixtures/`)

Single-source deterministic fixtures shared across `apps/web`, `apps/NSH`, and `apps/ios` to eliminate cross-platform drift in overflow geometry, bare-link parsing, HTML artifact inset handling, and visual story snapshots.

| File | Scope | Consumers |
| :--- | :--- | :--- |
| `long-words.json` | 42 unbreakable CJK/Latin strings, deep paths, hashes, and narrow-window (`688px`/`768px`) labels | `tools/text-fit.mjs`, Web/NSH/iOS layout tests |
| `bare-links.json` | 21 bare-URL extraction and protocol-rejection cases (`localhost`, balanced parens, punctuation, XSS) | `tools/text-fit.mjs`, Web/NSH/iOS Markdown parsers |
| `artifact-pages.json` | 25 extreme HTML artifact layouts (`100vh`/`dvh`, `fixed bottom: 0`, `sticky`, `adoptedStyleSheets`) | Artifact preview inset script & E2E verification |
| `ui-story.json` | Fixed-clock, fixed-seed multi-turn conversation story (approvals, tool groups, work capsule, dots) | `tools/ui-screenshots/`, Web/NSH/iOS visual regression |

## Maintenance Rules

1. Never embed real user secrets, local machine paths, or wall-clock `Date.now()` timestamps in any fixture.
2. When adding a new UI state or edge case, append it here first so all clients inherit the same regression lock.
3. Baseline screenshots generated from `ui-story.json` MUST remain outside Git (enforced by `tools/repo-lint.mjs` `no-repo-screenshots`).
