---
description: Read before planning features, checking completed phases/waves, or making architectural and plugin-model decisions.
---

# FDBase Rust 全量重构总路线图（Master Roadmap）

> **文档定位**：`fdbase`（`github.com/fdbase/fdbase`）从 0 到 1 重构与长期演进的唯一架构总纲（SSOT）。
> **核心理念**：**极简不可变 Rust 微核 × Obsidian 插件模型（可开关 Core Plugins + 隔离 Community Plugins）× Codync 像素级三栏前端 × 持续热更新管道。**
> **参考与归档**：老仓 `~/code/fdbase` 保持只读冻结；切换远端 `github.com/fdbase/fdbase` 前先私有归档 Go 版，再以 Rust 新仓干净起步。

## 1. 当前交付快照与已验证基线

截至目前，**Phase 0 → Phase 4B** 与 **Wave 1** 均已全量落地并通过端到端验证：

| 指标 | 当前实测基线 |
| :--- | :--- |
| 单静态发布二进制（含内嵌 `web/dist`） | **17 MB**（`fdbased`） |
| 生产空载常驻内存（RSS，不含 PG17） | **15 MB** |
| OpenAPI 3.1 契约路径（`docs/openapi.json`） | **51 paths**（`utoipa` 自动导出） |
| 编译与质量门禁（Clippy / TypeScript / Stylelint / `repo-lint`） | **0 warnings / 0 errors** |

### 已完成里程碑（DONE）

- [x] **Phase 0 — 骨架与门禁**：Cargo Workspace、`rustfmt` / `clippy` 零 `unwrap`/`expect`、`web/`（React 19 + `@base-ui/react` + 纯 CSS）、PG17 Compose、`Makefile`。
- [x] **Phase 1 — Rust L0 + L1 微核与持续更新管道**：`fdbase-proto`、`fdbase-platform`（PG17 双 DSN + `schema_meta` 防降级锁 + `object_store` + `.master.key` AES-256-GCM Vault + `netsec`）、`fdbase-core`（Setup / Auth / RBAC / Spaces / LLM Gateway / Approvals / Audit / Settings）、`fdbase-updater`（Ed25519 验签 + 原子替换回滚）、`fdbase-server` + `bins/*`。
- [x] **Phase 2 — 像素级三栏极简前端与核心闭环（v0.1.0）**：`WindowBar (46px)` + `NavRail (64px)` + `SplitCard (16px)` + `Roster` + `CommandPalette (⌘K)`、Setup/Login、流式对话与引用回复、审批中心、设置中心与克制更新三件套（`UpdateButton` / `UpdateNeededCard` / `WhatsNewSheet`）。
- [x] **Phase 3A — 知识库模块（`fdbase-mod-kb` + `0006_kb.sql`）**：基于 `object_store` 的空间文件树、Markdown 文档、PG17 `tsvector` 检索、对话 Composer `@` 引用与来源溯源芯片。
- [x] **Phase 3B — 结构化多维表模块（`fdbase-mod-tables` + `0007_tables.sql`）**：强类型表定义、行 CRUD、筛选排序、批量导入导出、高密度 `40px` 行高数据表格与记录详情抽屉。
- [x] **Phase 4A / 4B — Agent Tools + `fdb://` + Wire v2 + Wasmtime v29**：`fdb://<space>/<module>/<kind>/<id>` 门牌解析、`SpaceDeleteHook` 逆序清理、跨语言 Wire v2（JSON-RPC 2.0 租约总线）、`wasmtime` v29 CPU fuel / 内存硬限沙箱与工具注册中心。
- [x] **Wave 1 — Codync Visual SSOT + 工程门禁与像素级 UI 重塑**：落地 `docs/design/`（`visual-language.md` / `notification-dots.md` / `desktop-styles.md`）、`tools/repo-lint.mjs`、`stylelint` + `design-values-css.mjs`、Three Dots 通知纪律、Base UI 状态动效、中文 IME `isComposing` 全量防护与像素级 UI 走查修复。

---

## 2. 锁定架构：Obsidian 插件模型（Immutable L1 × Core Plugins × Community Plugins）

在保持 Cargo Workspace 编译期依赖隔离的基础上，FDBase 正式锁定 **Obsidian 风格分层插件模型**：

```mermaid
flowchart TB
    subgraph Clients["多端客户层（统一消费单一 Rust 核心 API / SSE）"]
        WEB["Desktop Web（内嵌 React 19 + Base UI + 纯 CSS）"]
        NATIVE["未来多端：薄原生 iOS SwiftUI / Android Compose / 共享桌面壳"]
    end

    subgraph L1["🔴 L1 不可变安全微核（永远常驻、零业务耦合）"]
        K["fdbase-core / fdbase-server / fdbase-updater / fdbase-platform\nAuth · RBAC · Spaces · Vault · LLM Gateway · HITL Approvals · Audit · Rev SSE"]
    end

    subgraph CorePlugins["🟢 Toggleable Core Plugins（内置可按空间开关，彼此零互引）"]
        P1["core.chat（fdbase-mod-chat）"]
        P2["core.kb（fdbase-mod-kb）"]
        P3["core.tables（fdbase-mod-tables）"]
    end

    subgraph Community["🟡 Isolated Community Plugins（L2 fdbase-ext 托管）"]
        C1["MCP Connectors（外部工具与数据源）"]
        C2["Wire v2 Data Plugins（订阅内部事件的精炼/连接器插件）"]
        C3["Wasmtime v29 沙箱插件（fuel + 内存隔离）"]
        C4["Space SKILL.md（领域工作流与提示词扩展）"]
    end

    Clients -->|HTTP / SSE ?since=rev / OpenAPI 3.1| L1
    CorePlugins --> L1
    Community --> L1
```

### 六条不可变工程铁律

1. **一模块一 Crate，零跨模块互引**：`crates/fdbase-mod-*` 严禁互相依赖（`no-cross-mod-dep`），共享契约走 `fdbase-proto` / `fdbase-core`。
2. **零 `unwrap()` / `expect()` 与结构化并发**：生产代码禁用 `unwrap_used`/`expect_used`，统一 `AppError`；所有异步任务与 SSE 流绑定 `CancellationToken` / `TaskTracker`。
3. **PG17 单库真源 + Expand-and-Contract**：不引入 Redis/MQ/ES；启动校验 `schema_meta.min_compatible_version` 防降级锁；状态变更统一通过单调递增 `rev` 推送。
4. **OpenAPI 3.1 SSOT**：路由注解直出 `docs/openapi.json`（`make openapi`），严禁手改契约文件（`openapi-sync-reminder`）。
5. **Visual SSOT 与薄视图纪律**：严守 `docs/design/` 90/9/1 灰阶、Fill OR border、Three Dots、Base UI `[data-*]` 与中文 IME 防护；视图层不直接含 I/O 或重业务逻辑。
6. **Lint before prose & 证据闭环**：重复犯错即写入 `tools/repo-lint.mjs`；通过 `make smart-fast` 跑最小精准门禁，Bug 修复必做逆向验证。

---

## 3. 下一阶段演进路线（Wave 2 → Wave 4 & 多端战略）

### Wave 2：可开关核心插件 + 单调 `rev` 同步 + 真 Agent ReAct 闭环

- [ ] **W2.1 Core Plugin 开关体系（`0008_plugins.sql` + 动态 `NavRail`）**
  - 按 Space / Org 持久化 `core.chat`、`core.kb`、`core.tables` 启用状态与配置；
  - 前端 `NavRail` 与路由根据已启用插件动态渲染，关闭插件即静默收起入口，不留僵尸按钮。
- [ ] **W2.2 单调 `rev` 增量 SSE 同步（`?since=<rev>`）**
  - 统一事件流版本号（对话消息、审批状态、未读点、插件变更），断线重连携带 `?since=<rev>` 无缝补齐，消除轮询与状态漂移。
- [ ] **W2.3 统一 XML `prompt.rs` + 原生 Function Calling ReAct 循环 + HITL 写拦截**
  - 遵循 **Guide, don't fence**，用统一 XML Prompt Builder 组装系统指令、`@` 引用上下文与工具声明；
  - 接入真实 LLM 原生 Tool/Function Calling 多步 ReAct 循环；所有变更型工具（写 KB、改 Table、外部写操作）统一经 L1 HITL 审批闸门挂起并驱动琥珀色点。
- [ ] **W2.4 Agent 评测套件（`tools/agent-eval/`）**
  - 建立可重复运行的离线/在线评测脚手架，覆盖工具选择准确率、HITL 写拦截率、引用溯源忠实度与防注入基线。

### Wave 3：Community Plugin 生态与扩展中心

- [ ] **W3.1 MCP Connector 宿主**：支持按 Space 配置并托管外部 MCP Server（stdio / Streamable HTTP），统一纳入权限边界与审计日志。
- [ ] **W3.2 Wire v2 内部事件订阅（Data-Refinery 插件）**：允许 Wire v2 插件以最小权限订阅 KB/Table/Chat 变更事件，实现文档解析、结构化抽取与外部同步。
- [ ] **W3.3 Space `SKILL.md` 扩展**：支持在空间内加载版本化 `SKILL.md` 领域指令包，在 Composer 通过 `/` 胶囊显式激活。
- [ ] **W3.4 对外暴露 MCP Server（`POST /api/v1/mcp`）**：让外部 IDE / Agent 客户端凭 Scoped Token 安全访问 FDBase 空间的 KB、Tables 与受控工具。
- [ ] **W3.5 Codync 风格 Extensions Center UI**：在设置与侧栏提供极简克制的插件管理页（Core Plugins 开关 + Community Plugins 安装/状态/权限审阅）。

### Wave 4：工程质量深化、大视图拆分与主仓干净切换（Phase 5）

- [ ] **W4.1 拆分 4 个历史超长视图**：将 `TablesView`、`SettingsView`、`ChatCanvas`、`KbView` 渐进拆分为薄视图（目标 `<= 400` 行）+ 独立 `web/src/hooks/` 状态与 I/O Hook，消除视图内直接请求与巨型状态机。
- [ ] **W4.2 Headless `text-fit` 溢出截图门禁**：引入自动化无头浏览器走查，检测明暗双主题下的文字截断异常、水平溢出、按钮折行与中英文混排回归。
- [ ] **W4.3 Phase 5 — 全量安全审计、老仓归档与主仓干净切换**：
  1. 48 小时内存曲线观测 + 越权/SSRF/SQLi/跨空间隔离/密钥泄露全套回归；
  2. 将老 Go 版 `~/code/fdbase` 完整镜像备份至私有归档仓（`github.com/fdbase/fdbase-go-archive`）；
  3. 经最终确认后清空 `github.com/fdbase/fdbase` 历史，以 `fdbase` 干净纯 Rust 主干正式切换上线，并产出多架构 GHCR 镜像与 Ed25519 签名 Release。

---

## 4. 锁定多端产品定位与演进战略（单 Rust 核 × 三端各司其职）

FDBase 坚持 **「企业端向下兼容个人端」**，全生态只维护 **1 个纯 Rust `fdbased` + PostgreSQL 17 核心引擎**（不做 SQLite 双引擎、不做前端 Wasm、不做跨实例双主数据库自动同步），并按物理能力边界锁定三端分工：

| 端侧 | 核心定位 | 重点能力与职责边界 |
| :--- | :--- | :--- |
| **桌面端** (`apps/desktop/`) | **全功能旗舰 & 本机算力中枢（核心打磨重点）** | • 采用本地打包的真桌面客户端（不再做网址套壳两层皮）；<br>• **支持自己开启免 Docker 便携 PG17 本机实例**，同时支持**一端连接多个远端企业/客户实例**（默认物理隔离、按 `instance_id` 显式授权协作）；<br>• 充分发挥本机能力：复用本机 **Agent / CLI Harness**、重度本地计算、**本机离线语音转文字**、系统双轨会议录音、本地目录同步与托盘常驻。 |
| **移动端** (`apps/ios/`, `apps/android/`) | **随身指挥台 & 采集终端** | • 纯原生 SwiftUI / Jetpack Compose，重点做好**语音转文字、AI 录音笔、随时拍传、对话派活与 HITL 审批推送**；<br>• **无本地 Harness**，专注作为轻量多实例客户端——既可连接远端企业服务端，也可直连桌面端跑起来的本机实例。 |
| **网页端** (`apps/web/`，内嵌于每个 `fdbased`) | **每个实例自带的免安装远程入口** | • **每个运行中的实例均可通过浏览器远程访问**（完整服务端工作台、管理后台与外部只读分享门户）；<br>• 与桌面端共享同一套 React 19 + `@base-ui/react` 高品质 UI，在浏览器物理能力边界内做到完整好用，不承担本地 Harness / 便携数据库等桌面专属职责。 |

---

## 5. 桌面端多 Harness 融合与自举开发战略（ADR-0001）

为让 `apps/desktop/` 尽快实现 **Self-Hosting / Dogfooding** 并与 FDBase 的 PG17 底座及 Obsidian 插件模型深度融合，桌面端演进正式锁定 [ADR-0001](docs/adr/0001-desktop-agent-harness-and-plugin-convergence.md) 架构决策：

- **桌面端一体化收口**：`apps/desktop/` 本地打包承载 `apps/web/` React 19 UI，通过 UDS / Named Pipe 直连本机 `fdbase-edge`（兼容便携 PG17 与远端 `fdbased`），坚守 PG17 单真源，不引入 SQLite 双库。
- **纯 Rust「三层 Harness 兼容漏斗」**：依托 `apps/desktop/edge/crates/edge-core/src/harness/`（零 Python/Node 外部网关依赖）——**L1** 原生直连 `claude`（`stream-json` + `permission-prompt-tool stdio`）、`codex`（`app-server` v2）与 `pi`（`pi_rpc`）；**L2** 扩展纯 Rust `acp_stdio.rs` + ACP Registry 覆盖 30–40+ 长尾 Agent；**L3** 以 Worktree 内置 PTY 终端兜底；所有本地适配器统一归一化为 `LocalHarnessEvent`，并与服务端 `fdbased` 内建 ReAct Agent 互补。
- **4 项运行时可靠性原语（`fdbase-edge` / `fdbase-node`）**：`agent-shim` 独立会话进程保活（重启不断链）、Git Worktree Threads 并发隔离、跨 Agent / 跨配置 Fallback 链（区分额度冷却与瞬时 429）、Session 级进程树清理 + 无调用 Usage Limits 采集 + SSH 远端 `fdbase-node` 纳管。
- **`core.bots` 编排与桌面 UI 插件槽位**：新增可开关 Core Plugin `core.bots`（`fdbase-mod-bots`）承载 Named Bots、群聊 `@mention`/`@all` 与 `team` MCP，复用 L1 权限/审批/`?since=rev` 四端同步；同步规划 Bot × 插件能力矩阵与桌面端 UI Extension Slots（`NavRail` / Inspector / Artifact 渲染器 / `⌘K` 动作）。
- **三阶段落地路线**：
  1. **Phase 1（自举闭环）**：桌面内嵌 `apps/web/` + L1 原生 Claude/Codex 与 L2 ACP 自动发现 + Git Worktree Threads + `agent-shim` 基础保活 + 内置 PTY 终端与 Folder Trust。
  2. **Phase 2（多 Bot 与多机）**：`core.bots`（群聊与 `team` MCP）+ Usage Limits 监控 + SSH 远端 `fdbase-node` + 跨 Agent Fallback 链 + `edge-audio` 离线听写。
  3. **Phase 3（插件生态代差）**：Bot × Plugin 权限矩阵 + 桌面 UI Extension Slots + 按需以可选插件评估重 OS 外设（Notch Island、Bot Browser、WebRTC Remote Screen）。
