# `ext.connect.cloudflare-tunnel` — Community `ConnectTransport` Reference Plugin

Apache-2.0 zero-trust **G3 Sidecar** reference plugin implementing [ADR-0009](../../../docs/adr/0009-remote-connect-and-pluggable-transports.md) (`PluginCapabilitySlot::ConnectTransport`) over Cloudflare Tunnel.

Use this example as a blueprint for building any community `ext.connect.*` driver (**Cloudflare Tunnel**, **FRP**, **Ngrok**, **Tailscale Funnel**, or **WireGuard HTTP proxy**) with **zero changes to NSH, iOS, or Web clients**.

## How the Hourglass Contract Works

1. **L1 `core.connect` stays in control of security**: `fdbased` holds the Host identity, PG17 `authorized_devices`, and the Noise_IK / AES-256-GCM E2EE terminator.
2. **Ciphertext-only handoff**: L1 injects ONLY a local ciphertext socket (`e2ee_socket_addr` — a `0600` UDS or random loopback E2EE port), never the plaintext `:8080` API.
3. **Standard WSS exposure**: This sidecar runs `cloudflared tunnel --url <e2ee_socket_addr>`, discovers the public `https://*.trycloudflare.com` (or custom Named Tunnel `wss://`) origin, and emits `connect.watch_routes` JSON-RPC 2.0 notifications.
4. **Anti-SSRF verification**: Both this bridge and L1 (`server/crates/fdbase-ext/src/connect_driver.rs`) reject `ws://`, loopback, RFC 1918, IMDS (`169.254.169.254`), `.local`, `.internal`, `.ts.net`, and any domain outside `permissions.egress_domains`.

## Running Locally & Testing

Requires Node.js >= 20 (zero npm dependencies).

```bash
# Run unit + manifest + child-process lifecycle tests (no cloudflared required)
node --test plugins/examples/ext-connect-cloudflare-tunnel/src/bridge.test.mjs

# Dry-run JSON-RPC smoke check over stdio
printf '{"jsonrpc":"2.0","id":1,"method":"connect.start","params":{"host_id":"host_demo","e2ee_socket_addr":"127.0.0.1:49152","dry_run":true}}\n' \
  | node plugins/examples/ext-connect-cloudflare-tunnel/src/bridge.mjs
```

### Live Quick Tunnel / Named Tunnel

- **Quick Tunnel (zero config)**: install `cloudflared` on `PATH` and omit `tunnel_token`; the bridge launches `cloudflared tunnel --no-autoupdate --url <e2ee_socket_addr>` and advertises `wss://<random>.trycloudflare.com/e2ee`.
- **Named Tunnel (stable hostname)**: store `CLOUDFLARE_TUNNEL_TOKEN` & `CLOUDFLARE_PUBLIC_HOSTNAME` in Vault and add your custom domain to `permissions.egress_domains` in `fdbase-extension.json`.

## Adapting for FRP / Ngrok / Custom Tunnels

To build `ext.connect.frp` or `ext.connect.ngrok`, keep the exact same JSON-RPC 2.0 stdio protocol (`connect.start`, `connect.stop`, `connect.advertise_routes`, `connect.status`, `rpc.cancel`, notification `connect.watch_routes`) and change only three things:

1. **`fdbase-extension.json`**: keep `parent_plugin: "core.connect"`, `grade: "G3"`, `capability_slots: ["connect_transport"]`, `permissions.required_role: "admin"`, and scope `permissions.egress_domains` to your public tunnel domain(s) (e.g. `*.ngrok-free.app` or `tunnel.example.com`).
2. **Spawn command**: swap `cloudflared` for `frpc` / `ngrok http` pointing at `e2ee_socket_addr`.
3. **Origin parser**: parse the public `https://` / `wss://` origin and emit `{ driver_id, kind: "direct_wss", url: "wss://<host>/e2ee", priority: 30, direct: true }`.
