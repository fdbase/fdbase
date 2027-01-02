# Self-Hosted `fdbase-relay` — 30-Second Deployment Kit

Apache-2.0 standalone blind E2EE WebSocket relay (`server/bins/fdbase-relay`).

- **Zero PostgreSQL, zero user accounts, zero plaintext visibility**: forwards only Noise_IK / AES-256-GCM ciphertext frames (`WS Binary Relay Wire v1`).
- **Tiny footprint**: compiles only `fdbase-relay` into a non-root `distroless` container (~4–6 MiB binary) with `read_only` rootfs and `cap_drop: [ALL]`.
- **Two self-hosting modes**:
  1. **Zero-Account (`connect.self_relay`)**: uninstall or disable `connect.cloud` completely; paste `FDBASE_RELAY_PUBLIC_URL` + `FDBASE_RELAY_TOKEN` into **Settings → Remote Connect**.
  2. **Hybrid (`connect.cloud` `relay_url` override)**: keep official OIDC host directory & SAS doorbell while routing 100% of E2EE traffic through your own VPS.

---

## 1. 30-Second Docker Compose Quick Start

Run from the repository root on any VPS with Docker + a domain pointed at the server:

```bash
export FDBASE_RELAY_TOKEN="$(openssl rand -hex 32)"
export FDBASE_RELAY_PUBLIC_URL="wss://relay.example.com"
docker compose -f deploy/relay/docker-compose.yml up -d --build
```

Verify the loopback health endpoint:

```bash
curl -fsS http://127.0.0.1:8788/v1/health
# {"active_hosts":0,"active_links":0,"draining":false,"min_client_version":"1.0.0","min_host_version":"1.0.0","protocol_version":1,"relay_id":"fdbase-relay-self","status":"ok"}
```

---

## 2. TLS Reverse Proxy (Required for `wss://`)

`docker-compose.yml` binds strictly to `127.0.0.1:8788`. Terminate TLS on port 443 with either included template:

- **Caddy (automatic Let's Encrypt)**:
  ```bash
  FDBASE_RELAY_DOMAIN=relay.example.com caddy run --config deploy/relay/Caddyfile
  ```
- **Nginx**: copy `deploy/relay/nginx.conf` to `/etc/nginx/sites-available/fdbase-relay.conf`, update `relay.example.com` and certificate paths, then reload Nginx (`nginx -t && systemctl reload nginx`).

### Reverse Proxy Checklist (Do Not Skip)
- **Force HTTP/1.1 upstream** (`versions 1.1` in Caddy / `proxy_http_version 1.1` in Nginx) so WebSocket `Upgrade` handshakes are never broken by HTTP/2 downgrade.
- **Set read/send timeout >= 300s** to comfortably cover `fdbase-relay`'s 25s Ping / 10s Pong heartbeat.
- **Preserve the `Host` header verbatim**: `FDBase-Sig` verifies `authority` against the incoming `Host` header.

---

## 3. Bare-Metal Linux (`systemd`)

```bash
# Build only the relay binary (requires Rust >= 1.85)
cargo build --release --locked --manifest-path server/Cargo.toml -p fdbase-relay --bin fdbase-relay
sudo install -m 0755 server/target/release/fdbase-relay /usr/local/bin/fdbase-relay

# Create non-root service user and 0640 env file (root:fdbase-relay)
sudo useradd --system --no-create-home --shell /usr/sbin/nologin fdbase-relay
sudo mkdir -p /etc/fdbase
sudo tee /etc/fdbase/relay.env >/dev/null <<EOF
FDBASE_RELAY_TOKEN=$(openssl rand -hex 32)
FDBASE_RELAY_PUBLIC_URL=wss://relay.example.com
EOF
sudo chown root:fdbase-relay /etc/fdbase/relay.env && sudo chmod 0640 /etc/fdbase/relay.env

# Install & start unit
sudo install -m 0644 deploy/relay/fdbase-relay.service /etc/systemd/system/fdbase-relay.service
sudo systemctl daemon-reload && sudo systemctl enable --now fdbase-relay
```

---

## 4. Connecting Your FDBase Host

In FDBase **Settings → Remote Connect**:
- Enable **`connect.self_relay`** (and optionally disable/uninstall `connect.cloud`).
- Set **Relay URL** to `wss://relay.example.com` and **Relay Token** to your `FDBASE_RELAY_TOKEN`.
- Confirm the path badge shows `E2EE 中继 · 自建` and `GET /v1/health` reports `active_hosts >= 1`.
