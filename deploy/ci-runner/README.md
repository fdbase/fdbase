# FDBase Ephemeral Self-Hosted CI Runner Kit

Containerized, one-shot (`--ephemeral`) GitHub Actions runners built for high-throughput parallel PR CI and GitHub Merge Queue execution on an Apple Silicon Mac mini (via OrbStack) or dedicated Linux CI host.

## Security Invariant (Public Repository Guardrail)

- **NEVER** route untrusted external fork PRs onto self-hosted runners.
- [ci.yml](../../.github/workflows/ci.yml) enforces dual-track routing:
  - Internal trusted branches (`head.repo == base.repo`), `merge_group`, and `push` to `main` route to `[self-hosted, linux, fdbase-ci]` when repository variable `SELF_HOSTED_RUNNER_ENABLED=true`.
  - External fork PRs **always** run on GitHub-hosted `ubuntu-latest` sandboxes.
- Each runner executes with `--ephemeral` and exits after a single job so Docker restarts a clean workspace while retaining persistent Go/pnpm/Cargo build caches.

## Quick Start (Host Machine)

```bash
cd deploy/ci-runner
cp .env.example .env
# Edit .env with your host-local token and optional proxy
docker compose up -d --build --scale runner=2
```

Recommended concurrency by host RAM:
- **16 GiB RAM (e.g. Apple M4 Mac mini)**: `--scale runner=2` (up to `3` with `RUNNER_MEM_LIMIT=3000m`)
- **32+ GiB RAM / dedicated 16-core Linux**: `--scale runner=6`
