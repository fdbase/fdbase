---
description: Read when investigating a production/staging incident, upgrade/migration failure, or checking whether a failure mode has already been traced and locked with a regression test.
---

# Investigations

Local, zero-telemetry incident and upgrade/migration/deployment investigation ledger for FDBase. Every real production or staging failure is traced to root cause, locked with a permanent regression test, and indexed below (newest first).

## Naming & Document Budget

- File path: `docs/investigations/YYYY-MM-DD-<short-kebab-slug>.md`
- Line 1 must start with YAML frontmatter containing a concise `description:` line stating when to read the record.
- Keep each investigation file `<= 500` lines (enforced by `node tools/repo-lint.mjs` `doc-budget`).
- Update the **Index** section at the bottom of this file in the same PR (newest entry first).

## Local Evidence Capture Checklist

FDBase ships with zero external telemetry. Capture local state before mutating or restarting services:

```bash
# 1. Take a safe backup snapshot BEFORE any recovery or migration action
fdbase-cli backup --out /tmp/fdbase-incident-$(date -u +%Y%m%dT%H%M%SZ).tar.zst

# 2. Capture host, runtime, schema, and live endpoint diagnostics
fdbase-cli ops doctor --json
fdbase-cli migrate status --json
fdbase-cli health --url <base_url>
fdbased doctor
```

Preserve sanitized command outputs, binary/crate versions, schema migration version, and UTC timestamps for the postmortem record.

## Redaction & Security Floor

Every investigation file is committed to Git and scanned by `.gitleaks.toml` and `tools/repo-lint.mjs`.

- **NEVER paste**: `.master.key` contents, raw `DATABASE_URL` passwords, JWTs, PATs, OIDC client secrets, webhook signing secrets, or customer plaintext/PII.
- **ALWAYS record only**: sanitized Vault key fingerprints (first 12 hex characters), schema version, binary version, and redacted error messages/stack traces.
- Replace hostnames, tenant identifiers, and credentials with neutral placeholders such as `<base_url>`, `<org_id>`, or `<redacted>`.

## Standard Postmortem Template

Copy the structure below when creating `docs/investigations/YYYY-MM-DD-<short-kebab-slug>.md`:

```markdown
---
description: Read when diagnosing <concise symptom or failure class>.
---

# <Short Incident Title> (YYYY-MM-DD)

## 1. Symptom & Reproduction
- Exact command, endpoint, or UI action that triggered the failure.
- Redacted error message / exit code / HTTP status.
- Environment metadata: binary version, schema version, Vault key fingerprint (first 12 hex chars).

## 2. Impact & Blast Radius
- Affected orgs, spaces, or services (counts/scope only, no customer PII).
- Data integrity status (confirmed clean, rolled back from snapshot, or repaired).

## 3. Timeline
- `YYYY-MM-DDTHH:MM:SSZ` — First detection / alert signal.
- `YYYY-MM-DDTHH:MM:SSZ` — Backup snapshot captured and local diagnostics run.
- `YYYY-MM-DDTHH:MM:SSZ` — Mitigation applied and service verified healthy.

## 4. Root Cause
- Concrete code, SQL, or configuration mechanism with relative file links (e.g., `crates/...`, `migrations/...`).
- Why existing checks did not catch it before deployment.

## 5. Fix & Regression Lock
- Fix commit: `<commit-hash>`
- Regression test: `<exact test name>` (reverse-verified red-before-fix, green-after-fix).

## 6. Prevention
- Deterministic guardrail added so this class of failure cannot recur (e.g., `tools/repo-lint.mjs` rule, preflight check in `ops doctor`, or runbook update).
```

## Index

- [ZCode Frame-by-Frame Study — Desktop UI/UX, Provider & Harness](zcode-frame-by-frame-study.md): 对标 `zai-org/ZCode` 六大核心域的逐帧工程参数与机理对照附录（色彩对比度、流式合批、NSH 闲置原生能力、工具/HITL 状态机、Composer/`model-option-map`、Provider 协议重试、Harness 断链与不照搬清单），承接 [ZCODE_DESKTOP_POLISH_TASKS.md](../ZCODE_DESKTOP_POLISH_TASKS.md)。
- [2026-12-31 — Unbounded List Queries RSS Growth](2026-12-31-soak-approvals-unbounded-rss.md): `GET /api/v1/approvals` (plus `list_conversations` / `list_documents`) lacked SQL `LIMIT`, driving `+683.61%` RSS growth during 15m Soak Gate; fixed to `0%` RSS growth and `9.44ms` p95.
