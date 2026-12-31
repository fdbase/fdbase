---
description: Read first in every session for monorepo routing, architecture model, engineering rules, and quality gates.
---

# FDBase — Unified 6-in-1 Monorepo Constitution

`ROADMAP.md` is the architectural SSOT. Read the scoped guide before editing:

## Monorepo Folder Routing

| Scope | Read Before Editing |
| :--- | :--- |
| `server/` (`Cargo.toml`, `crates/**`, `bins/**`, `migrations/**`) | `server/crates/AGENTS.md` |
| `plugins/` (`Cargo.toml`, `crates/**`, `plugins/**`, `registry/**`) | `plugins/AGENTS.md` |
| `apps/web/**` | `apps/web/AGENTS.md` + `docs/design/` (`visual-language.md`, `notification-dots.md`, `desktop-styles.md`) |
| `apps/desktop/**` | `apps/desktop/AGENTS.md` + `apps/desktop/CODEBASE_MAP.md` |
| `apps/ios/**` | `apps/ios/AGENTS.md` + `apps/ios/CODEBASE_MAP.md` |
| `apps/android/**` | `apps/android/AGENTS.md` + `apps/android/CODEBASE_MAP.md` |
| `site/**` | `site/AGENTS.md` + `site/CODEBASE_MAP.md` |
| Code review & PR triage | `REVIEW.md` |
| Architecture & wave plan | `ROADMAP.md` |
| Architecture decisions (`docs/adr/**`) | `docs/adr/0001-desktop-agent-harness-and-plugin-convergence.md` |
| Contracts, backlog & cutover | `docs/openapi.json`, `docs/PROJECT_TODO.md`, `docs/CUTOVER_CHECKLIST.md` |
| Lint, gates & commit rules | `tools/repo-lint.mjs`, `tools/smart-test.mjs`, `tools/run-gate.mjs`, `tools/commit-msg.mjs` |

## Core Engineering Rules

1. **Obsidian Plugin Model & Multi-Surface Positioning**: Keep L1 microkernel thin and immutable (`server/` + PG17 sole engine, no SQLite dual-engine, no frontend Wasm); ship Core Plugins as toggleable modules; isolate Community Plugins (`plugins/`) behind MCP, Wire v2, Wasmtime, and Skills boundaries. **Desktop (`apps/desktop/`)** is the full-feature flagship & local compute hub (portable PG17 local instance + multi-instance + local CLI Harness + offline STT + audio/folder sync); **Mobile (`apps/ios/`, `apps/android/`)** connects to remote or desktop instances with voice/recorder & approvals (no local harness); **Web (`apps/web/`)** shares the same React UI as every instance's zero-install remote portal within browser boundaries.
2. **Lint before prose**: Any mistake made twice becomes a deterministic rule in `tools/repo-lint.mjs` (or Clippy / Stylelint / TypeScript) whose message names the exact fix.
3. **No legacy & whole delivery**: Delete dead code, obsolete shims, and unused abstractions immediately; zero bare `TODO`/`FIXME` in prod (`no-todo-marker`); keep effective code diffs `<= 1,500` lines by splitting multi-phase work into clean mergeable slices (`--diff-base`).
4. **Evidence & reverse verification**: Never claim "tested" without real command output or screenshot evidence. Every bug fix must be reverse-verified (fail without fix, pass with fix) with a behavior-named regression test.
5. **Strict safety & isolation**: Rust zero `unwrap`/`expect` in prod (`AppError` via `thiserror`, documented `#[allow(...)]` only); strict TypeScript; one responsibility per file; views contain zero direct I/O or business logic; use enums over scattered booleans or magic strings.
6. **Fast scoped gates & concise logs**: Run `make smart-fast` (`tools/smart-test.mjs` + `tools/run-gate.mjs` one-line summaries with full failure logs in `/tmp/`) during iteration, `make fast` before merge, and `make hooks` once per clone to enable `.githooks/`.

## Quality Gates

```bash
make smart-fast     # Diff-scoped gates across server, plugins, apps/*, site, tools
make fast           # Full repo-lint + server fmt/clippy/test + apps/web typecheck/lint/build
make test-plugins   # Run plugins/ workspace fmt, clippy, and unit tests
make test-desktop   # Run apps/desktop/ fast verification suite
make test-ios       # Run apps/ios/ fast verification suite
make test-android   # Run apps/android/ fast verification suite
make test-site      # Run site/ fast verification suite
make hooks          # Enable .githooks/ (pre-commit + commit-msg) once per clone
```
