# FDBase Releases & Registry Worker (`fdbase.com/releases/*` & `fdbase.com/registry/*`)

Independent Cloudflare Worker backed by Cloudflare R2 (`fdbase-releases`) that serves FDBase's static signed release & ecosystem registry control planes:

- `/releases/manifest.json` & `/releases/manifest.json.sig` (5 min TTL + `stale-while-revalidate`, `ETag`/`304`)
- `/releases/atom.xml` & `/releases/security-atom.xml`
- `/releases/v<ver>/*` immutable tarballs, `.fdbpkg` offline bundles, and `SHA256SUMS(.sig)` (1 year `immutable`)
- `/releases/desktop/<channel>/*` Electron `latest*.yml` feeds & `.blockmap` HTTP Range (`206 Partial Content`) differential assets published by [`github.com/fdbase/fdbase`](https://github.com/fdbase/fdbase) (`apps/desktop/`)
- `/registry/index.json`, `/registry/index.json.sig`, & `/registry/public.key` (5 min TTL + `stale-while-revalidate`, `ETag`/`304`, CORS + exposed `ETag`, R2 keys `registry/index.json`, `.sig`, `public.key`) published by [`github.com/fdbase/fdbase`](https://github.com/fdbase/fdbase) (`plugins/registry/`)
- `/registry/snapshots/<sha256>/index.json`, `.sig`, `envelope.json`, & `envelope.json.sig` (content-addressed immutable registry snapshots, 1 year `public, max-age=31536000, immutable`)

## Why Separate from the Marketing SPA?

The marketing site in the repository root uses `"not_found_handling": "single-page-application"`, which returns `200 OK` HTML for missing paths and rebuilds the entire Vite app on deploy. Keeping `releases-worker/` independent guarantees:

1. Missing release or registry paths strictly return **`404` JSON** (never `200 OK` SPA HTML).
2. Releases and registry index feeds publish atomically to R2 (artifacts first, signed manifests/index last) without rebuilding the marketing site.
3. Zero telemetry: no caller IP, instance ID, or version headers are logged or persisted.

## Setup & Deploy

```bash
cd releases-worker
wrangler r2 bucket create fdbase-releases
wrangler r2 bucket create fdbase-releases-preview
wrangler deploy
```
