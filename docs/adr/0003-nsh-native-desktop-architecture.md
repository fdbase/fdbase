---
description: Read when designing, building, packaging, or modifying the Longbridge NSH native desktop app (apps/NSH/), zero-IPC fdbase-nshm module, or portable PG17 lifecycle.
---

# ADR-0003: Longbridge NSH 原生桌面端与零 IPC `fdbase-nshm` 架构

- **状态**：Accepted（演进取代 [ADR-0001](0001-desktop-agent-harness-and-plugin-convergence.md) 中 Electron 壳层部分）
- **日期**：2026-12-31
- **适用范围**：`apps/NSH/`、`Makefile`、`tools/`、`docs/`
- **关联文档**：[docs/DECISIONS.md](../DECISIONS.md)（决策 `#15`）、[ADR-0001](0001-desktop-agent-harness-and-plugin-convergence.md)、[ADR-0002](0002-unified-workspace-and-plugin-constitution.md)、[apps/NSH/AGENTS.md](../../apps/NSH/AGENTS.md)

## 1. 背景与动因

此前的桌面端（已移除的 `apps/desktop/`）采用 Electron 35 壳 + 独立子进程 `fdbase-edge`（UDS/Named Pipe HTTP/1.1 + Bearer Token + SSE 文本协议），在日常自举开发中存在四项结构性瓶颈：

1. **三跳 IPC 开销**：Renderer → Electron Preload IPC → Node `EdgeSupervisor` → UDS HTTP/1.1 + SSE 解析 → `fdbase-edge` 子进程 → `edge-core`/`edge-audio`，流式代码 Diff、高频音频电平帧与 PTY 终端吞吐均受序列化与跨进程边界拖累。
2. **状态脑裂**：Electron 维护 `shell-state.json`，而 `edge-core` 维护 `servers.json` 与 OS Keychain，每次重启都需 `syncStateToEdge()` 反向同步。
3. **TOCTOU 路径校验风险**：纯用户态 `canonicalize` + 前缀匹配难以在内核层彻底杜绝符号链接竞争与 `..` 逃逸。
4. **重型浏览器运行时开销**：Chromium 多进程内存占用高、冷启动慢、难以提供原生级 ProseMirror-in-Rust、虚拟化表格、原生 `DiffView` 与原生 `Terminal`。

## 2. 核心架构决策

我们以 **Longbridge NSH（Native Shell v0.12+）** 原生桌面框架全面取代 Electron 壳，落位独立目录 **`apps/NSH/`**，并保持 `apps/web/`（每实例自带远程 Web 入口）、`apps/ios/`、`apps/android/` 与 `server/` 完全独立且不受破坏。

```mermaid
flowchart LR
    subgraph NSH["apps/NSH/（Longbridge NSH 原生桌面工作台）"]
        UI["NSH TSX + Tone UI（src/）\nWindowBar · NavRail · SplitCard · ⌘K · ⌥Space"]
        VIEWS["原生视图层\nRichEditor · DataTable · DiffView · Terminal · MemoryHub"]
        NSHM["fdbase-nshm（进程内 Rust nshm 模块）\nLocalServerSupervisor · cap-std Workspace · Events"]
    end

    subgraph Edge["apps/NSH/edge/（纯 Rust 核心复用，保留 240+ 单测与 Wire Parity）"]
        CORE["edge-core\nHarness L1/L2/L3 · Worktree · PTY · Shim · Vault · Fallback"]
        AUDIO["edge-audio\nCoreAudio Process Tap · PIPL · VAD/FLAC · Spool"]
        NODE["fdbase-node（独立远端无头 CLI）"]
    end

    subgraph Local["本机零配置实例（按需拉起）"]
        SRV["fdbase local（Loopback + stdin 看门狗）"]
        PG["便携 PostgreSQL 17（裁剪 6 二进制）"]
    end

    UI & VIEWS -->|零 IPC 进程内调用 / Callback Stream| NSHM
    NSHM --> CORE & AUDIO
    NSHM -->|stdin token + /api/v1/local/bootstrap-session| SRV --> PG
    UI -->|HTTP / SSE ?since=rev| SRV
```

### 2.1 零 IPC 进程内融合（`crates/fdbase-nshm`）
- 将原 `apps/desktop/edge/` 完整迁入 `apps/NSH/edge/`，零改动保留 `edge-core`、`edge-audio`、`fdbase-node` 与 `fdbase-edge` 及全部 Wire Parity 黄金契约与 240+ 测试。
- 新增薄壳原生模块 `apps/NSH/crates/fdbase-nshm`（`rlib`、`nsh-core = "0.12.0"`、`#[native_module("fdbase-native")]`），通过 `OnceLock<tokio::runtime::Runtime>` 直接在进程内嵌入 `edge-core` 与 `edge-audio`。
- 事件推送使用同步 `on_event(listener: Callback<String>, cx: CallCx<'_>) -> Stop`，直接经 `broadcast::Receiver` 推送至 NSH 引擎线程（保留 16ms delta 合并与 50ms 音频电平节流），卸载或测试退出时立即释放 `Stop`。

### 2.2 单真源状态、本地便携 PG17 与 `cap-std` 能力沙箱
- **单真源配置与密钥库**：彻底废弃 Electron `shell-state.json`，统一由 Rust 侧维护 `servers.json`、`server-policies.json`、`node-bindings.json` 与 OS Keychain（`com.fdbase.edge` / AES-256-GCM 离线兜底）。
- **本机零配置 `fdbase local` + 便携 PG17**：`LocalServerSupervisor` 拉起 `fdbase local --bind 127.0.0.1:0 --pg-bin-dir ... --parent-pid <pid> --bootstrap-token-stdin`，保持 `stdin` 管道作为父进程存活看门狗，`bootstrap_token` 全程驻留 `Zeroizing<String>` 永不暴露给前端 JS/TS；便携 PG17 由 `apps/NSH/scripts/prepare-portable-pg.mjs` 裁剪至 6 个核心二进制并做 SHA-256 校验。
- **内核级 `cap-std` 工作区句柄**：新增 `WorkspaceCapabilityPool`，所有受信任目录读写均经 `FolderTrustStore` 鉴权并打开 `cap_std::fs::Dir` 能力句柄，同时叠加 `.env`/`.ssh`/私钥敏感段黑名单，从内核层消除路径穿越与 TOCTOU 竞态。
- **合规与安全红线延续**：延续 `rustls/ring` 单一 TLS 实现（零 `aws-lc-rs`）、SPKI SHA-256 证书钉扎、非回环明文 `http://` 禁止本地 CLI/LLM/算力节点、以及 PIPL 会议录音红线（`enableCrossMeetingVoiceprint: false` 强锁、显式合规告知、严禁静默自动开录）。

### 2.3 原生 Tone UI 工作台与多端边界
- NSH 前端严格遵循 `docs/design/visual-language.md` 与 Tone UI v1.3（90/9/1 灰阶、G² `superellipse(1.75)`、Three Dots 零数字角标、单主 CTA、中文 IME `onCompositionChange` 防护、`<If when={...}>` 条件挂载替代 `display:none`）。
- 完整覆盖 3 栏工作台壳（`46px` WindowBar + `64px` NavRail + `SplitCard`）、`⌘K` 全局命令面板、`Alt+Space` 悬浮 Quick Capture / Quick Ask、原生 `RichEditor`、`DataTable` 4 视图、原生 `DiffView` + `Terminal` + `Worktree` Agent Harness 工作台与 6 大受控插件 UI 槽位。
- `apps/web/` 继续内嵌于每个 `fdbase`/`fdbased` 二进制，作为免安装浏览器远程入口；`apps/ios/` 与 `apps/android/` 保持纯原生不变。

## 3. 验收标准与门禁
- `make test-desktop`（委托 `make -C apps/NSH fast`）覆盖：`nsh check`、`nsh test`、`cargo fmt --check`、`cargo clippy --workspace --all-targets -- -D warnings`、`cargo test --workspace` 与 `bash scripts/check-wire-parity.sh --run-test`。
- 仓库门禁 `make lint-repo` 与 `make test-tools` 全面切换至 `apps/NSH/`，且彻底移除旧版 Electron `apps/desktop/` 无残留死链。
