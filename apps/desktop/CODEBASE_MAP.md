# FDBase Desktop — Codebase Map

> 1-page machine index for `github.com/fdbase/desktop`. All paths disk-verified.

## 1. Electron Thin Shell (`desktop/`)
- Config & packaging: `desktop/package.json` (`pnpm@12.21.0`, Electron 35), `desktop/pnpm-lock.yaml`, `desktop/pnpm-workspace.yaml`, `desktop/electron-builder.yml`, `desktop/tsconfig*.json`.
- Main-process security kernel (`desktop/src/*.ts`, strictly `< 3,000 LOC`, max 120 cols):
  - `desktop/src/main.ts` — app lifecycle, window/view creation, allowlists, protocol & updater wiring
  - `desktop/src/security.ts` — navigation/redirect/URL guards, `realpath` shell protocol defense
  - `desktop/src/edge-supervisor.ts` — spawns `fdbase-edge`, stdin 256-bit token handoff, UDS/Named Pipe IPC
  - `desktop/src/oidc-loopback.ts` — loopback OIDC callback handler
  - `desktop/src/tray.ts`, `desktop/src/desktop-helpers.ts`, `desktop/src/ipc-types.ts`, `desktop/src/ipc-types-defs.d.ts`
  - Preloads: `desktop/src/preload-shell.ts`, `desktop/src/preload-remote.ts`, `desktop/src/preload-quick-capture.ts`
- Renderer UI (`desktop/src/launcher/`, strict TS + Tone UI v1.3, zero legacy `.js`):
  - `desktop/src/launcher/index.html`, `desktop/src/launcher/launcher.ts`, `desktop/src/launcher/launcher.css`, `desktop/src/launcher/modules/`
  - `desktop/src/launcher/chrome.html`, `chrome.ts`, `chrome.css`
  - `desktop/src/launcher/quick-capture.html`, `quick-capture.ts`, `quick-capture.css`
  - Tokens: `desktop/src/launcher/tone-tokens.css`, `tone-theme-override.css`, `theme-init.ts`, `fabric-motion.css`
- Tests & scripts: `desktop/src/__tests__/`, `desktop/scripts/after-pack.mjs`, `copy-assets.mjs`, `electron-smoke.mjs`, `gen-icons.mjs`, `run-tests.mjs`.

## 2. Rust Local Compute Daemon (`edge/`)
- Workspace: `edge/Cargo.toml` (Rust 2024, MSRV `1.88`, `rustls` `ring` provider), `edge/Cargo.lock`.
- `edge/crates/edge-core/src/`: `ipc.rs`, `compute_node.rs`, `watch_folder.rs`, `desktop_ops.rs`, `quick_ask.rs`, `task_executor.rs`, `credentials.rs`, `discovery.rs`, `diagnostics.rs`, `tls.rs`, `lifecycle.rs`, `error.rs`, `edge/crates/edge-core/src/harness/`.
- `edge/crates/edge-audio/src/`: `capture.rs`, `dsp.rs`, `recorder.rs`, `spool.rs`, `meeting_detector.rs`.
- Binaries: `edge/crates/fdbase-edge/src/main.rs` (sidecar daemon), `edge/crates/fdbase-node/src/main.rs` (headless CLI).

## 3. Contracts & Gates
- Version parity: `VERSION` == `desktop/package.json` (`version`) == `edge/Cargo.toml` (`[workspace.package].version`).
- Wire golden fixture: `edge/crates/edge-core/tests/fixtures/compute_node_wire_golden.json` (checked by `scripts/check-wire-parity.sh`).
- Client OpenAPI route contract: `edge/crates/edge-core/tests/fixtures/client_routes_openapi.json` (checked by `scripts/check-client-routes-openapi.py`).
- Tooling & CI: `Makefile`, `scripts/fast-check.sh`, `scripts/check-repo-hygiene.py`, `.github/workflows/{ci,cache-warm,release,wire-parity}.yml`, `.github/dependabot.yml`.

## 4. Fast Commands
```bash
make fast                         # Diff-aware pre-push gate (secrets, hygiene, OpenAPI routes, affected desktop/edge)
make fast ARGS="--all"            # Full fast gate (hygiene + desktop typecheck/unit + edge cargo check)
python3 scripts/check-repo-hygiene.py
python3 scripts/check-client-routes-openapi.py
bash scripts/check-wire-parity.sh # Upstream golden wire drift check
```

## 5. Top Mechanical Gotchas
1. **LOC & line-length ratchet**: `desktop/src/*.ts` (non-test, excluding `desktop/src/launcher/`) must stay `< 3,000 LOC` and `<= 120` chars/line; zero `.js` files allowed under `desktop/src/launcher/`.
2. **Doc budgets**: `AGENTS.md` is capped at `<= 100` lines / `<= 8,192` bytes; broken relative links in `AGENTS.md`/`README.md` fail `scripts/check-repo-hygiene.py`.
3. **Sidecar E2E vs unit tests**: `pnpm --dir desktop test` runs live `edge-supervisor*.test.ts` requiring `edge/target/{release,debug}/fdbase-edge` (or `FDBASE_EDGE_BIN`); use `pnpm --dir desktop run test:unit` for fast unit-only checks.
4. **OpenAPI route gate**: every `/api/v1/*` literal in `desktop/src/` and `edge/crates/*/src/` must be declared in `edge/crates/edge-core/tests/fixtures/client_routes_openapi.json`.
5. **Security & supply chain**: zero embedded DB/Docker deps, `rustls` `ring` only (no `aws-lc-rs`), and 100% 40-char SHA action pinning across `.github/workflows/*.yml`.
