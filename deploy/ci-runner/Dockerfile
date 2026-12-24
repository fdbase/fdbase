# FDBase Ephemeral High-Throughput GitHub Actions Runner (linux/arm64 & linux/amd64)
# Designed for Mac mini (OrbStack/Docker) or dedicated Linux CI hosts.
FROM ubuntu:24.04

ARG TARGETARCH
ARG RUNNER_VERSION=2.339.1
ARG GO_VERSION=1.26.0
ARG NODE_MAJOR=22
ARG HELM_VERSION=3.16.4
ARG GH_VERSION=2.108.0
ARG SCCACHE_VERSION=0.23.0
ARG NPM_REGISTRY=https://registry.npmjs.org

ENV DEBIAN_FRONTEND=noninteractive \
    GOPATH=/cache/go \
    GOMODCACHE=/cache/go/pkg/mod \
    GOCACHE=/cache/go-build \
    PNPM_HOME=/cache/pnpm \
    pnpm_config_store_dir=/cache/pnpm/store \
    CARGO_HOME=/cache/cargo \
    RUSTUP_HOME=/usr/local/rustup \
    SCCACHE_DIR=/cache/sccache \
    SCCACHE_CACHE_SIZE=4G \
    PATH="/usr/local/go/bin:/usr/local/rustup/toolchains/stable/bin:/cache/cargo/bin:/cache/pnpm:/usr/local/bin:${PATH}"

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates curl git jq gnupg lsb-release \
      build-essential pkg-config libssl-dev libasound2-dev \
      postgresql-client python3 python3-yaml unzip tar gzip sudo \
    && rm -rf /var/lib/apt/lists/*

# Docker CLI + Compose plugin (talks to isolated DinD sidecar for service containers)
RUN install -m 0755 -d /etc/apt/keyrings \
    && curl -fsSL https://download.docker.com/linux/ubuntu/gpg -o /etc/apt/keyrings/docker.asc \
    && chmod a+r /etc/apt/keyrings/docker.asc \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/docker.asc] https://download.docker.com/linux/ubuntu $(. /etc/os-release && echo "$VERSION_CODENAME") stable" \
       > /etc/apt/sources.list.d/docker.list \
    && apt-get update && apt-get install -y --no-install-recommends docker-ce-cli docker-compose-plugin \
    && rm -rf /var/lib/apt/lists/*

# Go toolchain
RUN curl -fsSL "https://go.dev/dl/go${GO_VERSION}.linux-${TARGETARCH}.tar.gz" \
    | tar -C /usr/local -xzf -

# Node.js 22 + pnpm 12 + pi read-only review agent
RUN curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && npm install -g --registry="${NPM_REGISTRY}" pnpm@12 @earendil-works/pi-coding-agent \
    && rm -rf /var/lib/apt/lists/*

# GitHub CLI (gh) via official release tarball matching TARGETARCH
RUN curl -fsSL "https://github.com/cli/cli/releases/download/v${GH_VERSION}/gh_${GH_VERSION}_linux_${TARGETARCH}.tar.gz" \
    | tar -xzf - --strip-components=2 -C /usr/local/bin "gh_${GH_VERSION}_linux_${TARGETARCH}/bin/gh" \
    && chmod +x /usr/local/bin/gh

# Helm CLI
RUN curl -fsSL "https://get.helm.sh/helm-v${HELM_VERSION}-linux-${TARGETARCH}.tar.gz" \
    | tar -xzf - --strip-components=1 -C /usr/local/bin "linux-${TARGETARCH}/helm"

# Rust minimal toolchain for edge/
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --profile minimal --default-toolchain stable --no-modify-path \
    && ln -sf /usr/local/rustup/toolchains/stable-*/bin/* /usr/local/bin/ || true

# sccache for cross-job Rust/C compilation caching
RUN SCCACHE_ARCH=$([ "${TARGETARCH}" = "arm64" ] && echo "aarch64" || echo "x86_64") \
    && curl -fsSL "https://github.com/mozilla/sccache/releases/download/v${SCCACHE_VERSION}/sccache-v${SCCACHE_VERSION}-${SCCACHE_ARCH}-unknown-linux-musl.tar.gz" \
    | tar -xzf - --strip-components=1 -C /usr/local/bin "sccache-v${SCCACHE_VERSION}-${SCCACHE_ARCH}-unknown-linux-musl/sccache" \
    && chmod +x /usr/local/bin/sccache

# Non-root runner user + Actions Runner binary
RUN useradd -m -s /bin/bash runner \
    && mkdir -p /actions-runner /cache/go/pkg/mod /cache/go-build /cache/pnpm/store /cache/cargo /cache/sccache /cache/toolcache \
    && chown -R runner:runner /actions-runner /cache

WORKDIR /actions-runner
RUN RUNNER_ARCH=$([ "${TARGETARCH}" = "arm64" ] && echo "arm64" || echo "x64") \
    && curl -fsSL "https://github.com/actions/runner/releases/download/v${RUNNER_VERSION}/actions-runner-linux-${RUNNER_ARCH}-${RUNNER_VERSION}.tar.gz" \
    | tar -xzf - \
    && ./bin/installdependencies.sh \
    && chown -R runner:runner /actions-runner

COPY entrypoint.sh /usr/local/bin/fdbase-runner-entrypoint.sh
RUN chmod +x /usr/local/bin/fdbase-runner-entrypoint.sh

USER runner
ENTRYPOINT ["/usr/local/bin/fdbase-runner-entrypoint.sh"]
