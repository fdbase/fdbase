# FDBase Website & Edge Gateway (`fdbase.com`)

Official marketing website (`https://fdbase.com`) and Cloudflare R2 edge gateway (`fdbase.com/releases/*` & `fdbase.com/registry/*`) for the [FDBase](https://github.com/fdbase/fdbase) open-source ecosystem.

## Architecture

| Path | Role | Deploy Target |
| :--- | :--- | :--- |
| `src/`, `public/`, `worker/`, `wrangler.jsonc` | Static marketing website built with React 19 + Vite + Tailwind CSS v4 + Tone UI v1.3, served via Cloudflare Workers Static Assets (`fdbase-site`). Forwards `/releases/*` and `/registry/*` via Service Binding to `fdbase-releases-worker`. | `https://fdbase.com` & `https://www.fdbase.com` |
| `releases-worker/` | Independent Cloudflare Worker (`fdbase-releases-worker`) backed by Cloudflare R2 (`fdbase-releases`), serving Ed25519-signed release manifests, tarballs, desktop OTA feeds, and the signed ecosystem registry index (`404` JSON on missing paths, never SPA HTML). | `https://fdbase.com/releases/*` & `https://fdbase.com/registry/*` |

## Development

```bash
pnpm install
pnpm run dev
```

## Verification Gates

```bash
pnpm run typecheck
pnpm run build
./node_modules/.bin/tsc -p releases-worker/tsconfig.json --noEmit
(cd releases-worker && node --test test/worker.test.ts)
```

## Deployment (Cloudflare Workers)

```bash
# Deploy marketing site (fdbase.com)
pnpm run deploy

# Deploy releases & registry R2 edge worker (when releases-worker/ changes)
(cd releases-worker && wrangler deploy)
```

## FDBase Open-Source Ecosystem

| Repository | Role |
| :--- | :--- |
| [`fdbase/fdbase`](https://github.com/fdbase/fdbase) | Core Go control plane, L1/L2 open protocols, 19 built-in L3 modules, Web Studio, `extsdk` & `fdbase-conformance` |
| [`fdbase/desktop`](https://github.com/fdbase/desktop) | Cross-platform Electron thin shell (`< 3,000 LOC`) + native Rust `edge/` daemon (zero embedded PG17/Docker) |
| [`fdbase/ios`](https://github.com/fdbase/ios) | Pure-native iOS (Swift 6 + SwiftUI) client with native 14+9 L1 Tone IR |
| [`fdbase/android`](https://github.com/fdbase/android) | Pure-native Android (Kotlin 2 + Compose) client with native 14+9 L1 Tone IR |
| [`fdbase/plugins`](https://github.com/fdbase/plugins) | Unified pure Apache-2.0 official ecosystem (53 plugins, `officekit/`, zero-code `templates/` & `themes/`, Ed25519-signed `registry/`) |
| **`fdbase/site`** *(this repo)* | Official website (`https://fdbase.com`) & Cloudflare R2 edge gateway (`/releases/*` & `/registry/*`) |

## License

**All Rights Reserved** — Copyright © 2026 **Ningbo Xinghe Chuangzhi Technology Co., Ltd. (宁波星核创智科技有限公司)**. See [LICENSE](LICENSE). This repository hosts the official FDBase website and brand assets and is not licensed for third-party cloning or commercial redistribution.
