# FDBase Community Starter Plugin (`starter-plugin`)

A minimal, zero-egress `ManifestV2` (`fdbase.ext/v2`) + Wire v2 pure-Rust plugin template that demonstrates:

- **ADR-0002 Constitution Compliance**: Grade `G1`, Driver `sidecar`, `network: "none"`, explicit `read` / `writeViaHitl` sandbox scopes, and bounded `resources` quotas.
- **Declarative UI Slot Cards**: Returns a `fdbase.ui.declarative/v1` card payload targeting the `chat_artifact` and `inspector` UI slots (rendered natively across Web, Desktop NSH, iOS, and Android without injecting third-party JS into the host DOM).
- **SDK Manifest Audit & Local Dev Hot-Reload**: Uses `fdbase_plugin_sdk::validate_manifest_str` and `DevReloadSession` to validate `manifest.v2.json`, print the sandbox permission checklist (`--validate-only`), and track manifest fingerprints during local development.

## Quick Start

### 1. Scaffold a New Plugin

From `plugins/`:

```bash
./scripts/scaffold-plugin.sh my-awesome-plugin /tmp/my-plugins --verify
```

This copies `templates/starter-plugin/`, renames the crate, `id`, and `slug` to `my-awesome-plugin`, wires the local `fdbase-plugin-sdk` path, and runs `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, and `cargo test`.

### 2. Inspect Sandbox Permissions Locally

```bash
cargo run -- --validate-only
```

### 3. Connect to a Local FDBase Host

```bash
FDBASE_WIRE_URL=ws://127.0.0.1:8080/api/v1/ext/wire/ws \
FDBASE_PLUGIN_TOKEN=your-dev-token \
cargo run
```
