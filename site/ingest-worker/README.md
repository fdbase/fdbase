# FDBase Ingest Edge Worker (`ingest.fdbase.com`)

Independent Cloudflare Worker (`ADR-0009`) receiving redacted crash reports, user-initiated help/bug feedback, and transparent opt-out anonymous telemetry from FDBase Server, Web, Desktop, and Mobile clients.

- Physically decoupled from `site/` (marketing SPA) and `releases-worker/` (which remains **100% zero-telemetry**).
- Stores structured metadata in Cloudflare D1 (`fdbase-ingest-db`) and redacted screenshots/diagnostics ZIPs in Cloudflare R2 (`fdbase-ingest-artifacts`, configure a 90-day object lifecycle expiration rule).
- Never persists plaintext caller IP addresses; enforces defense-in-depth redaction, magic-byte validation, and bounded payloads.

## Provisioning & Deployment

```bash
# 1. Create D1 database & apply schema
wrangler d1 create fdbase-ingest-db
# Update database_id in ingest-worker/wrangler.jsonc
wrangler d1 migrations apply fdbase-ingest-db --remote

# 2. Create R2 bucket with 90-day automatic lifecycle cleanup
wrangler r2 bucket create fdbase-ingest-artifacts
wrangler r2 bucket lifecycle add fdbase-ingest-artifacts expire-90d --expire-days 90

# 3. Configure required & optional secrets (never commit secrets)
wrangler secret put INGEST_ADMIN_TOKEN
wrangler secret put RATE_LIMIT_SALT
# Native Cloudflare Email Sending (`send_email` binding `EMAIL`) is enabled by default:
# - Sends feedback & crash alerts from `noreply@fdbase.com` to `support@fdbase.com` (routed to `mail.fdbase.com`)
# - Sends a safe confirmation receipt when a user provides an email contact
# - Override recipients anytime via `ALERT_EMAIL_TO` (comma-separated)
# Optional extra alert channels:
wrangler secret put FEISHU_WEBHOOK_URL
wrangler secret put SUPPORT_EMAIL_WEBHOOK_URL
wrangler secret put GITHUB_TRIAGE_TOKEN
wrangler secret put GITHUB_TRIAGE_REPO

# 4. Deploy
pnpm run deploy
```

## Verification

```bash
pnpm run typecheck
pnpm test
```
