# Contributing to FDBase Rust

Thanks for contributing to FDBase Rust. Read this guide and the repository constitution before opening an issue or pull request.

## Before You Start

Read the relevant docs for the area you plan to change:

- [`AGENTS.md`](AGENTS.md) — Repository routing, Obsidian microkernel plugin model, engineering rules, and quality gates.
- [`REVIEW.md`](REVIEW.md) — Code review rubric and PR triage standards.
- [`ROADMAP.md`](ROADMAP.md) — Architectural SSOT and milestone plan.
- [`server/crates/AGENTS.md`](server/crates/AGENTS.md) — Rust crate boundaries, error handling, and concurrency rules.
- [`apps/web/AGENTS.md`](apps/web/AGENTS.md) — Frontend conventions and design token rules.
- [`SECURITY.md`](SECURITY.md) — Security boundaries and private vulnerability reporting (never report security issues publicly).

## Local Development & Verification

Enable the repository Git hooks once per clone so pre-commit lint and Conventional Commit checks run automatically:

```bash
make hooks
```

During active development, run the diff-scoped fast gate:

```bash
make smart-fast
```

Before opening a pull request or merging, run the full workspace verification gate:

```bash
make fast
```

You can also run the individual Rust and repository lint checks directly:

```bash
cargo fmt --all --check
cargo clippy --workspace --all-targets -- -D warnings
cargo test --workspace
node tools/repo-lint.mjs
```

## Coding & Architecture Standards

- **Zero `unwrap`/`expect` in production Rust**: Return typed `AppError` variants via `thiserror`. Any `#[allow(...)]` attribute in production Rust must carry a `// reason: <why>` comment (`tools/repo-lint.mjs`).
- **Poison-safe locks**: Never call raw `std::sync::Mutex::lock()` directly; use `fdbase_proto::sync::LockExt::locked()`.
- **Strict module isolation**: L3 modules (`crates/fdbase-mod-*`) must not depend on each other directly; share contracts through `crates/fdbase-proto` or `crates/fdbase-core`.
- **Clean, small diffs**: Keep effective non-test, non-doc code diffs `<= 1,500` lines by splitting multi-phase work into reviewable slices. Never leave bare `TODO` or `FIXME` markers in production code.
- **Evidence-backed fixes**: Every bug fix should include a behavior-named regression test verified to fail without the fix and pass with it.

## Issues First & External Pull Request Policy

Because FDBase connects to users' local workspaces, credentials, and coding agents, we treat supply-chain and host security strictly:

- **Prefer an Issue before a Pull Request**: Bug reports and feature ideas belong in [GitHub Issues](https://github.com/fdbase/fdbase/issues/new/choose). If you have an implementation idea, fill in the **Suggested Approach** field (you can link a branch or diff in your fork). When we adopt your approach, we credit you with `Co-authored-by`.
- **External PR review model**: External pull requests are reviewed read-only first; for high-risk or cross-surface changes, maintainers may close the PR and write an independent, fully verified implementation while crediting the original author via `Co-authored-by`.
- **Protected build & governance paths**: External pull requests cannot modify `.github/`, `.githooks/`, `.claude/`, `.agents/`, `tools/`, `scripts/`, `deploy/`, `Makefile`, `AGENTS.md`, `REVIEW.md`, or dependency manifests/lockfiles (`Cargo.toml`, `Cargo.lock`, `package.json`, `pnpm-lock.yaml`, etc.). CI's `PR Validation` check rejects such changes automatically — please open an issue explaining what you need instead.

## Commits & Pull Requests

- Use [Conventional Commits](https://www.conventionalcommits.org/) for commit messages and PR titles (for example, `fix(chat): cancel stalled SSE stream` or `feat(tables): add CSV export`).
- Upload screenshots to the PR description via `gh pr edit <n> --attach <file>` (or paste directly) — never commit screenshots into git.
- If you modify HTTP routes under `server/crates/fdbase-server/src/routes/`, regenerate and stage `docs/openapi.json` with `make openapi` rather than editing it by hand.
- Keep pull requests focused on a single concern and include the exact verification commands you ran.
- Voluntary contributions submitted via pull requests are covered by the repository Contributor License Agreement ([`CLA.md`](CLA.md)). Merely using, deploying, or building plugins/solutions with FDBase does not require signing the CLA.
- By submitting a Pull Request to this repository, you agree to the [`CLA.md`](CLA.md) (Contributor License Agreement). The CLA applies strictly to voluntary submitted contributions and never restricts users, self-hosters, or plugin authors.
