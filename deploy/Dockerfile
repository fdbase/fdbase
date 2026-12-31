# syntax=docker/dockerfile:1.7

# ==============================================================================
# Stage 1: Build minimalist React 19 + Vite frontend (`apps/web/dist`)
# ==============================================================================
FROM node:22-slim AS web-builder

WORKDIR /src/apps/web

ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0
RUN corepack enable && corepack prepare pnpm@latest --activate

COPY apps/web/package.json apps/web/pnpm-lock.yaml* ./
RUN if [ -f pnpm-lock.yaml ]; then \
      pnpm install --frozen-lockfile; \
    else \
      pnpm install; \
    fi

COPY apps/web/ ./
RUN pnpm build

# ==============================================================================
# Stage 2: Build Rust release binaries with embedded `apps/web/dist`
# Requires Rust >= 1.85 for `edition = "2024"` (`rust:1-bookworm` tracks latest 1.x).
# ==============================================================================
FROM rust:1-bookworm AS rust-builder

WORKDIR /src/server

COPY server/Cargo.toml server/Cargo.lock* ./
COPY server/crates ./crates
COPY server/bins ./bins
COPY server/migrations ./migrations
COPY --from=web-builder /src/apps/web/dist /src/apps/web/dist

RUN if [ -f Cargo.lock ]; then \
      cargo build --release --locked -p fdbased --features embed-web \
      && cargo build --release --locked --bin fdbase-updater-bin --bin fdbase-cli; \
    else \
      cargo build --release -p fdbased --features embed-web \
      && cargo build --release --bin fdbase-updater-bin --bin fdbase-cli; \
    fi

# ==============================================================================
# Stage 3: Minimal non-root runtime image
# ==============================================================================
FROM debian:bookworm-slim AS runtime

RUN apt-get update \
    && apt-get install -y --no-install-recommends ca-certificates curl \
    && rm -rf /var/lib/apt/lists/*

RUN groupadd --gid 10001 fdbased \
    && useradd --uid 10001 --gid 10001 --home-dir /var/lib/fdbase --shell /usr/sbin/nologin --no-create-home fdbased \
    && mkdir -p /app /var/lib/fdbase \
    && chown -R 10001:10001 /var/lib/fdbase

COPY --from=rust-builder /src/server/target/release/fdbased /usr/local/bin/fdbased
COPY --from=rust-builder /src/server/target/release/fdbase-updater-bin /usr/local/bin/fdbase-updater-bin
COPY --from=rust-builder /src/server/target/release/fdbase-cli /usr/local/bin/fdbase-cli
COPY --from=rust-builder /src/server/migrations /app/migrations

ENV FDBASE_BIND_ADDR=0.0.0.0:8080 \
    FDBASE_DATA_DIR=/var/lib/fdbase \
    FDBASE_MIGRATIONS_DIR=/app/migrations \
    FDBASE_LOG_LEVEL=info

USER 10001:10001
WORKDIR /app

EXPOSE 8080

HEALTHCHECK --interval=15s --timeout=5s --start-period=15s --retries=3 \
    CMD ["curl", "-fsS", "-o", "/dev/null", "http://127.0.0.1:8080/healthz"]

ENTRYPOINT ["/usr/local/bin/fdbased", "serve"]
