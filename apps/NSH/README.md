# FDBase Desktop (`apps/NSH/`)

Native desktop client and local compute hub for **FDBase**, built on **Longbridge NSH** and an in-process pure-Rust **`fdbase-nshm`** native module embedding `edge-core` & `edge-audio` with zero Electron/UDS IPC hop.

## Highlights

- **Zero-IPC Native Runtime**: NSH TSX UI calls directly into in-process Rust (`crates/fdbase-nshm`) for local coding agent harnesses (L1 `claude`/`codex`/`pi`, L2 30+ ACP agents, L3 PTY), Git worktrees, `cap-std` capability-hardened workspace I/O, CoreAudio Process Tap meeting capture, watch folders, and OS Keychain vault.
- **Zero-Config Local Mode**: Bundles `fdbase local` and a trimmed portable PostgreSQL 17 runtime alongside multi-instance remote team workspaces in one window.
- **Native Tone UI Workbench**: Native `RichEditor`, virtualized `DataTable` (4 views + Row-as-Page), `DiffView`, `Terminal`, `CommandPalette` (`⌘K`), floating `QuickCapture` (`Alt+Space`), system tray, and `fdb://` deep links.

## Quick Commands

```bash
# Run full fast verification (nsh check, nsh test, Rust fmt/clippy/test, wire parity)
make fast

# Live development with hot reload
make dev

# Production bundle & macOS .app packaging
make build
make package
make install
```

See [AGENTS.md](AGENTS.md), [CODEBASE_MAP.md](CODEBASE_MAP.md), and [ADR-0003](../../docs/adr/0003-nsh-native-desktop-architecture.md) for architecture and engineering rules.
