---
name: channel-webhook-adapter
description: Use when building or configuring a vendor-neutral external messaging channel adapter (IM webhook, email bridge, or enterprise gateway) against FDBase's ChannelAdapter contract and ManifestV2 security guardrails.
---

# Generic Webhook Channel Adapter (`ext.channel-webhook-adapter`)

This template demonstrates how to bridge any external messaging system into FDBase's unified communication hub (`ADR-0012`) **without** hardcoding proprietary third-party SDKs or credentials inside the official monorepo (`ADR-0002`).

## Security & Trust-Ceiling Invariants

1. **Mandatory Low-Trust `source_ceiling`**:
   - Every normalized `InboundMessage` MUST carry `SourceCeiling::ReadOnly` or `SourceCeiling::AskHitl` (never `Auto` or `Allow`).
   - External messages cannot silently trigger privileged AI tools; mutating actions require HITL approval with `allow_always` stripped.
2. **Strict `internal_only` Anti-Leakage Barrier**:
   - Internal side-threads and whisper notes (`visibility = "internal_only"`) MUST never be forwarded to `channel.outbound` or any external webhook endpoint.
3. **Vault-Only Credentials & SSRF Egress Allowlist**:
   - Store HMAC signing secrets and outbound tokens strictly in FDBase Vault (`vaultSecrets`).
   - Replace `hooks.example.com` in `permissions.egressDomains` with your explicit HTTPS FQDN allowlist (never use `*`, private IPs, or `.local`/`.internal` hosts).
4. **Idempotent Delivery**:
   - Populate `external_message_id` on every inbound event and `idempotency_key` on every outbound dispatch to guarantee safe retries.

## Mapping External Webhooks to `fdbase-comm-sync`

| Webhook Stage | `fdbase-comm-sync` Contract | Required Check |
| :--- | :--- | :--- |
| Verify HMAC signature | `ChannelAdapter::parse_webhook` | Reject unsigned or replayed timestamps |
| Normalize payload | `InboundMessage` + `SourceCeiling::AskHitl` | Validate `external_message_id` and body size |
| Persist sync progress | `SyncCursor::OpaqueToken` / `TimestampWatermark` | Return `CursorExpired` when upstream resets |
| Deliver approved reply | `dispatch_outbound_guarded` + `OutboundDispatch` | Enforce `visibility == Public` and `idempotency_key` |
