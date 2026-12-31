# FDBase Site — Codebase Map

Machine index for `site/` in `github.com/fdbase/fdbase` (`fdbase.com` SPA + Cloudflare Workers). Constitution: [`AGENTS.md`](AGENTS.md).

## Entrypoints & Directories

| Path | Role |
| :--- | :--- |
| `index.html`, `src/main.tsx`, `src/App.tsx` | React 19 + Vite + Tailwind v4 SPA shell & root routing |
| `src/content.ts`, `src/index.css`, `src/lib/router.ts` | Bilingual copy, Tone UI v1.3 tokens/styles, client router |
| `src/pages/` | 11 routes (`Architecture`, `Changelog`, `Compare`, `Docs`, `Download`, `ExtensionDetail`, `Extensions`, `Fde`, `Playground`, `Security`, `Solutions`) |
| `src/components/` | Page sections (`HeroStage`, `DeployTerminal`, `FitoutGallery`, `PresetMorphShowcase`, `FeaturedExtensions`, etc.) |
| `src/tone/` | Tone UI v1.3 primitives (`button`, `lightbox`, `motion-root`, `segmented-control`, `transition-panel`, etc.) |
| `src/data/` | Generated & static catalogs (`registry.ts`, `extensionDocs.ts`, `extensionIcons.ts`, `extensionCopy.ts`, `fitoutShowrooms.ts`, `presetMeta.ts`) |
| `public/` | Static assets (`_headers`, `robots.txt`, `sitemap.xml`, `llms*.txt`, `icons/extensions/*.svg`, `favicon.svg`, `fdbase-icon-512.png`) |
| `worker/index.ts`, `worker/seo.test.ts`, `wrangler.jsonc` | `fdbase-site` edge worker: SSR SEO headers, CSP, `/releases/*` & `/registry/*` proxy via `RELEASES_WORKER` |
| `releases-worker/src/index.ts`, `releases-worker/wrangler.jsonc` | `fdbase-releases-worker` R2 gateway (`/releases/*`, `/registry/*`); zero-telemetry, strict `404` JSON |
| `ingest-worker/src/index.ts`, `ingest-worker/src/redaction.ts` | `ingest.fdbase.com` worker (D1 `migrations/0001_init.sql` + R2 artifacts, crash/feedback redaction) |
| `scripts/sync-registry.mjs` | Syncs registry/docs/icons/`llms*.txt`/`sitemap.xml` from `../plugins` (fallback `../fdbase-plugins`) |
| `scripts/fast-check.sh`, `Makefile` | Local fast gate (`make fast` / `make fast-all`) |
| `.github/workflows/ci.yml` | Deterministic `ubuntu-latest` CI (40-char SHA pinned, PR-only cancel, `!cancelled()` gate) |
| `.github/workflows/cloudflare-deploy.yml` | Secret-isolated Build (zero secrets) -> Deploy (`--ignore-scripts` + R2 404 smoke check) + Failure Alert |

## Commands

```bash
make fast                                # Hygiene + path-aware typecheck & worker unit tests
make fast-all                            # Full hygiene + all 4 tsconfigs + all 3 worker test suites
pnpm run dev                             # Local Vite dev server
pnpm run typecheck && pnpm run build     # Site typecheck + production bundle -> dist/
node scripts/sync-registry.mjs           # Regenerate src/data/registry* & public/llms*.txt from ../plugins
pnpm run deploy                          # Build + wrangler deploy (fdbase.com)
(cd releases-worker && wrangler deploy)  # Deploy R2 releases/registry gateway
(cd ingest-worker && wrangler deploy)    # Deploy ingest.fdbase.com worker
```

## Top Mechanical Gotchas

1. **Edge separation (`wrangler.jsonc`)**: `run_worker_first` must route `/releases/*` and `/registry/*` to `RELEASES_WORKER` before SPA fallback; missing paths must return `404` JSON, never `200` SPA `index.html`.
2. **Zero telemetry in `releases-worker/`**: Never log/persist caller IP, instance ID, or version headers; telemetry lives exclusively in `ingest-worker/`.
3. **Generated registry files**: Do not hand-edit `src/data/registry.ts`, `extensionDocs.ts`, `extensionIcons.ts`, `public/icons/extensions/*.svg`, `public/llms*.txt`, or `public/sitemap.xml` — regenerate via `node scripts/sync-registry.mjs`.
4. **Zero broken static assets**: Keep UI previews structured in Tone UI components and avoid references to deleted static image files.
5. **Tone UI v1.3 (`TN-BRAND-111`)**: Zero UI `#hex` drift (SVG brand glyphs exempt), motion `<= 250ms`, high-contrast light/dark.
6. **Hygiene & CI pinning**: Zero secrets/`.env`/`.wrangler/`/private hosts/workstation paths; keep 100% 40-char SHA action pinning in `.github/workflows/ci.yml`.
