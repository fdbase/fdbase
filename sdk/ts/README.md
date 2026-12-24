# `@fdbase/wireclient` (TypeScript / Node ESM SDK)

Official zero-dependency TypeScript/ESM client SDK for **FDBase `ext/wire` v2** out-of-process plugins over **Reverse WebSocket** and **Unix Domain Socket**.

## Features

- Zero runtime dependencies (Node.js `>=22` stdlib only)
- Supports both `reverse_ws` (with `X-FDBase-Plugin-Token` header) and `unix_socket` (4-byte big-endian length-prefixed framing)
- Automatic `plugin.register` handshake & periodic `plugin.health` heartbeats
- Exponential-backoff reconnect (`reconnect: true`)
- Structured handlers: `handleHTTP`, `handleTool`, `handleSearch`, `handleResource`, `handleCommand`, `handleEvent`, `handleHealth`, `handleMethod`
- End-to-end `rpc.cancel` propagation via standard `AbortSignal`

## Quick Start

```ts
import { WireClient, jsonResponse } from "@fdbase/wireclient";

const client = new WireClient({
  slug: "acme-ts-plugin",
  version: "1.0.0",
  transport: "reverse_ws",
  endpoint: process.env.FDBASE_WIRE_WS_ENDPOINT ?? "ws://127.0.0.1:8080/api/v1/ext/wire/ws",
  token: process.env.FDBASE_PLUGIN_TOKEN,
  reconnect: true,
});

client
  .handleHTTP((req) => jsonResponse(200, { ok: true, path: req.path }))
  .handleTool(
    { name: "acme_greet", description: "Greets a user", risk_level: "L0", read_only: true },
    (inv) => ({ content: `Hello from TS plugin! Args: ${JSON.stringify(inv.arguments)}` }),
  )
  .handleEvent((evt) => {
    console.log("received event:", evt?.type);
  });

await client.run();
```

## Running Tests

```bash
cd sdk/ts && node --test test/*.test.ts
```
