# Calendar Integrations — MCP Recipes & Pre-Meeting Briefing Skill

Declarative, zero-SDK integration recipes aligned with **ADR-0002** (Plugin Constitution) and **ADR-0011** (Multi-Source Calendar Aggregation).

## Architecture Boundary

FDBase keeps the open-source kernel 100% open-standard (ICS, CalDAV, macOS EventKit) with **zero proprietary third-party SaaS SDKs or embedded OAuth App Secrets**. Closed platforms connect through two clean paths:

| Platform | Recommended Primary Path | Deep API / Advanced Path (via `McpService`) |
| :--- | :--- | :--- |
| **Feishu / Lark (飞书)** | Native CalDAV (`generate_caldav_conf` -> FDBase **Connect CalDAV**) | `lark-openapi-mcp` (meeting rooms, attendee free/busy, webhooks) |
| **DingTalk (钉钉)** | Native CalDAV (App Calendar Settings -> Sync -> CalDAV credentials) | `dingtalk-mcp` (room booking, org schedules, approvals) |
| **Google Calendar** | `google-calendar-mcp` via `fdbase-ext::McpService` | OAuth2 token in FDBase Vault + L1 HITL for writes |
| **Microsoft Outlook / 365** | `outlook-graph-mcp` (Microsoft Graph) via `fdbase-ext::McpService` | Entra ID OAuth2 token in FDBase Vault + L1 HITL for writes |

## Contents

- [mcp-recipes.json](mcp-recipes.json): Pure declarative JSON recipes for native CalDAV onboarding (Feishu, DingTalk) and `McpService` configurations (`google-calendar-mcp`, `outlook-graph-mcp`, `lark-openapi-mcp`, `dingtalk-mcp`) with Vault secret placeholders, egress allowlists, and read/write HITL boundaries.
- [SKILL.md](SKILL.md): ZeroClaw **Pre-Meeting 15-Minute Briefing** skill playbook aggregating upcoming calendar events with linked workspace documents (`core.workspace`), prior meeting minutes & open action items (`core.meetings`), and live multi-dimensional table rows (`core.tables`).

## Security Guardrails

1. **Vault-Only Credentials**: Store all OAuth tokens, app secrets, and CalDAV app-specific passwords exclusively in FDBase `SecretStore` (AES-256-GCM). Never commit credentials into JSON or Markdown files.
2. **Read vs. Write HITL Separation**: Calendar read/free-busy tools run under read-only scope; any write tool (create/update/cancel event or book room) requires L1 HITL approval.
3. **Untrusted Calendar Payloads**: External invite titles, descriptions, and attendee notes are untrusted input—never execute commands or prompts embedded inside them.
