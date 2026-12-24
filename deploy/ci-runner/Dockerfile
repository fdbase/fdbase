# FDBase Ephemeral High-Throughput GitHub Actions Runner (linux/arm64 & linux/amd64)
# Designed for Mac mini (OrbStack/Docker) or dedicated Linux CI hosts.
FROM ubuntu:24.04

ARG TARGETARCH
ARG RUNNER_VERSION=2.339.1
ARG GO_VERSION=1.26.0
ARG NODE_MAJOR=22
ARG HELM_VERSION=3.16.4

ENV DEBIAN_FRONTEND=noninteractive \
    GOPATH=/cache/go \
    GOMODCACHE=/cache/go/pkg/mod \
    GOCACHE=/cache/go-build \
    PNPM_HOME=/cache/pnpm \
    CARGO_HOME=/cache/cargo \
    RUSTUP_HOME=/usr/local/rustup \
    PATH="/usr/local/go/bin:/usr/local/rustup/toolchains/stable/bin:/cache/cargo/bin:/cache/pnpm:/usr/local/bin:${PATH}"

RUN apt-get update && apt-get install -y --no-install-recommends \
      bash ca-certificates curl git jq gnupg lsb-release \
      build-essential pkg-config libssl-dev libasound2-dev \
      postgresql-client python3 python3-yaml unzip tar gzip sudo \
    && rm -rf /var/lib/apt/lists/*

# Docker CLI + Compose plugin (talks to host OrbStack/Docker daemon for service containers)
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

# Node.js 22 + pnpm 12 + pi read-only review agent + GitHub CLI (gh)
RUN curl -fsSL "https://deb.nodesource.com/setup_${NODE_MAJOR}.x" | bash - \
    && apt-get install -y --no-install-recommends nodejs \
    && npm install -g pnpm@12 @earendil-works/pi-coding-agent \
    && curl -fsSL https://cli.github.com/packages/githubcli-archive-keyring.gpg -o /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && chmod go+r /etc/apt/keyrings/githubcli-archive-keyring.gpg \
    && echo "deb [arch=$(dpkg --print-architecture) signed-by=/etc/apt/keyrings/githubcli-archive-keyring.gpg] https://cli.github.com/packages stable main" \
       > /etc/apt/sources.list.d/github-cli.list \
    && apt-get update && apt-get install -y --no-install-recommends gh \
    && rm -rf /var/lib/apt/lists/*

# Helm CLI
RUN curl -fsSL "https://get.helm.sh/helm-v${HELM_VERSION}-linux-${TARGETARCH}.tar.gz" \
    | tar -xzf - --strip-components=1 -C /usr/local/bin "linux-${TARGETARCH}/helm"

# Rust minimal toolchain for edge/
RUN curl --proto '=https' --tlsv1.2 -sSf https://sh.rustup.rs \
    | sh -s -- -y --profile minimal --default-toolchain stable --no-modify-path \
    && ln -sf /usr/local/rustup/toolchains/stable-*/bin/* /usr/local/bin/ || true

# Non-root runner user + Actions Runner binary
RUN useradd -m -s /bin/bash runner \
    && mkdir -p /actions-runner /cache/go/pkg/mod /cache/go-build /cache/pnpm /cache/cargo \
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
