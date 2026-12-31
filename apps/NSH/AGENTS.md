---
description: Read before modifying apps/NSH/ (Longbridge NSH native desktop app, fdbase-nshm native Rust module, or edge/ local compute workspace).
---

# FDBase NSH Native Desktop — 工程宪法

> 目录地图：[CODEBASE_MAP.md](CODEBASE_MAP.md) · 架构决策：[ADR-0003](../../docs/adr/0003-nsh-native-desktop-architecture.md) · 小组件画布与主页：[ADR-0004](../../docs/adr/0004-composable-widget-canvas-and-home.md) · 多 Harness 设计：[ADR-0001](../../docs/adr/0001-desktop-agent-harness-and-plugin-convergence.md) · 视觉规范：[visual-language.md](../../docs/design/visual-language.md)

## 1. 架构边界与安全护栏
1. **零 IPC 进程内融合**：`crates/fdbase-nshm`（`#[native_module("fdbase-native")]`）直接进程内嵌入 `edge-core` 与 `edge-audio`，严禁重新引入 Electron、Node 运行时中间层或无必要的 HTTP/UDS 桥接跳数；保留 `edge/crates/fdbase-node` 无头 CLI 与 `compute_node_wire_golden.json` 100% Wire Parity。
2. **PG17 单真源与零配置本机实例**：严禁引入 SQLite 双库或前端 Wasm 数据库；本机零配置实例由 `LocalServerSupervisor` 托管官方 `fdbase local` + 裁剪版便携 PG17（`scripts/prepare-portable-pg.mjs`），`bootstrap_token` 全程驻留 Rust `Zeroizing<String>`，绝不暴露给 JS/TS 层。
3. **内核级能力与凭据安全**：工作区文件访问必须经 `FolderTrustStore` 与 `cap-std::fs::Dir` 句柄约束并套用敏感路径黑名单；服务器凭据仅存 OS Keychain（`com.fdbase.edge`）或 `0600` AES-256-GCM 兜底，严禁明文落盘；TLS 仅用 `rustls/ring`（零 `aws-lc-rs`）且非回环 `http://` 禁开本地 CLI/LLM/算力节点。
4. **PIPL 录音合规铁律**：`enableCrossMeetingVoiceprint` 永久锁定 `false`；会议检测仅发非侵入提示，严禁静默自动开录。
5. **生产代码零 `unwrap`/`expect` 与 NSH v0.12 UI 规范**：
   - Rust 生产代码禁用 `.unwrap()`/`.expect()`；所有 `#[native_module]` 导出类型、方法与字段须带 `///` 文档注释；`on_event` 同步返回 `Stop` 并在卸载时立即退出循环。
   - NSH TSX 严守 PascalCase 原生标签、文本包裹 `<Text>`、禁止解构 `props`、受控 `Input` 使用独立 `signal("")`、中文 IME `onCompositionChange` 防护、交互浮层用 `<If when={...}>` 条件挂载（禁 `display:none`），并严守 Tone UI 90/9/1 与 Three Dots 纪律。

## 2. 必跑校验门禁
```bash
make -C apps/NSH fast     # nsh check + nsh test + Rust fmt/clippy/test + wire-parity
make -C apps/NSH build    # 构建生产 bundle.nshc
make -C apps/NSH package  # 打包 macOS FDBase.app
```
