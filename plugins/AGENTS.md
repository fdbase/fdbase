# FDBase Plugins — Agent Rules (Pure-Rust Wire v2 Workspace)

## Repository Layout
- `crates/fdbase-plugin-sdk/`: Canonical Rust Wire v2 JSON-RPC 2.0 sidecar SDK, `ManifestV2` (`fdbase.ext/v2`) schema & validator, and `fdbase-echo-sidecar` reference binary.
- `plugins/`: Curated Stage VI pure-Rust sidecar plugins (7 planned):
  1. `channel-feishu` — Feishu/Lark messaging channel
  2. `channel-wecom` — WeCom (Enterprise WeChat) messaging channel
  3. `channel-email` — IMAP/SMTP email channel
  4. `conn-feishu` — Feishu Docs/Drive/Bitable connector
  5. `conn-github` — GitHub issues/PRs/repos connector
  6. `ext-office-preview` — Office document preview sidecar
  7. `ext-webhook-ingest` — Authenticated webhook ingestion sidecar
- `registry/`: Signed plugin catalog, public key, presets, and verification scripts (preserve intact).

## Non-Negotiable Coding Rules
1. **Zero `.unwrap()` / `.expect()` in production code**: Workspace clippy denies `unwrap_used` and `expect_used` (`allow-*-in-tests = true` in `clippy.toml`). Propagate errors with `?` and `SdkError`.
2. **Zero raw `std::sync::Mutex::lock()`**: Blocked by `clippy.toml`. Prefer `tokio::sync::{Mutex, RwLock}` in async paths or a `LockExt::locked()` wrapper for sync locks.
3. **Wire v2 Protocol Compatibility**:
   - Endpoint: `GET /api/v1/ext/wire/ws` with `X-FDBase-Plugin-Token` header.
   - Frame limit: `16 MiB` (`16 * 1024 * 1024` bytes).
   - JSON-RPC 2.0 `id` MUST round-trip both numeric (`i64`/`u64`) and string (`String`) values verbatim.
   - Incoming `rpc.cancel` MUST cancel the matching in-flight task via its `CancellationToken`.
4. **Manifest v2 Security Invariants (`fdbase.ext/v2`)**:
   - Reject wildcard event subscriptions (`*`) and event depth > 3.
   - Reject wildcard/IP/localhost/internal/metadata `egress_domains`.
   - Reject duplicate `vault_secrets` keys and invalid/traversal `public_routes`.
   - Enforce bounded `resource_quota` limits.

## Mandatory Verification Gate
Before finishing any change, run:
```bash
make fast
make build-sidecar
```
Legacy Go plugin history is archived at Git tag `legacy-go-archive`.
