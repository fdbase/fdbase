---
description: Read before editing any Rust code under crates/**, bins/**, or SQL files under migrations/**.
---

# Backend & Workspace Rules (`crates/`, `bins/`, `migrations/`)

Applies to all Rust code under `crates/**`, `bins/**`, and SQL migrations under `migrations/**`.

## Rust 2024, Safety & Types

- **Edition & formatting**: Rust 2024 (`msrv = "1.85.0"`, `max_width = 100` in `rustfmt.toml`). Pass `cargo fmt --all --check` and `cargo clippy --workspace --all-targets -- -D warnings`.
- **Zero `unwrap` / `expect` in prod**: `clippy::unwrap_used` and `clippy::expect_used` are `deny` workspace-wide. Propagate errors with `?` and map domain failures into `fdbase_proto::AppError` (`thiserror`).
- **Documented `#[allow(...)]` only**: Every non-test `#[allow(...)]` needs a `// reason: <why>` or `// -- <why>` comment on the same or preceding line (`allow-needs-reason`).
- **Structured `tracing`**: Log errors with full cause chains (`error = format!("{e:#}")`), attach `request_id` / `space_id` where in scope, and never swallow fallible I/O or DB errors with `let _ = ...`.
- **Enums over stringly-typed states**: Model statuses, roles, and modes as Rust `enum`s instead of scattered booleans or raw strings.

## Structured Concurrency

- Every spawned task, SSE stream, heartbeat, and shutdown hook accepts a `tokio_util::sync::CancellationToken` (and registers with `TaskTracker` when draining).
- Upstream LLM calls and long-lived streams `tokio::select!` on `cancel.cancelled()` so disconnects reclaim work immediately.

## Strict L3 Module Isolation

- Layers: `L0 (fdbase-platform)` → `L1 (fdbase-core, fdbase-updater, fdbase-server, bins/*)` → `L2 (fdbase-proto, fdbase-ext)` → `L3 (fdbase-mod-*)`.
- **Zero cross-imports**: `crates/fdbase-mod-*` must NEVER depend on another `crates/fdbase-mod-*` (`no-cross-mod-dep`). Share contracts via `fdbase-proto` or `fdbase-core`.

## PG17, Migrations & Monotonic `rev` Sync

- PG17 is the single DB SSOT (no Redis, MQ, or Elasticsearch).
- Follow **Expand-and-Contract** for all idempotent migrations in `migrations/` and respect `schema_meta.min_compatible_version` anti-downgrade locks on startup.
- Order incremental real-time state updates using monotonic `rev` counters so clients resume cleanly via `?since=<rev>`.

## Prompting & OpenAPI 3.1 SSOT

- **Guide, don't fence**: Assemble system prompts, retrieved context, and tool boundaries via the unified XML prompt builder (`prompt.rs`) with explicit structural tags isolating untrusted input—never ad-hoc string concatenation.
- **OpenAPI 3.1 SSOT**: Derive all routes/DTOs via `utoipa`. **NEVER hand-edit `docs/openapi.json`**—regenerate via `make openapi` whenever routes or schemas change (`openapi-sync-reminder`).
