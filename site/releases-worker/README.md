# FDBase Releases & Registry Worker (`fdbase.com/releases/*` & `fdbase.com/registry/*`)

Independent Cloudflare Worker backed by Cloudflare R2 (`fdbase-releases`) that serves FDBase's static signed release & ecosystem registry control planes:

- `/releases/manifest.json` & `/releases/manifest.json.sig` (5 min TTL + `stale-while-revalidate`, `ETag`/`304`)
- `/releases/atom.xml` & `/releases/security-atom.xml`
- `/releases/v<ver>/*` immutable tarballs, `.fdbpkg` offline bundles, and `SHA256SUMS(.sig)` (1 year `immutable`)
- `/releases/desktop/<channel>/*` Electron `latest*.yml` feeds & `.blockmap` HTTP Range (`206 Partial Content`) differential assets published by [`github.com/fdbase/desktop`](https://github.com/fdbase/desktop)
- `/registry/index.json` & `/registry/index.json.sig` (5 min TTL + `stale-while-revalidate`, `ETag`/`304`, R2 keys `registry/index.json` + `.sig`) published by [`github.com/fdbase/registry`](https://github.com/fdbase/registry)

## Why Separate from `site/`?

The marketing site in `site/` uses `"not_found_handling": "single-page-application"`, which returns `200 OK` HTML for missing paths and rebuilds the entire Vite app on deploy. Keeping `site/releases-worker/` independent guarantees:

1. Missing release or registry paths strictly return **`404` JSON** (never `200 OK` SPA HTML).
2. Releases and registry index feeds publish atomically to R2 (artifacts first, signed manifests/index last) without rebuilding `site/`.
3. Zero telemetry: no caller IP, instance ID, or version headers are logged or persisted.

## Setup & Deploy

```bash
cd site/releases-worker
wrangler r2 bucket create fdbase-releases
wrangler r2 bucket create fdbase-releases-preview
wrangler deploy
```
