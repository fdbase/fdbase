---
description: 规划功能、核对已交付基线、确认多端边界或做架构与插件模型决策前阅读。
---

# FDBase 长期架构与演进总路线图（`ROADMAP.md` · L1）

> **导航**：[文档总览（docs/README.md）](docs/README.md) · [决策流水表（docs/DECISIONS.md）](docs/DECISIONS.md) · [当前状态快照（docs/STATUS.md）](docs/STATUS.md) · [桌面端架构 ADR-0001](docs/adr/0001-desktop-agent-harness-and-plugin-convergence.md) · [工作区与插件宪法 ADR-0002](docs/adr/0002-unified-workspace-and-plugin-constitution.md) · [NSH 原生桌面架构 ADR-0003](docs/adr/0003-nsh-native-desktop-architecture.md)
> **文档定位**：`fdbase`（`github.com/fdbase/fdbase`）的长期架构总纲（SSOT）。`v1.0.0` 已完成 6 合 1 纯 Rust Monorepo 统一交付，后续所有演进均基于本仓主干持续推进。
> **核心理念**：**极简不可变 Rust 微核 × Obsidian 分层插件模型（可开关 Core Plugins + 隔离 Community Plugins）× Tone UI 像素级工作台 × 持续热更新管道。**

## 1. `v1.0.0` 已交付基线

`v1.0.0` 已完成从 0 到 1 的纯 Rust 重构与 6 合 1 Monorepo 统一收口（详见 [CHANGELOG.md](CHANGELOG.md)）：

| 维度 | `v1.0.0` 已验证基线 |
| :--- | :--- |
| 仓库形态 | 6 合 1 纯 Rust Monorepo（`server/`、`plugins/`、`apps/{web,NSH,ios,android}/`、`site/`、`deploy/`、`docs/`、`tools/`） |
| 核心引擎与插件 | 单一 `fdbased` + PostgreSQL 17（支持 `--features embed-web` 内嵌前端）、14 个可开关 Core Plugins（原 `core.rag` 已移除交由插件化记忆演进）、纯 Rust 精选外部插件 |
| OpenAPI 3.1 契约 | `docs/openapi.json` 自动导出 **159 paths / 348 schemas**，离线经 `arch_boundary` 与 `fdbase-conformance openapi` 校验 |
| 质量与安全门禁 | Clippy / TypeScript / Stylelint / `repo-lint` 零告警；L3 SQL 所有权隔离、`migrate-lint`、`file-size-ratchet` 全量生效 |

### `v1.0.0` 已完成里程碑

- [x] **L0/L1 不可变微核与安全底座**：`fdbase-proto`、`fdbase-platform`（PG17 双 DSN、`schema_meta` 防降级锁、`object_store`、AES-256-GCM Vault、SSRF 硬化 `netsec`）、`fdbase-core`（Argon2id + HS256 JWT、OIDC PKCE、RBAC、Spaces、LLM Gateway、HITL Approvals、Audit、Settings）、`fdbase-updater`（Ed25519 验签 + `pg_dump` + 原子回滚）。
- [x] **14 个可开关 Core Plugins 与核心闭环**：`core.chat`、`core.kb`、`core.tables`、Calendar、Meetings、Projects、Collab、Refinery、GitKB、Workflows、Enterprise Ontology（OSP/PSP）、Connectors/Channels/DevStudio 等按空间动态开关。
- [x] **增量同步、Agent 循环与扩展生态**：单调 `?since=<rev>` SSE 事件总线、随机 `Nonce` 隔离的 XML `PromptBuilder` 与多步 ReAct + HITL 持久化、PG17 `SKIP LOCKED` 队列、双向 MCP（3 次失败 1h 熔断）、Wire v2 外部插件总线、Wasmtime v29 沙箱、Space `SKILL.md` 胶囊与 RFC 7396 `fitout`/`overlay`。
- [x] **视觉 SSOT 与前端工程化**：`docs/design/` 90/9/1 灰阶与 Three Dots 通知纪律、React 19 + `@base-ui/react` + 纯 CSS 工作台、ESLint 白名单归零、中文 IME `isComposing` 全量防护、15 分钟混合 SSE 长稳压测。
- [x] **多端协议与生产部署**：`GET /api/v1/capabilities` 与 `shell/bootstrap` 握手、7 份移动端黄金契约、8 种生产部署拓扑（Docker Compose、HA + Caddy、Personal、Workspace + RustFS、1Panel、CasaOS、systemd、Helm、OEM cloud-init）与 `deploy/install.sh`。

---

## 2. 锁定架构：Obsidian 分层插件模型（Immutable L1 × Core Plugins × Community Plugins）

```mermaid
flowchart TB
    subgraph Clients["多端客户层（统一消费单一 Rust 核心 API / SSE）"]
        DESKTOP["桌面端（apps/NSH/：Longbridge NSH 原生 UI + 进程内 fdbase-nshm/edge）"]
        WEB["网页端（apps/web/：每实例自带免安装远程入口）"]
        MOBILE["移动端（apps/ios/ & apps/android/：纯原生随身指挥台与采集端）"]
    end

    subgraph L1["L1 不可变安全微核（永远常驻、零业务耦合）"]
        K["fdbase-core / fdbase-server / fdbase-updater / fdbase-platform\nAuth · RBAC · Spaces · Vault · LLM Gateway · HITL Approvals · Audit · Rev SSE"]
    end

    subgraph CorePlugins["可开关 Core Plugins（内置按空间启停，彼此零互引）"]
        P1["core.chat / core.kb / core.tables"]
        P2["core.projects / core.gitkb / core.workflows ..."]
        P3["v1.x 新增：core.bots（Named Bots · 群聊 · team MCP）"]
    end

    subgraph Community["隔离 Community Plugins（L2 fdbase-ext 托管）"]
        C1["双向 MCP Connectors（外部工具与数据源）"]
        C2["Wire v2 Sidecar 插件（事件订阅与外部同步）"]
        C3["Wasmtime v29 沙箱插件（CPU fuel + 内存硬限）"]
        C4["Space SKILL.md（版本化领域工作流与指令胶囊）"]
    end

    Clients -->|HTTP / SSE ?since=rev / OpenAPI 3.1| L1
    CorePlugins --> L1
    Community --> L1
```

### 六条不可变工程铁律

1. **一模块一 Crate，零跨模块互引**：`server/crates/fdbase-mod-*` 严禁互相依赖（`no-cross-mod-dep`），共享契约走 `fdbase-proto` / `fdbase-core`。
2. **零 `unwrap()` / `expect()` 与结构化并发**：生产代码禁用 `unwrap_used`/`expect_used`，统一 `AppError`；所有异步任务与 SSE 流绑定 `CancellationToken` / `TaskTracker`。
3. **PG17 单库真源 + Expand-and-Contract**：不引入 Redis/MQ/ES；启动校验 `schema_meta.min_compatible_version` 防降级锁；状态变更统一通过单调递增 `rev` 推送。
4. **OpenAPI 3.1 SSOT**：路由注解直出 `docs/openapi.json`（`make openapi`），严禁手改契约文件（`openapi-sync-reminder`）。
5. **Visual SSOT 与薄视图纪律**：严守 `docs/design/` 90/9/1 灰阶、Fill OR border、Three Dots、Base UI `[data-*]` 与中文 IME 防护；视图层不直接含 I/O 或重业务逻辑。
6. **Lint before prose & 证据闭环**：重复犯错即固化进 `tools/repo-lint.mjs`；迭代跑 `make smart-fast`，Bug 修复必做逆向验证。

---

## 3. `v1.x` 演进主线

- [ ] **主线一：桌面端自举闭环（`ADR-0001` Phase 1）**
  - `apps/NSH/` 基于 Longbridge NSH 与进程内零 IPC `fdbase-nshm` 原生架构取代旧版 Electron 壳（见 [ADR-0003](docs/adr/0003-nsh-native-desktop-architecture.md)）；
  - 落地纯 Rust 三层 Harness 漏斗（L1 原生 `claude`/`codex`/`pi` + L2 `acp_stdio.rs` 与 ACP Registry 自动发现 + L3 Worktree 内置 PTY 兜底）；
  - 落地 Git Worktree Threads 并发隔离、`agent-shim` 进程保活与 Folder Trust 边界。
- [ ] **主线二：多 Bot 协作与多机算力（`ADR-0001` Phase 2）**
  - 新增可开关 Core Plugin `core.bots`（`fdbase-mod-bots`），支持 Named Bots、群聊 `@mention`/`@all` 并发回复、末位汇总与内置 `team` MCP；
  - 补齐无调用 Usage Limits 监控、跨 Agent / 跨配置 Fallback 链、Session 级进程树清理、SSH 远端 `fdbase-node` 纳管与 `edge-audio` 离线听写。
- [ ] **主线三：插件生态与工作台打磨（`ADR-0001` Phase 3 & `ADR-0002` 全插件化演进）**
  - 按 `ADR-0002` 收敛官方主仓第三方 SaaS 通道插件，聚焦打磨硬核数据引擎三角（`ext-office-refinery`、`ext-matrix-extractor`、`core.tables`）；
  - 落地 `MemoryHub` 插件化记忆窄腰（`ingest / recall / forget`），支持 `SKILL.md` 策略、Space Table/Page 落点与外部 MCP 记忆库；
  - 完善 Bot × Plugin 声明式权限矩阵、6 大受控 UI 槽位（声明式 UI + `@fdbase/ui-bridge` 沙箱画布、G0–G3 自由度）与克制版 Extensions Center UI；
  - 持续推进大视图薄化拆分、Headless `text-fit` 双主题溢出巡检、Agent 离线/在线评测基线，并按可选插件形态评估重 OS 外设能力。
- [ ] **主线四：内置纯 Rust 默认 Agent 与云端/本机协同（`ADR-0007`）**
  - **Phase 1（已完成）**：Monorepo 收编去 SQLite 精简版 ZeroClaw（`fdbase-agent-zeroclaw`）并固化 `no-sqlite-dep` 门禁，统一接管云端 `core.chat`/`core.bots`（Workspace Sandbox，零宿主机 Shell）与本机 `apps/NSH`/`edge-core`（零外部 CLI 依赖默认本地 Coding Harness，6 个 `cap-std` 受控工具）；
  - **Phase 2 优化任务（见 [ADR-0007 §4](docs/adr/0007-builtin-zeroclaw-default-agent.md) 详细验收标准）**：
    - `Z-01`（P0）：Space `SKILL.md` 注入与 `core.bots` SOP 图编排闭环；
    - `Z-02`（P0）：本机 `zeroclaw_local` 接通 Space `MemoryHub`（热层开场 + `<warm_patch>` + 离线降级）；
    - `Z-03`（P0）：桌面端与 Web 对话切换器默认内置 ZeroClaw 展示与 `fdbase.svg` 图标打磨；
    - `Z-04`（P1）：云端 ZeroClaw → 本机在线节点受控委托工具（`node_run_task` + RBAC + HITL）；
    - `Z-05`（P1）：长上下文压缩接入真实 LLM `summarize()` 与失败平滑回退；
    - `Z-06`（P2）：`zeroclaw_local.rs` 按职责拆分为 `< 600` 行子模块并固化 `fdbased` Release 体积基线。

---

## 4. 锁定多端产品定位与演进战略（单 Rust 核 × 三端各司其职）

FDBase 坚持 **「企业端向下兼容个人端」**，全生态只维护 **1 个纯 Rust `fdbased` + PostgreSQL 17 核心引擎**（不做 SQLite 双引擎、不做前端 Wasm、不做跨实例双主数据库自动同步），并按物理能力边界锁定三端分工：

| 端侧 | 核心定位 | 重点能力与职责边界 |
| :--- | :--- | :--- |
| **桌面端**（`apps/NSH/`） | **全功能原生旗舰 & 本机算力中枢（核心打磨重点）** | • Longbridge NSH 纯原生桌面客户端 + 进程内零 IPC `fdbase-nshm`（告别 Electron 壳与跨进程 IPC 跳数）；<br>• 支持免 Docker 便携 PG17 本机实例，同时支持一端连接多个远端企业/客户实例（默认物理隔离、按 `instance_id` 显式授权协作）；<br>• 充分发挥本机能力：多 Agent / CLI Harness、重度本地计算、本机离线语音转文字、系统双轨会议录音、本地目录同步与托盘常驻。 |
| **移动端**（`apps/ios/`、`apps/android/`） | **随身指挥台 & 采集终端** | • 纯原生 SwiftUI / Jetpack Compose，专注语音转文字、AI 录音笔、随时拍传、对话派活与 HITL 审批推送；<br>• 无本地 Harness，作为轻量多实例客户端直连远端服务端或桌面端本机实例。 |
| **网页端**（`apps/web/`，内嵌于每个 `fdbased`） | **每个实例自带的免安装远程入口** | • 每个运行中的实例均可通过浏览器远程访问完整工作台、管理后台与外部只读分享门户；<br>• 与桌面端共享同一套 React 19 + `@base-ui/react` UI，在浏览器物理边界内完整好用，不承担本地 Harness 与便携数据库职责。 |

---

## 5. 桌面端多 Harness 融合与自举开发战略（`ADR-0001`）

为让 `apps/NSH/` 尽快进入 **Self-Hosting / Dogfooding** 并与 FDBase 的 PG17 底座及 Obsidian 插件模型深度融合，桌面端架构锁定 [ADR-0001](docs/adr/0001-desktop-agent-harness-and-plugin-convergence.md) 与 [ADR-0003](docs/adr/0003-nsh-native-desktop-architecture.md)：

- **NSH 原生桌面与零 IPC 融合**：`apps/NSH/` 基于 Longbridge NSH 构建原生工作台，通过进程内 `crates/fdbase-nshm` 直连 `edge-core`/`edge-audio`（兼容便携 PG17 与远端 `fdbased`），坚守 PG17 单真源。
- **纯 Rust「三层 Harness 兼容漏斗」**：依托 `apps/NSH/edge/crates/edge-core/src/harness/`（零 Python/Node 外部网关）——**L1** 原生直连 `claude`（`stream-json` + `permission-prompt-tool stdio`）、`codex`（`app-server` v2）与 `pi`（`pi_rpc`）；**L2** 扩展纯 Rust `acp_stdio.rs` + ACP Registry 覆盖长尾 Agent；**L3** 以 Worktree 内置 PTY 终端兜底；所有本地适配器统一归一化为 `LocalHarnessEvent`，与服务端内建 ReAct Agent 互补。
- **4 项运行时可靠性原语（`fdbase-edge` / `fdbase-node`）**：`agent-shim` 重启保活、Git Worktree Threads 并发隔离、跨 Agent / 跨配置 Fallback 链（区分额度冷却与瞬时 429）、Session 级进程树清理 + 无调用 Usage Limits 采集 + SSH 远端 `fdbase-node` 纳管。
- **`core.bots` 编排与桌面 UI Extension Slots**：以可开关 Core Plugin `core.bots`（`fdbase-mod-bots`）承载 Named Bots、群聊 `@mention`/`@all` 与 `team` MCP，复用 L1 权限/审批/`?since=rev` 四端同步，并同步开放桌面端 UI 扩展槽位。

---

## 6. 统一工作区心智与全插件化宪法（`ADR-0002`）

为在极简日常体验与企业级深度扩展之间确立长期不变的边界，产品心智与插件体系锁定 [ADR-0002](docs/adr/0002-unified-workspace-and-plugin-constitution.md)：

- **窄腰铁律（固定 vs 自由）**：底座绝对固定「守门、寻址、落盘、兜底」（Auth / RBAC / HITL / Vault / 审计、PG17 + `object_store` + `fdb://` + `?since=rev`、窄腰协议与主干骨架）；插件无限自由承载「理解、展现、记忆、行动」。
- **统一工作区树 × 三层渐进披露**：每个 Space 仅保留一棵统一树（Page / Table + Row-as-Page / File 双面卡片），拒绝割裂“文件柜”，以 Obsidian `Markdown + YAML Frontmatter` 作为无损投影层；按日常工作层 / 业务搭建层 / 基础设施层三层披露（S3/OSS 等仅管理员可见）。
- **三大支柱 × 统一插件模型**：围绕企业基础数据、Agent 交互与插件化记忆，统一 1 套插件身份 × 5 大能力槽（`data`/`tools`/`agent`/`memory`/`ui`）× 5 种运行载体（`skill`/`mcp`/`harness`/`sidecar`/`wasm`/`builtin`）；`MemoryHub` 守牢 Space RBAC、溯源与用户可查可删权。
- **6 大 UI 槽位与 G0–G3 分级**：前端提供声明式 UI JSON 与隔离沙箱画布（`iframe`/`WebView` + `@fdbase/ui-bridge`）两档自由度，严禁第三方 JS 直接注入宿主 React DOM；按 G0–G3 分级治理稳定性与可见性。
- **官方主仓边界**：开源主仓仅维护零第三方厂商绑定的通用硬核引擎（`ext-office-refinery`、`ext-matrix-extractor`、`ext-webhook-ingest`）与 SDK/底座；飞书、企微、邮件等第三方 SaaS 通道交由标准 MCP、`SKILL.md` 或社区按需插件承接。
