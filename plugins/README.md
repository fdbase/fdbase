# FDBase Official Extension Plugins & Starter Packs

This directory contains the official out-of-process **Channel Plugins (Tier C Sidecar)** and pure-declarative **Industry SQPKG Starter Packs (Tier A Declarative)** built on **FDBase Extension Architecture v1.0** and **FDBase Channel Plugin Protocol v1.0**.

Every manifest in this directory (**9/9**: 7 official out-of-process Channel Plugins + 2 declarative Industry SQPKG Packs) is certified **Works with FDBase (Gold)** by `fdbase-conformance manifest`.

## 1. Official Channel Plugins (7/7 Tier C Sidecar)

| Plugin | Driver | Card Tier & Dialect | Callback Token Limit | Compliance |
| :--- | :--- | :--- | :---: | :--- |
| [`channel-slack`](channel-slack/fdbase-extension.json) | `slack` | Tier 1 Native (`slack_block_kit`) | `<= 32B` | Official API (`Apache-2.0`) |
| [`channel-telegram`](channel-telegram/fdbase-extension.json) | `telegram` | Tier 2 Inline (`telegram_inline_keyboard`) | `<= 32B` | Official Bot API (`Apache-2.0`) |
| [`channel-dingtalk`](channel-dingtalk/fdbase-extension.json) | `dingtalk` | Tier 1 Native (`dingtalk_action_card`) | `<= 32B` | Official Open Platform (`Apache-2.0`) |
| [`channel-wechat-clawbot`](channel-wechat-clawbot/fdbase-extension.json) | `wechat_clawbot` | Tier 3 Degraded (`wechat_clawbot_1v1`: `/批准`/`/驳回` + HMAC PWA link) | `<= 32B` | Official ClawBot 1v1 Only (Zero Unofficial Hooks) |
| [`channel-discord`](channel-discord/fdbase-extension.json) | `discord` | Tier 1 Native (`discord_embed_components`: Embed + ActionRow Buttons) | `<= 32B` | Official Bot & Interactions API (`Apache-2.0`) |
| [`channel-whatsapp-cloud`](channel-whatsapp-cloud/fdbase-extension.json) | `whatsapp_cloud` | Tier 2 Inline (`whatsapp_interactive_buttons`: Interactive Reply Buttons) | `<= 32B` | Official Meta Graph Cloud API Only (Zero Unofficial Libraries) |
| [`channel-teams`](channel-teams/fdbase-extension.json) | `teams` | Tier 1 Native (`teams_adaptive_card_1_5`: Bot Framework + Adaptive Card 1.5) | `<= 32B` | Official Bot Framework API (`Apache-2.0`) |

## 2. Out-of-Process Reverse WebSocket Runtime (`cmd/fdbase-channel-plugin`)

Implements **JSON-RPC 2.0 over Reverse WebSocket** (`github.com/coder/websocket`, `CGO_ENABLED=0`) against `GET /api/v1/ext/channels/{slug}/ws`:
- Plugin → Control Plane: `channel.register`, `channel.inbound`, `channel.ping`
- Control Plane → Plugin: `channel.outbound`, `channel.health`
- Mode B HMAC Webhook: `X-FDBase-Signature: sha256=<hex>` + `X-FDBase-Timestamp`

```bash
cd plugins
CGO_ENABLED=0 go vet ./... && go test -race -count=1 ./...
go run ./cmd/fdbase-channel-plugin \
  --server-url http://127.0.0.1:8080 \
  --token "$FDBASE_PLUGIN_TOKEN" \
  --adapter slack \
  --webhook-listen 127.0.0.1:8095
```

## 3. Official Declarative Industry SQPKG Packs (Tier A Declarative)

- [`packs/trade-quote-starter`](packs/trade-quote-starter/fdbase-extension.json) — 外贸全链路报价与单证套件 (Trade Quote & Export Docs Starter)
- [`packs/sales-crm-starter`](packs/sales-crm-starter/fdbase-extension.json) — SMB 销售线索与商机漏斗套件 (SMB Sales Leads & Pipeline CRM Starter)

Both packs are 100% pure-declarative (zero binaries/scripts), use immutable `fld_*` field keys across all multi-dimensional table schemas and `tone.blocks/v1` Tone Blocks IR definitions, and pass static `SKILL.md` security scanning.
