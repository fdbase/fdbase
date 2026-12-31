# Security Policy

FDBase Rust is a self-hosted microkernel AI workspace backed by PostgreSQL 17. Please read the security boundaries below before reporting an issue so we can triage reports quickly.

## Security Boundaries

FDBase enforces isolation and defense-in-depth at five primary boundaries:

- **PostgreSQL 17 tenant & Space isolation**: Every query and mutation is scoped by authenticated `org_id`, `space_id`, and organization/space role (`Owner`, `Admin`, `Member`; `Admin`, `Editor`, `Viewer`). A principal in one organization or space must never read, modify, or enumerate records, documents, conversations, or audit entries belonging to another.
- **AES-256-GCM Master Vault**: Upstream LLM provider API keys and scoped secrets are encrypted at rest with AES-256-GCM via `MasterVault`. Plaintext secrets and password hashes must never be returned in HTTP responses, SSE frames, or structured logs.
- **Human-in-the-Loop (HITL) write approval**: Agent tools classified as `WriteRequiresApproval` must not execute side-effecting mutations until an authorized reviewer explicitly approves the pending approval record, and double-decisions must be rejected.
- **`netsec` SSRF protection**: Outbound HTTP requests (LLM gateways, external fetches, updater checks) validate resolved targets against loopback, link-local, RFC 1918 private networks, and cloud metadata endpoints unless explicitly permitted by local operator configuration.
- **Ed25519 signed updates**: Continuous updater release manifests and artifacts are verified with Ed25519 signatures before backup, apply, or rollback transitions occur.

## In Scope

Reports that demonstrate a concrete bypass of any boundary above, including:

- Cross-tenant (`org_id`) or cross-space (`space_id`) data exposure or privilege escalation.
- Authentication bypass, session token reuse after logout/revocation, or forged session tokens.
- Plaintext leakage of vault secrets, master keys, or password hashes through API responses, exports, or logs.
- Executing a `WriteRequiresApproval` agent tool without an approved HITL decision, or bypassing Wasmtime/Wire v2 plugin isolation.
- Bypassing `netsec` SSRF checks or Ed25519 updater signature verification.

## Out of Scope

- Compromise of the host machine, root/OS user account, or direct database superuser access.
- Misconfigured self-hosted deployments (for example, exposing PostgreSQL directly to the public internet or disabling TLS on a reverse proxy).
- Prompt injection or model output behavior from third-party LLM providers that does not bypass FDBase's HITL approval or permission checks.
- Automated scanner findings without a verified, reproducible exploit path.

## How to Report

Please report vulnerabilities **privately** — never open a public GitHub issue or pull request for a security bug.

Use **GitHub Private Vulnerability Reporting** (`Security -> Advisories -> Report a vulnerability`) in this repository. Include:

1. The FDBase version or commit SHA tested.
2. Which security boundary is crossed and the attacker's starting privileges.
3. Minimal, deterministic steps to reproduce the issue along with observed output.

We will acknowledge receipt, confirm whether the report is in scope, and coordinate a fix and advisory disclosure before details are published.

## Supported Versions

Security fixes are provided on the latest release and the main development branch.
