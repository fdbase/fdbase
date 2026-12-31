# FDBase Official Website (`site/`)

Official website and edge asset gateway for **FDBase** (`https://fdbase.com`) — **The all-in-one, pluggable open-source AI base — compose capabilities freely** (*All-in-One 可插拔开源 AI 基座，能力自由组装。*).

## Unified 6-in-1 Pure-Rust Monorepo

All FDBase platform components live in one unified repository: **[github.com/fdbase/fdbase](https://github.com/fdbase/fdbase)**.

| Directory | License | Role |
| :--- | :--- | :--- |
| `server/` | FDBase Open Source License | Pure-Rust microkernel (`fdbased`, Axum + SQLx + Tokio + Wasmtime), 14 Obsidian-style Core Plugins, L1/L2 open protocols, `fdbase-cli`, `fdbase-conformance` |
| `apps/web/` | FDBase Open Source License | Web Studio frontend embedded into the single Rust server binary |
| `apps/desktop/` | FDBase Open Source License | Cross-platform Electron thin shell (`< 3,000 LOC`) + native Rust `edge/` daemon (`~9.1 MiB`) |
| `apps/ios/` | FDBase Open Source License | Pure-native iOS (Swift 6 + SwiftUI) client implementing 14+9 L1 Tone IR |
| `apps/android/` | FDBase Open Source License | Pure-native Android (Kotlin 2 + Jetpack Compose) client implementing 14+9 L1 Tone IR |
| `plugins/` | Apache License 2.0 | Pure-Rust official ecosystem (`fdbase-plugin-sdk`, 7 pure-Rust Wire v2 sidecar plugins, 4 declarative templates, 3 OKLCH themes, Ed25519-signed `registry/index.json`) |
| `site/` | All Rights Reserved (FDBase) | Official website (`https://fdbase.com`) & Cloudflare Workers edge gateway (`/releases/*`, `/registry/*`) |

## Local Development & Verification

```bash
pnpm install
pnpm run dev                 # Local Vite dev server
node scripts/sync-registry.mjs # Sync src/data/registry* & public/llms*.txt from ../plugins
make fast                    # Hygiene + path-aware typecheck & worker unit tests
make fast-all                # Full hygiene + all tsconfigs + all worker tests
pnpm run build               # Typecheck + production bundle -> dist/
```

## Licensing

- **Core & Clients** (`server/`, `apps/web/`, `apps/desktop/`, `apps/ios/`, `apps/android/`): **FDBase Open Source License** (Apache-2.0 with single-tenant condition; free for personal & internal single-organization self-hosting).
- **SDK, Open Protocols & Official Plugins** (`plugins/`): pure **Apache License 2.0**.
- **Website** (`site/`): Copyright © 2026 FDBase — All Rights Reserved.
