# syntax=docker/dockerfile:1

# 1. Build React 19 Web OS assets
FROM node:22-bookworm-slim AS web-builder
WORKDIR /app/web
RUN corepack enable && corepack prepare pnpm@12.21.0 --activate
COPY web/package.json web/pnpm-lock.yaml* web/pnpm-workspace.yaml* ./
RUN pnpm install --frozen-lockfile || pnpm install
COPY web/ ./
RUN pnpm build

# 2. Build Go static binaries: fdbased (control plane) + fdbase (~7MB pure-HTTP CLI)
FROM --platform=$BUILDPLATFORM golang:1.26-bookworm AS go-builder
ARG TARGETOS
ARG TARGETARCH
WORKDIR /app/server
COPY server/go.mod server/go.sum* ./
RUN go mod download
COPY server/ ./
RUN CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH:-$(go env GOARCH)} go build -ldflags="-s -w" -o /out/fdbased ./cmd/fdbased \
    && CGO_ENABLED=0 GOOS=${TARGETOS:-linux} GOARCH=${TARGETARCH:-$(go env GOARCH)} go build -ldflags="-s -w" -o /out/fdbase ./cmd/fdbase

# 3. Runtime image: Dual-UID isolation (fdbased + fdbase-agent), system git/ripgrep/jq, Node 22 / pi Harness
FROM node:22-bookworm-slim AS runtime
ARG PI_VERSION=1.10.0
ARG FDBASED_UID=10001
ARG FDBASED_GID=10001
ARG FDBASE_AGENT_UID=10002
ARG FDBASE_AGENT_GID=10002

RUN apt-get update && apt-get install -y --no-install-recommends \
        ca-certificates \
        curl \
        tini \
        gosu \
        git \
        ripgrep \
        jq \
    && rm -rf /var/lib/apt/lists/* \
    && npm install -g --ignore-scripts "@earendil-works/pi-coding-agent@${PI_VERSION}" \
    && npm cache clean --force

# Create dedicated dual-UID system accounts:
# - fdbased (10001): control plane owner; sole reader of /data/.master.key (0600) & DATABASE_URL
# - fdbase-agent (10002): unprivileged agent subprocess user; cannot read control plane secrets
RUN groupadd --gid ${FDBASED_GID} fdbased \
    && useradd --uid ${FDBASED_UID} --gid ${FDBASED_GID} --home-dir /data --shell /usr/sbin/nologin --no-create-home fdbased \
    && groupadd --gid ${FDBASE_AGENT_GID} fdbase-agent \
    && useradd --uid ${FDBASE_AGENT_UID} --gid ${FDBASE_AGENT_GID} --home-dir /data/runtime --shell /bin/bash --no-create-home fdbase-agent

WORKDIR /app
COPY --from=go-builder /out/fdbased /usr/local/bin/fdbased
COPY --from=go-builder /out/fdbase /usr/local/bin/fdbase
COPY --from=web-builder /app/web/dist /app/web/dist
RUN chmod 0755 /usr/local/bin/fdbased /usr/local/bin/fdbase

# Prepare ARCHITECTURE.md §7 /data directory hierarchy with least-privilege permissions
RUN mkdir -p \
        /data/brand \
        /data/spaces \
        /data/git \
        /data/cache/assets \
        /data/refinery/.cache \
        /data/meetings \
        /data/sessions \
        /data/agents \
        /data/runtime/sessions \
        /data/runtime/git \
        /data/runtime/pids \
        /data/runtime/tokens \
        /data/shared-cache \
        /data/skills \
        /data/apps \
        /data/backups \
    && chown -R fdbased:fdbased /data \
    && chown fdbased:fdbase-agent /data/spaces /data/sessions /data/runtime /data/runtime/sessions /data/runtime/tokens /data/shared-cache /data/skills \
    && chmod 0750 /data/backups /data/cache /data/git /data/runtime/tokens \
    && chmod 0775 /data/spaces /data/sessions /data/runtime/sessions \
    && chmod 0755 /data /data/brand /data/refinery /data/meetings /data/runtime /data/shared-cache /data/skills /data/apps

ENV FDBASE_PORT=8080 \
    FDBASE_DATA_DIR=/data \
    FDBASE_WEB_DIST_DIR=/app/web/dist \
    FDBASE_PI_BIN=pi \
    FDBASE_GATEWAY_URL=http://127.0.0.1:8080 \
    FDBASE_GATEWAY_ALLOW_PRIVATE_LAN=false \
    FDBASE_AGENT_UID=${FDBASE_AGENT_UID} \
    FDBASE_AGENT_GID=${FDBASE_AGENT_GID}

VOLUME ["/data"]
EXPOSE 8080

HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
    CMD /usr/local/bin/fdbase health || exit 1

USER fdbased
ENTRYPOINT ["/usr/bin/tini", "--"]
CMD ["/usr/local/bin/fdbased"]
