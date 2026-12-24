# FDBase Ephemeral Self-Hosted CI Runner Kit

Containerized, one-shot (`--ephemeral`) GitHub Actions runners built for high-throughput parallel PR CI and GitHub Merge Queue execution on an Apple Silicon Mac mini (via OrbStack) or dedicated Linux CI host.

## Security Invariant (Public Repository Guardrail)

- **NEVER** route untrusted external fork PRs onto self-hosted runners.
- [ci.yml](../../.github/workflows/ci.yml) enforces dual-track routing:
  - Internal trusted branches (`head.repo == base.repo`) and `push` to `main` route heavy jobs (`server`, `edge`, `desktop`) to `[self-hosted, linux, fdbase-ci-heavy]` and light jobs (`web`, `sdk`, `deploy`) to `[self-hosted, linux, fdbase-ci-light]` when repository variable `SELF_HOSTED_RUNNER_ENABLED=true`.
  - `merge_group` routes to self-hosted **only** when `SELF_HOSTED_MERGE_GROUP_ENABLED=true` is explicitly enabled (after branch rules enforce Maintainer review before any external fork PR can enter Merge Queue).
  - External fork PRs **always** run on GitHub-hosted `ubuntu-latest` sandboxes.
- **Zero host `docker.sock` mount**: runners drop all Linux capabilities (`cap_drop: [ALL]`, `no-new-privileges:true`). Only `runner-heavy` connects over TLS to an isolated `docker:27-dind-rootless` sidecar; `runner-light` and `reviewer` have **zero** Docker daemon access.
- **Zero runtime token retention**: [entrypoint.sh](entrypoint.sh) unsets `GITHUB_ADMIN_TOKEN` and `REG_TOKEN` immediately after registration and hands PID 1 to `exec env -u GITHUB_ADMIN_TOKEN -u REG_TOKEN ./run.sh`.
- Each runner executes with `--ephemeral` and exits after a single job so Docker restarts a clean workspace while retaining persistent Go/pnpm/Cargo/sccache build caches (`pnpm_config_store_dir=/cache/pnpm/store`).

## Quick Start (Host Machine)

```bash
cd deploy/ci-runner
cp .env.example .env
# Edit .env with your host-local token and optional proxy (use http://host.docker.internal:<port>)
docker compose up -d --build --remove-orphans \
  --scale runner-heavy=3 --scale runner-light=3 --scale reviewer=4
```

> **Default Public-Repo Mode**: Official `fdbase/fdbase` workflows (`ci.yml` and `ai-audit.yml`) run directly on GitHub-hosted `ubuntu-latest` (free, unlimited minutes, 20-way concurrency, zero queue wait). This self-hosted kit is retained for private forks, air-gapped mirrors, or dedicated intranet CI fleets.

### 3-Pool Architecture (Apple M4 / 16 GiB RAM, 12 GiB OrbStack VM)

| Service | Scale | `mem_limit` | Labels | DinD | Workload |
|---|---:|---:|---|---|---|
| `docker` | 1 | `3072m` | — | rootless DinD | Ephemeral `pgvector:pg17` service containers |
| `runner-heavy` | 3 | `3584m` | `self-hosted,linux,fdbase-ci,fdbase-ci-heavy` | TLS | Go `-race` + PG17, Rust `edge/` (`sccache`), Desktop |
| `runner-light` | 3 | `2560m` | `self-hosted,linux,fdbase-ci-light` | None | Web OS (`NODE_OPTIONS=--max-old-space-size=2048`), SDK, Deploy |
| `reviewer` | 4 | `768m` | `self-hosted,linux,fdbase-review` | None | `pi --read-only` blind AI audit |

> `runner-heavy` retains the legacy `fdbase-ci` label for backward compatibility with older PR branches.

## Unattended 24x7 Operations & Watchdog

For an unattended macOS OrbStack host:

```bash
orb config set app.start_at_login true
orb config set power.pause_in_sleep false
```

Run periodic health checks and safe DinD cache pruning via [watchdog.sh](watchdog.sh):

```bash
./watchdog.sh --check
./watchdog.sh --prune-dind
```

## Autonomous Merge Loop

1. Open an Issue and push a PR referencing `Closes #<N>`.
2. `ci.yml` runs path-filtered fast gates (`CI Gate`) on `ubuntu-latest` (20-way concurrency, PG17 on tmpfs).
3. `ai-audit.yml` runs a read-only blind audit (`pi --read-only` + `deepseek-v4.1-flash`) on `ubuntu-latest`; on `PASS` (0 Blockers), the PR is ready for immediate squash merge into `main`.
