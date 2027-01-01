---
name: ext-auth-browser
description: Use when the user asks an FDBase Agent/Bot to inspect or interact with authenticated web pages via a local browser bridge (CDP or ego-browser) under domain allowlist and HITL approval guardrails.
---

# Authenticated Browser Bridge (`ext-auth-browser`)

`ext-auth-browser` is a lightweight pure-Rust MCP (`stdio`) external plugin that keeps heavy browser automation completely out of the FDBase kernel. Instead of bundling Chromium or Playwright, it forwards controlled tool calls to a user-owned local browser bridge endpoint (such as a Chrome DevTools Protocol proxy or `ego-browser`).

## Security & Governance Guardrails

1. **Domain Allowlist Required**: Every `open_url` call is validated against `AUTH_BROWSER_ALLOWED_DOMAINS` (comma-separated bare domains or leading `*.domain.com` wildcards). Blanket `*`, non-HTTP(S) schemes (`file`, `javascript`, `data`), private/loopback IPs, cloud metadata IPs, and `.local`/`.internal` hosts are unconditionally rejected.
2. **HITL Approval on Mutations**:
   - `read_only`: `open_url`, `snapshot_page`, `extract_text`
   - `write_requires_approval`: `click_element`, `fill_input`
3. **Zero Credential Exfiltration**: Session cookies stay inside your local browser profile. Never pass raw passwords into `fill_input` unless explicitly approved by the user in an HITL step.

## Environment Configuration

| Variable | Required | Default | Description |
| :--- | :--- | :--- | :--- |
| `AUTH_BROWSER_BRIDGE_MODE` | No | `ego_browser` | Adapter mode: `ego_browser`, `cdp_proxy`, or `dry_run`. |
| `AUTH_BROWSER_BRIDGE_URL` | Yes (except `dry_run`) | Local loopback port `9222` | Local authenticated browser bridge HTTP endpoint. |
| `AUTH_BROWSER_ALLOWED_DOMAINS` | Yes | *(from manifest)* | Comma-separated domain allowlist, e.g. `github.com,*.atlassian.net`. |
| `AUTH_BROWSER_BRIDGE_TOKEN` | No | *(none)* | Optional Bearer token injected from FDBase Vault. |
| `AUTH_BROWSER_TIMEOUT_SECS` | No | `20` | Per-request timeout in seconds (`1..=120`). |

## Recommended Agent Workflow

1. Call `open_url` with an allowlisted target URL.
2. Call `snapshot_page` to obtain stable interactive element refs (`@e1`, `@e2`, …) or `extract_text` to read page content.
3. Only when an action is needed, call `fill_input` or `click_element` (FDBase L1 HITL will pause for human confirmation before execution).
4. Re-run `snapshot_page` or `extract_text` to verify the updated state.

## Running as an MCP Server

```bash
AUTH_BROWSER_BRIDGE_MODE=ego_browser \
AUTH_BROWSER_ALLOWED_DOMAINS="github.com,docs.github.com" \
cargo run -p ext-auth-browser
```
