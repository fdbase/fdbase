---
description: 规划功能、核对已交付基线、确认多端边界或做架构与插件模型决策前阅读。
---

# FDBase 长期架构与演进总路线图（`ROADMAP.md` · L1）

> **导航**：[文档总览（docs/README.md）](docs/README.md) · [决策流水表（docs/DECISIONS.md）](docs/DECISIONS.md) · [当前状态快照（docs/STATUS.md）](docs/STATUS.md) · [ADR-0001 桌面与插件收敛](docs/adr/0001-desktop-agent-harness-and-plugin-convergence.md) · [ADR-0002 工作区与插件宪法](docs/adr/0002-unified-workspace-and-plugin-constitution.md) · [ADR-0003 NSH 原生桌面](docs/adr/0003-nsh-native-desktop-architecture.md) · [ADR-0004 主页画布](docs/adr/0004-composable-widget-canvas-and-home.md) · [ADR-0005 统一工作区](docs/adr/0005-unified-knowledge-workspace-and-resource-plugins.md) · [ADR-0006 记忆中枢](docs/adr/0006-memory-hub-tiered-architecture-and-harness-isolation.md) · [ADR-0007 内置 ZeroClaw](docs/adr/0007-builtin-zeroclaw-default-agent.md) · [ADR-0008 统一 AI 中枢与父子插件](docs/adr/0008-unified-agent-hub-and-parent-child-plugins.md) · [ADR-0013 VSCode 级插件平台 v3](docs/adr/0013-vscode-grade-plugin-platform-and-grill-extension.md)
> **文档定位**：`fdbase`（`github.com/fdbase/fdbase`）的长期架构总纲（SSOT）。`v1.0.0` 已完成 6 合 1 纯 Rust Monorepo 统一交付，后续所有演进均基于本仓主干持续推进。
> **核心理念**：**极简不可变 Rust 微核 × Obsidian 分层插件模型（可开关 Core Plugins + 隔离 Community Plugins）× Tone UI 像素级工作台 × 持续热更新管道。**

## 1. `v1.0.0` 已交付基线

`v1.0.0` 已完成从 0 到 1 的纯 Rust 重构与 6 合 1 Monorepo 统一收口（详见 [CHANGELOG.md](CHANGELOG.md)）：

| 维度 | `v1.0.0` 已验证基线 |
| :--- | :--- |
| 仓库形态 | 6 合 1 纯 Rust Monorepo（`server/`、`plugins/`、`apps/{web,NSH,ios,android}/`、`site/`、`deploy/`、`docs/`、`tools/`） |
| 核心引擎与插件 | 单一 `fdbased` + PostgreSQL 17（支持 `--features embed-web` 内嵌前端）、精简收敛至 **7 个可开关 Core Plugins**（见 [DECISIONS.md #21](docs/DECISIONS.md)）、内置 Local Harness 与 `MemoryHub`、`fdbase-plugin-sdk` 与声明式模板/主题 |
| OpenAPI 3.1 契约 | `docs/openapi.json` 自动导出，离线经 `arch_boundary` 与 `fdbase-conformance openapi` 校验 |
| 质量与安全门禁 | Clippy / TypeScript / Stylelint / `repo-lint` 零告警；L3 SQL 所有权隔离、`migrate-lint`、`file-size-ratchet` 全量生效 |

### `v1.0.0` 已完成里程碑

- [x] **L0/L1 不可变微核与安全底座**：`fdbase-proto`、`fdbase-platform`（PG17 双 DSN、`schema_meta` 防降级锁、`object_store`、AES-256-GCM Vault、SSRF 硬化 `netsec`）、`fdbase-core`（Argon2id + HS256 JWT、OIDC PKCE、RBAC、Spaces、LLM Gateway、HITL Approvals、Audit、Settings）、`fdbase-updater`（Ed25519 验签 + `pg_dump` + 原子回滚）。
- [x] **7 个精简核心插件收敛（[DECISIONS.md #21](docs/DECISIONS.md)）**：`core.chat`、`core.bots`、`core.workspace`（吸收原 `core.kb` 目录树 + Markdown 文档 + 基础文件）、`core.tables`、`core.meetings`、`core.workflows`、`core.calendar` 按空间动态开关；原 8 个非核心模块已物理裁剪，`MemoryHub` 内置后台整理设置吸收原 Dreamer 独立插件。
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

    subgraph CorePlugins["7 个精简可开关 Core Plugins（内置按空间启停，彼此零互引）"]
        P1["core.chat / core.bots / core.workspace"]
        P2["core.tables / core.meetings / core.workflows / core.calendar"]
        P3["内置平台能力：Local Harness · MemoryHub"]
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

- [x] **主线一：NSH 原生桌面端自举基座（`ADR-0001` Phase 1 & `ADR-0003`）**
  - `apps/NSH/` 基于 Longbridge NSH 与进程内零 IPC `fdbase-nshm` 全面取代旧版 Electron 壳，集成免 Docker 便携 PG17 托管与 `cap-std` 工作区隔离；
  - 落地纯 Rust 三层 Harness 漏斗（L1 原生 `claude`/`codex`/`pi` + L2 `acp_stdio.rs` 与 ACP Registry + L3 Worktree 内置 PTY）、Git Worktree Threads、`agent-shim` 保活与 Folder Trust 边界。
- [x] **主线二：独立双对话插件与 ZCode 级对话基座（`core.chat` & `core.bots`）**
  - 确立 `core.chat` 与 `core.bots` 为互不依赖的同级 Core Plugins，前端保留独立双顶层入口、底层共享对话基座；
  - `core.bots` 落地 Named Bots、群聊 `@mention`/`@all`、8 项能力权限矩阵、7×24 Cron/事件触发器守护进程、ReAct 多步工具调用与内联 HITL 审批；
  - 完成 ZCode（Apache-2.0）风格流式对话基座双端（Web + NSH）移植：Rust Gateway 透传 `reasoning_content`/`thinking_delta` 与 `reasoning_effort`、`GET /api/v1/gateway/models` 能力目录、rAF delta 合并与智能滚底、实时流式思考折叠卡、连续读/搜工具折叠组、统一单框 Composer（Provider 分组模型选择器 + 思考档位联动 + 上下文用量 + 消息排队）。
- [x] **主线三：双容器工作台、记忆底座与插件大瘦身（`ADR-0002` / `ADR-0004` / `ADR-0005` / `ADR-0006` / `DECISIONS #21`）**
  - 落地 `ManifestV2` 宪法与激进插件精简：收敛至 **7 个 Core Plugins**（`core.chat`、`core.bots`、`core.workspace`、`core.tables`、`core.meetings`、`core.workflows`、`core.calendar`），主仓 `plugins/` 仅沉淀 `fdbase-plugin-sdk`、声明式模板/主题、脚手架与轻量示例；
  - 落地可编排 Bento 主页桌面与 Notion 级统一知识工作区（`core.workspace` 统一承载目录树、Markdown 文档与基础文件、页头封面/图标、Row-as-Page、Saved Views）；
  - 落地 `MemoryHub` 热冷分层（`hot_index` / `cold_note`、Prompt Cache 冻结开场、`<warm_patch>` 增量提示、内置后台整理开关、版本回滚、本地 Harness `own_memory` 隔离），后续演进见 [MEMORY_EVOLUTION_PLAYBOOK.md](docs/MEMORY_EVOLUTION_PLAYBOOK.md)。
- [x] **主线四：内置纯 Rust 默认 Agent 与云端/本机协同（`ADR-0007`）**
  - **Phase 1（已完成）**：Monorepo 收编去 SQLite 精简版 ZeroClaw（`fdbase-agent-zeroclaw`）并固化 `no-sqlite-dep` 门禁，统一接管云端 `core.chat`/`core.bots`（Workspace Sandbox，零宿主机 Shell）与本机 `apps/NSH`/`edge-core`（零外部 CLI 依赖默认本地 Coding Harness，6 个 `cap-std` 受控工具）；
  - **Phase 2（已完成，`Z-01`–`Z-06`，详述见 [ADR-0007 §4](docs/adr/0007-builtin-zeroclaw-default-agent.md)）**：落地 Space `SKILL.md` 缓存冻结注入与 `core.bots` `SopGraph` DAG 编排、本机 `zeroclaw_local` 接通 Space `MemoryHub`（含 `<warm_patch>` 与离线降级）、Web/NSH 默认内置 ZeroClaw 切换与 `fdbase.svg` 图标、云端 `node_run_task`（RBAC + HITL）安全委托本机算力、双端真实 LLM `summarize()` 压缩与 `<system>`/工具对无损保护、`zeroclaw_local/` 12 子模块（`<= 600` 行）拆分与 `fdbased` Release 单二进制体积基线（`22.7 MiB`）。

---

## 4. 锁定多端产品定位与演进战略（单 Rust 核 × 三端各司其职）

FDBase 坚持 **「企业端向下兼容个人端」**，全生态只维护 **1 个纯 Rust `fdbased` + PostgreSQL 17 核心引擎**（不做 SQLite 双引擎、不做前端 Wasm、不做跨实例双主数据库自动同步），并按物理能力边界锁定三端分工：

| 端侧 | 核心定位 | 重点能力与职责边界 |
| :--- | :--- | :--- |
| **桌面端**（`apps/NSH/`） | **全功能原生旗舰 & 本机算力中枢（核心打磨重点）** | • Longbridge NSH 纯原生桌面客户端 + 进程内零 IPC `fdbase-nshm`（告别 Electron 壳与跨进程 IPC 跳数）；<br>• 支持免 Docker 便携 PG17 本机实例，同时支持一端连接多个远端企业/客户实例（默认物理隔离、按 `instance_id` 显式授权协作）；<br>• 充分发挥本机能力：多 Agent / CLI Harness、重度本地计算、本机离线语音转文字、系统双轨会议录音、本地目录同步与托盘常驻。 |
| **移动端**（`apps/ios/`、`apps/android/`） | **随身指挥台 & 采集终端** | • 纯原生 SwiftUI / Jetpack Compose，专注语音转文字、AI 录音笔、随时拍传、对话派活与 HITL 审批推送；<br>• 无本地 Harness，作为轻量多实例客户端直连远端服务端或桌面端本机实例。 |
| **网页端**（`apps/web/`，内嵌于每个 `fdbased`） | **每个实例自带的免安装远程入口** | • 每个运行中的实例均可通过浏览器远程访问完整工作台、管理后台与外部只读分享门户；<br>• 采用 React 19 + `@base-ui/react` + Tone UI 纯 CSS，与 NSH 原生桌面端共享 OpenAPI 3.1 / SSE 契约与统一视觉语言，不承担本地 Harness 与便携数据库职责。 |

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
- **官方主仓边界（经 [DECISIONS.md #21](docs/DECISIONS.md) 进一步收紧）**：开源主仓仅维护 `fdbase-plugin-sdk`、声明式模板/主题、插件脚手架与 7 个精简 Core Plugins；重型文档解析、垂直矩阵提取与第三方 SaaS 通道均交由标准 MCP、`SKILL.md` 或独立社区插件承接。

---

## 7. 下一阶段全景演进清单（P0 拧紧闭环 / P1 核心护城河 / P2 分发与治理）

随着 `ADR-0001`–`ADR-0007` 骨架基本成型，本阶段聚焦「**打通跨层最后一公里、磨平高频日常手感、建立不可替代的云端+本机协同闭环**」，P0 / P1 / P2 全部三梯队已实施并验证闭环：

### P0 · 立刻闭环：把已建好的大件打磨到“每天爱用”

- [x] **P0-1 · 首屏 Bento Home 商业级视觉与交互收口（关联 [ADR-0004](docs/adr/0004-composable-widget-canvas-and-home.md) & [HOME_CANVAS_POLISH_TASKS.md](docs/HOME_CANVAS_POLISH_TASKS.md) T1–T10，已完成）**
  - 图表真实渲染：`bar` / `line` / `area` / `donut` 四类图表在浅/暗双模式下清晰出图，零空白占位；
  - 排版与本地化彻底打磨：月历 7 列像素级对齐与日期联动、小卡中文 Tab 严禁折行、全页清零裸露英文状态枚举与未翻译 `cron:`/`event:` 前缀；
  - 零死按钮与真实持久化：全量首页卡片列表项与操作按钮均有明确导航或反馈；编辑态拖拽换位、改尺寸重启 100% 持久保留；多维表数据变更后切回主页自动无闪烁刷新。
- [x] **P0-2 · 对话基座“第二层体验打磨”（统一赋能 `core.chat` & `core.bots`，Web + NSH 双端对齐，已完成，详单见 [ZCODE_DESKTOP_POLISH_TASKS.md](docs/ZCODE_DESKTOP_POLISH_TASKS.md)）**
  - **富上下文输入闭环**：支持拖拽/粘贴图片、PDF、代码与办公文件直接作为对话附件；在 `Chat` 对话框补齐 `@` 引用当前 Space 内的 Page / Table / File（与 Bots 的 `@bot` 体验一致）以及 `/` Slash 快捷命令面板；
  - **右侧实时资产分屏预览**：点击回复中的 `fdb://` 引用、刚写入的 Page/Table 行，或本地 Harness 产出的 `DiffPatch` 时，直接在右侧 `AssetPreviewPane` 分屏预览与 Accept/Reject，不跳出当前对话流；
  - **长对话操控与透明度**：补齐消息编辑重发、重新生成、会话自动标题与全文检索、以及触发长上下文压缩（Compaction）时的可视化分割线与摘要回看。
- [x] **P0-3 · 内置 ZeroClaw“大脑闭环”（[ADR-0007](docs/adr/0007-builtin-zeroclaw-default-agent.md) `Z-01` / `Z-02` / `Z-03`，已完成）**
  - **`Z-01`**：已将 Space 启用 `SKILL.md` 按 Prompt Cache 冻结规则装配进 ZeroClaw，并为 `core.bots` 值班触发器开放可选 `SopGraph` 多步确定性 DAG 执行与审计；
  - **`Z-02`**：已让本机 `zeroclaw_local` 接通 Space `MemoryHub`（热层开场 + `<warm_patch>` 增量提示 + 离线自动降级 `NoopMemoryProvider`），消除云端与本机失忆割裂；
  - **`Z-03`**：Web 与 NSH 对话引擎切换器已将内置 `ZeroClaw`（`FDBase 内置` + `fdbase.svg`）置顶为默认本机选项，确保未安装外部 CLI 时开箱可用。

### P1 · 核心护城河：拉开与通用聊天/笔记软件的本质代差

- [x] **P1-1 · 云端 Bot ↔ 本机算力双向打通（[ADR-0007](docs/adr/0007-builtin-zeroclaw-default-agent.md) `Z-04` + 本地 Harness 路由绑定，已完成）**
  - 已上线受 Space RBAC + L1 HITL 审批强制保护的服务端工具 `node_run_task`（`Z-04`）：用户在 Web / 移动端 / Bot 群里发起代码或本地文件任务 → Bot 发起 L1 审批 → 人工批准后由在线 `apps/NSH` / `fdbase-node` 在 `cap-std` + Worktree 沙箱内执行，回传结构化 `DiffPatch` 与摘要；云端 `fdbased` 仍严格零宿主机 Shell；
  - 已打通 `core.bots` 面板与本地 Harness 路由绑定（Web + NSH），支持为特定 Bot 显式绑定本机 `zeroclaw` / `claude` / `codex` / `pi` / `acp` 执行器。
- [x] **P1-2 · NSH 原生桌面端高频工作流收口（Meetings / Approvals / ExtensionSlotHost / 外部认证浏览器，已完成，桌面交互详单见 [ZCODE_DESKTOP_POLISH_TASKS.md](docs/ZCODE_DESKTOP_POLISH_TASKS.md)）**
  - **Meetings 离线录音→纪要→待办闭环**：`MeetingsView` 串联 `edge-audio` 离线听写与 PIPL 合规双轨录音，落地「一键开录 → 结构化纪要存 Page → 自动抽取待办入 Table → 提炼沉淀入 MemoryHub」端到端原生界面；
  - **独立 Approvals 审批中心 & 6 大 UI 扩展槽位**：`ApprovalsView` 统一收口 Bot 写操作、本机高危委托、记忆提案与插件权限审批；`ExtensionSlotHost` 覆盖 `home_widget` / `sidebar_panel` / `chat_toolbar` / `detail_inspector` / `settings_section` / `command_palette` 声明式安全插槽并接入导航壳；
  - **外部认证浏览器能力解耦接入**：外部参考插件 `ext-auth-browser`（迁入 `plugins/examples/`）以纯 Rust MCP stdio 独立解耦，内核零捆绑重型浏览器自动化。
- [x] **P1-3 · 移动端战略聚焦与外部通道解耦（已完成）**
  - **外部 IM / 渠道统一走 MCP / `SKILL.md` / 社区插件**：坚持 [DECISIONS.md #13 & #21](docs/DECISIONS.md) 官方主仓极简边界，不在主仓维护独立 `core.channels` 或第三方 IM 桥接；
  - **移动端聚焦 iOS、战略暂缓并归档 Android**：[`apps/ios/`](apps/ios/) 补齐 `FeatureBots`（Bot 群聊、值班推送与流式思考/模型切换，6/6 测试全绿），形成 **macOS NSH + Web + iOS** 三端主力闭环；原 `apps/android/` 已归档至 `archive/android-v1-baseline` 分支与 `archive-android-v1-baseline` 标签并移出主干（见 [DECISIONS.md #22](docs/DECISIONS.md)）。
- [x] **P1-4 · 记忆演化与 100x 知识工作区闭环（关联 [MEMORY_EVOLUTION_PLAYBOOK.md](docs/MEMORY_EVOLUTION_PLAYBOOK.md) & [WORKSPACE_NOTION_POLISH_TASKS.md](docs/WORKSPACE_NOTION_POLISH_TASKS.md)，已完成）**
  - **Memory Evolution（内置整理开关 + 内联记忆体验）**：后台整理与批量 HITL 提案审批收归 `MemoryHub` 内置设置，打通对话流内联记忆引用/一键沉淀/静默记账折叠，以及多端（Web / NSH / iOS / Android）Memory 视图与契约同步；
  - **100x 统一工作区打磨**：`core.workspace` 统一承载目录树、块级 Markdown 编辑器与基础文件，配合 AND/OR 组合筛选、表格公式与汇总字段、页面版本历史与回收站。

### P2 · 对外开放准备：60 秒开箱、正式分发与工程去债

- [x] **P2-1 · 60 秒开箱引导与本机模型配置一键导入（已完成，关联 [ZCODE_DESKTOP_POLISH_TASKS.md](docs/ZCODE_DESKTOP_POLISH_TASKS.md) `ZC-10`/`ZC-27`/`ZC-28`）**
  - NSH 首次启动引导落地一键探测并安全导入本机已有 AI 工具（Ollama / Claude Code / Codex / ZCode）的 Provider 与模型配置（经 AES-256-GCM Vault 加密落盘，零手工搬运密钥）→ 创建首个 Space → 预置实用值班 Bot 模板。
- [x] **P2-2 · 正式桌面分发、应用内自动更新与本地数据安全感（已完成）**
  - 落地 macOS Apple Developer 签名公证脚本（`scripts/sign-and-notarize-macos.sh`）、DMG 打包与基于 `fdbase-updater` 的应用内增量自动更新；
  - 落地本地便携 PG17 + `blobs` 一键加密备份、完整性校验、跨机恢复与可选远端自托管 `fdbased` 实例受控同步。
- [x] **P2-3 · 插件开发样板与工程去债（已完成）**
  - 落地社区插件脚手架 `plugins/templates/starter-plugin` 与 `plugins/scripts/scaffold-plugin.sh`（基于 `fdbase-plugin-sdk` + ManifestV2 校验 + 本地热重载验证）；
  - Web 大视图持续瘦身：`apps/web/src/views/ChatCanvas.tsx` 已拆薄至 **<= 400 行**红线内；`Z-05` 真实 LLM `summarize()` 压缩与 `Z-06` `zeroclaw_local/` 12 子模块拆分及 `fdbased` Release 体积基线固化全部完成。

---

## 8. 下一阶段演进：远程连接中枢与可插拔传输（[ADR-0009](docs/adr/0009-remote-connect-and-pluggable-transports.md)）

- [ ] **Phase 1 · 内核骨架、SAS 安全加固与局域网/SSH 闭环**：修复 `setup_sas.rs` 4 项安全漏洞并落库 PG17 `authorized_devices` / `host_identity_binding`；落地实例级父子插件 `core.connect`、`connect.lan`（`_fdbase._tcp` mDNS）、`connect.tailscale`、`FDBASE_OFFLINE_ONLY=1`、Headless CLI（`claim`/`pair`/`devices`）、`RouteRacer.swift` 校验升级与 NSH `connect.ssh`（OpenSSH `-L` 隧道）。
- [ ] **Phase 2 · Noise E2EE、独立中继与官方可卸载插件**：落地 Apache-2.0 协议库 `fdbase-connect-proto`（`Noise_IK_25519_AESGCM_SHA256` / `AES-256-GCM` + 三端纯 WebCrypto 黄金向量 + 版本地板）、独立轻量二进制 `server/bins/fdbase-relay`（零 PG17、WS Binary + `drop-link` 背压 + 多区 VPS Home Relay）、`apps/web` 薄 `Transport` 抽象与静态远程壳、开源客户端插件 `connect.cloud`（安装即休眠、可卸载、可覆写 `relay_url`）与 `connect.self_relay`、`docs/contracts/connect-hub-api.md` 契约。
- [ ] **Phase 3 · 离线闭环、社区连接插件与统一论坛生态**：落地 24h 每包临时 X25519 加密离线信箱、APNs `sealed`（NSE 专属子密钥 / BFU 兜底）与 Web Push 双层零知识、Agent 远端审批连续性（`Ask Fallback` / TOCTOU / 防休眠锁）、`ManifestV2` G3 `ConnectTransport` 能力槽与 `ext.connect.cloudflare-tunnel` 示例，以及 Logto OIDC + Discourse SSO 社区论坛打通。

---

## 9. 下一阶段演进：VSCode 级插件平台 v3 与动态问询标杆融合（[ADR-0013](docs/adr/0013-vscode-grade-plugin-platform-and-grill-extension.md) · [任务手册](docs/PLUGIN_PLATFORM_V3_TASKS.md)）

- [ ] **P0 · 底座清债与单源合龙**：抽离 `server/crates/fdbase-ext-schema` 根治 Server 与 `fdbase-plugin-sdk` 清单漂移；扩展 `PluginService` 支持 `ext.*` 统一启停并将 `package.rs` / `registry.rs` 接入真实装卸与热重载端点；对齐三端槽位字典与 Wire v2 双边 RPC。
- [ ] **P1 · VSCode 核心编排层与标准化 Host APIs（P1a / P1b）**：落地 `ManifestV3` 双层依赖图（`depends_on` 强依赖 + `optional_depends_on` 软增强 + `extension_pack` + `engines`）、`contributes` 声明式贡献点、零脚本 `when` 上下文条件求值器与 `activation_events` 按需懒激活；补齐 `host.llm`（复用 PG17 Gateway + Prefix Cache）、`host.storage`（`plugin_kv` + `AppSchema` 只读 SQL 沙箱）、`host.secrets`（Vault 注入）与 `host.locks`（PG17 租约）。
- [ ] **P2 · 全端统一 `ToneIR v2` 与匿名公网桥（P2a / P2b）**：以 iOS `ToneIR` 为母本升格为 NSH / Web / iOS 唯一 G1 声明式 UI 协议（新增 `InquiryBlocks` 追问原语与 `emit`/HITL 闭环），抽离独立 `packages/ui-bridge` 加载 `.fdbpkg` G2 画布；落地 `host.public_routes` 匿名免登路由与四层托管限流/脱敏防线。
- [ ] **P3 · `fdbase.grill` 独立标杆插件融合（P3a / P3b）**：坚守 [DECISIONS.md #21](docs/DECISIONS.md) 不扩编主仓 Core Plugins，将动态结构化问询作为独立一等插件（强依赖 `core.agent`，软依赖 `core.workspace`/`core.tables`/`core.connect`）先以 `mcp` 快速闭环、再升级为原生 `ManifestV3` 标杆插件端到端压测整套体系。
