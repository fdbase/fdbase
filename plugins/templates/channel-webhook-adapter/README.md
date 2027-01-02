# Generic Webhook Channel Adapter Template (`channel-webhook-adapter`)

A minimal, vendor-neutral declarative / webhook reference template aligned with **ADR-0002** (Plugin Constitution) and **ADR-0012** (Unified Communication Hub).

## Contents

- `fdbase-extension.json`: Valid `ManifestV2` (`fdbase.ext/v2`) descriptor declaring `http_webhook` transport, bounded resource quotas, explicit `egressDomains` allowlist, Vault secret declarations, and read/write HITL tool boundaries.
- `SKILL.md`: Operational playbook explaining how external channel plugins map inbound webhooks and HITL-approved outbound replies onto `fdbase-comm-sync::ChannelAdapter`.

## Design Boundaries

- **Zero proprietary SDKs or credentials**: Contains no third-party IM vendor SDKs, private endpoints, or embedded secrets. Replace `hooks.example.com` and bind your own Vault secrets when deploying an external adapter repository.
- **Low-trust ingress**: Inbound events normalize to `InboundMessage` with `SourceCeiling::AskHitl` (or `ReadOnly`) so external messages cannot escalate privileges via AI contacts.
- **No internal whisper leakage**: Outbound dispatch rejects `MessageVisibility::InternalOnly` before any external HTTP call.

## Local Validation

Validate `fdbase-extension.json` against `fdbase-plugin-sdk`'s `ManifestV2` validator and repository hygiene gates from `plugins/`:

```bash
make fast
python3 registry/scripts/check-registry-hygiene.py
```
