---
name: ext-channel-im-bridge
description: Use when configuring or operating the external IM approval channel bridge (Telegram, Slack, or Generic Webhook) for FDBase core.channels interactive HITL approvals.
---

# IM Approval Channel Bridge (`ext-channel-im-bridge`)

Per `DECISIONS.md #13` and `ADR-0002`, FDBase keeps third-party IM integrations out of the server kernel. `ext-channel-im-bridge` is a pure-Rust Wire v2 sidecar reference plugin that connects `core.channels` interactive approval cards (`OutboundApprovalCard`) to:

- **Telegram Bot API** (`inline_keyboard` Approve / Reject buttons within Telegram's 64-byte `callback_data` budget)
- **Slack Webhook / Interactive** (Block Kit header, summary, context, and `actions` Approve / Reject buttons)
- **Generic Webhook Template** (structured JSON envelope with customizable template fields for self-hosted/custom IM systems)

## Security & Callback Contract

Every user click on an IM Approve / Reject button is normalized and signed using the exact `core.channels` HMAC-SHA256 canonical payload:

```text
v1:{callback_token}:{decision}:{timestamp}:{nonce}:{actor_external_id}
```

- `callback_token` is validated to be non-empty and `<= 32` bytes.
- Signatures are verified in constant time and forwarded to FDBase over Wire v2 `channel.card_action` (or `POST /api/v1/channels/imcard/callback`).

## Environment Configuration

| Variable | Required | Description |
| :--- | :--- | :--- |
| `FDBASE_WIRE_URL` | Yes | FDBase Wire v2 WebSocket endpoint (`/api/v1/ext/wire/ws`). |
| `FDBASE_PLUGIN_TOKEN` | Yes | Plugin authentication token (`X-FDBase-Plugin-Token`). |
| `FDBASE_CALLBACK_SIGNING_SECRET` | Yes | Shared HMAC-SHA256 secret matching the `core.channels` binding. |
| `IM_DEFAULT_PROVIDER` | No | Default adapter (`telegram`, `slack`, or `generic_webhook`). |
| `TELEGRAM_BOT_TOKEN` | Optional | Bot token for Telegram `sendMessage`. |
| `SLACK_WEBHOOK_URL` | Optional | Slack Incoming Webhook URL. |
| `GENERIC_WEBHOOK_URL` | Optional | Custom webhook target URL. |
| `GENERIC_WEBHOOK_HEADER_NAME` / `GENERIC_WEBHOOK_HEADER_VALUE` | Optional | Extra auth header for generic webhook endpoints. |
