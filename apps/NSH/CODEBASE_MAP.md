# FDBase NSH Native Desktop — Codebase Map

> 1-page machine index for `apps/NSH/` (Longbridge NSH v0.12+ native desktop client + pure-Rust `edge/` workspace).

## 1. NSH Application & Tone UI (`apps/NSH/`)
- Manifests & theme: `nsh.json` (app metadata, `fdb://` URL scheme, macOS `Info.plist` mic/audio/Bonjour keys, `fdbase-nshm` path dependency), `theme.json` (Tone UI Light/Dark `cssVars` + CJK `leading-*`), `tsconfig.json`, `VERSION`, `Makefile`.
- Entry & core libs (`src/`):
  - `src/main.tsx` — native `Window`, `TitleBar`, macOS/desktop `Menu`, `Tray`, `GlobalShortcut` (`Alt+Space`), `fdb://` deep-link router.
  - `src/lib/` — `types.ts`, `native.ts` (typed wrapper over `"fdbase-native"` with headless test mock), `api.ts` (HTTP + SSE client), `store.ts` (reactive signals & workspace state), `shortcuts.ts`.
  - `src/ui/` — Tone UI component kit built on `nsh/base` (`ToneButton`, `ToneInput` with per-field signal & IME guard, `ToneCard`, `ToneDialog`, `ToneSheet`, `ToneBadge`, `ToneEmpty`, `ToneToastHost`).
  - `src/shell/` — `WorkbenchShell.tsx`, `Sidebar.tsx`, `TitleBarChrome.tsx`, `CommandPalette.tsx` (`⌘K`), `QuickCaptureWindow.tsx` (`Alt+Space`), `ServerOnboardingView.tsx`, `NotificationPopover.tsx`, `shell.test.tsx`.
  - `src/views/` — `index.ts` router + 7 native views: `HomeView.tsx`, `PagesView.tsx` (ProseMirror-in-Rust `RichEditor`), `TablesView.tsx` (4 views + `DataTable` + Row-as-Page `Sheet`), `FilesView.tsx`, `MemoryView.tsx`, `AgentWorkbenchView.tsx` (`DockArea` + `DiffView` + `Terminal` + Worktree/Fallback/Usage), `SettingsView.tsx` (Local PG17, Compute/SSH, Trusted Folders, PIPL Audio, Watch Folders, Plugins, Diagnostics), plus `workspace.test.tsx` & `agent.test.tsx`.
- Brand assets: `assets/` (synced from `brand/`).

## 2. Unified Rust Workspace (`apps/NSH/Cargo.toml`)
- `crates/fdbase-nshm/` — Zero-IPC NSH native module (`rlib`, `nsh-core 0.12.0`, `#[native_module("fdbase-native")]`):
  - In-process Tokio runtime embedding `edge-core` + `edge-audio`
  - `local_server.rs` (`fdbase local` + portable PG17 supervisor + stdin watchdog)
  - `workspace_cap.rs` (`cap-std` capability-hardened workspace pool gated by `FolderTrustStore`)
  - `events.rs` (direct `EdgeEvent` callback stream with `Stop` handle, 16ms delta coalesce, 50ms audio throttle)
  - `bridge/` (domain facades for servers/vault/OIDC/deep-links, harness/runs, PTY/shim, worktrees, compute/SSH, audio/PIPL, watch folders, file cache, quick-ask, diagnostics)
- `edge/crates/edge-core/` — Headless local compute daemon core (3-tier Harness L1/L2/L3, `worktree`, `pty`, `agent_shim`, `folder_trust`, `fallback`, `usage_limits`, `ssh_node`, `watch_folder`, `quick_ask`, `credentials`, `tls`, `diagnostics`).
- `edge/crates/edge-audio/` — CoreAudio Process Tap (`cidre`) + WASAPI + VAD/FLAC/spool + Tencent Meeting detector (PIPL compliant).
- `edge/crates/fdbase-node/` — Standalone headless remote compute CLI (100% wire parity).
- `edge/crates/fdbase-edge/` — Sidecar binary retained for CLI & E2E parity (240+ workspace tests).

## 3. Scripts & Verification
- `scripts/check-wire-parity.sh` — Offline & unit-test validation of `compute_node_wire_golden.json`.
- `scripts/check-client-routes-openapi.py` — Validates `/api/v1/*` literals against `docs/openapi.json`.
- `scripts/prepare-portable-pg.mjs` — Downloads, SHA-256 verifies, and trims portable PostgreSQL 17 (`build/pg17/`).
- Commands: `make fast`, `make dev`, `make build`, `make package`, `make install`.
