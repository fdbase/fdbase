# FDBase Ephemeral Self-Hosted CI Runner Kit

Containerized, one-shot (`--ephemeral`) GitHub Actions runners built for high-throughput parallel PR CI and GitHub Merge Queue execution on an Apple Silicon Mac mini (via OrbStack) or dedicated Linux CI host.

## Security Invariant (Public Repository Guardrail)

- **NEVER** route untrusted external fork PRs onto self-hosted runners.
- [ci.yml](../../.github/workflows/ci.yml) enforces dual-track routing:
  - Internal trusted branches (`head.repo == base.repo`) and `push` to `main` route to `[self-hosted, linux, fdbase-ci]` when repository variable `SELF_HOSTED_RUNNER_ENABLED=true`.
  - `merge_group` routes to self-hosted **only** when `SELF_HOSTED_MERGE_GROUP_ENABLED=true` is explicitly enabled (after branch rules enforce Maintainer review before any external fork PR can enter Merge Queue).
  - External fork PRs **always** run on GitHub-hosted `ubuntu-latest` sandboxes.
- **Zero host `docker.sock` mount**: runners drop all Linux capabilities (`cap_drop: [ALL]`, `no-new-privileges:true`) and connect over TLS to an isolated `docker:27-dind-rootless` sidecar instead of touching the host Docker daemon.
- Each runner executes with `--ephemeral` and exits after a single job so Docker restarts a clean workspace while retaining persistent Go/pnpm/Cargo build caches.

## Quick Start (Host Machine)

```bash
cd deploy/ci-runner
cp .env.example .env
# Edit .env with your host-local token and optional proxy
docker compose up -d --build --scale runner=6 --scale reviewer=4
```

Dual-pool isolation on a 24h Mac mini (Apple M4 / 16 GiB RAM, 12 GiB OrbStack VM):
- **Build pool (`runner`, labels `self-hosted,linux,fdbase-ci`)**: `--scale runner=6` (handles Go/Web/Desktop/Rust/Merge Queue with isolated `docker:27-dind-rootless` PG17).
- **AI review pool (`reviewer`, labels `self-hosted,linux,fdbase-review`)**: `--scale reviewer=4` (`512m` cap each, zero Docker access, pre-installed `pi` CLI running strict `--tools read,grep,find,ls` cross-file blind audit so heavy builds never block PR reviews).

## Autonomous Merge Queue Loop

Once `SELF_HOSTED_RUNNER_ENABLED=true` and `SELF_HOSTED_MERGE_GROUP_ENABLED=true` are enabled on `fdbase/fdbase`:
1. Open an Issue and push a PR referencing `Closes #<N>`.
2. `ci.yml` runs path-filtered fast gates on the self-hosted runner fleet (`CI Gate`).
3. `ai-audit.yml` runs a read-only blind audit (`deepseek-v4.1-flash`); on `PASS` (0 Blockers), it automatically enables Auto-Merge (`--auto --squash`).
4. GitHub Merge Queue batches passing PRs, deterministically verifies prior audits (`--verify-merge-group`), runs the full regression suite, and atomically merges into `main` without manual clicks.
