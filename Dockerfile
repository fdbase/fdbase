# syntax=docker/dockerfile:1

# ==============================================================================
# FDBase Multi-Stage Dockerfile (Dual Runtime Targets: runtime-slim & runtime-full)
# ==============================================================================
# Build targets:
#   - Default (runtime-full): Node 22 + @earendil-works/pi-coding-agent + git/ripgrep/jq
#       docker build --target runtime-full -t fdbase:full .
#   - Slim (runtime-slim): Lightweight debian:bookworm-slim (~60MB, no Node/pi)
#       docker build --target runtime-slim -t fdbase:slim .
#
# Security & Dual-UID Hardening (AGENTS.md §1):
#   - Control plane runs as non-root `fdbased` (UID/GID 10001).
#   - Agent subprocesses drop privileges to `fdbase-agent` (UID/GID 10002).
#   - Directory hierarchy is initialized via `fdbased --init-dirs` (single source of truth).
#   - Official Workspace Suite sidecars (`ghcr.io/fdbase/workspace-*`) are locked in
#     `deploy/workspace-suite.lock.json` (`docker compose --profile workspace`), and per-channel
#     IM plugins (`channel-*`) are delivered independently from https://github.com/fdbase/plugins.
# ==============================================================================

# 1. Shared React 19 Web OS source & dependency staging layer (BuildKit skips unreachable slim/full stages)
FROM --platform=$BUILDPLATFORM node:22-bookworm-slim AS web-builder-base
WORKDIR /app/web
RUN corepack enable && corepack prepare pnpm@12.21.0 --activate
COPY web/package.json web/pnpm-lock.yaml web/pnpm-workspace.yaml* ./
RUN --mount=type=cache,id=pnpm-store,target=/root/.local/share/pnpm/store \
    pnpm install --frozen-lockfile --prefer-offline
COPY web/ ./

# 1a. Slim Web OS assets (prunes workspace-suite chunks via VITE_FDBASE_PROFILE=fde; only built for --target runtime-slim)
FROM web-builder-base AS web-builder-slim
ARG SKIP_TYPECHECK=false
ARG VITE_FDBASE_PROFILE=fde
RUN if [ "${SKIP_TYPECHECK}" = "true" ]; then VITE_FDBASE_PROFILE="${VITE_FDBASE_PROFILE}" pnpm exec vite build; else VITE_FDBASE_PROFILE="${VITE_FDBASE_PROFILE}" pnpm build; fi

# 1b. Full Web OS assets (only built for --target runtime-full / default)
FROM web-builder-base AS web-builder
ARG SKIP_TYPECHECK=false
ARG VITE_FDBASE_PROFILE=""
RUN if [ "${SKIP_TYPECHECK}" = "true" ]; then VITE_FDBASE_PROFILE="${VITE_FDBASE_PROFILE}" pnpm exec vite build; else VITE_FDBASE_PROFILE="${VITE_FDBASE_PROFILE}" pnpm build; fi

# 2. Shared Go module & source staging layer (BuildKit skips unreachable slim/full stages)
FROM --platform=$BUILDPLATFORM golang:1.26-bookworm AS go-builder-base
WORKDIR /app
COPY VERSION /app/VERSION
COPY server/go.mod server/go.sum* /app/server/
COPY server/pkg/extsdk/go.mod server/pkg/extsdk/go.sum* /app/server/pkg/extsdk/
RUN --mount=type=cache,id=go-mod,target=/go/pkg/mod \
    cd /app/server && go mod download
COPY server/ /app/server/

# 2a. Slim Go binaries (only compiled when building --target runtime-slim)
FROM go-builder-base AS go-builder-slim
ARG TARGETOS
ARG TARGETARCH
ARG VERSION
ARG COMMIT=unknown
ARG BUILD_TIME=""
RUN --mount=type=cache,id=go-mod,target=/go/pkg/mod \
    --mount=type=cache,id=go-build,target=/root/.cache/go-build \
    set -eu; \
    VER="${VERSION:-$(tr -d '[:space:]' < /app/VERSION)}"; \
    BUILD_TS="${BUILD_TIME:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"; \
    BASE_LDFLAGS="-s -w -X github.com/fdbase/fdbase/server/internal/config.Version=${VER} -X github.com/fdbase/fdbase/server/internal/config.Commit=${COMMIT} -X github.com/fdbase/fdbase/server/internal/config.BuildTime=${BUILD_TS}"; \
    SLIM_LDFLAGS="${BASE_LDFLAGS} -X github.com/fdbase/fdbase/server/internal/config.ImageVariant=slim"; \
    TARGET_OS="${TARGETOS:-linux}"; \
    TARGET_ARCH="${TARGETARCH:-$(go env GOARCH)}"; \
    mkdir -p /out; \
    cd /app/server; \
    CGO_ENABLED=0 GOOS="${TARGET_OS}" GOARCH="${TARGET_ARCH}" go build -trimpath -buildvcs=false -ldflags="${SLIM_LDFLAGS}" -o /out/fdbased-slim ./cmd/fdbased; \
    CGO_ENABLED=0 GOOS="${TARGET_OS}" GOARCH="${TARGET_ARCH}" go build -trimpath -buildvcs=false -ldflags="${BASE_LDFLAGS}" -o /out/fdbase ./cmd/fdbase; \
    chmod 0755 /out/fdbased-slim /out/fdbase

# 2b. Full Go binaries (only compiled when building --target runtime-full / default)
FROM go-builder-base AS go-builder-full
ARG TARGETOS
ARG TARGETARCH
ARG VERSION
ARG COMMIT=unknown
ARG BUILD_TIME=""
RUN --mount=type=cache,id=go-mod,target=/go/pkg/mod \
    --mount=type=cache,id=go-build,target=/root/.cache/go-build \
    set -eu; \
    VER="${VERSION:-$(tr -d '[:space:]' < /app/VERSION)}"; \
    BUILD_TS="${BUILD_TIME:-$(date -u +%Y-%m-%dT%H:%M:%SZ)}"; \
    BASE_LDFLAGS="-s -w -X github.com/fdbase/fdbase/server/internal/config.Version=${VER} -X github.com/fdbase/fdbase/server/internal/config.Commit=${COMMIT} -X github.com/fdbase/fdbase/server/internal/config.BuildTime=${BUILD_TS}"; \
    FULL_LDFLAGS="${BASE_LDFLAGS} -X github.com/fdbase/fdbase/server/internal/config.ImageVariant=full"; \
    TARGET_OS="${TARGETOS:-linux}"; \
    TARGET_ARCH="${TARGETARCH:-$(go env GOARCH)}"; \
    mkdir -p /out; \
    cd /app/server; \
    CGO_ENABLED=0 GOOS="${TARGET_OS}" GOARCH="${TARGET_ARCH}" go build -trimpath -buildvcs=false -ldflags="${FULL_LDFLAGS}" -o /out/fdbased-full ./cmd/fdbased; \
    CGO_ENABLED=0 GOOS="${TARGET_OS}" GOARCH="${TARGET_ARCH}" go build -trimpath -buildvcs=false -ldflags="${BASE_LDFLAGS}" -o /out/fdbase ./cmd/fdbase; \
    chmod 0755 /out/fdbased-full /out/fdbase

# 3a. Lightweight runtime image (debian:bookworm-slim, no Node 22 / pi harness)
FROM debian:bookworm-slim AS runtime-slim
ARG FDBASED_UID=10001
ARG FDBASED_GID=10001
ARG FDBASE_AGENT_UID=10002
ARG FDBASE_AGENT_GID=10002

LABEL org.opencontainers.image.title="FDBase (Slim)" \
      org.opencontainers.image.source="https://github.com/fdbase/fdbase" \
      org.opencontainers.image.licenses="Apache-2.0"

# Install runtime deps + genuine PostgreSQL 17 client tools via official PGDG repo
# (Debian 12 Bookworm default apt ships postgresql-client-15, which fails against PG17 servers).
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        tini \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y --no-install-recommends \
        postgresql-client-17 \
    && ln -sf /usr/lib/postgresql/17/bin/pg_dump /usr/local/bin/pg_dump \
    && ln -sf /usr/lib/postgresql/17/bin/pg_restore /usr/local/bin/pg_restore \
    && /usr/local/bin/pg_dump --version | grep -q ' 17\.' \
    && rm -rf /var/lib/apt/lists/*

# Create dedicated dual-UID system accounts:
# - fdbased (10001): control plane owner; sole reader of /data/.master.key (0600) & FDBASE_DATABASE_URL
# - fdbase-agent (10002): unprivileged agent subprocess user; cannot read control plane secrets
RUN groupadd --gid ${FDBASED_GID} fdbased \
    && useradd --uid ${FDBASED_UID} --gid ${FDBASED_GID} --home-dir /data --shell /usr/sbin/nologin --no-create-home fdbased \
    && groupadd --gid ${FDBASE_AGENT_GID} fdbase-agent \
    && useradd --uid ${FDBASE_AGENT_UID} --gid ${FDBASE_AGENT_GID} --home-dir /data/runtime --shell /bin/bash --no-create-home fdbase-agent \
    && usermod -aG fdbase-agent fdbased

WORKDIR /app
COPY --chmod=0755 --from=go-builder-slim /out/fdbased-slim /usr/local/bin/fdbased
COPY --chmod=0755 --from=go-builder-slim /out/fdbase /usr/local/bin/fdbase
COPY --from=web-builder-slim /app/web/dist /app/web/dist

# Initialize StandardDataDirs via fdbased --init-dirs and apply least-privilege Dual-UID ownership
# Note: /data/cache/updates and /data/trusted-esm are strictly 0750 fdbased:fdbased (isolated from fdbase-agent GID 10002).
RUN /usr/local/bin/fdbased --init-dirs --data-dir /data \
    && mkdir -p /data/cache/updates /data/trusted-esm /data/runtime/plugins /run/fdbase-agent /run/fdbase-plugin /opt/fdbase/seed-plugins \
    && chown -R fdbased:fdbased /data \
    && chown fdbased:fdbase-agent /data/spaces /data/sessions /data/runtime /data/runtime/sessions /data/runtime/supervisor /data/runtime/plugins /data/runtime/tokens /data/shared-cache /data/skills /run/fdbase-agent /run/fdbase-plugin \
    && chmod 0700 /data/backups /data/blobs /data/agents /data/refinery /data/refinery/.cache /data/cache/assets /data/cache/blobs \
    && chmod 0750 /data/cache /data/cache/updates /data/git /data/runtime /data/runtime/plugins /data/runtime/tokens /data/runtime/git /data/runtime/pids /data/shared-cache /data/skills /data/brand /data/apps /data/trusted-esm \
    && chmod 0770 /data/spaces /data/sessions /data/runtime/sessions /data/runtime/supervisor /run/fdbase-agent /run/fdbase-plugin \
    && chmod 0755 /opt/fdbase/seed-plugins

ENV FDBASE_PORT=8080 \
    FDBASE_DATA_DIR=/data \
    FDBASE_WEB_DIST_DIR=/app/web/dist \
    FDBASE_PROFILE=fde \
    FDBASE_PATCH_FILE="" \
    FDBASE_TRUSTED_PROXIES="" \
    FDBASE_GATEWAY_URL=http://127.0.0.1:8080 \
    FDBASE_GATEWAY_ALLOW_PRIVATE_LAN=false \
    FDBASE_AGENT_UID=${FDBASE_AGENT_UID} \
    FDBASE_AGENT_GID=${FDBASE_AGENT_GID} \
    FDBASE_REQUIRE_DUAL_UID=true \
    FDBASE_DEPLOY_MODE=docker \
    FDBASE_OFFLINE_MODE=false \
    FDBASE_UPDATE_CHECK_ENABLED=true \
    FDBASE_UPDATE_CHANNEL=stable \
    FDBASE_UPDATE_MANIFEST_URL="" \
    FDBASE_REGISTRY_INDEX_URL="" \
    FDBASE_REGISTRY_OFFLINE=false \
    FDBASE_REGISTRY_PUBLIC_KEY="" \
    FDBASE_EXTERNAL_DB_BACKUP=false

VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=5s --start-period=5s --retries=3 \
    CMD /usr/local/bin/fdbase health || exit 1

USER fdbased
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/fdbased"]

# 3b. Default full runtime image: Dual-UID isolation + git/ripgrep/jq + PG17 client + Node 22 / pi Harness
FROM node:22-bookworm-slim AS runtime-full
ARG PI_VERSION=1.10.0
ARG FDBASED_UID=10001
ARG FDBASED_GID=10001
ARG FDBASE_AGENT_UID=10002
ARG FDBASE_AGENT_GID=10002

LABEL org.opencontainers.image.title="FDBase" \
      org.opencontainers.image.source="https://github.com/fdbase/fdbase" \
      org.opencontainers.image.licenses="Apache-2.0"

# Install runtime deps + genuine PostgreSQL 17 client tools via official PGDG repo
# (Debian 12 Bookworm default apt ships postgresql-client-15, which fails against PG17 servers).
RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        tini \
        git \
        ripgrep \
        jq \
    && install -d /usr/share/postgresql-common/pgdg \
    && curl -fsSL https://www.postgresql.org/media/keys/ACCC4CF8.asc -o /usr/share/postgresql-common/pgdg/apt.postgresql.org.asc \
    && echo "deb [signed-by=/usr/share/postgresql-common/pgdg/apt.postgresql.org.asc] https://apt.postgresql.org/pub/repos/apt bookworm-pgdg main" > /etc/apt/sources.list.d/pgdg.list \
    && apt-get update && apt-get install -y --no-install-recommends \
        postgresql-client-17 \
    && ln -sf /usr/lib/postgresql/17/bin/pg_dump /usr/local/bin/pg_dump \
    && ln -sf /usr/lib/postgresql/17/bin/pg_restore /usr/local/bin/pg_restore \
    && /usr/local/bin/pg_dump --version | grep -q ' 17\.' \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}" \
    && npm cache clean --force

# Create dedicated dual-UID system accounts:
# - fdbased (10001): control plane owner; sole reader of /data/.master.key (0600) & FDBASE_DATABASE_URL
# - fdbase-agent (10002): unprivileged agent subprocess user; cannot read control plane secrets
RUN groupadd --gid ${FDBASED_GID} fdbased \
    && useradd --uid ${FDBASED_UID} --gid ${FDBASED_GID} --home-dir /data --shell /usr/sbin/nologin --no-create-home fdbased \
    && groupadd --gid ${FDBASE_AGENT_GID} fdbase-agent \
    && useradd --uid ${FDBASE_AGENT_UID} --gid ${FDBASE_AGENT_GID} --home-dir /data/runtime --shell /bin/bash --no-create-home fdbase-agent \
    && usermod -aG fdbase-agent fdbased

WORKDIR /app
COPY --chmod=0755 --from=go-builder-full /out/fdbased-full /usr/local/bin/fdbased
COPY --chmod=0755 --from=go-builder-full /out/fdbase /usr/local/bin/fdbase
COPY --from=web-builder /app/web/dist /app/web/dist

# Initialize StandardDataDirs via fdbased --init-dirs and apply least-privilege Dual-UID ownership
# Note: /data/cache/updates and /data/trusted-esm are strictly 0750 fdbased:fdbased (isolated from fdbase-agent GID 10002).
RUN /usr/local/bin/fdbased --init-dirs --data-dir /data \
    && mkdir -p /data/cache/updates /data/trusted-esm /data/runtime/plugins /run/fdbase-agent /run/fdbase-plugin /opt/fdbase/seed-plugins \
    && chown -R fdbased:fdbased /data \
    && chown fdbased:fdbase-agent /data/spaces /data/sessions /data/runtime /data/runtime/sessions /data/runtime/supervisor /data/runtime/plugins /data/runtime/tokens /data/shared-cache /data/skills /run/fdbase-agent /run/fdbase-plugin \
    && chmod 0700 /data/backups /data/blobs /data/agents /data/refinery /data/refinery/.cache /data/cache/assets /data/cache/blobs \
    && chmod 0750 /data/cache /data/cache/updates /data/git /data/runtime /data/runtime/plugins /data/runtime/tokens /data/runtime/git /data/runtime/pids /data/shared-cache /data/skills /data/brand /data/apps /data/trusted-esm \
    && chmod 0770 /data/spaces /data/sessions /data/runtime/sessions /data/runtime/supervisor /run/fdbase-agent /run/fdbase-plugin \
    && chmod 0755 /opt/fdbase/seed-plugins

ENV FDBASE_PORT=8080 \
    FDBASE_DATA_DIR=/data \
    FDBASE_WEB_DIST_DIR=/app/web/dist \
    FDBASE_PI_BIN=pi \
    FDBASE_PROFILE=fde \
    FDBASE_PATCH_FILE="" \
    FDBASE_TRUSTED_PROXIES="" \
    FDBASE_GATEWAY_URL=http://127.0.0.1:8080 \
    FDBASE_GATEWAY_ALLOW_PRIVATE_LAN=false \
    FDBASE_AGENT_UID=${FDBASE_AGENT_UID} \
    FDBASE_AGENT_GID=${FDBASE_AGENT_GID} \
    FDBASE_REQUIRE_DUAL_UID=true \
    FDBASE_DEPLOY_MODE=docker \
    FDBASE_OFFLINE_MODE=false \
    FDBASE_UPDATE_CHECK_ENABLED=true \
    FDBASE_UPDATE_CHANNEL=stable \
    FDBASE_UPDATE_MANIFEST_URL="" \
    FDBASE_REGISTRY_INDEX_URL="" \
    FDBASE_REGISTRY_OFFLINE=false \
    FDBASE_REGISTRY_PUBLIC_KEY="" \
    FDBASE_EXTERNAL_DB_BACKUP=false

VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=10s --timeout=5s --start-period=5s --retries=3 \
    CMD /usr/local/bin/fdbase health || exit 1

USER fdbased
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/fdbased"]
