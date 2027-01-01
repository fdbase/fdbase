# FDBase Plugins — Agent Rules (Pure-Rust Wire v2 Workspace)

## Repository Layout & Official Monorepo Boundary (ADR-0002)
Per [ADR-0002](../docs/adr/0002-unified-workspace-and-plugin-constitution.md) (§6), the official monorepo maintains only the plugin SDK, community scaffolding, generic declarative templates/themes, a minimal MCP reference example, and the signed registry foundation:

- `crates/fdbase-plugin-sdk/`: Canonical Rust Wire v2 JSON-RPC 2.0 sidecar SDK, `ManifestV2` (`fdbase.ext/v2`) schema & validator, and `fdbase-echo-sidecar` reference binary.
- `examples/ext-auth-browser/`: Lightweight pure-Rust MCP stdio authenticated browser bridge reference with domain allowlist guardrails (zero dependency on deleted server modules).
- `templates/`: Generic declarative workspace templates (`crm-pipeline`, `finance-approval`, `kb-wiki-ops`, `project-sprint`) aligned to the 7 retained Core Plugins (`core.chat`, `core.bots`, `core.workspace`, `core.tables`, `core.meetings`, `core.workflows`, `core.calendar`), plus the `starter-plugin/` scaffold template.
- `scripts/`: Community plugin scaffolder (`scaffold-plugin.sh`).
- `themes/`: Official declarative Tone UI themes (`tone-paper-light`, `tone-obsidian-dark`, `tone-slate-pro`).
- `registry/`: Signed plugin catalog, public key, declarative entries/presets, and verification scripts (preserve intact).

**Out of Official Monorepo Scope**: Heavy document parsers, vertical extractors, webhook/IM sidecars, and third-party SaaS connectors are intentionally kept out of the official monorepo and live outside it via standard MCP servers, `SKILL.md` playbooks, or user/community-maintained external plugins.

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
   - Reject blanket/TLD wildcards (`*`, `*.*`, `*.com`), all raw/non-standard IP literals (standard IPv4/IPv6, octal, hex, shorthand), and localhost/local/internal/metadata `egress_domains` (only valid FQDNs and scoped `*.example.com` subdomain wildcards with alphabetic/punycode TLDs are permitted).
   - Reject duplicate `vault_secrets` keys and invalid/traversal `public_routes`.
   - Enforce bounded `resource_quota` limits.

## Mandatory Verification Gate
Before finishing any change, run:
```bash
make fast
make build-sidecar
python3 -m unittest discover -s registry/scripts -v
python3 registry/scripts/check-registry-hygiene.py
```
Legacy Go plugin history is archived at Git tag `legacy-go-archive`.
