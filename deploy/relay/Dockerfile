# syntax=docker/dockerfile:1.7

# ==============================================================================
# Stage 1: Build ONLY `fdbase-relay` (zero PG17, zero wasmtime, zero frontend)
# ==============================================================================
FROM rust:1-bookworm AS builder

WORKDIR /src

COPY LICENSE ./LICENSE
COPY server/Cargo.toml server/Cargo.lock* ./server/
COPY server/crates ./server/crates
COPY server/bins ./server/bins

WORKDIR /src/server

RUN if [ -f Cargo.lock ]; then \
      cargo build --release --locked -p fdbase-relay --bin fdbase-relay; \
    else \
      cargo build --release -p fdbase-relay --bin fdbase-relay; \
    fi

# Tiny zero-dependency HTTP/1.1 healthcheck probe for `distroless` (no curl/sh).
RUN cat <<'EOF' > /tmp/relay_healthcheck.rs && rustc -O /tmp/relay_healthcheck.rs -o /tmp/relay-healthcheck
use std::io::{Read, Write};
use std::net::TcpStream;
use std::time::Duration;

fn main() {
    let addr = std::env::var("FDBASE_RELAY_HEALTH_ADDR")
        .unwrap_or_else(|_| "127.0.0.1:8788".to_string());
    let ok = TcpStream::connect(&addr)
        .and_then(|mut s| {
            s.set_read_timeout(Some(Duration::from_secs(2)))?;
            s.set_write_timeout(Some(Duration::from_secs(2)))?;
            s.write_all(b"GET /v1/health HTTP/1.1\r\nHost: 127.0.0.1\r\nConnection: close\r\n\r\n")?;
            let mut buf = [0u8; 32];
            let n = s.read(&mut buf)?;
            Ok(buf[..n].starts_with(b"HTTP/1.1 200") || buf[..n].starts_with(b"HTTP/1.0 200"))
        })
        .unwrap_or(false);
    std::process::exit(if ok { 0 } else { 1 });
}
EOF

# ==============================================================================
# Stage 2: Minimal non-root distroless runtime image
# ==============================================================================
FROM gcr.io/distroless/cc-debian12:nonroot AS runtime

COPY --from=builder /src/server/target/release/fdbase-relay /usr/local/bin/fdbase-relay
COPY --from=builder /tmp/relay-healthcheck /usr/local/bin/relay-healthcheck

ENV RUST_LOG=info

USER 65532:65532
EXPOSE 8788

HEALTHCHECK --interval=15s --timeout=3s --start-period=5s --retries=3 \
    CMD ["/usr/local/bin/relay-healthcheck"]

ENTRYPOINT ["/usr/local/bin/fdbase-relay"]
CMD ["--bind", "0.0.0.0:8788"]
